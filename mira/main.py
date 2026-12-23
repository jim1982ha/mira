"""Entry point: run | clients | probe."""
from __future__ import annotations

import argparse
import logging
import math
import os
import signal
import statistics
import threading
import time

from .config import load_config
from .csi import STALE_S, CsiHub, HaCsiReader, MqttCsiReader, sensor_key, spells_from_history
from .discover import Discovery
from .detector import SEED_S, RAIN_FACTOR, Detector
from . import backup, devicestate, roomstate, roomsync
from .history import History
from .homeassistant import HomeAssistant
from .layout import LayoutStore
from .sources import IW_CMD, SshSource, UnifiApiSource, make_source
from .web import Shared, serve

log = logging.getLogger("mira")


SHOW_AFTER_FAILS = 3                            # polls failed in a row before the dashboard says so


RAIN_EVERY_S = 30.0


def parse_rain(v: str | None) -> bool:
    """Is it raining, from a binary sensor (on), a weather entity (rainy, pouring...) or a
    rain rate / amount sensor (above 0)."""
    s = str(v or "").strip().lower()
    if s in ("on", "true", "wet", "raining", "rain") or "rain" in s or "pouring" in s:
        return True
    try:
        return float(s) > 0
    except ValueError:
        return False

class Engine:
    """Everything built from the config: source, detector, sensors, MQTT, pinger.
    Rebuilt when the settings change from the dashboard.

    `source`, `ha` and `clock` default to the real ones; tests pass fakes. With
    `io=False` no background readers, MQTT or pinger are started. `tick(t, readings)`
    turns one poll into the state the dashboard reads; `step()` polls and ticks."""

    def __init__(self, cfg, shared: Shared, history: History, layouts: LayoutStore | None = None,
                 discovery: Discovery | None = None, *, source=None, ha=None, clock=time.time, io: bool = True):
        self.cfg, self.shared, self.history, self.clock = cfg, shared, history, clock
        self.layouts = layouts
        self.discovery = discovery if discovery is not None else Discovery()
        self.ha = ha if ha is not None else HomeAssistant(cfg.homeassistant)
        self.source = source if source is not None else make_source(cfg)
        self.synced = roomsync.sync(cfg, self.ha, layouts, history)
        self._ha_check = clock()
        self.det = Detector(cfg.anchors, cfg.detector, cfg.phones, state_dir=cfg.state_dir,
                            extra_zones=[n.zone for n in cfg.csi_nodes], now=clock())
        history.retention_s = cfg.history_days * 86400
        self.hub, self.readers = None, []
        if cfg.csi_nodes:
            self.hub = CsiHub(cfg.csi_nodes)
            log.info("Sensors: %s", ", ".join(f"{n.name} ({n.zone})" for n in cfg.csi_nodes))
            if io and any(n.motion_entity or n.moving_entity or n.score_entity for n in cfg.csi_nodes):
                if not self.ha.configured:
                    log.warning("Sensors use Home Assistant entities but homeassistant.url / HA_TOKEN are not set")
                else:
                    self.readers.append(HaCsiReader(self.hub, self.ha))
            if io and any(n.motion_topic or n.moving_topic or n.score_topic for n in cfg.csi_nodes):
                self.readers.append(MqttCsiReader(self.hub, cfg.mqtt))
        self.pub = None
        if io and cfg.mqtt.enabled:
            from .mqtt_out import MqttPublisher
            self.pub = MqttPublisher(cfg.mqtt, self.det.zones, [p.name for p in cfg.phones])
        self.pinger = None
        self.anchor_ips = {a.mac: a.ip for a in cfg.anchors if a.ip}
        if io and cfg.ping_anchors:
            from .pinger import Pinger
            self.pinger = Pinger(cfg.ping_interval_s)
        self.last_score_push = 0.0
        self._rain_t, self._raining = -1e18, False
        self._seeded = False                    # sensor history read from Home Assistant (cold start only)
        self.backoff = cfg.poll_interval_s
        self.fails = 0                          # polls failed in a row
        shared.set_engine(cfg.source, self.ha, self.synced)
        self.discovery.configure(cfg, self.ha)
        if layouts is not None:                 # room sync may have renamed plan rooms
            shared.set_layout(layouts.current())

    def step(self) -> float:
        """Poll the source once and tick. Returns how long to wait before the next step."""
        t = self.clock()
        try:
            readings = self.source.poll()
            if self.fails >= SHOW_AFTER_FAILS:
                log.info("Polling works again")
            self.fails = 0
            self.shared.set_error("")
            self.backoff = self.cfg.poll_interval_s
        except Exception as e:  # keep running through UDR reboots, timeouts...
            # a UniFi gateway now and then answers one request with an error or a cut-off
            # reply; the next poll works. Only failures in a row reach the dashboard.
            self.fails += 1
            log.warning("Poll failed (%d in a row): %s", self.fails, e)
            if self.fails >= SHOW_AFTER_FAILS:
                self.shared.set_error(f"Poll failed: {e}")
            self.backoff = self.cfg.poll_interval_s if self.fails == 1 else min(self.backoff * 2, 60)
            readings = None
        if not self._seeded:
            self.seed_sensors(t)
        self.tick(t, readings, raining=self._read_rain(t))
        return max(0.0, self.backoff - (self.clock() - t))

    def _read_rain(self, t: float) -> bool:
        """The rain sensor (detector.rain_entity), read every RAIN_EVERY_S; unknown counts as dry."""
        ent = self.cfg.detector.rain_entity
        if not ent or not self.ha.configured:
            return False
        if t - self._rain_t < RAIN_EVERY_S:
            return self._raining
        self._rain_t = t
        try:
            wet = parse_rain(self.ha.read(ent))
        except Exception as e:  # noqa: BLE001 - HA down, entity gone: carry on dry
            log.warning("Rain sensor %s: %s", ent, e)
            wet = False
        if wet != self._raining:
            log.info("Rain sensor: %s", "raining" if wet else "dry")
        self._raining = wet
        return wet

    def adopt(self, old: "Engine") -> None:
        """Settings were saved: keep what the previous engine learnt live (see Detector.carry_over)."""
        self.det.carry_over(old.det)
        self._rain_t, self._raining, self._seeded = old._rain_t, old._raining, True

    def seed_sensors(self, t: float) -> None:
        """At a cold start, what each "needs a second sign" sensor did in the last day,
        from Home Assistant's history, so it isn't trusted afresh after every restart: how long
        a mere blip of it lasts, and whether it kept firing with its room's other sensors quiet."""
        self._seeded = True
        rooms = {n.zone for n in self.cfg.csi_nodes if n.confirm}
        nodes = [n for n in self.cfg.csi_nodes if n.zone in rooms and (n.moving_entity or n.motion_entity)]
        if not nodes or not self.ha.configured:
            return
        ent = {n.name: n.moving_entity or n.motion_entity for n in nodes}
        try:
            rows = self.ha.history(sorted(set(ent.values())), t - SEED_S)
        except Exception as e:  # noqa: BLE001 - HA down or old: start without the past
            log.warning("Sensor history from Home Assistant: %s", e)
            return
        spells = {n.name: spells_from_history(ent[n.name], rows.get(ent[n.name], [])) for n in nodes}
        for n in nodes:
            if n.confirm:
                others = [a for o in nodes if o is not n and o.zone == n.zone for a, _ in spells[o.name]]
                self.det.seed_sensor(sensor_key(n), spells[n.name], t, others)

    def tick(self, t: float, readings: dict | None, raining: bool = False) -> dict:
        """One poll's readings (None if the poll failed) and whether the rain sensor says it
        rains -> the evaluated state, also handed to the dashboard, the history and MQTT."""
        cfg, det = self.cfg, self.det
        det.raining = raining
        if readings is not None:
            for mac, r in readings.items():   # learn anchor IPs from the UniFi API
                if r.ip and mac in det.anchors and mac not in self.anchor_ips:
                    self.anchor_ips[mac] = r.ip
            if self.pinger:
                self.pinger.ensure(set(self.anchor_ips.values()))
            det.ingest(t, readings)
            self.discovery.watch.add(t, readings)
        if self.hub and cfg.source == "simulator":
            simulate_csi(self.hub, self.source, t)
        state = det.evaluate(t, self.hub.snapshot(t) if self.hub else None)
        try:
            det.save_baseline(t)
        except OSError as e:
            log.warning("Could not save baseline: %s", e)
        d = cfg.detector
        state["threshold"] = d.motion_threshold
        state["detector"] = {"hold_s": d.hold_s, "window_s": d.window_s, "min_samples": d.min_samples,
                             "learn_s": det.learn_min_s, "sensor_stale_s": STALE_S,
                             "rain_factor": RAIN_FACTOR}
        state["radios"] = {m: {"name": r.name, "model": r.model, "kind": r.kind}
                           for m, r in self.source.radios.items()}
        events = self.history.record(state)       # first: the rooms' lines say since when
        devicestate.annotate(state)
        roomstate.annotate(state, self.history.spells())
        self.shared.update(state)
        if self.pub:
            force = t - self.last_score_push >= 30
            self.pub.publish(state, force_scores=force)
            for e in events:
                self.pub.publish_event(e)
            if force:
                self.last_score_push = t
        if self.synced.following and t - self._ha_check > 600:
            self._ha_check = t
            threading.Thread(target=self.check_ha, daemon=True).start()
        return state

    def check_ha(self) -> bool:
        """If a device's room or name changed in Home Assistant, ask for a reload to follow it."""
        if roomsync.changed(self.cfg, self.ha, self.synced):
            log.info("Rooms or names changed in Home Assistant: reloading")
            self.shared.request(reload=True)
            return True
        return False

    def close(self):
        try:
            self.det.save_baseline(self.clock(), every_s=0)
        except OSError:
            pass
        if self.pub:
            self.pub.close()
        if self.pinger:
            self.pinger.close()
        for r in self.readers:
            r.close()


def cmd_run(cfg, config_path: str = ""):
    shared = Shared()
    os.makedirs(cfg.state_dir, exist_ok=True)
    history = History(os.path.join(cfg.state_dir, "history.db"), cfg.history_days)
    layouts = LayoutStore(cfg.state_dir, cfg.layout)
    discovery = Discovery()                       # lives across reloads (keeps 15 min of readings)
    shared.set_layout(layouts.current())
    engine = Engine(cfg, shared, history, layouts, discovery)
    serve(shared, cfg.web_port, config_path=config_path, history=history, layouts=layouts, discovery=discovery)
    log.info("Dashboard on http://0.0.0.0:%s", cfg.web_port)

    stop = False

    def _stop(*_):
        nonlocal stop
        stop = True
    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    def make(c):
        return Engine(c, shared, history, layouts, discovery)

    while not stop:
        engine = apply_requests(engine, shared, lambda: load_config(config_path), make)
        time.sleep(engine.step())
    engine.close()
    history.close()


def apply_requests(engine: Engine, shared: Shared, load, make) -> Engine:
    """Carry out what the dashboard asked for since the last step. A reload builds a new
    engine from `load()` with `make(cfg)`; if that fails, the previous settings start again
    and the error is shown. Returns the engine to use from now on."""
    cal, reload = shared.take_requests()
    inst, imp_err = shared.take_install(), ""
    if inst:                                   # a backup to restore: stop first, so nothing writes over it
        folder, config_path, state_dir = inst
        engine.close()
        try:
            keep = backup.install(folder, config_path, state_dir, engine.history)
            log.info("Backup imported (previous files kept in %s)", keep)
        except Exception as e:                 # noqa: BLE001 (say it on the screen, keep running)
            log.error("Backup import failed: %s", e)
            imp_err = f"Import failed: {e}"
        if engine.layouts is not None:
            shared.set_layout(engine.layouts.current())
        reload = True
    if reload:
        log.info("Settings changed: reloading")
        engine.close()
        error = ""
        old = engine
        try:
            engine = make(load())
        except (Exception, SystemExit) as e:   # keep running on the previous settings
            log.error("New settings could not start (%s): back to the previous ones", e)
            error = f"New settings could not start: {e}"
            engine = make(engine.cfg)
        if not inst:                           # a restored backup starts afresh; a Save keeps what was learnt
            engine.adopt(old)
        shared.reloaded(error)
    if imp_err:
        shared.set_error(imp_err)
    end = shared.take_calibration_end()
    if end and not cal:
        kept = engine.det.end_calibration(end == "keep", engine.clock())
        log.info("Calibration ended early: %s", "what it learnt is kept" if kept else "the previous one stays")
    if cal:
        dur, zones = cal
        log.info("Calibration started for %.0f s (%s): keep it empty", dur, ", ".join(zones) if zones else "whole home")
        engine.det.start_calibration(dur, engine.clock(), zones)
    return engine


def simulate_csi(hub, sim, t):
    """Demo only: CSI nodes in the simulator follow the simulated walker."""
    active = sim.active_zone(t)
    for n in hub.nodes.values():
        on = active == n.zone
        score = (2.2 + 0.8 * math.sin(t)) * n.score_threshold if on else 0.15 * n.score_threshold
        hub.set(n.name, motion=on, score=score, t=t)


def _sample(source, seconds: float, interval: float):
    data: dict[str, list] = {}
    names: dict[str, str] = {}
    ips: dict[str, str] = {}
    aps: dict[str, str] = {}
    end = time.time() + seconds
    while time.time() < end:
        t = time.time()
        for mac, r in source.poll().items():
            data.setdefault(mac, []).append((t, r.rssi, r.counter))
            if r.name:
                names[mac] = r.name
            if r.ip:
                ips[mac] = r.ip
            if r.ap:
                aps[mac] = r.ap
        time.sleep(max(0.0, interval - (time.time() - t)))
    radios = getattr(source, "radios", None) or {}
    names_ap = {m: (radios[a].name if a in radios else a) for m, a in aps.items()}
    if radios:
        print("\nWiFi radios (access points / gateways with WiFi):")
        for r in radios.values():
            print(f"  {r.mac:17}  {r.name:24} {r.model:10} {r.kind}")
    return data, names, ips, names_ap


def _report(data, names, ips=None, aps=None):
    ips, aps = ips or {}, aps or {}
    multi = len(set(aps.values())) > 1
    print(f"\n{'MAC':17}  {'name':24} {'IP':15} {'RSSI':>5} {'std':>5} {'fresh/s':>8} {'distinct':>8}"
          + ("  connected to" if multi else ""))
    rows = []
    for mac, pts in data.items():
        vals = [p[1] for p in pts]
        fresh = sum(1 for a, b in zip(pts, pts[1:]) if b[2] is None or b[2] != a[2])
        span = (pts[-1][0] - pts[0][0]) or 1
        rows.append((mac, names.get(mac, "")[:24], ips.get(mac, ""), statistics.fmean(vals),
                     statistics.pstdev(vals) if len(vals) > 1 else 0.0, fresh / span, len(set(vals))))
    for r in sorted(rows, key=lambda r: -r[5]):
        print(f"{r[0]:17}  {r[1]:24} {r[2]:15} {r[3]:5.0f} {r[4]:5.2f} {r[5]:8.2f} {r[6]:8d}"
              + (f"  {aps.get(r[0], '')}" if multi else ""))
    print("\nfresh/s = how often a new reading arrives. For motion sensing you want >= 0.5/s;"
          "\nunder 0.1/s the source only supports slow, coarse presence.")


def cmd_clients(cfg, seconds: float, ping: bool = False):
    source = make_source(cfg)
    pinger = None
    if ping:
        from .pinger import Pinger
        pinger = Pinger(cfg.ping_interval_s)
        ips = {r.ip for r in source.poll().values() if r.ip}
        ips |= {a.ip for a in cfg.anchors if a.ip}
        pinger.ensure(ips)
        print(f"Pinging {len(ips)} clients during the sample (shows what anchors give when pinged)")
    print(f"Sampling wireless clients via '{cfg.source}' for {seconds:.0f}s...")
    try:
        data, names, ips, aps = _sample(source, seconds, cfg.poll_interval_s)
    finally:
        if pinger:
            pinger.close()
    _report(data, names, ips, aps)
    print("\nGood anchors: always-on, never-moving devices (TV, smart plug, printer, speaker)"
          "\nplaced so the area you want to watch is BETWEEN them and the access point they use."
          "\nWith several access points, prefer anchors that stay on one AP (roaming resets their baseline).")


def cmd_probe(cfg, seconds: float):
    print("== UniFi API ==")
    try:
        api = UnifiApiSource(cfg.unifi)
        data, names, ips, aps = _sample(api, seconds, 2.0)
        _report(data, names, ips, aps)
    except Exception as e:
        print(f"API not usable: {e}")

    print("\n== SSH ==")
    try:
        ssh = SshSource(cfg.ssh)
        for label, c in [("model", "cat /etc/board.info 2>/dev/null | head -5; uname -a"),
                         ("tools", "for t in iw iwpriv iwconfig mca-dump wl; do printf '%s: ' $t; command -v $t || echo missing; done"),
                         ("wifi ifaces", "ls /sys/class/net | tr '\\n' ' '"),
                         ("iw dev", "iw dev 2>&1 | head -30"),
                         ("iw sample", IW_CMD + " 2>&1 | head -40")]:
            print(f"--- {label}\n{ssh.run(c).rstrip()}")
        print("--- sampling via SSH source")
        data, names, _, aps = _sample(ssh, seconds, 1.0)
        _report(data, names, None, aps)
    except Exception as e:
        print(f"SSH not usable: {e}")


def main(argv=None):
    ap = argparse.ArgumentParser(prog="mira")
    ap.add_argument("-c", "--config", default="/config/config.yaml")
    ap.add_argument("-v", "--verbose", action="store_true")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("run", help="run detector, dashboard and MQTT (default)")
    p = sub.add_parser("clients", help="list wireless clients to choose anchors")
    p.add_argument("--seconds", type=float, default=60)
    p.add_argument("--ping", action="store_true", help="ping every client while sampling")
    p = sub.add_parser("probe", help="check what data the UDR exposes and how fast")
    p.add_argument("--seconds", type=float, default=60)
    args = ap.parse_args(argv)

    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("paramiko").setLevel(logging.WARNING)
    cfg = load_config(args.config)
    if args.cmd == "clients":
        cmd_clients(cfg, args.seconds, args.ping)
    elif args.cmd == "probe":
        cmd_probe(cfg, args.seconds)
    else:
        cmd_run(cfg, args.config)


if __name__ == "__main__":
    main()
