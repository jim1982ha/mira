"""Fill a history database with a week of made-up activity, to try the
timeline, replay and Week heatmap without waiting. DEMO DATA ONLY.

Usage: python tools/demo_history.py data/history.db "Living Room" "Office" ...
"""
import math
import random
import sys
import time

sys.path.insert(0, __import__("os").path.join(__import__("os").path.dirname(__import__("os").path.abspath(__file__)), ".."))
from mira.history import COLUMNS, History  # noqa: E402

PATTERNS = {  # zone keyword -> (hour ranges with activity, intensity)
    "living": [((7, 9), 0.6), ((18, 23), 0.8)],
    "office": [((9, 12), 0.5), ((14, 18), 0.6)],
    "master": [((22, 24), 0.25), ((0, 7), 0.08), ((7, 8), 0.5)],
    "guest": [((20, 21), 0.15)],
    "bedroom": [((21, 23), 0.3), ((7, 8), 0.4)],
}


def intensity(zone, hour):
    key = next((k for k in PATTERNS if k in zone.lower()), None)
    for (a, b), v in PATTERNS.get(key, []):
        if a <= hour < b:
            return v
    return 0.0


def main(db, zones, days=7):
    h = History(db)                     # creates or upgrades the tables
    con = h.db
    now = int(time.time() // 60) * 60
    rng = random.Random(7)
    rows, events = [], []
    state = {z: False for z in zones}
    for m in range(now - days * 86400, now - 60, 60):
        hour = time.localtime(m).tm_hour
        for z in zones:
            p = intensity(z, hour) * (0.7 + 0.3 * math.sin(m / 5000.0))
            moving = rng.random() < p
            mo = rng.uniform(8, 50) if moving else 0.0
            occ = 60.0 if p > 0.05 else (60.0 if moving else 0.0)
            score = rng.uniform(3.2, 7) if moving else rng.uniform(0, 1)
            rows.append({"minute": m // 60, "zone": z, **dict.fromkeys(COLUMNS, 0.0),
                         "motion_s": mo, "occ_s": occ, "max_score": score, "wifi_s": mo, "wifi_max": score})
            if occ and not state[z]:
                events.append((m, "enter", z, f"Activity started in {z}"))
            if not occ and state[z]:
                events.append((m, "empty", z, f"{z} is empty"))
            state[z] = bool(occ)
    cols = ["minute", "zone", *COLUMNS]
    con.executemany(f"INSERT OR REPLACE INTO activity ({', '.join(cols)}) VALUES ({', '.join(':' + c for c in cols)})", rows)
    con.executemany("INSERT INTO events (t, kind, zone, detail) VALUES (?,?,?,?)", events)
    con.commit()
    print(f"{len(rows)} activity rows, {len(events)} events")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
