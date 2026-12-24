"""RSSI-based device-free motion / presence detection.

Idea: pick static WiFi devices ("anchors": TV, smart plug, printer...). When
nobody is around, their signal at the UDR is very stable. A person moving
through the space between the UDR and an anchor causes multipath swings
(variance goes up); a person standing in the path attenuates it (mean shifts).
We score both against a baseline learned from an empty room.
"""
from __future__ import annotations

import dataclasses
import json
import os
import statistics
import time
from collections import deque
from dataclasses import dataclass, field
from typing import NamedTuple

from . import roomstate
from .config import Anchor, DetectorConfig
from .sources import Reading


class Window(NamedTuple):
    """One anchor's signal over its rolling window, sampled every 10 s for the auto baseline
    (also the row format of baseline.json: [t, std, mean])."""
    t: float
    std: float
    mean: float


@dataclass
class AnchorState:
    anchor: Anchor
    samples: deque = field(default_factory=deque)       # (t, rssi)
    last_counter: int | None = None
    last_seen: float = 0.0
    history: deque = field(default_factory=deque)       # Window rows, for the auto baseline
    last_hist_t: float = 0.0
    score: float = 0.0
    std: float | None = None
    mean: float | None = None
    base_std: float | None = None
    base_mean: float | None = None
    ap: str = ""                                         # radio the anchor is connected to
    histories: dict = field(default_factory=dict)        # ap -> history (baseline is per radio)
    roams: int = 0
    roamed_at: float = 0.0                              # when it last switched radio
    fresh: deque = field(default_factory=deque)         # times of fresh readings, for the rate
    std_noise: float | None = None                      # how far std normally rises above its baseline
    mean_noise: float | None = None                     # how far the mean normally wanders
    flat: bool = False                                  # the signal never changes: this anchor sees nothing
    weak: bool = False                                  # calibrated at weak_dbm or weaker: supports a room, never starts one
    level: dict = field(default_factory=dict)           # ap -> dB the normal level moved by since its baseline
    settle: tuple | None = None                         # (since, mean) of the level being held, to adopt it


RATE_WINDOW_S = 600.0
RECENT_S = 1800.0         # a lone device's level is also compared with its own last half hour
LEVEL_SETTLE_S = 300.0    # a new level held this long with no swings becomes the normal one


def _steady(vals: list[float]) -> list[float]:
    """The window without its single most extreme reading (from 3 readings): one stray reading
    is not someone moving, and someone moving puts several off. A slow device has only 3 or 4
    readings in its window, where one stray reading alone is a large spread (LYS House, the
    Onsen pump: -55, -55, -62)."""
    if len(vals) < 3:
        return vals
    med = statistics.median(vals)
    i = max(range(len(vals)), key=lambda k: abs(vals[k] - med))
    return vals[:i] + vals[i + 1:]
SEEN_S = 60.0             # Wi-Fi movement this long after a sensor last saw someone: they have moved on from it
CONFIRM_S = 120.0         # "needs a second sign": how close in time the confirming sign must be
RAIN_FACTOR = 2.0         # while it rains, an outdoor room's Wi-Fi devices need this much more change
CONFIRM_HOLD_S = 20.0     # ... or how long the sensor stays on by itself (someone standing in view),
                          #     beyond its own shortest "on" (many motion sensors hold on 30 s for any blip)
CROWD_N, CROWD_S = 3, 30.0   # ... or this many different sensors of the room within this time: someone walking by,
                          #     believed even when each has fired a lot (plants move in front of one camera, not three)
CHATTER_WINDOW_S = 1800.0  # ... a sensor that, over this window, keeps firing with nothing else agreeing
CHATTER_ON_S = 600.0       #     (on this long in all, or
CHATTER_EDGES = 8          #      turned on this often) confirms nothing by itself
CHATTER_MEMORY_S = 6 * 3600.0   # ... nor this long after, unless another sign agreed since; only where the
                                #     room has another sensor that could agree
SEED_S = 24 * 3600.0       # after a restart, how far back the sensors' recorded history is read
CALIB_MAX_S = 12 * 3600.0  # the longest calibration
CALIB_KEEP_S = 300.0       # ended early, a calibration is worth keeping from this long
LINK_HOLD_MAX_S = 600.0   # Wi-Fi sensing alone keeps a room occupied at most this long after another source last agreed


def _noise(stds: list[float], means: list[float], b_std: float, b_mean: float) -> tuple[float, float]:
    """The anchor's normal spread: the upper quartile of its std above the baseline, and of
    its mean's distance from the baseline mean. The upper quartile ignores the odd busy
    moment but still covers the noise a noisy anchor shows all day."""
    return (_percentile(stds, 0.75) - b_std,
            _percentile([abs(m - b_mean) for m in means], 0.75))


def _calib_noise(stds: list[float], means: list[float], b_std: float, b_mean: float) -> tuple[float, float]:
    """The noise of a calibration: how far the empty home's own std and mean went, nearly at their
    peak (the 98th percentile skips one stray reading). The empty home was known empty, so its
    swings are noise: with them as the scale, the empty home's own windows stay under the
    threshold. (The upper quartile, right for the auto baseline that may hold people, left a
    quarter of the empty home's swings above the noise: false positives after a calibration.)"""
    return (_percentile(stds, 0.98) - b_std,
            _percentile([abs(m - b_mean) for m in means], 0.98))


def _percentile(values: list[float], q: float) -> float:
    s = sorted(values)
    if not s:
        raise ValueError("empty")
    k = (len(s) - 1) * q
    lo, hi = int(k), min(int(k) + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


class SecondSign:
    """Sensors set to "needs a second sign" (e.g. an outdoor camera's motion, which plants,
    rain or headlights set off): a blip counts only when, within CONFIRM_S, the same sensor
    fires again, another sensor of the room fires, or the room's Wi-Fi score crosses the
    threshold; or when it stays on CONFIRM_HOLD_S longer than its usual shortest spell (a
    lone blip lasts that long: a few seconds, or the 30 s many motion sensors hold on for).
    Unconfirmed, it is passed on as off, with `waiting` set.

    A sensor that keeps firing alone (over CHATTER_WINDOW_S: on CHATTER_ON_S in all, or
    CHATTER_EDGES times, and no other sign in its room) is chattering: plants, water or
    traffic in view. It then counts only while another sensor or the Wi-Fi agrees, even
    while it stays on; its own repeats and long "on" spells no longer confirm it. CROWD_N
    sensors of the room firing within CROWD_S is such a sign, for all of them: a long visit
    outside sets every camera off, again and again, and none would trust the others."""

    def __init__(self):
        self.edges: dict[str, list[float]] = {}      # sensor -> times it turned on
        self.was_on: dict[str, bool] = {}
        self.on_since: dict[str, float] = {}
        self.last_on: dict[str, float] = {}
        self.ok: dict[str, bool] = {}                 # confirmed for its current blip
        self.evidence: dict[str, float] = {}          # zone -> last time something else saw movement
        self.spells: dict[str, list[list[float]]] = {}  # sensor -> [on, off] spells in CHATTER_WINDOW_S
        self.chatter: dict[str, bool] = {}
        self.chattered: dict[str, float] = {}         # sensor -> when it last kept firing alone
        self.lengths: dict[str, list[float]] = {}     # sensor -> its last finished spells, seconds

    def _blip_s(self, name: str) -> float:
        """How long this sensor stays on for a mere blip: the lower quartile of its last spells."""
        ls = sorted(self.lengths.get(name, []))
        return ls[len(ls) // 4] if len(ls) >= 4 else 0.0

    def _chattering(self, name: str, t: float, z: str, company: bool) -> bool:
        """`company`: the room has another sensor online, so a real visit has a second way to show."""
        lo = t - CHATTER_WINDOW_S
        sp = self.spells[name] = [x for x in self.spells.get(name, []) if x[1] >= lo]
        on_s = sum(min(b, t) - max(a, lo) for a, b in sp)
        busy = on_s >= CHATTER_ON_S or sum(a >= lo for a, _ in sp) >= CHATTER_EDGES
        agreed = self.evidence.get(z, -1e18)
        if busy and t - agreed > CHATTER_WINDOW_S:
            self.chattered[name] = t
            return True
        since = self.chattered.get(name)
        return company and since is not None and agreed < since and t - since <= CHATTER_MEMORY_S

    def _ended(self, k: str, length: float) -> None:
        ls = self.lengths.setdefault(k, [])
        ls.append(length)
        del ls[:-20]

    def seed(self, k: str, spells: list[tuple[float, float | None]], now: float, others: list[float] = ()) -> None:
        """What a sensor did before MIRA started, from its recorded history: [(on, off or
        None while still on)], oldest first. Fills the blip length, the chattering window
        and when it last kept firing alone, so a restart doesn't make it trusted afresh.
        `others`: when the room's other sensors turned on. The recorded history doesn't say
        what the Wi-Fi saw, so any of them firing in that time or since clears the sensor."""
        done = [(a, now if b is None else min(b, now)) for a, b in spells if a <= now]
        for i in range(len(done) - 1, -1, -1):
            end = done[i][1]
            if now - end > CHATTER_MEMORY_S or any(o >= end - CHATTER_WINDOW_S for o in others):
                break
            lo = end - CHATTER_WINDOW_S
            near = [x for x in done[:i + 1] if x[1] >= lo]
            if sum(b - max(a, lo) for a, b in near) >= CHATTER_ON_S or sum(a >= lo for a, _ in near) >= CHATTER_EDGES:
                self.chattered[k] = end
                break
        lo = now - CHATTER_WINDOW_S
        for a, b in spells:
            if b is not None:
                self._ended(k, b - a)
            end = now if b is None else min(b, now)
            if end >= lo and a <= now:
                self.spells.setdefault(k, []).append([a, end])

    @staticmethod
    def _on(node: dict) -> bool:
        return bool(node.get("moving")) or bool(node.get("motion")) or (node.get("norm") or 0) >= 1.0

    def apply(self, t: float, csi: dict | None, wifi_over: dict[str, bool]) -> dict:
        if not csi:
            return csi or {}
        for z, over in wifi_over.items():
            if over:
                self.evidence[z] = t
        for n in csi.values():
            if n.get("online") and not n.get("confirm") and self._on(n):
                self.evidence[n["zone"]] = t
        out = {}
        key = {name: n.get("key") or name for name, n in csi.items()}   # memory follows the sensor's stable key
        crowd: dict[str, int] = {}
        for name, n in csi.items():
            if n.get("online") and self._on(n):
                self.last_on[key[name]] = t
            if t - self.last_on.get(key[name], -1e18) <= CROWD_S:
                crowd[n["zone"]] = crowd.get(n["zone"], 0) + 1
        self.evidence.update({z: t for z, count in crowd.items() if count >= CROWD_N})
        for name, n in csi.items():
            k = key[name]
            on = bool(n.get("online")) and self._on(n)
            if not n.get("confirm"):
                out[name] = n
                continue
            if on and not self.was_on.get(k):
                self.edges.setdefault(k, []).append(t)
                self.on_since[k] = t
                self.spells.setdefault(k, []).append([t, t])
            if on:
                self.spells[k][-1][1] = t
            elif self.was_on.get(k):
                self._ended(k, t - self.on_since.get(k, t))
            self.was_on[k] = on
            self.edges[k] = [e for e in self.edges.get(k, []) if t - e <= CONFIRM_S]
            if not on:
                self.ok[k] = False
                out[name] = n
                continue
            z = n["zone"]
            others = any(m is not n and m.get("zone") == z and m.get("confirm") and not self.chatter.get(key[o])
                         and any(t - e <= CONFIRM_S for e in self.edges.get(key[o], [])) for o, m in csi.items())
            agreed = others or t - self.evidence.get(z, -1e18) <= CONFIRM_S
            chatter = self.chatter[k] = self._chattering(
                k, t, z, any(m is not n and m.get("zone") == z and m.get("online") for m in csi.values()))
            if chatter:
                own = False                              # only another sign counts, even while it stays on
            else:
                own = (self.ok.get(k) or len(self.edges[k]) >= 2
                       or t - self.on_since.get(k, t) >= CONFIRM_HOLD_S + self._blip_s(k))
            if own or agreed:
                self.ok[k] = True
                out[name] = n
            else:
                self.ok[k] = False
                out[name] = {**n, "moving": False, "motion": False, "norm": None, "waiting": True, "chatter": chatter}
        return out


def fuse_sensors(csi: dict | None, zones, threshold: float) -> dict[str, dict]:
    """Per zone with at least one online sensor (radar / CSI): {presence, motion, score, wifi, wifi_issue}.
    A radar's presence means someone is there, maybe still; only its moving flag or its
    score counts as movement. Wi-Fi sensing (a CSI node, or a radar board that also runs it)
    goes to `wifi` only, and only while healthy: the detector lets it support a room another
    source flagged, never start one. Scores are normalised (1.0 = the node's own threshold)
    and put on the Wi-Fi scale."""
    out: dict[str, dict] = {}
    for node in (csi or {}).values():
        z = node["zone"]
        if z not in zones or not node["online"]:
            continue
        f = out.setdefault(z, {"presence": False, "motion": False, "score": None, "wifi": False, "wifi_issue": ""})
        norm = node["norm"]
        if norm is not None:
            f["score"] = max(f["score"] or 0.0, norm * threshold)
        over = norm is not None and norm >= 1.0
        if node.get("kind") == "radar":
            f["presence"] = f["presence"] or bool(node["motion"])
            f["motion"] = f["motion"] or bool(node.get("moving")) or over
        if node.get("kind") != "radar" or "wifi_motion" in node:
            sensed = bool(node.get("wifi_motion", node.get("motion"))) or (node.get("kind") != "radar" and over)
            if node.get("wifi_issue"):
                f["wifi_issue"] = f["wifi_issue"] or node["wifi_issue"]
            else:
                f["wifi"] = f["wifi"] or sensed
    return out


class Detector:
    def __init__(self, anchors: list[Anchor], cfg: DetectorConfig, phones: list[Anchor] | None = None,
                 state_dir: str | None = None, learn_min_s: float = 600.0, phone_away_s: float = 180.0,
                 extra_zones: list[str] | None = None, now: float | None = None):
        self.cfg = cfg
        self._second = SecondSign()
        self.raining = False                       # set by the engine from the rain sensor
        self.anchors = {a.mac: AnchorState(a) for a in anchors}
        self.phones = {p.mac: p for p in (phones or [])}
        self.phone_seen: dict[str, float] = {}
        self.zones = sorted({a.zone for a in anchors} | set(extra_zones or []))
        self.last_motion: dict[str, float] = {}
        self.last_direct: dict[str, float] = {}     # last time a source other than Wi-Fi sensing flagged the room
        self._seen: dict[str, dict] = {}            # room -> the sensor that last saw someone: {name, on, t} (see _seen_by)
        self.learn_min_s = learn_min_s
        self.phone_away_s = phone_away_s
        self.started = None
        self.calibration: dict[str, dict] = {}
        self._calib_until: float | None = None
        self._calib_from: float | None = None
        self._calib_discarded = False                # the last one was ended early and not kept
        self._calib_stats: dict[str, list[tuple[float, float]]] = {}
        self._calib_zones: list[str] | None = None   # rooms being calibrated; None = the whole home
        self.calib_path = os.path.join(state_dir, "calibration.json") if state_dir else None
        self.baseline_path = os.path.join(state_dir, "baseline.json") if state_dir else None
        self._baseline_saved = 0.0
        self._load_calibration()
        self._load_baseline(time.time() if now is None else now)

    # ------------------------------------------------------------------ io
    def _load_calibration(self):
        if self.calib_path and os.path.exists(self.calib_path):
            with open(self.calib_path, encoding="utf-8") as f:
                self.calibration = json.load(f)

    def _save_calibration(self):
        if self.calib_path:
            os.makedirs(os.path.dirname(self.calib_path), exist_ok=True)
            with open(self.calib_path, "w", encoding="utf-8") as f:
                json.dump(self.calibration, f, indent=2)

    def _load_baseline(self, now: float):
        """Restore the learned (auto) baseline so a restart doesn't mean 10 more minutes of "Learning"."""
        if not self.baseline_path or not os.path.exists(self.baseline_path):
            return
        try:
            with open(self.baseline_path, encoding="utf-8") as f:
                data = json.load(f)
            keep = now - self.cfg.auto_baseline_hours * 3600
            for mac, per_ap in data.items():
                st = self.anchors.get(mac)
                if not st:
                    continue
                for ap, rows in per_ap.items():
                    h = deque(Window(*r) for r in rows if r[0] >= keep)
                    if ap == st.ap:
                        st.history = h
                    else:
                        st.histories[ap] = h
        except (OSError, ValueError, TypeError):
            pass

    def save_baseline(self, t: float, every_s: float = 300.0):
        if not self.baseline_path or t - self._baseline_saved < every_s:
            return
        self._baseline_saved = t
        data = {}
        for mac, st in self.anchors.items():
            per = {ap: list(h) for ap, h in st.histories.items() if h}
            if st.history:
                per[st.ap] = list(st.history)
            if per:
                data[mac] = per
        tmp = self.baseline_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, self.baseline_path)

    # -------------------------------------------------------------- ingest
    def ingest(self, t: float, readings: dict[str, Reading]):
        if self.started is None:
            self.started = t
        for mac, r in readings.items():
            if mac in self.phones:
                self.phone_seen[mac] = t
            st = self.anchors.get(mac)
            if st is None:
                continue
            if r.counter is not None and r.counter == st.last_counter:
                continue  # stale repeat: the radio has not heard the device again
            if r.ap and r.ap != st.ap:
                # Roamed to another access point: its signal level there is unrelated,
                # so restart the window and switch to that radio's baseline.
                if st.ap:
                    st.roams += 1
                    st.roamed_at = t
                    st.samples.clear()
                if st.history:
                    st.histories[st.ap] = st.history
                st.history = st.histories.pop(r.ap, None) or deque()
                st.last_hist_t = 0.0
                st.ap = r.ap
            st.last_counter = r.counter
            st.last_seen = t
            st.samples.append((t, r.rssi))
            st.fresh.append(t)
        horizon = t - self.cfg.window_s
        for st in self.anchors.values():
            while st.samples and st.samples[0][0] < horizon:
                st.samples.popleft()
            while st.fresh and st.fresh[0] <= t - RATE_WINDOW_S:
                st.fresh.popleft()

    def _rate(self, st: AnchorState, t: float) -> float | None:
        """Fresh readings per minute over the last 10 minutes (None until 1 minute has passed)."""
        span = min(RATE_WINDOW_S, t - (t if self.started is None else self.started))
        return None if span < 60 else len(st.fresh) * 60.0 / span

    def seed_sensor(self, key: str, spells: list, now: float, others: list[float] = ()) -> None:
        """A "needs a second sign" sensor's recorded spells from before MIRA started (SecondSign.seed)."""
        self._second.seed(key, spells, now, others)

    def _seen_by(self, z: str, t: float, csi: dict | None, wifi: bool) -> str | None:
        """The sensor (radar, camera, motion sensor) that last saw someone in a room, so the plan
        shows them beside it: the one that came on last. None once only the Wi-Fi has seen
        movement for SEEN_S since."""
        was = self._seen.get(z) or {"name": None, "on": {}, "t": -1e18}
        on = {name: was["on"].get(name, t) for name, n in (csi or {}).items()
              if n["zone"] == z and n.get("kind") == "radar" and n.get("online") and SecondSign._on(n)}
        name, seen = was["name"], was["t"]
        if on:
            name, seen = max(on, key=lambda k: on[k]), t
        elif wifi and t - seen > SEEN_S:
            name = None
        self._seen[z] = {"name": name, "on": on, "t": seen}
        return name

    # ------------------------------------------------------- settings saved
    def carry_over(self, old: "Detector") -> None:
        """Take over what `old` (the detector of the previous settings) had learnt live, so a
        Save in Settings doesn't wipe it: each device's readings, level and history (by MAC),
        rooms held occupied, phones seen, the sensors' memory (by sensor key), the rain, and
        a calibration in progress, which carries on to its planned end."""
        for mac, st in self.anchors.items():
            was = old.anchors.get(mac)
            if was is not None:
                self.anchors[mac] = dataclasses.replace(was, anchor=st.anchor)
        self.phone_seen = {m: t for m, t in old.phone_seen.items() if m in self.phones}
        self.last_motion = {z: t for z, t in old.last_motion.items() if z in self.zones}
        self.last_direct = {z: t for z, t in old.last_direct.items() if z in self.zones}
        self.started, self.raining, self._second = old.started, old.raining, old._second
        self._seen = {z: v for z, v in old._seen.items() if z in self.zones}
        if old.calibrating:
            zones = [z for z in old._calib_zones if z in self.zones] if old._calib_zones else None
            if old._calib_zones and not zones:
                return                                 # the rooms being calibrated are gone
            self._calib_from, self._calib_until, self._calib_zones = old._calib_from, old._calib_until, zones
            self._calib_stats = {mac: list(old._calib_stats.get(mac, [])) for mac, st in self.anchors.items()
                                 if zones is None or st.anchor.zone in zones}

    # --------------------------------------------------------- calibration
    def start_calibration(self, duration_s: float, now: float | None = None, zones=None):
        """Learn the empty-room baseline. `zones`: only the devices in these rooms relearn,
        the others keep theirs (so someone can stay in another room); None = every device."""
        now = time.time() if now is None else now
        self._calib_from, self._calib_until = now, now + duration_s
        self._calib_discarded = False
        self._calib_zones = sorted(set(zones)) if zones else None
        self._calib_stats = {mac: [] for mac, st in self.anchors.items()
                             if self._calib_zones is None or st.anchor.zone in self._calib_zones}
        self._clear_rooms()                       # declared empty: nothing held from before

    def end_calibration(self, keep: bool, now: float) -> bool:
        """End it before its time: with `keep` (from CALIB_KEEP_S on) what it learnt so far becomes
        the baseline, else the previous one stays. Returns whether it was kept."""
        if not self.calibrating:
            return False
        if keep and now - self._calib_from >= CALIB_KEEP_S:
            self._finish_calibration()
            return True
        self._clear_rooms()
        self._calib_until, self._calib_discarded = None, True
        return False

    def _clear_rooms(self):
        for z in self._calib_zones or self.zones:
            self.last_motion.pop(z, None)
            self.last_direct.pop(z, None)

    @property
    def calibrating(self) -> bool:
        return self._calib_until is not None

    def _finish_calibration(self):
        # one baseline per radio the device used during the calibration (a device that roamed
        # was heard at a different level by each)
        for mac, stats in self._calib_stats.items():
            by_ap: dict[str, list] = {}
            for s, m, ap in stats:
                by_ap.setdefault(ap, []).append((s, m))
            for ap, rows in by_ap.items():
                if len(rows) < 3:
                    continue
                stds, means = [s for s, _ in rows], [m for _, m in rows]
                b_std, b_mean = statistics.median(stds), statistics.median(means)
                std_noise, mean_noise = _calib_noise(stds, means, b_std, b_mean)
                self.calibration[self._cal_key(mac, ap)] = {
                    "std": b_std, "mean": b_mean, "std_noise": std_noise, "mean_noise": mean_noise,
                }
        self._clear_rooms()                       # nothing flagged during it carries on
        for st in self.anchors.values():          # new baselines: levels start from them
            st.level.clear()
            st.settle = None
        self._calib_until = None
        self._save_calibration()

    # ------------------------------------------------------------ evaluate
    @staticmethod
    def _cal_key(mac: str, ap: str) -> str:
        return f"{mac}@{ap}" if ap else mac

    def _baseline(self, st: AnchorState, t: float):
        """(std, mean, std_noise, mean_noise) of the empty room, or Nones while learning.
        The noise terms are None for calibrations made before they were recorded."""
        mac = st.anchor.mac
        cal = self.calibration.get(self._cal_key(mac, st.ap))
        if cal is None and not any(k.startswith(mac + "@") for k in self.calibration):
            cal = self.calibration.get(mac)       # calibrated before per-radio baselines existed
        if cal:
            return cal["std"], cal["mean"], cal.get("std_noise"), cal.get("mean_noise")
        if not self.cfg.auto_baseline or not st.history:
            return None, None, None, None
        if t - st.history[0].t < self.learn_min_s:
            return None, None, None, None
        stds = [h.std for h in st.history]
        means = [h.mean for h in st.history]
        b_std = statistics.median(stds)
        quiet = [h.mean for h in st.history if h.std <= max(b_std * 1.5, self.cfg.std_floor_db)]
        b_mean = statistics.median(quiet) if quiet else statistics.median(means)
        return (b_std, b_mean) + _noise(stds, means, b_std, b_mean)

    @staticmethod
    def _recent_level(st: AnchorState, t: float) -> float | None:
        """The device's usual level over the last RECENT_S (None until most of that is known)."""
        rows = []
        for h in reversed(st.history):
            if h.t < t - RECENT_S:
                break
            rows.append(h)
        return statistics.median(h.mean for h in rows) if rows and t - rows[-1].t >= 0.8 * RECENT_S else None

    def _is_flat(self, st: AnchorState) -> bool:
        """An hour or more of history in which the signal never moved: nobody crosses its path
        (often a device right next to the router), so it can never show motion."""
        h = st.history
        if len(h) < 2 or h[-1].t - h[0].t < 3600:
            return False
        means = [x.mean for x in h]
        return max(x.std for x in h) < 0.3 and max(means) - min(means) < 1.0

    def evaluate(self, t: float, csi: dict | None = None) -> dict:
        c = self.cfg
        zone_hits: dict[str, int] = {z: 0 for z in self.zones}
        weak_hits: dict[str, int] = {z: 0 for z in self.zones}   # weak devices: support only
        strong: dict[str, list[tuple[float, float]]] = {z: [] for z in self.zones}   # (score, score if alone) per strong device
        zone_score: dict[str, float] = {z: 0.0 for z in self.zones}
        wet = set(c.outdoor_rooms or ()) if self.raining else set()
        zone_ready: dict[str, bool] = {z: False for z in self.zones}
        zone_with_data: dict[str, int] = {z: 0 for z in self.zones}

        for st in self.anchors.values():
            raw = [v for _, v in st.samples]
            st.score = 0.0
            if len(raw) < c.min_samples:
                st.std = st.mean = None
                continue
            vals = _steady(raw)
            st.std = statistics.pstdev(vals)
            st.mean = statistics.fmean(vals)
            zone = st.anchor.zone
            zone_with_data[zone] += 1
            if st.roamed_at and t - st.roamed_at < c.window_s / 2:
                # just switched radio: a few readings at the new one, too few to tell a jump from motion
                continue

            if self.calibrating and st.anchor.mac in self._calib_stats:
                self._calib_stats[st.anchor.mac].append((st.std, st.mean, st.ap))

            if t - st.last_hist_t >= 10:
                st.history.append(Window(t, st.std, st.mean))
                st.last_hist_t = t
                keep = t - c.auto_baseline_hours * 3600
                while st.history and st.history[0].t < keep:
                    st.history.popleft()

            st.flat = self._is_flat(st)
            b_std, b_mean, s_noise, m_noise = self._baseline(st, t)
            st.base_std, st.base_mean = b_std, b_mean
            st.std_noise, st.mean_noise = s_noise, m_noise
            if b_std is None:
                continue
            zone_ready[zone] = True
            # Scale by the anchor's own normal noise, so a noisy anchor's everyday swings
            # don't read as motion; the floors keep a dead-steady anchor from over-reacting.
            scale = max(b_std, s_noise or 0.0, c.std_floor_db)
            var_term = max(0.0, st.std - b_std) / scale
            m_scale = max(c.mean_floor_db, b_std, m_noise or 0.0)
            # a level that changed and then held with no swings (a relay switching its pump, the
            # night cooling down) becomes the normal level after LEVEL_SETTLE_S
            if var_term < 0.5 and st.settle and abs(st.mean - st.settle[1]) <= 0.5 * m_scale:
                if t - st.settle[0] >= LEVEL_SETTLE_S:
                    st.level[st.ap] = st.mean - b_mean
            else:
                st.settle = (t, st.mean)
            b_mean += st.level.get(st.ap, 0.0)
            st.base_mean = b_mean
            mean_term = abs(st.mean - b_mean) / m_scale
            st.score = var_term + c.mean_weight * max(0.0, mean_term - 1.0)
            if zone in wet:                       # rain moves outdoor signals: it takes more to count
                st.score /= RAIN_FACTOR
            zone_score[zone] = max(zone_score[zone], st.score)
            # a weak signal (far from its access point) drifts with rain and humidity: it can
            # confirm a room something else flagged, never flag one alone
            st.weak = (b_mean - st.level.get(st.ap, 0.0)) <= c.weak_dbm
            if not st.weak:
                # by itself, a device is also measured against its own last half hour: a level that
                # slowly moved since the calibration is not someone. And it takes a larger change in
                # dB (alone_factor): a device calibrated in a calm hour can turn restless by 1 or 2 dB
                recent, f = self._recent_level(st, t), max(1.0, c.alone_factor)
                shift = min(abs(st.mean - x) for x in (b_mean, recent) if x is not None)
                own = (max(0.0, st.std - b_std) / max(scale, f * c.std_floor_db)
                       + c.mean_weight * max(0.0, shift / max(m_scale, f * c.mean_floor_db) - 1.0))
                strong[zone].append((st.score, own / RAIN_FACTOR if zone in wet else own))
            if st.score >= c.motion_threshold:
                if st.weak:
                    weak_hits[zone] += 1
                else:
                    zone_hits[zone] += 1

        if self.calibrating and t >= self._calib_until:
            self._finish_calibration()

        strong_score, other_score, lone = {}, {}, {}
        for z, rows in strong.items():
            rows.sort(reverse=True)
            strong_score[z] = rows[0][0] if rows else 0.0
            other_score[z] = rows[1][0] if len(rows) > 1 else 0.0
            lone[z] = zone_hits[z] == 1 and c.alone_factor > 1 and rows[0][1] < c.motion_threshold
        wifi_score = dict(zone_score)                 # before the sensors are fused in
        csi = self._second.apply(t, csi, {z: s >= c.motion_threshold for z, s in strong_score.items()})
        sensors = fuse_sensors(csi, self.zones, c.motion_threshold)
        for z, f in sensors.items():
            zone_ready[z] = True
            if f["score"] is not None:
                zone_score[z] = max(zone_score[z], f["score"])
        csi_motion = {z: f["motion"] for z, f in sensors.items()}
        link_wifi = {z: f["wifi"] for z, f in sensors.items()}
        radar_presence = {z: f["presence"] for z, f in sensors.items()}
        sensor_online = {z: True for z in sensors}

        zones, counted = {}, {}                       # counted: per room, whether its strong / weak devices' movement counts
        learning = set(self._calib_zones or self.zones) if self.calibrating else set()
        for z in self.zones:
            # what each source says about the room; roomstate.verdict decides and says why
            v = roomstate.verdict(roomstate.RoomInputs(
                learning=z in learning, ready=zone_ready[z],
                wifi_hits=zone_hits[z] if zone_ready[z] and zone_with_data[z] > 0 else 0,
                wifi_need=max(1, min(c.min_anchors, zone_with_data[z])),
                strong_score=strong_score[z], weak_hits=weak_hits[z], lone=lone[z], other_score=other_score[z],
                sensor_moving=csi_motion.get(z, False), sensor_presence=radar_presence.get(z, False),
                wifi_sensing=link_wifi.get(z, False), wet=z in wet),
                t, self.last_motion.get(z), self.last_direct.get(z), c.hold_s, c.motion_threshold, LINK_HOLD_MAX_S)
            for k, at in (("last_motion", self.last_motion), ("last_direct", self.last_direct)):
                if v[k] is not None:
                    at[z] = v[k]
            counted[z] = (v["wifi_motion"], "weak" in v["rules"])
            zones[z] = {
                **{k: v[k] for k in ("state", "motion", "occupied", "ready", "last_motion", "rules")},
                "score": round(zone_score[z], 2),
                # what each source says on its own, so the UI can show why a room is flagged
                "wifi_score": round(wifi_score[z], 2),
                "wifi_motion": bool(v["wifi_motion"]),
                "sensor_online": sensor_online.get(z, False),
                "sensor_presence": (radar_presence.get(z, False) or csi_motion.get(z, False)) if z in sensor_online else None,
                "sensor_moving": csi_motion.get(z, False) if z in sensor_online else None,
                "seen_by": self._seen_by(z, t, csi, bool(v["wifi_motion"])) if v["occupied"] else None,
                "link_motion": v["link_motion"],                         # Wi-Fi sensing kept it going
                "link_alone": v["link_alone"],                           # ... sensed, but nothing else agreed
                "weak_alone": v["weak_alone"],                           # only weak devices moved: not enough
                "lone_alone": v["lone_alone"],                           # only one device moved, moderately
                "rain": v["rain"],
                "wifi_issue": sensors[z]["wifi_issue"] if z in sensors else "",
            }

        phones = {}
        for mac, p in self.phones.items():
            seen = self.phone_seen.get(mac)
            phones[p.name] = seen is not None and t - seen <= self.phone_away_s

        return {
            "t": t,
            "calibrating": self.calibrating,
            "calib_until": self._calib_until,
            "calib_from": self._calib_from if self._calib_until is not None else None,
            "calib_zones": self._calib_zones if self._calib_until is not None else None,
            "calib_keep_s": CALIB_KEEP_S,
            "calib_discarded": self._calib_discarded,
            "calibrated": bool(self.calibration),
            "zones": zones,
            "phones": phones,
            "anyone_home": any(phones.values()) or any(z["occupied"] for z in zones.values()),
            "csi": csi or {},
            "anchors": {
                st.anchor.mac: {
                    "name": st.anchor.name, "zone": st.anchor.zone, "ap": st.ap, "roams": st.roams,
                    "n": len(st.samples),
                    "rssi": st.samples[-1][1] if st.samples else None,
                    "std": None if st.std is None else round(st.std, 2),
                    "mean": None if st.mean is None else round(st.mean, 2),
                    "base_std": None if st.base_std is None else round(st.base_std, 2),
                    "base_mean": None if st.base_mean is None else round(st.base_mean, 2),
                    "score": round(st.score, 2),
                    "rate": None if (r := self._rate(st, t)) is None else round(r, 1),
                    "age": None if not st.last_seen else round(t - st.last_seen),
                    "flat": st.flat, "weak": st.weak,
                    # over the threshold and part of what flags its room (else it only moved a little)
                    "counts": st.score >= c.motion_threshold and bool(counted.get(st.anchor.zone, (False, False))[st.weak]),
                } for st in self.anchors.values()
            },
        }
