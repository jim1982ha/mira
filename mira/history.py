"""Activity history (per-minute buckets) and event log, stored in SQLite."""
from __future__ import annotations

import sqlite3
import threading
import time

from . import roomstate
from .devicestate import span

SCHEMA = """
CREATE TABLE IF NOT EXISTS activity (
  minute INTEGER NOT NULL, zone TEXT NOT NULL,
  motion_s REAL NOT NULL, occ_s REAL NOT NULL, max_score REAL NOT NULL,
  PRIMARY KEY (minute, zone));
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, t REAL NOT NULL,
  kind TEXT NOT NULL, zone TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS events_t ON events (t);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

# Columns added later: what Wi-Fi and the rooms' own sensors (radar / CSI) said on
# their own, so the dashboard can show how often Wi-Fi agrees with a radar.
EXTRA_COLUMNS = {"wifi_s": "REAL NOT NULL DEFAULT 0", "wifi_max": "REAL NOT NULL DEFAULT 0",
                 "sens_s": "REAL NOT NULL DEFAULT 0", "sens_on_s": "REAL NOT NULL DEFAULT 0",
                 "seen_by": "TEXT"}

COLUMNS = ("motion_s", "occ_s", "max_score", "wifi_s", "wifi_max", "sens_s", "sens_on_s")   # one minute of one room
MAX_COLUMNS = {"max_score", "wifi_max"}          # kept as the minute's highest; the others add up seconds
# and seen_by: the sensor that last saw someone that minute (where replay draws them)

STEPS = {"enter": "First movement", "motion": "Movement", "empty": "Empty"}   # a visit's events, in words

MOTION_EVENT_GAP_S = 120  # don't log "movement" again for the same room within this gap


AGREEMENT_MIN_MINUTES = 30      # minutes with a sensor verdict before showing the comparison
ADVICE_MIN_PRESENT, ADVICE_MIN_EMPTY = 10, 60   # ... before suggesting a threshold
ADVICE_MAX_FALSE = 0.05         # the suggestion: the lowest threshold with at most 5% false alarms


def advise(a: dict, thresholds: list[float], current: float | None) -> dict:
    """Counts of one room -> rows per threshold (rates as fractions, None when there is no
    minute to divide by) and the suggested threshold (None if not enough minutes or none fits)."""
    rows = [{"threshold": t, "hits_present": hp, "hits_empty": he,
             "caught": hp / a["present"] if a["present"] else None,
             "false_alarms": he / a["empty"] if a["empty"] else None,
             "current": current is not None and abs(t - current) < 1e-9}
            for t, (hp, he) in zip(thresholds, a["at"])]
    ok = [r for r in rows if r["false_alarms"] is not None and r["false_alarms"] <= ADVICE_MAX_FALSE]
    enough = a["present"] >= ADVICE_MIN_PRESENT and a["empty"] >= ADVICE_MIN_EMPTY
    return {"present": a["present"], "empty": a["empty"], "hit_present": a["hit_present"], "hit_empty": a["hit_empty"],
            "enough": a["present"] + a["empty"] >= AGREEMENT_MIN_MINUTES, "needed": AGREEMENT_MIN_MINUTES,
            "rows": rows, "suggested": ok[0]["threshold"] if enough and ok else None}


class History:
    def __init__(self, path: str, retention_days: float = 30.0):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.executescript(SCHEMA)
        have = {r[1] for r in self.db.execute("PRAGMA table_info(activity)")}
        for col, decl in EXTRA_COLUMNS.items():
            if col not in have:
                self.db.execute(f"ALTER TABLE activity ADD COLUMN {col} {decl}")
        # first minute recorded with Wi-Fi and sensors stored apart: older minutes have them unknown
        row = self.db.execute("SELECT value FROM meta WHERE key = 'split_since'").fetchone()
        if row is None:
            old = self.db.execute("SELECT min(minute) FROM activity WHERE wifi_max > 0 OR sens_on_s > 0 OR wifi_s > 0").fetchone()[0]
            empty = self.db.execute("SELECT count(*) FROM activity").fetchone()[0] == 0
            since = 0 if empty else old if old is not None else int(time.time() // 60)
            self.db.execute("INSERT INTO meta VALUES ('split_since', ?)", (str(since),))
            row = (str(since),)
        self.split_since = int(row[0])
        self.db.commit()
        self.lock = threading.Lock()
        self.retention_s = retention_days * 86400
        self._bucket_minute: int | None = None
        self._bucket: dict[str, dict[str, float]] = {}   # zone -> {column: value} for the open minute
        self._last_t: float | None = None
        self._prev: dict | None = None
        self._last_motion_event: dict[str, float] = {}
        self._last_prune = 0.0
        self._spells: dict[str, tuple[str, float]] = {   # room -> its last change: ("enter" | "empty", when)
            z: (kind, t) for z, kind, t in self.db.execute(
                "SELECT zone, kind, max(t) FROM events WHERE kind IN ('enter', 'empty') GROUP BY zone")}

    # ------------------------------------------------------------- record
    def record(self, state: dict) -> list[dict]:
        """Feed one evaluated state; returns events created by this step."""
        t = state["t"]
        dt = 0.0 if self._last_t is None else min(max(t - self._last_t, 0.0), 10.0)
        self._last_t = t
        minute = int(t // 60)
        if self._bucket_minute is not None and minute != self._bucket_minute:
            self._flush()
        self._bucket_minute = minute
        for z, zs in state["zones"].items():
            b = self._bucket.setdefault(z, {**dict.fromkeys(COLUMNS, 0.0), "seen_by": None})
            b["seen_by"] = zs.get("seen_by") or b["seen_by"]
            if zs["motion"]:
                b["motion_s"] += dt
            if zs["occupied"]:
                b["occ_s"] += dt
            b["max_score"] = max(b["max_score"], float(zs["score"]))
            if zs.get("wifi_motion"):
                b["wifi_s"] += dt
            b["wifi_max"] = max(b["wifi_max"], float(zs.get("wifi_score") or 0.0))
            if zs.get("sensor_online"):
                b["sens_on_s"] += dt
                if zs.get("sensor_presence"):
                    b["sens_s"] += dt

        events = self._diff(t, state)
        self._spells |= {e["zone"]: (e["kind"], e["t"]) for e in events if e["kind"] in ("enter", "empty")}
        if events:
            with self.lock:
                self.db.executemany("INSERT INTO events (t, kind, zone, detail) VALUES (?,?,?,?)",
                                    [(e["t"], e["kind"], e["zone"], e["detail"]) for e in events])
                self.db.commit()
        if t - self._last_prune > 3600:
            self._prune(t)
        self._prev = state
        return events

    def _diff(self, t: float, s: dict) -> list[dict]:
        out = []
        p = self._prev
        if p is None:
            return out
        for z, zs in s["zones"].items():
            pz = p["zones"].get(z, {})
            if zs["occupied"] and not pz.get("occupied"):
                out.append({"t": t, "kind": "enter", "zone": z, "detail": f"Activity started in {z}"})
                self._last_motion_event[z] = t
            elif zs["motion"] and not pz.get("motion") and t - self._last_motion_event.get(z, 0) > MOTION_EVENT_GAP_S:
                out.append({"t": t, "kind": "motion", "zone": z, "detail": f"Movement in {z}"})
                self._last_motion_event[z] = t
            if pz.get("occupied") and not zs["occupied"]:
                out.append({"t": t, "kind": "empty", "zone": z, "detail": f"{z} is empty"})
        for ph, home in s.get("phones", {}).items():
            was = p.get("phones", {}).get(ph)
            if was is not None and home != was:
                out.append({"t": t, "kind": "arrive" if home else "leave", "zone": None,
                            "detail": f"{ph} {'arrived home' if home else 'left'}"})
        if s.get("calibrating") and not p.get("calibrating"):
            zs = s.get("calib_zones")
            out.append({"t": t, "kind": "calibration", "zone": None,
                        "detail": f"Calibration started: {', '.join(zs)}" if zs else "Calibration started"})
        if p.get("calibrating") and not s.get("calibrating"):
            out.append({"t": t, "kind": "calibration", "zone": None,
                        "detail": "Calibration stopped, not kept" if s.get("calib_discarded") else "Calibration finished"})
        return out

    def _flush(self):
        if self._bucket_minute is None or not self._bucket:
            return
        cols = ", ".join(COLUMNS)
        add = ", ".join(f"{c}={c}+excluded.{c}" if c not in MAX_COLUMNS else f"{c}=max({c}, excluded.{c})" for c in COLUMNS)
        rows = [{"minute": self._bucket_minute, "zone": z, **b} for z, b in self._bucket.items()]
        with self.lock:
            self.db.executemany(
                f"INSERT INTO activity (minute, zone, seen_by, {cols}) "
                f"VALUES (:minute, :zone, :seen_by, {', '.join(':' + c for c in COLUMNS)}) "
                f"ON CONFLICT(minute, zone) DO UPDATE SET {add}, seen_by=coalesce(excluded.seen_by, seen_by)", rows)
            self.db.commit()
        self._bucket = {}

    def _prune(self, t: float):
        self._last_prune = t
        cut = t - self.retention_s
        with self.lock:
            self.db.execute("DELETE FROM activity WHERE minute < ?", (int(cut // 60),))
            self.db.execute("DELETE FROM events WHERE t < ?", (cut,))
            self.db.commit()

    def rename_zone(self, old: str, new: str) -> None:
        """A room renamed (in Home Assistant): its history and events move to the new name.
        Minutes that already exist under the new name keep theirs."""
        self._flush()
        if old in self._spells:
            self._spells[new] = self._spells.pop(old)
        with self.lock:
            self.db.execute("UPDATE OR IGNORE activity SET zone = ? WHERE zone = ?", (new, old))
            self.db.execute("DELETE FROM activity WHERE zone = ?", (old,))
            self.db.execute("UPDATE events SET zone = ?, detail = replace(detail, ?, ?) WHERE zone = ?", (new, old, new, old))
            self.db.commit()

    def close(self):
        self._flush()
        self.db.close()

    # ------------------------------------------------------------- query
    def events(self, limit: int = 100, before: float | None = None, zone: str | None = None) -> list[dict]:
        q, args = "SELECT t, kind, zone, detail FROM events WHERE 1=1", []
        if before:
            q += " AND t < ?"
            args.append(before)
        if zone:
            q += " AND zone = ?"
            args.append(zone)
        q += " ORDER BY t DESC LIMIT ?"
        args.append(max(1, min(limit, 1000)))
        with self.lock:
            rows = self.db.execute(q, args).fetchall()
        return [{"t": r[0], "kind": r[1], "zone": r[2], "detail": r[3]} for r in rows]

    def spells(self) -> dict[str, tuple[str, float]]:
        """Each room's last change: ("enter", when it came into use) or ("empty", when it emptied)."""
        return dict(self._spells)

    def visits(self, limit: int = 60, zone: str | None = None, now: float | None = None) -> list[dict]:
        """The events told as visits, newest first: one entry per stay in a room, {kind: "visit",
        zone, start, end, open, length, steps: [{t, text}]}, with phones and calibrations between
        them as {kind, t, text}. `open`: the stay goes on. `start` or `end` is None when MIRA was
        not running to see it."""
        now, most = now or time.time(), 1000
        evs = self.events(most, zone=zone)
        whole = len(evs) < most                      # False: older events exist, so a first "empty" just lost its start
        out, at = [], {}
        for e in reversed(evs):
            z, step = e["zone"], {"t": e["t"], "text": STEPS.get(e["kind"], e["detail"])}
            if z is None:
                out.append({"kind": e["kind"], "t": e["t"], "text": e["detail"]})
                continue
            v = at.get(z)
            if v is None or e["kind"] == "enter":
                if v is None and e["kind"] == "empty" and not whole:
                    continue
                v = {"kind": "visit", "zone": z, "t": e["t"], "start": e["t"] if e["kind"] == "enter" else None,
                     "end": None, "open": False, "steps": []}
                at[z] = v
                out.append(v)
            v["steps"].append(step)
            if e["kind"] == "empty":
                v["end"] = e["t"]
                del at[z]
        seen = (self._prev or {}).get("zones") or {}
        for z, v in at.items():                      # no end yet: still going on, or MIRA stopped before seeing it
            v["open"] = bool(seen.get(z, {}).get("occupied"))
        for v in out:
            if v["kind"] == "visit":
                stop = now if v["open"] else v["end"]
                v["length"] = span(stop - v["start"]) if stop and v["start"] else None
        return sorted(out, key=lambda v: v["t"], reverse=True)[:max(1, limit)]

    def home_spans(self, start: float, end: float, phones: dict[str, bool], zones: dict[str, list]) -> list[list[float]]:
        """[[from, to], ...] when someone was home: a room in use, or a phone on the Wi-Fi (between
        its arrive and leave events; before its first event, the opposite of it; with none, as now)."""
        spans = [[r["t"], r["t"] + 60] for rows in zones.values() for r in rows if r["state"] in roomstate.IN_USE]
        with self.lock:
            evs = self.db.execute("SELECT t, kind, detail FROM events WHERE kind IN ('arrive', 'leave') "
                                  "AND t >= ? AND t < ? ORDER BY t", (start, end)).fetchall()
        told: dict[str, list] = {}
        for t, kind, detail in evs:
            told.setdefault(detail.removesuffix(" arrived home").removesuffix(" left"), []).append((t, kind))
        for rows in told.values():
            since = start if rows[0][1] == "leave" else None
            for t, kind in rows:
                if kind == "arrive":
                    since = t if since is None else since
                elif since is not None:
                    spans.append([since, t])
                    since = None
            if since is not None:
                spans.append([since, end])
        spans += [[start, end] for ph, home in phones.items() if home and ph not in told]
        out: list[list[float]] = []
        for a, b in sorted(spans):
            if out and a <= out[-1][1] + 1:
                out[-1][1] = max(out[-1][1], b)
            else:
                out.append([a, b])
        return out

    def story(self, start: float, end: float, phones: dict[str, bool] | None = None, live: list[str] | None = None) -> dict:
        """The timeline with its words, for replay: {zones, home, headlines, wall, lines}. `headlines`
        and `wall` (the wall view's) [[t, title, detail]] and each room's `lines` [[t, text, time in the text]] hold from
        their minute until the next entry. `live`: the rooms MIRA has now; others are only drawn."""
        phones, zones = phones or {}, self.timeline(start, end)
        home = self.home_spans(start, end, phones, zones)
        with self.lock:
            before = {z: (k, t) for z, k, t in self.db.execute(
                "SELECT zone, kind, max(t) FROM events WHERE kind IN ('enter', 'empty') AND t < ? GROUP BY zone", (start,))}
        lines, minutes = {}, {}
        for z, rows in zones.items():
            runs = lines[z] = []
            used, since = None, None
            for r in rows:
                now_used = r["state"] in roomstate.IN_USE
                if now_used != used:
                    kind, t = before.get(z, ("", None))
                    since = r["t"] if used is not None else t if kind == ("enter" if now_used else "empty") else None
                    used = now_used
                text = ("In use" if used else "Empty") + (" since {t}" if since else "")
                if not runs or runs[-1][1:] != [text, since]:
                    runs.append([r["t"], text, since])
                if live is None or z in live:
                    minutes.setdefault(r["t"], {})[z] = r["state"]
        heads, walls, i = [], [], 0
        for t in sorted(minutes):
            while i < len(home) and home[i][1] <= t:
                i += 1
            args = minutes[t], i < len(home) and home[i][0] < t + 60, bool(phones)
            for out, words in ((heads, roomstate.headline_minute(*args)), (walls, roomstate.wall_minute(*args))):
                if not out or out[-1][1:] != list(words):
                    out.append([t, *words])
        return {"zones": zones, "home": home, "headlines": heads, "wall": walls, "lines": lines}

    def _rows(self, start: float, end: float) -> list[dict]:
        """{minute, zone, <COLUMNS>} per stored minute in [start, end), open bucket included."""
        with self.lock:
            cur = self.db.execute(
                f"SELECT minute, zone, seen_by, {', '.join(COLUMNS)} FROM activity "
                "WHERE minute >= ? AND minute < ? ORDER BY minute", (int(start // 60), int(end // 60) + 1))
            names = [d[0] for d in cur.description]
            rows = [dict(zip(names, r)) for r in cur.fetchall()]
        if self._bucket_minute is not None and start <= self._bucket_minute * 60 < end:
            rows += [{"minute": self._bucket_minute, "zone": z, **b} for z, b in self._bucket.items()]
        return rows

    def timeline(self, start: float, end: float) -> dict:
        """zone -> one record per recorded minute in [start, end), open bucket included,
        with its state (see roomstate.minute)."""
        out: dict[str, list] = {}
        for r in self._rows(start, end):
            out.setdefault(r["zone"], []).append(roomstate.minute(r["minute"] * 60, **r, split=r["minute"] >= self.split_since))
        return out

    def minute(self, zone: str, t: float) -> dict | None:
        """The recorded minute containing `t` for one room (roomstate.minute record), or None."""
        m = int(t // 60) * 60
        return next((r for r in self.timeline(m, m + 1).get(zone, []) if r["t"] == m), None)

    def agreement(self, start: float, end: float, thresholds: list[float], current: float | None = None) -> dict:
        """Per zone, over the minutes its sensor (radar / CSI) was online the whole minute:
        how often Wi-Fi flagged movement while the sensor saw someone, and while it saw
        nobody (false alarms); what each threshold in `thresholds` would have given, using
        each minute's highest Wi-Fi score; and a suggested threshold (see `advise`).
        Only rooms with a sensor are listed."""
        counts: dict[str, dict] = {}
        for r in self._rows(start, end):
            z, wifi_s, wifi_max, sens_s, sens_on_s = r["zone"], r["wifi_s"], r["wifi_max"], r["sens_s"], r["sens_on_s"]
            if sens_on_s < roomstate.SENSOR_ONLINE_S:
                continue                            # sensor offline part of the minute: no verdict
            a = counts.setdefault(z, {"present": 0, "empty": 0, "hit_present": 0, "hit_empty": 0,
                                      "at": [[0, 0] for _ in thresholds]})
            present = roomstate.sensor_verdict(sens_s, sens_on_s)
            if present is None:                     # a few seconds of presence: ambiguous minute, skip
                continue
            a["present" if present else "empty"] += 1
            if wifi_s > 0:
                a["hit_present" if present else "hit_empty"] += 1
            for i, t in enumerate(thresholds):
                if wifi_max >= t:
                    a["at"][i][0 if present else 1] += 1
        return {z: advise(a, thresholds, current) for z, a in counts.items()}

    def heatmap(self, days: int = 7, now: float | None = None, tz_offset_min: int = 0) -> dict:
        """Average minutes of movement per hour of day, per zone, over the last N days."""
        now = now or time.time()
        start = now - days * 86400
        with self.lock:
            rows = self.db.execute(
                "SELECT minute, zone, motion_s FROM activity WHERE minute >= ?", (int(start // 60),)).fetchall()
        grid: dict[str, list[float]] = {}
        day_set = set()
        for m, z, mo in rows:
            local = m + tz_offset_min
            day_set.add(local // 1440)
            hour = int((local % 1440) // 60)
            grid.setdefault(z, [0.0] * 24)[hour] += mo / 60.0
        n = max(1, len(day_set))
        return {"days": n, "zones": {z: [round(v / n, 2) for v in hrs] for z, hrs in grid.items()}}
