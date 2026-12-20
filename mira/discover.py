"""Find Wi-Fi devices that could join the detection mesh, and recommend a set-up.

Three sources, each used for what only it knows:
  * UniFi Network (MIRA's own read-only login): every Wi-Fi client with its
    access point, Wi-Fi network, band, signal and connection time, and the list
    of access points.
  * MIRA's own watch of every client's readings over the last 15 minutes: how
    often a new reading arrives and how much the signal moves.
  * Home Assistant (homeassistant.HomeAssistant.devices, matched by MAC): the device's name, area
    (a room suggestion), maker / model, and sensor entities on the same device
    (a radar, radar targets or Wi-Fi sensing suggestion: `sensor_suggestion`).
"""
from __future__ import annotations

import logging
import re
import statistics
import threading
import time
from collections import deque

from .devicestate import GOOD_RATE, MIN_RATE
from .homeassistant import name_key
from .roomsync import same_room

log = logging.getLogger(__name__)

WATCH_S = 900.0

# Devices that move around: better used as phones (home / away) than as anchors.
_MOBILE = re.compile(r"\b(iphone|ipad|pixel|galaxy|macbook|laptop|phone|watch|tablet|kindle)\b|^android-[0-9a-f]{6,}", re.I)


class ClientWatch:
    """Fresh readings of every Wi-Fi client (not only the anchors) over the last 15 minutes."""

    def __init__(self, keep_s: float = WATCH_S):
        self.keep_s = keep_s
        self.started: float | None = None
        self.data: dict[str, deque] = {}
        self.first: dict[str, float] = {}       # when each client was first seen (back), for its rate
        self.lock = threading.Lock()

    def add(self, t: float, readings: dict) -> None:
        with self.lock:
            if self.started is None:
                self.started = t
            for mac, r in readings.items():
                q = self.data.setdefault(mac, deque())
                self.first.setdefault(mac, t)
                if q and r.counter is not None and q[-1][2] == r.counter:
                    continue                                    # stale repeat
                q.append((t, r.rssi, r.counter))
            cut = t - self.keep_s
            for mac in list(self.data):
                q = self.data[mac]
                while q and q[0][0] < cut:
                    q.popleft()
                if not q:
                    del self.data[mac]
                    self.first.pop(mac, None)

    def stats(self, mac: str, t: float) -> dict:
        with self.lock:
            q = list(self.data.get(mac, ()))
            # watched since MIRA started, or since the client (re)appeared: a device that just
            # joined isn't charged for the minutes before it was there
            since = max(self.started, self.first.get(mac, self.started)) if self.started is not None else None
            span = min(self.keep_s, t - since) if since is not None else 0.0
        vals = [v for _, v, _ in q]
        return {"n": len(q), "watched_s": round(span),
                "rate": round(len(q) * 60.0 / span, 1) if span >= 120 else None,
                "std": round(statistics.pstdev(vals), 2) if len(vals) >= 3 else None,
                "range": (max(vals) - min(vals)) if vals else None}


def sensor_suggestion(binary: list, sensors: list | None = None) -> dict | None:
    """A sensor set-up from a device's entities, recognised by what they are, never by brand:
      * a radar: its presence entity, and a 'moving' one if any;
      * radar targets: sensor pairs named ..target_N_x / ..target_N_y in mm (LD2450-style);
      * Wi-Fi sensing (ESPectre): a Wi-Fi motion binary sensor next to a CSI packet-rate
        sensor (unit pps), plus a Wi-Fi status sensor if any. Alone it makes a `csi` sensor,
        next to a radar it is added to the radar."""
    sensors = sensors or []
    def rank(item):
        e, dc = item
        name = e.split(".", 1)[1]
        if re.search(r"zone_\d|status|calibration|alarm|lock|battery|button|connect|update", name):
            return 0
        score = {"occupancy": 3, "presence": 3, "motion": 1}.get(dc, 0)
        if re.search(r"presence_detected|occupancy$|_presence$", name):
            score += 3
        if "moving" in name or "pir" in name or "wifi_motion" in name or "still" in name:
            score -= 2
        return score
    best = max(binary, key=rank, default=None)
    s: dict = {}
    if best and rank(best) >= 3:
        s = {"kind": "radar", "motion_entity": best[0]}
        moving = [e for e, _ in binary if e.split(".", 1)[1].endswith("moving")]
        if moving:
            s["moving_entity"] = moving[0]
        xs = {m.group(1): e for e, unit in sensors if unit in ("mm", "")
              for m in [re.search(r"target_(\d)_x$", e)] if m}
        ys = {m.group(1): e for e, unit in sensors if unit in ("mm", "")
              for m in [re.search(r"target_(\d)_y$", e)] if m}
        pairs = [f"{xs[k]} {ys[k]}" for k in sorted(xs) if k in ys][:3]
        if pairs:
            s["target_entities"] = " ".join(pairs)
    wifi = [e for e, _ in binary if re.search(r"wifi_motion$", e)]
    rate = [e for e, unit in sensors if unit == "pps" or re.search(r"csi_(accepted_)?rate$", e)]
    if wifi and rate:
        status = [e for e, _ in sensors if re.search(r"wifi_status$", e)]
        if s:
            s.update(wifi_motion_entity=wifi[0], wifi_rate_entity=rate[0])
            if status:
                s["wifi_status_entity"] = status[0]
        else:
            s = {"kind": "csi", "motion_entity": wifi[0], "wifi_rate_entity": rate[0]}
            if status:
                s["wifi_status_entity"] = status[0]
    return s or None


# ---------------------------------------------------------------- recommendation
def _is_random_mac(mac: str) -> bool:
    try:
        return bool(int(mac.split(":")[0], 16) & 0x02)       # locally administered = private address
    except ValueError:
        return False


def recommend(c: dict) -> tuple[str, list[str]]:
    """('recommended' | 'possible' | 'not_suitable' | 'phone', reasons)."""
    reasons: list[str] = []
    label = " ".join(x for x in (c.get("name"), c.get("hostname"), (c.get("ha") or {}).get("name")) if x)
    if _MOBILE.search(label) or _is_random_mac(c["mac"]):
        why = ("uses a private (random) Wi-Fi address" if _is_random_mac(c["mac"]) and not _MOBILE.search(label)
               else "looks like a phone, tablet or laptop")
        return "phone", [f"It {why}, so it moves around: use it for home / away, not as an anchor."]
    rate, up, sig = c.get("rate"), c.get("uptime_s"), c.get("signal")
    bad = False
    if up is not None and up < 3600:
        reasons.append(f"Connected for only {round(up / 60)} min: check it stays on.")
        bad = up < 600
    if rate is not None:
        if rate < MIN_RATE:
            reasons.append(f"Only {rate} new readings a minute: too few to see movement.")
            bad = True
        elif rate < GOOD_RATE:
            reasons.append(f"{rate} new readings a minute: enough for slow presence only.")
    else:
        reasons.append("Reading rate not measured yet (MIRA watches clients for a few minutes first).")
    if sig is not None and sig >= -30:
        reasons.append(f"Signal {sig:.0f} dBm: right next to its access point, so people rarely walk between them.")
    elif sig is not None and sig <= -80:
        reasons.append(f"Signal {sig:.0f} dBm: weak, so its readings are jumpy.")
    if c.get("std") == 0 and (c.get("n") or 0) >= 8:
        reasons.append("Its signal hasn't moved yet: fine if the room was empty, a poor anchor if not.")
    if bad:
        return "not_suitable", reasons
    worry = [r for r in reasons if not r.startswith("Reading rate not measured")]
    if not worry and rate is not None and rate >= GOOD_RATE:
        reasons.insert(0, "Always on, frequent readings and a usable signal.")
        return "recommended", reasons
    return "possible", reasons


def build(clients: list[dict], radios: dict, watch: ClientWatch, ha: dict[str, dict],
          anchors: dict[str, dict], phones: set[str], zones: list[str], t: float | None = None) -> list[dict]:
    """One entry per Wi-Fi client (records from sources.parse_wifi_clients), with a recommendation."""
    t = t or time.time()
    out = []
    for c in clients:
        mac, ap = c["mac"], c["ap"]
        h = ha.get(mac) or ha.get(name_key(c["name"] or "")) or ha.get(name_key(c["hostname"] or "")) or {}   # by MAC, else by name
        e = {**c, "name": c["name"] or h.get("name") or c["hostname"], "ap_name": radios[ap].name if ap in radios else "",
             **watch.stats(mac, t)}
        if h:
            e["ha"] = {"name": h.get("name", ""), "area": h.get("area", ""), "floor": h.get("floor", ""), "model": h.get("model", ""),
                       "maker": h.get("maker", ""), "sensor": sensor_suggestion(h.get("binary") or [], h.get("sensors") or [])}
        e["verdict"], e["reasons"] = recommend(e)
        if mac in anchors:
            e["use"], e["zone"] = "anchor", anchors[mac]["zone"]
            area = (e.get("ha") or {}).get("area") or ""
            e["room_differs"] = bool(area) and not same_room(area, e["zone"])   # MIRA room vs HA area
        elif mac in phones:
            e["use"] = "phone"
        # room suggestion: Home Assistant area, else a room named in its access point's name
        area = (e.get("ha") or {}).get("area") or ""
        room = next((z for z in zones if area and same_room(z, area)), area)
        if not room and e["ap_name"]:
            room = next((z for z in zones if z.lower() in e["ap_name"].lower()), "")
        e["room"] = room
        out.append(e)
    order = {"recommended": 0, "possible": 1, "phone": 2, "not_suitable": 3}
    out.sort(key=lambda e: (e.get("use") is not None, order[e["verdict"]], -(e["rate"] or 0)))
    return out


class Discovery:
    """Every Wi-Fi client UniFi sees, joined with Home Assistant, with a recommendation.

    Owns its UniFi client (its own read-only session, separate from the detector's
    source) and the watch of every client's readings. `configure()` is called with
    each new config; the engine feeds every poll's readings to `watch`; `report()` answers the
    Find devices screen."""

    def __init__(self, keep_s: float = WATCH_S, unifi_factory=None):
        self.watch = ClientWatch(keep_s)
        self.cfg = None
        self.ha = None
        self._unifi = None
        self._unifi_factory = unifi_factory
        self._lock = threading.Lock()

    def configure(self, cfg, ha) -> None:
        with self._lock:
            if self.cfg is None or cfg.unifi != self.cfg.unifi:
                self._unifi = None
            self.cfg, self.ha = cfg, ha

    def _client(self):
        if self._unifi is None:
            if self._unifi_factory:
                self._unifi = self._unifi_factory(self.cfg.unifi)
            else:
                from .sources import UnifiApiSource
                self._unifi = UnifiApiSource(self.cfg.unifi)
        return self._unifi

    def _clients(self):
        return self._client().clients_and_radios()

    def ap_links(self) -> tuple[list[dict], dict]:
        """How the access points hear each other (read-only, for api/diag)."""
        with self._lock:
            if self.cfg is None:
                raise LookupError("MIRA is still starting")
            return self._client().ap_links()

    def report(self, t: float | None = None) -> dict:
        t = t or time.time()
        with self._lock:
            cfg, ha = self.cfg, self.ha
            if cfg is None:
                raise LookupError("MIRA is still starting")
            out = {"unifi_ok": False, "unifi_error": "", "ha_ok": False, "ha_error": ""}
            raw, radios, devices = [], {}, {}
            try:
                raw, radios = self._clients()
                out["unifi_ok"] = True
            except Exception as e:  # noqa: BLE001
                out["unifi_error"] = f"UniFi: {e}"
            try:
                devices = ha.devices()
                out["ha_ok"] = True
            except Exception as e:  # noqa: BLE001 - not configured, down, bad token
                out["ha_error"] = str(e)
        anchors = {a.mac: {"zone": a.zone} for a in cfg.anchors}
        zones = sorted({a.zone for a in cfg.anchors} | {n.zone for n in cfg.csi_nodes})
        clients = build(raw, radios, self.watch, devices, anchors, {p.mac for p in cfg.phones}, zones, t)
        per_ap: dict[str, int] = {}
        for c in clients:
            per_ap[c["ap"]] = per_ap.get(c["ap"], 0) + 1
        out.update(clients=clients, zones=zones,
                   areas=sorted({d.get("area") for d in devices.values() if d.get("area")}),
                   floors=sorted({d.get("floor") for d in devices.values() if d.get("floor")}),
                   aps=[{"mac": r.mac, "name": r.name, "model": r.model, "kind": r.kind, "clients": per_ap.get(r.mac, 0)}
                        for r in radios.values()],
                   watched_s=self.watch.stats("", t)["watched_s"])
        return out
