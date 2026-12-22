"""Rooms and names follow Home Assistant.

Home Assistant is the reference for where devices are. With `rooms_from_ha` on,
every device MIRA knows by its MAC takes the name and area of its HA device, and
a sensor on that device follows it. Devices HA doesn't know, or that have no
area, keep the room written in config.yaml.

`sync()` is the one entry point: it applies Home Assistant to the config, then
makes the floor plan and the history follow (a room whose devices all moved to
one HA area is renamed there too), and drops plan pins of sensors that now sit
on their Wi-Fi device. `changed()` tells whether HA moved or renamed anything
since, which means: reload.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field

log = logging.getLogger(__name__)


@dataclass
class Synced:
    following: bool = False                          # rooms_from_ha on and HA answered
    devices: dict[str, dict] = field(default_factory=dict)   # mac -> HA's {name, area, floor} for MIRA's devices
    renames: dict[str, str] = field(default_factory=dict)    # old room -> new room
    error: str = ""


def _signature(devices: dict[str, dict]) -> tuple:
    return tuple(sorted((m, d.get("area", ""), d.get("name", "")) for m, d in devices.items()))


def same_room(a: str, b: str) -> bool:
    """Whether two room names mean the same room (HA area vs MIRA room, typed names)."""
    return a.strip().casefold() == b.strip().casefold()


def _subset(cfg, ha_devices: dict[str, dict]) -> dict[str, dict]:
    """mac -> {name, area, floor} for each device HA knows: by its MAC, else by its name
    (a device HA has no MAC for, see homeassistant.merge_devices)."""
    from .homeassistant import name_key
    out = {}
    for a in cfg.anchors:
        h = ha_devices.get(a.mac) or ha_devices.get(name_key(a.name))
        if h:
            out[a.mac] = {k: h.get(k, "") for k in ("name", "area", "floor")}
    return out


def apply(cfg, devices: dict[str, dict]) -> dict[str, str]:
    """Give each device its HA name and area (in place; sensors on a device follow it).
    Returns {old room: new room} for rooms whose devices all moved to the same area."""
    moves: dict[str, set] = {}
    for a in cfg.anchors:
        h = devices.get(a.mac) or {}
        old = a.zone
        if h.get("area"):
            a.zone = h["area"]
        if h.get("name"):
            a.name = h["name"]
        a.from_ha = bool(h.get("area") or h.get("name"))
        moves.setdefault(old, set()).add(a.zone)
    from .config import unique_names                 # two identical devices in HA: "C220 (Storage Room)"
    taken = {n.name.lower() for n in cfg.csi_nodes if n.mac not in {a.mac for a in cfg.anchors}}
    for a, name in zip(cfg.anchors, unique_names([(a.name, a.zone, a.mac) for a in cfg.anchors], taken)):
        a.name = name
    by_mac = {a.mac: a for a in cfg.anchors}
    for n in cfg.csi_nodes:
        if n.mac in by_mac:
            n.zone, n.name = by_mac[n.mac].zone, by_mac[n.mac].name
    return {old: next(iter(to)) for old, to in moves.items() if len(to) == 1 and next(iter(to)) != old}


def sync(cfg, ha, layouts=None, history=None) -> Synced:
    """Apply Home Assistant to `cfg`, then make the floor plan and history follow."""
    if not cfg.rooms_from_ha:
        return Synced()
    try:
        devices = _subset(cfg, ha.devices(max_age=0))
    except Exception as e:  # noqa: BLE001 - HA down or not configured: keep config.yaml's rooms
        log.warning("Could not read rooms from Home Assistant (%s): using config.yaml", e)
        return Synced(error=str(e))
    out = Synced(following=True, devices=devices, renames=apply(cfg, devices))
    moved = [f"{a.name} → {a.zone}" for a in cfg.anchors if a.from_ha]
    log.info("Rooms from Home Assistant: %s", ", ".join(moved) or "none")
    if layouts is not None:
        standalone = {n.name for n in cfg.csi_nodes if not n.mac}
        done = layouts.follow_rooms(out.renames, keep_pins=standalone)
        if done:
            log.info("Floor plan updated to match Home Assistant: %s", ", ".join(done))
    if history is not None:
        for old, new in out.renames.items():
            history.rename_zone(old, new)
    return out


def changed(cfg, ha, synced: Synced) -> bool:
    """True if Home Assistant now gives a different name or area for any of MIRA's devices."""
    if not synced.following:
        return False
    try:
        now = _subset(cfg, ha.devices(max_age=0))
    except Exception as e:  # noqa: BLE001
        log.debug("Home Assistant room check failed: %s", e)
        return False
    return _signature(now) != _signature(synced.devices)
