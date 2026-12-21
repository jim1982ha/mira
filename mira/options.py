"""Every setting the dashboard edits, listed once.

Each entry says where the setting lives in config.yaml, its type, its default, its
allowed range and how the Settings screen shows it. Loading config.yaml (config.py),
checking what the screen sends and writing it back (settings.py), and drawing the
screen (static/settings.js, from /api/config) all work from this table.

Adding a setting: add one Option here and give Config (or its section) the attribute
named by `path`, with `default=opt(...)` so the default is not written twice.
Device lists (anchors, sensors, phones) and connections are not here: they have
their own editors.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass

log = logging.getLogger("mira")


@dataclass(frozen=True)
class Option:
    key: str                         # name used by the screen and the API
    path: tuple[str, ...]            # where it lives in config.yaml (and in Config)
    kind: str                        # number | bool | choice | entity (an entity id, may be empty) | rooms (a list of rooms)
    default: object                  # used when config.yaml leaves it out
    label: str                       # what the screen shows
    hint: str = ""                   # small text under the label
    lo: float | None = None          # number: allowed range, in file units
    hi: float | None = None
    step: float = 1
    unit: str = ""                   # number: unit shown on the screen
    scale: float = 1                 # number: file value = screen value * scale (seconds shown as minutes)
    optional: bool = False           # number: may be left empty (the detector picks a value)
    choices: tuple[tuple[str, str], ...] = ()   # choice: (value, screen label)
    section: str = "detection"       # which page of Settings shows it
    group: str = ""                  # heading it is listed under on that page

    def check(self, v):
        """The value as it goes in the file, or ValueError with a sentence for the screen.
        None means: leave it out (only for optional numbers)."""
        if self.kind == "bool":
            if not isinstance(v, bool):
                raise ValueError(f"{self.label}: must be on or off")
            return v
        if self.kind == "choice":
            if v not in [c for c, _ in self.choices]:
                raise ValueError(f"{self.label} must be one of: {', '.join(c for c, _ in self.choices)}")
            return v
        if self.kind == "entity":
            v = str(v or "").strip()
            if not v:
                return ""
            if not matches("entity", v):
                raise ValueError(f"{self.label}: {v!r} is not a Home Assistant entity id")
            return v
        if self.kind == "rooms":
            if v in (None, ""):
                return []
            if not isinstance(v, (list, tuple)) or not all(isinstance(x, str) and 0 < len(x.strip()) <= 60 for x in v) or len(v) > 100:
                raise ValueError(f"{self.label}: must be a list of room names")
            return sorted({x.strip() for x in v})
        if v in (None, ""):
            if self.optional:
                return None
            raise ValueError(f"{self.label} is empty")
        try:
            x = float(v)
        except (TypeError, ValueError):
            raise ValueError(f"{self.label} must be a number") from None
        if x != x or not self.lo <= x <= self.hi:                       # x != x: NaN
            u = f" {self.unit}" if self.unit else ""
            raise ValueError(f"{self.label} must be between {self.lo / self.scale:g} and {self.hi / self.scale:g}{u}")
        return int(x) if x == int(x) else x

    def screen(self) -> dict:
        """How the Settings screen draws it (ranges converted to screen units)."""
        d = {"key": self.key, "kind": self.kind, "label": self.label, "hint": self.hint, "section": self.section,
             "group": self.group}
        if self.kind == "number":
            d.update(min=self.lo / self.scale, max=self.hi / self.scale, step=self.step, unit=self.unit,
                     scale=self.scale, optional=self.optional)
        if self.kind == "choice":
            d["choices"] = [list(c) for c in self.choices]
        return d


OPTIONS: tuple[Option, ...] = (
    Option("hold_s", ("detector", "hold_s"), "number", 300.0, "Room stays occupied",
           "after the last movement, so someone sitting still isn't lost at once",
           lo=0, hi=7200, step=0.5, unit="min", scale=60, group="Presence"),
    Option("motion_threshold", ("detector", "motion_threshold"), "number", None, "Motion threshold",
           "lower = more sensitive; empty = automatic", lo=0.3, hi=20, step=0.1, optional=True, group="Presence"),
    Option("weak_dbm", ("detector", "weak_dbm"), "number", -67.0, "Weak devices",
           "a device whose calibrated signal is this weak or weaker only supports a room another source flagged: "
           "weak signals drift on their own (rain, humidity)", lo=-100, hi=-30, step=1, unit="dBm", group="Presence"),
    Option("rain_entity", ("detector", "rain_entity"), "entity", "", "Rain sensor",
           "on (or raining, or a rain rate above 0) while it rains: the Wi-Fi devices of outdoor rooms then need "
           "twice the change to count", group="Rain"),
    Option("outdoor_rooms", ("detector", "outdoor_rooms"), "rooms", (), "Outdoor rooms",
           "the rooms the rain sensor applies to", group="Rain"),
    Option("source", ("source",), "choice", "api", "Signal source", "where MIRA reads each device's Wi-Fi signal",
           choices=(("api", "UniFi API (no SSH)"), ("ssh", "SSH (faster, needs SSH on)"), ("simulator", "Simulator (demo)")),
           group="Readings"),
    Option("poll_interval_s", ("poll_interval_s",), "number", 2.0, "Read signals every", "how often MIRA asks the source",
           lo=0.5, hi=60, step=0.5, unit="s", group="Readings"),
    Option("ping_anchors", ("ping_anchors",), "bool", True, "Ping the devices",
           "so quiet ones report their signal more often", group="Readings"),
    Option("rooms_from_ha", ("rooms_from_ha",), "bool", True, "Rooms and names from Home Assistant",
           "devices it knows follow their HA area: edit rooms there", group="Rooms and history"),
    Option("history_days", ("history_days",), "number", 30.0, "Keep history for", "for the timeline and replay",
           lo=1, hi=365, unit="days", group="Rooms and history"),
)
BY_KEY = {o.key: o for o in OPTIONS}


def opt(key: str):
    """The default of a setting, for the Config dataclasses."""
    return BY_KEY[key].default


# ------------------------------------------------------------ config.yaml access
def get_raw(raw: dict, o: Option):
    node = raw
    for p in o.path:
        if not isinstance(node, dict) or p not in node:
            return None
        node = node[p]
    return node


def set_raw(raw: dict, o: Option, value) -> None:
    """Write a checked value into the raw config; None removes it."""
    node = raw
    for p in o.path[:-1]:
        node = node.setdefault(p, {})
    if value is None or (o.kind in ("entity", "rooms") and not value):     # empty: left out of the file
        node.pop(o.path[-1], None)
    else:
        node[o.path[-1]] = value


def get_cfg(cfg, o: Option):
    node = cfg
    for p in o.path:
        node = getattr(node, p)
    return node


def load_into(cfg, raw: dict) -> set[str]:
    """Apply the settings config.yaml gives to a Config. A value the screen would refuse
    (wrong type, out of range) is ignored with a warning, so a hand-edited file can't
    start MIRA in a state the dashboard can't show. Returns the keys that were applied."""
    applied = set()
    for o in OPTIONS:
        v = get_raw(raw, o)
        if v is None:
            continue
        try:
            v = o.check(v)
        except ValueError as e:
            log.warning("config.yaml: %s: keeping %r", e, get_cfg(cfg, o))
            continue
        node = cfg
        for p in o.path[:-1]:
            node = getattr(node, p)
        setattr(node, o.path[-1], v)
        applied.add(o.key)
    return applied


# ------------------------------------------------------------ input patterns
# One definition for the screen (HTML pattern) and the server: Python and JavaScript
# read these the same way.
PATTERNS = {
    "mac": r"^\s*[0-9A-Fa-f]{2}([:\-][0-9A-Fa-f]{2}){5}\s*$",
    "entity": r"^\s*[a-z_]+\.[a-z0-9_]+\s*$",
}


def matches(kind: str, v: str) -> bool:
    return re.match(PATTERNS[kind], v or "") is not None
