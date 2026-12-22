"""Sensor nodes: CSI (ESP32-C6 running ESPectre) or mmWave radar presence sensors.

The nodes do the CSI processing themselves and expose a motion state and/or a
motion score. This module reads those values, either:
  * from Home Assistant (through homeassistant.HomeAssistant) - works with ESPHome's
    normal native-API integration, nothing to change on the node; or
  * from MQTT topics - if the node publishes over MQTT.
The detector then fuses them with the UDR signal-strength results per room.

Two optional extras, for any sensor that has them (nothing here is tied to one board):
  * Wi-Fi sensing (an ESPectre board, or a board running it next to its radar):
    motion along the board's link to its access point, with an optional packet
    rate and status to tell when it is unusable (`wifi_health`). It only supports
    a room that another source already flagged; it never starts presence alone.
  * Radar targets (LD2450-style X/Y in mm): where each tracked person is, relative
    to the sensor, so the plan can draw them where they are.
A sensor without them, or offline, simply leaves them out.
"""
from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass

log = logging.getLogger(__name__)

STALE_S = 30.0
MIN_WIFI_RATE = 10.0          # CSI packets a second below which Wi-Fi sensing is unusable
MAX_TARGETS = 3
_BAD_STATUS = {"calibrating": "is calibrating", "no signal": "has no signal", "no_signal": "has no signal",
               "off": "is turned off", "unavailable": "is unavailable"}


@dataclass
class CsiNode:
    name: str
    zone: str
    mac: str = ""                # the WiFi anchor this sensor is part of (zone and position follow it)
    kind: str = "csi"            # csi (ESPectre) | radar (mmWave presence sensor, e.g. Athom)
    motion_entity: str = ""      # e.g. binary_sensor.office_espectre_motion (radar: presence, can be still)
    moving_entity: str = ""      # radar only, optional: on = someone is moving (e.g. LD2450 "Presence Moving")
    score_entity: str = ""       # e.g. sensor.office_espectre_movement
    motion_topic: str = ""       # MQTT alternative
    moving_topic: str = ""
    score_topic: str = ""
    score_threshold: float = 1.0  # node score that means "motion"
    wifi_motion_entity: str = ""  # optional: Wi-Fi sensing motion on the same board (kind csi: motion_entity is it)
    wifi_rate_entity: str = ""    # optional: CSI packets a second, to tell when Wi-Fi sensing is unusable
    wifi_status_entity: str = ""  # optional: Wi-Fi sensing status text (calibrating / no signal...)
    target_entities: str = ""     # optional, radar: "x1 y1 x2 y2 ..." entity ids of each target's X/Y in mm
    confirm: bool = False         # "needs a second sign": a lone blip counts only once something confirms it


def sensor_key(n: "CsiNode") -> str:
    """A sensor's stable key: its Wi-Fi device's MAC when it is part of one (the name then
    follows the device, and Home Assistant renames it), else its own name."""
    return n.mac or n.name


def sensor_type(n: "CsiNode") -> str:
    """What the sensor is, as Settings shows it: 'motion' (a PIR or a camera's motion: a moving
    entity only), 'presence' (a presence sensor, e.g. mmWave) or 'wifi' (a Wi-Fi sensing board)."""
    if n.kind == "csi":
        return "wifi"
    only_moving = n.moving_entity and not (n.motion_entity or n.motion_topic or n.score_entity
                                             or n.target_entities or n.wifi_motion_entity)
    return "motion" if only_moving else "presence"


def target_pairs(spec: str) -> list[tuple[str, str]]:
    """The (x, y) entity pairs of a `target_entities` string."""
    ids = str(spec or "").replace(",", " ").split()
    return [(ids[i], ids[i + 1]) for i in range(0, len(ids) - 1, 2)][:MAX_TARGETS]


def wifi_health(status: str | None, rate: float | None, min_rate: float = MIN_WIFI_RATE) -> str:
    """Why Wi-Fi sensing can't be trusted right now ("is calibrating"), or "" when it can."""
    st = str(status or "").strip().lower()
    if st in _BAD_STATUS:
        return _BAD_STATUS[st]
    if rate is not None and rate < min_rate:
        return f"gets only {rate:.0f} Wi-Fi readings a second (needs {min_rate:.0f})"
    return ""


def parse_targets(values: list[tuple[str | None, str | None]]) -> list[list[float]]:
    """Targets in metres from (x, y) mm states; (0, 0) or unreadable means no target there."""
    out = []
    for xs, ys in values:
        x, y = parse_float(xs), parse_float(ys)
        if x is None or y is None or (x == 0 and y == 0):
            continue
        out.append([round(x / 1000, 3), round(y / 1000, 3)])
    return out


def parse_bool(v: str | None) -> bool | None:
    if v is None:                  # entity missing or unreadable: unknown, not "off"
        return None
    s = str(v).strip().lower()
    if s in ("on", "true", "1", "detected", "motion", "yes"):
        return True
    if s in ("off", "false", "0", "clear", "no", "none"):
        return False
    return None


EVENT_ON_S = 10.0   # a Home Assistant event entity (a doorbell's ring or motion): "on" this long after each event


def parse_event(v: str | None, now: float | None = None) -> bool | None:
    """An `event.*` entity's state is the time of its last event (ISO 8601): on for EVENT_ON_S after it.
    No event yet ("unknown") is off; a missing entity is unknown."""
    if v is None:
        return None
    try:
        from datetime import datetime
        t = datetime.fromisoformat(str(v).strip().replace("Z", "+00:00")).timestamp()
    except ValueError:
        return False
    return -5.0 <= (now if now is not None else time.time()) - t <= EVENT_ON_S


def read_bool(entity: str, v: str | None, now: float | None = None) -> bool | None:
    """On / off from an entity's state: event entities by the time of their last event."""
    return parse_event(v, now) if entity.startswith("event.") else parse_bool(v)


def parse_float(v: str | None) -> float | None:
    if v is None:
        return None
    try:
        return float(str(v).strip())
    except ValueError:
        return None


def spells_from_history(entity: str, rows: list[tuple[float, str]]) -> list[tuple[float, float | None]]:
    """[(on, off or None while still on)] from an entity's recorded states [(time, state)],
    oldest first. An event entity is on EVENT_ON_S after each event (the first row is the
    state at the start of the period, not an event)."""
    if entity.startswith("event."):
        return [(t, t + EVENT_ON_S) for t, _ in rows[1:]]
    out, since = [], None
    for t, v in rows:
        on = parse_bool(v)
        if on and since is None:
            since = t
        elif on is False and since is not None:
            out.append((since, t))
            since = None
    if since is not None:
        out.append((since, None))
    return out


class CsiHub:
    """Latest value per node, fed by the readers."""

    def __init__(self, nodes: list[CsiNode]):
        self.nodes = {n.name: n for n in nodes}
        self.values: dict[str, dict] = {n.name: {"motion": None, "moving": None, "score": None, "t": 0.0,
                                                 "wifi": None, "rate": None, "status": None, "targets": None}
                                        for n in nodes}
        self.missing: dict[str, set] = {n.name: set() for n in nodes}   # entities Home Assistant doesn't know
        self.lock = threading.Lock()

    def set_missing(self, name: str, entity: str, missing: bool):
        with self.lock:
            (self.missing[name].add if missing else self.missing[name].discard)(entity)

    def set(self, name: str, motion: bool | None = None, score: float | None = None, t: float | None = None,
            moving: bool | None = None, **extra):
        """`extra`: wifi (Wi-Fi sensing motion), rate, status, targets (list of [x, y] m)."""
        with self.lock:
            v = self.values[name]
            for k, x in extra.items():
                if k in ("wifi", "rate", "status", "targets") and x is not None:
                    v[k] = x
            if motion is not None:
                v["motion"] = motion
            if moving is not None:
                v["moving"] = moving
            if score is not None:
                v["score"] = score
            v["t"] = t or time.time()

    def snapshot(self, now: float) -> dict[str, dict]:
        """Fresh readings only, with the score normalised to 'threshold = 1'."""
        out = {}
        with self.lock:
            for name, v in self.values.items():
                n = self.nodes[name]
                fresh = now - v["t"] <= STALE_S
                norm = None if v["score"] is None else v["score"] / max(n.score_threshold, 1e-9)
                wifi = v["motion"] if n.kind == "csi" else v["wifi"]
                senses = n.kind == "csi" or bool(n.wifi_motion_entity)
                out[name] = {"zone": n.zone, "kind": n.kind, "type": sensor_type(n), "mac": n.mac, "online": fresh and v["t"] > 0,
                             "key": sensor_key(n), "on_device": bool(n.mac),   # the server decides; the browser reads
                             "confirm": bool(n.confirm),
                             "motion": v["motion"] if fresh else None,
                             "moving": v["moving"] if fresh else None,
                             "score": v["score"] if fresh else None,
                             "norm": norm if fresh else None,
                             "missing": sorted(self.missing[name])}
                if senses:                      # Wi-Fi sensing: its motion, and why it can't be trusted if so
                    out[name]["wifi_motion"] = wifi if fresh else None
                    out[name]["wifi_issue"] = wifi_health(v["status"], v["rate"]) if fresh else ""
                    out[name]["wifi_rate"] = v["rate"] if fresh else None
                if n.target_entities:           # radar positions, metres from the sensor
                    out[name]["targets"] = v["targets"] if fresh else None
        return out


class HaCsiReader:
    """Poll entity states through the Home Assistant gateway."""

    def __init__(self, hub: CsiHub, ha, interval_s: float = 1.0):
        self.hub, self.ha, self.interval = hub, ha, interval_s
        self._warned: set[str] = set()
        self._stop = threading.Event()
        threading.Thread(target=self._run, daemon=True).start()

    def _get(self, node: str, entity: str) -> str | None:
        from .homeassistant import AuthRefused, EntityMissing
        try:
            v = self.ha.read(entity)
        except EntityMissing:
            self.hub.set_missing(node, entity, True)
            self._warn(entity, "Home Assistant entity not found: %s (check the exact id in HA > Settings > Entities)", entity)
            return None
        except AuthRefused as e:
            self._warn("401", "%s", e)
            return None
        self.hub.set_missing(node, entity, False)
        return v

    def _warn(self, key: str, msg: str, *args):
        if key not in self._warned:
            self._warned.add(key)
            log.warning(msg, *args)

    def _run(self):
        while not self._stop.is_set():
            for n in self.hub.nodes.values():
                try:
                    m = read_bool(n.motion_entity, self._get(n.name, n.motion_entity)) if n.motion_entity else None
                    mv = read_bool(n.moving_entity, self._get(n.name, n.moving_entity)) if n.moving_entity else None
                    sc = parse_float(self._get(n.name, n.score_entity)) if n.score_entity else None
                    extra = {
                        "wifi": read_bool(n.wifi_motion_entity, self._get(n.name, n.wifi_motion_entity)) if n.wifi_motion_entity else None,
                        "rate": parse_float(self._get(n.name, n.wifi_rate_entity)) if n.wifi_rate_entity else None,
                        "status": self._get(n.name, n.wifi_status_entity) if n.wifi_status_entity else None,
                    }
                    pairs = target_pairs(n.target_entities)
                    if pairs:
                        extra["targets"] = parse_targets([(self._get(n.name, x), self._get(n.name, y)) for x, y in pairs])
                    if m is not None or sc is not None or mv is not None or any(x is not None for x in extra.values()):
                        self.hub.set(n.name, m, sc, moving=mv, **extra)
                        self._warned.discard("conn")
                except Exception as e:  # HA restart, network...
                    self._warn("conn", "Cannot read Home Assistant: %s", e)
            self._stop.wait(self.interval)

    def close(self):
        self._stop.set()


class MqttCsiReader:
    """Subscribe to MQTT topics published by the nodes."""

    def __init__(self, hub: CsiHub, mqtt_cfg):
        import paho.mqtt.client as mqtt
        self.hub = hub
        self.routes: dict[str, tuple[str, str]] = {}
        for n in hub.nodes.values():
            if n.motion_topic:
                self.routes[n.motion_topic] = (n.name, "motion")
            if n.score_topic:
                self.routes[n.score_topic] = (n.name, "score")
            if n.moving_topic:
                self.routes[n.moving_topic] = (n.name, "moving")
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="mira-csi")
        if mqtt_cfg.username:
            self.client.username_pw_set(mqtt_cfg.username, mqtt_cfg.password)
        self.client.on_connect = lambda c, *a: [c.subscribe(t) for t in self.routes]
        self.client.on_message = self._on_message
        self.client.connect_async(mqtt_cfg.host, mqtt_cfg.port, keepalive=60)
        self.client.loop_start()

    def _on_message(self, client, userdata, msg):
        route = self.routes.get(msg.topic)
        if not route:
            return
        name, kind = route
        payload = msg.payload.decode(errors="replace")
        if kind == "motion":
            self.hub.set(name, motion=parse_bool(payload))
        elif kind == "moving":
            self.hub.set(name, moving=parse_bool(payload))
        else:
            self.hub.set(name, score=parse_float(payload))

    def close(self):
        self.client.loop_stop()
        self.client.disconnect()
