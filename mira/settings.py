"""Settings edited from the dashboard, written back to config.yaml.

config.yaml stays the one place where devices, rooms and sensors are defined.
The UI reads it, validates the changes and rewrites the file in a fixed,
commented layout (the previous file is kept as config.yaml.bak). Connection
hosts are shown but not editable here: they receive your passwords and
tokens, so they are changed in the file only. Secrets never go in the file.
"""
from __future__ import annotations

import json
import os
from typing import Any

import yaml

from . import __version__
from .config import SENSOR_KEYS, _norm_mac, load_config, unique_names
from .options import OPTIONS, PATTERNS, get_cfg, get_raw, matches, set_raw

SECRETS = ("UNIFI_PASSWORD", "UDR_SSH_PASSWORD", "MQTT_PASSWORD", "HA_TOKEN")
MAX_DEVICES = 200


def _read_raw(path: str) -> dict:
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}
    if not isinstance(raw, dict):
        raise ValueError("config.yaml is not a mapping")
    return raw


def writable(path: str) -> tuple[bool, str]:
    d = os.path.dirname(os.path.abspath(path))
    if os.path.exists(path) and not os.access(path, os.W_OK):
        return False, "config.yaml is read-only (remove :ro from the /config volume in docker-compose)"
    if not os.access(d, os.W_OK):
        return False, f"{d} is read-only (remove :ro from the /config volume in docker-compose)"
    return True, ""


def limits() -> dict:
    """Numbers the Settings hints quote, from the code that uses them (never copied into the page)."""
    from .csi import MIN_WIFI_RATE
    from .detector import CHATTER_EDGES, CHATTER_ON_S, CHATTER_WINDOW_S, CONFIRM_S
    return {"confirm_min": round(CONFIRM_S / 60), "min_wifi_rate": int(MIN_WIFI_RATE),
            "chatter_on_min": round(CHATTER_ON_S / 60), "chatter_window_min": round(CHATTER_WINDOW_S / 60),
            "chatter_edges": CHATTER_EDGES}


def read_settings(path: str, zones_hint: list[str] | None = None, ha_devices: dict | None = None) -> dict:
    """The settings as the UI edits them. `ha_devices` is what Home Assistant said about the
    devices (mac -> {name, area, floor}); with rooms_from_ha on, names and rooms follow it."""
    raw = _read_raw(path)
    cfg = load_config(path)            # applies the sensor linking, so the UI shows one entry per device
    ha_devices = ha_devices or {}
    if cfg.rooms_from_ha:              # the same rule as the running engine (roomsync), without asking HA again
        from .roomsync import apply
        apply(cfg, ha_devices)
    devices = [{"mac": a.mac, "name": a.name, "zone": a.zone, "ip": a.ip,
                "ha": ha_devices.get(a.mac) or None, "from_ha": a.from_ha,
                "sensor": {k: a.sensor[k] for k in SENSOR_KEYS if k in a.sensor} if a.sensor else None}
               for a in cfg.anchors]
    sensors = [{"name": n.name, "zone": n.zone,
                "sensor": {k: getattr(n, k) for k in SENSOR_KEYS if getattr(n, k) not in ("", None)}}
               for n in cfg.csi_nodes if not n.mac]
    ok, why = writable(path)
    zones = sorted({d["zone"] for d in devices} | {s["zone"] for s in sensors} | set(zones_hint or []))
    return {
        "writable": ok, "reason": why, "path": path,
        # the settings in options.OPTIONS: how to draw each one, and its value (an optional
        # one left out of the file is None: the screen shows "automatic (<value in use>)")
        "options": [o.screen() for o in OPTIONS],
        "values": {o.key: get_raw(raw, o) if o.optional else get_cfg(cfg, o) for o in OPTIONS},
        "in_use": {o.key: get_cfg(cfg, o) for o in OPTIONS if o.optional},
        "patterns": PATTERNS,
        "limits": limits(),
        "connections": {"unifi_host": cfg.unifi.host, "unifi_site": cfg.unifi.site,
                        "unifi_username": cfg.unifi.username, "ha_url": cfg.homeassistant.url,
                        "mqtt_enabled": cfg.mqtt.enabled, "mqtt_host": cfg.mqtt.host, "mqtt_port": cfg.mqtt.port},
        "secrets": {k: bool(os.environ.get(k)) for k in SECRETS},
        "version": __version__,
        "addon": bool(os.environ.get("SUPERVISOR_TOKEN")),          # running as a Home Assistant add-on
        "mqtt_from_addon": os.environ.get("MIRA_MQTT_FROM_ADDON") == "1",   # login given by the Mosquitto add-on
        "devices": devices, "sensors": sensors,
        "phones": [{"mac": p.mac, "name": p.name} for p in cfg.phones],
        "zones": zones,
    }


# ------------------------------------------------------------------ validation
def _text(v, what: str, maxlen: int = 60, required: bool = True) -> str:
    s = str(v if v is not None else "").strip()
    if required and not s:
        raise ValueError(f"{what} is empty")
    if len(s) > maxlen or any(ord(c) < 32 for c in s):
        raise ValueError(f"{what} is too long or has control characters")
    return s


def _num(v, what: str, lo: float, hi: float) -> float:
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise ValueError(f"{what} must be a number") from None
    if not lo <= x <= hi:
        raise ValueError(f"{what} must be between {lo:g} and {hi:g}")
    return int(x) if x == int(x) else x


def _sensor(s: Any, who: str) -> dict | None:
    if not s:
        return None
    if not isinstance(s, dict):
        raise ValueError(f"{who}: bad sensor")
    out: dict = {"kind": s.get("kind") or "radar"}
    if out["kind"] not in ("radar", "csi"):
        raise ValueError(f"{who}: sensor type must be radar or csi")
    for k in ("motion_entity", "moving_entity", "score_entity", "wifi_motion_entity", "wifi_rate_entity", "wifi_status_entity"):
        v = str(s.get(k) or "").strip()
        if v:
            if not matches("entity", v):
                raise ValueError(f"{who}: {v!r} is not a Home Assistant entity id (like binary_sensor.office_presence)")
            out[k] = v
    for k in ("motion_topic", "moving_topic", "score_topic"):
        v = _text(s.get(k), f"{who} topic", 200, required=False)
        if v:
            if "+" in v or "#" in v:
                raise ValueError(f"{who}: MQTT topics can't use wildcards")
            out[k] = v
    ids = str(s.get("target_entities") or "").replace(",", " ").split()
    if ids:
        bad = next((v for v in ids if not matches("entity", v)), None)
        if bad:
            raise ValueError(f"{who}: {bad!r} is not a Home Assistant entity id (like sensor.radar_target_1_x)")
        if len(ids) % 2 or len(ids) > 6:
            raise ValueError(f"{who}: radar targets are X and Y entity pairs, up to 3 targets")
        out["target_entities"] = " ".join(ids)
    if s.get("score_threshold") not in (None, ""):
        out["score_threshold"] = _num(s["score_threshold"], f"{who}: score threshold", 0.001, 1e6)
    if len(out) == 1:
        raise ValueError(f"{who}: the sensor needs at least one entity or topic")
    if s.get("confirm"):
        out["confirm"] = True
    return out


def validate(data: dict) -> dict:
    if not isinstance(data, dict):
        raise ValueError("bad settings")
    devs, macs = [], set()
    for d in (data.get("devices") or [])[:MAX_DEVICES]:
        mac = _norm_mac(str(d.get("mac") or ""))
        if not matches("mac", mac):
            raise ValueError(f"{mac or 'empty'} is not a MAC address (aa:bb:cc:dd:ee:ff)")
        name = _text(d.get("name") or mac, "Device name")
        if mac in macs:
            raise ValueError(f"{mac} is listed twice")
        macs.add(mac)
        ip = _text(d.get("ip"), "IP", 45, required=False)
        devs.append({"mac": mac, "name": name, "zone": _text(d.get("zone"), f"Room of {name}"),
                     "ip": ip, "sensor": _sensor(d.get("sensor"), name)})
    # devices sharing a name (often two identical ones in Home Assistant) are told apart by room
    for dv, name in zip(devs, unique_names([(dv["name"], dv["zone"], dv["mac"]) for dv in devs])):
        dv["name"] = name
    names = {dv["name"].lower() for dv in devs}
    if not devs:
        raise ValueError("Keep at least one WiFi device: Mira needs one to sense motion")
    sensors = []
    for s in (data.get("sensors") or [])[:MAX_DEVICES]:
        name = _text(s.get("name"), "Sensor name")
        if name.lower() in names:
            raise ValueError(f"{name!r} is already the name of another device or sensor: rename this sensor")
        names.add(name.lower())
        sn = _sensor(s.get("sensor"), name)
        if not sn:
            raise ValueError(f"{name}: a sensor-only entry needs its sensor settings")
        sensors.append({"name": name, "zone": _text(s.get("zone"), f"Room of {name}"), **sn})
    phones = []
    for p in (data.get("phones") or [])[:50]:
        mac = _norm_mac(str(p.get("mac") or ""))
        if not matches("mac", mac):
            raise ValueError(f"Phone {mac or 'empty'} is not a MAC address")
        if mac in macs:
            raise ValueError(f"{mac} is both a device and a phone")
        macs.add(mac)
        phones.append({"mac": mac, "name": _text(p.get("name") or mac, "Phone name")})
    values = data.get("values")
    if not isinstance(values, dict):
        raise ValueError("bad settings: no values")
    # every setting is sent each time; a missing one keeps what the file has
    checked = {o.key: o.check(values[o.key]) for o in OPTIONS if o.key in values}
    return {"devices": devs, "sensors": sensors, "phones": phones, "values": checked}


def apply(path: str, data: dict) -> dict:
    """Validate, merge into the current file and write it. Returns the new raw config."""
    ok, why = writable(path)
    if not ok:
        raise PermissionError(why)
    v = validate(data)
    raw = _read_raw(path)
    old = {_norm_mac(str(a.get("mac", ""))): a for a in raw.get("anchors") or [] if isinstance(a, dict)}
    anchors = []
    for d in v["devices"]:
        a = {k: x for k, x in old.get(d["mac"], {}).items() if k not in ("mac", "name", "zone", "ip", "sensor")}
        a = {"mac": d["mac"], "name": d["name"], "zone": d["zone"], **({"ip": d["ip"]} if d["ip"] else {}), **a}
        if d["sensor"]:
            a["sensor"] = d["sensor"]
        anchors.append(a)
    order: dict[str, int] = {}                       # grouped by room, in the order the rooms first appear
    for a in anchors:
        order.setdefault(a["zone"], len(order))
    raw["anchors"] = sorted(anchors, key=lambda a: order[a["zone"]])
    # stand-alone sensors that belonged to a device are now under that device
    raw["csi_nodes"] = v["sensors"]
    if not raw["csi_nodes"]:
        raw.pop("csi_nodes")
    raw["phones"] = v["phones"]
    raw["detector"] = dict(raw.get("detector") or {})
    for o in OPTIONS:
        if o.key in v["values"]:
            set_raw(raw, o, v["values"][o.key])
    write_config(path, raw)
    return raw


# ------------------------------------------------------------------ writing
def _q(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v)
    if v is None:
        return "null"
    return json.dumps(str(v), ensure_ascii=False)   # a JSON string is a valid YAML double-quoted string


def _flow(d: dict) -> str:
    return "{" + ", ".join(f"{k}: {_flow(x) if isinstance(x, dict) else _q(x)}" for k, x in d.items()) + "}"


def _block(key: str, value, comment: str = "") -> str:
    head = f"# {comment}\n" if comment else ""
    body = yaml.safe_dump({key: value}, sort_keys=False, default_flow_style=False, allow_unicode=True, width=4096)
    return head + body + "\n"


HEADER = """# MIRA configuration. Edited from the dashboard (Settings) or by hand: both are fine.
# Each device is listed once, with its room. A device that is also a radar / CSI sensor
# carries a `sensor:` block. Passwords and tokens never go here: they come from ~/docker/.env
# (UNIFI_PASSWORD, UDR_SSH_PASSWORD, MQTT_USERNAME / MQTT_PASSWORD, HA_TOKEN).

"""
ORDER = ("source", "poll_interval_s", "unifi", "ssh", "anchors", "csi_nodes", "ping_anchors", "ping_interval_s",
         "phones", "detector", "mqtt", "homeassistant", "web_port", "state_dir", "history_days", "layout")
COMMENTS = {"unifi": "UniFi gateway login (password from UNIFI_PASSWORD)",
            "ssh": "SSH source (password from UDR_SSH_PASSWORD)",
            "detector": "Detector tuning: only what differs from the defaults",
            "mqtt": "Home Assistant via MQTT (login from MQTT_USERNAME / MQTT_PASSWORD)",
            "homeassistant": "Home Assistant REST, for device sensors (token from HA_TOKEN)",
            "layout": "Floor plan (usually edited in the dashboard and kept in /data instead)"}


def render(raw: dict) -> str:
    out = [HEADER]
    keys = [k for k in ORDER if k in raw] + [k for k in raw if k not in ORDER]
    for k in keys:
        v = raw[k]
        if k == "anchors":
            out.append("# WiFi devices that never move, grouped by room. Mira watches the signal between\n"
                       "# each one and the router / access point it uses.\nanchors:\n")
            last = object()
            for a in v or []:
                if a.get("zone") != last:
                    last = a.get("zone")
                    out.append(f"  # {last}\n")
                if isinstance(a.get("sensor"), dict):
                    out.append(f"  - mac: {_q(a['mac'])}\n")
                    for kk, vv in a.items():
                        if kk == "mac":
                            continue
                        if kk == "sensor":
                            out.append("    sensor:\n" + "".join(f"      {sk}: {_q(sv)}\n" for sk, sv in vv.items()))
                        else:
                            out.append(f"    {kk}: {_q(vv)}\n")
                else:
                    out.append(f"  - {_flow(a)}\n")
            out.append("\n")
        elif k == "csi_nodes":
            if v:
                out.append("# Sensors that are not one of the WiFi devices above\ncsi_nodes:\n")
                for n in v:
                    out.append("  - " + "\n    ".join(f"{kk}: {_q(vv)}" for kk, vv in n.items()) + "\n")
                out.append("\n")
        elif k == "phones":
            out.append("# Phones for home / away (turn off the private WiFi address on the phone)\nphones:"
                       + ("\n" if v else " []\n"))
            for p in v or []:
                out.append(f"  - {_flow(p)}\n")
            out.append("\n")
        elif isinstance(v, (dict, list)):
            if k == "detector" and not v:
                continue
            out.append(_block(k, v, COMMENTS.get(k, "")))
        else:
            out.append(f"{k}: {_q(v)}\n")
            nxt = keys[keys.index(k) + 1] if keys.index(k) + 1 < len(keys) else None
            if nxt is None or isinstance(raw.get(nxt), (dict, list)) or nxt in ("anchors", "phones"):
                out.append("\n")
    return "".join(out).rstrip() + "\n"


def write_config(path: str, raw: dict):
    text = render(raw)
    if yaml.safe_load(text) != {k: v for k, v in raw.items() if not (k == "detector" and not v)}:
        raise ValueError("internal error: the new config would not read back the same")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = f.read()
        if old != text:
            with open(path + ".bak", "w", encoding="utf-8") as f:
                f.write(old)
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except OSError:
        # a single bind-mounted file can't be replaced: write it in place
        if os.path.exists(tmp):
            os.remove(tmp)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

