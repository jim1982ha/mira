"""Configuration loading (YAML + environment overrides)."""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from typing import Any

import yaml

from .options import OPTIONS, opt
from .options import load_into as load_options

log = logging.getLogger(__name__)


@dataclass
class UnifiConfig:
    host: str = "192.168.1.1"
    username: str = ""
    password: str = ""
    site: str = "default"
    verify_ssl: bool = False


@dataclass
class SshConfig:
    host: str = "192.168.1.1"
    hosts: list = field(default_factory=list)   # several radios: gateway with WiFi and/or access points
    port: int = 22
    username: str = "root"
    password: str = ""
    key_file: str = ""
    # "auto" tries `iw` station dump first, then `mca-dump`.
    # You can also give any shell command whose output is either
    # `iw dev <if> station dump` text or `mca-dump` JSON.
    command: str = "auto"


@dataclass
class Anchor:
    """A static WiFi device whose signal path crosses the area you watch."""
    mac: str
    name: str = ""
    zone: str = "home"
    ip: str = ""            # optional; learned from the UniFi API if empty
    sensor: dict | None = None  # optional: the device is also a radar / CSI sensor read from HA or MQTT
    from_ha: bool = False       # name and room taken from Home Assistant (see roomsync.apply)


@dataclass
class DetectorConfig:
    window_s: float = 30.0          # rolling window for variance
    min_samples: int = 5            # distinct samples needed in a window
    motion_threshold: float = 3.0   # score above which a zone shows motion
    hold_s: float = opt("hold_s")   # occupancy stays on this long after last motion (options.py)
    std_floor_db: float = 0.7       # minimum baseline std (RSSI is integer dBm)
    mean_floor_db: float = 1.5      # minimum mean deviation scale
    mean_weight: float = 0.5        # weight of mean shift (static person) vs variance
    min_anchors: int = 1            # anchors over threshold needed to flag a zone
    alone_factor: float = 1.0       # one device with no other sign: the dB floors below count this many times
    auto_baseline: bool = True      # learn baseline when no calibration exists
    auto_baseline_hours: float = 12.0
    weak_dbm: float = opt("weak_dbm")             # calibrated this weak or weaker: supports, never starts a room
    rain_entity: str = opt("rain_entity")         # Home Assistant entity that says it rains
    outdoor_rooms: tuple = opt("outdoor_rooms")   # rooms the rain applies to


@dataclass
class MqttConfig:
    enabled: bool = True
    host: str = "localhost"
    port: int = 1883
    username: str = ""
    password: str = ""
    base_topic: str = "mira"
    discovery_prefix: str = "homeassistant"


@dataclass
class HomeAssistantConfig:
    url: str = ""                   # e.g. http://192.168.1.10:8123
    token: str = ""                 # long-lived access token (or HA_TOKEN env)
    verify_ssl: bool = True


@dataclass
class Config:
    source: str = opt("source")     # api | ssh | simulator; defaults and ranges: options.py
    poll_interval_s: float = opt("poll_interval_s")
    unifi: UnifiConfig = field(default_factory=UnifiConfig)
    ssh: SshConfig = field(default_factory=SshConfig)
    anchors: list[Anchor] = field(default_factory=list)
    phones: list[Anchor] = field(default_factory=list)   # device-based presence
    detector: DetectorConfig = field(default_factory=DetectorConfig)
    mqtt: MqttConfig = field(default_factory=MqttConfig)
    web_port: int = 8099
    state_dir: str = "/data"
    ping_anchors: bool = opt("ping_anchors")   # ping anchors so quiet devices (IR blasters) talk more
    ping_interval_s: float = 0.5
    layout: dict = field(default_factory=dict)  # floor plan for the Live view (optional)
    homeassistant: HomeAssistantConfig = field(default_factory=HomeAssistantConfig)
    csi_nodes: list = field(default_factory=list)   # list[CsiNode]
    history_days: float = opt("history_days")
    rooms_from_ha: bool = opt("rooms_from_ha")   # each device's room and name follow its Home Assistant device


def _fill(dc, data: dict[str, Any] | None):
    for k, v in (data or {}).items():
        if hasattr(dc, k):
            setattr(dc, k, v)
    return dc


def _norm_mac(mac: str) -> str:
    return mac.strip().lower().replace("-", ":")


# std_floor_db 0.7: the API gives whole dB, ~6 readings a window; a 0.35 dB floor let a rise of
# 0.5 dB (one reading a step off) cross the threshold in an empty home (LYS House, 2026-12-20)
# alone_factor 2: one camera's signal turned restless for a whole evening in an empty room (LYS House,
# 2026-12-22: 13 false visits in 12 h, none with 2); a person walking in a room moves it far more
API_PRESET = {"window_s": 180.0, "min_samples": 3, "motion_threshold": 1.5, "std_floor_db": 0.7,
              "mean_floor_db": 1.0, "mean_weight": 1.0, "min_anchors": 1, "alone_factor": 2.0}


SENSOR_KEYS = ("kind", "motion_entity", "moving_entity", "score_entity", "score_threshold",
               "motion_topic", "moving_topic", "score_topic",
               "wifi_motion_entity", "wifi_rate_entity", "wifi_status_entity", "target_entities", "confirm")


def _mac_tag(mac: str) -> str:
    return mac.replace(":", "")[-6:]


def unique_names(rows: list[tuple[str, str, str]], taken: set[str] = frozenset()) -> list[str]:
    """Names for (name, room, mac) rows, told apart where several share one (Home Assistant
    often has two identical cameras both called "C220"): "C220 (Storage Room)", then the MAC's
    end if they share the room too. Names in `taken` (lower case) count as already used."""
    low = lambda n: n.strip().lower()   # noqa: E731
    count: dict[str, int] = {}
    for n, _, _ in rows:
        count[low(n)] = count.get(low(n), 0) + 1
    out, used = [], set(taken)
    for n, room, mac in rows:
        name = n
        if count[low(n)] > 1 or low(n) in taken:
            name = f"{n} ({room})" if room else n
            if low(name) in used:
                name = f"{n} ({room + ' ' if room else ''}{_mac_tag(mac)})"
        used.add(low(name))
        out.append(name)
    return out


def link_anchor(node: dict, anchors: list[Anchor]) -> Anchor | None:
    """Which WiFi anchor a stand-alone sensor entry belongs to.

    An explicit `mac:` wins. Otherwise ESPHome / Athom ids usually end with the
    last 6 hex digits of the device's MAC (binary_sensor.athom_presence_sensor_abcdef_occupancy):
    link when exactly one anchor matches."""
    by_mac = {a.mac: a for a in anchors}
    if node.get("mac"):
        return by_mac.get(_norm_mac(str(node["mac"])))
    ids = " ".join(str(node.get(k, "")) for k in SENSOR_KEYS if k.endswith(("_entity", "_topic"))).lower()
    hits = [a for a in anchors if _mac_tag(a.mac) and _mac_tag(a.mac) in ids.replace(":", "")]
    return hits[0] if len(hits) == 1 else None


def build_sensors(anchors: list[Anchor], legacy: list[dict]) -> list:
    """One CsiNode per sensor. A sensor that is part of a WiFi anchor takes that
    anchor's name and room, so each device is defined in one place."""
    from .csi import CsiNode
    nodes, used = [], set()
    for a in anchors:
        if a.sensor:
            nodes.append(CsiNode(name=a.name, zone=a.zone, mac=a.mac,
                                 **{k: a.sensor[k] for k in SENSOR_KEYS if k in a.sensor}))
            used.add(a.mac)
    for n in legacy:
        if not isinstance(n, dict):
            continue
        a = link_anchor(n, anchors)
        fields = {k: n[k] for k in SENSOR_KEYS if k in n}
        if a and a.mac not in used:
            if n.get("zone") and n["zone"] != a.zone:
                log.warning("Sensor %r is part of %r: using its room %r (not %r)", n.get("name"), a.name, a.zone, n["zone"])
            a.sensor = fields
            nodes.append(CsiNode(name=a.name, zone=a.zone, mac=a.mac, **fields))
            used.add(a.mac)
        elif a:
            log.warning("Sensor %r ignored: %r already has a sensor", n.get("name"), a.name)
        elif n.get("name") and n.get("zone"):
            nodes.append(CsiNode(name=str(n["name"]), zone=str(n["zone"]), **fields))
    return nodes


def load_config(path: str | None) -> Config:
    raw: dict[str, Any] = {}
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            raw = yaml.safe_load(f) or {}

    cfg = Config()
    for k in ("web_port", "state_dir", "ping_interval_s", "layout"):
        if k in raw:
            setattr(cfg, k, raw[k])
    _fill(cfg.unifi, raw.get("unifi"))
    _fill(cfg.ssh, raw.get("ssh"))
    det_raw = raw.get("detector") or {}
    in_table = {o.path[1] for o in OPTIONS if o.path[0] == "detector"}
    _fill(cfg.detector, {k: v for k, v in det_raw.items() if k not in in_table})
    applied = load_options(cfg, raw)          # the settings the dashboard edits, checked (options.py)
    # The UniFi API reports a smoothed, integer RSSI that rarely moves more than
    # 1-2 dB: scale the detector for that unless the config says otherwise.
    if cfg.source == "api":
        for k, v in API_PRESET.items():
            if k not in det_raw and k not in applied:
                setattr(cfg.detector, k, v)
    _fill(cfg.mqtt, raw.get("mqtt"))
    _fill(cfg.homeassistant, raw.get("homeassistant"))
    cfg.anchors = [Anchor(mac=_norm_mac(a["mac"]), name=a.get("name", a["mac"]),
                          zone=a.get("zone", "home"), ip=str(a.get("ip", "")),
                          sensor=dict(a["sensor"]) if isinstance(a.get("sensor"), dict) else None)
                   for a in raw.get("anchors", []) or []]
    cfg.csi_nodes = build_sensors(cfg.anchors, raw.get("csi_nodes", []) or [])
    cfg.phones = [Anchor(mac=_norm_mac(a["mac"]), name=a.get("name", a["mac"]),
                         zone="phones") for a in raw.get("phones", [])]

    # Secrets from environment win over the file.
    env = os.environ
    cfg.unifi.host = env.get("UNIFI_HOST") or cfg.unifi.host
    cfg.unifi.username = env.get("UNIFI_USERNAME", cfg.unifi.username)
    cfg.unifi.password = env.get("UNIFI_PASSWORD", cfg.unifi.password)
    cfg.ssh.password = env.get("UDR_SSH_PASSWORD", cfg.ssh.password)
    cfg.mqtt.username = env.get("MQTT_USERNAME", cfg.mqtt.username)
    cfg.mqtt.password = env.get("MQTT_PASSWORD", cfg.mqtt.password)
    cfg.homeassistant.token = env.get("HA_TOKEN", cfg.homeassistant.token)
    # As a Home Assistant add-on: reach HA through the Supervisor unless an address is set
    if not cfg.homeassistant.url and env.get("SUPERVISOR_TOKEN"):
        cfg.homeassistant.url = "http://supervisor/core"
        cfg.homeassistant.token = cfg.homeassistant.token or env["SUPERVISOR_TOKEN"]
    cfg.source = env.get("UDR_SOURCE", cfg.source)
    return cfg
