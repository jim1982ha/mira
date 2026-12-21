"""What a room is doing: the one place that decides it, live and for a recorded minute.

A room is in one of five states:
  nodata    - nothing recorded for that minute (replay only)
  learning  - its devices are still learning their quiet signal
  movement  - someone is moving there now
  occupied  - movement recently, or a presence radar sees someone still
  empty     - none of the above

Live, the detector's zone fields decide it (`label`). For history, a minute is
stored as seconds of movement / occupancy and what Wi-Fi and the room's sensor
said; `minute()` turns that into the same named fields plus the state, with the
cutoffs below. The browser only draws `state`; it never re-derives it.
"""
from __future__ import annotations

import time

from .devicestate import duration

MOTION_MIN_S = 5          # a recorded minute with at least this much movement shows as movement
OCCUPIED_MIN_S = 20       # ... at least this much occupancy shows as occupied
SENSOR_ONLINE_S = 50      # the room's sensor counts as online for a minute it answered this long
SENSOR_PRESENT_S = 30     # ... and as seeing someone if it did for at least half the minute


def state_of(zone: dict) -> str:
    """State of a live zone (the detector's fields)."""
    if not zone.get("ready"):
        return "learning"
    if zone.get("motion"):
        return "movement"
    if zone.get("occupied"):
        return "occupied"
    return "empty"


def minute(t: float, motion_s: float, occ_s: float, max_score: float, wifi_s: float = 0.0,
           wifi_max: float = 0.0, sens_s: float = 0.0, sens_on_s: float = 0.0, split: bool = True, **_) -> dict:
    """A recorded minute as named fields. `split` is False for minutes recorded before Wi-Fi
    and sensors were stored apart: their Wi-Fi and sensor fields are None (unknown)."""
    sensor_on = sens_on_s >= SENSOR_ONLINE_S
    state = "movement" if motion_s >= MOTION_MIN_S else "occupied" if occ_s >= OCCUPIED_MIN_S else "empty"
    return {
        "t": int(t), "state": state,
        "motion": state == "movement", "occupied": state in ("movement", "occupied"),
        "motion_s": round(motion_s, 1), "occupied_s": round(occ_s, 1), "score": round(max_score, 2),
        "wifi_score": round(wifi_max, 2) if split else None,
        "wifi_motion": wifi_s > 0 if split else None,
        "sensor_online": sensor_on if split else None,
        "sensor_presence": (sens_s >= SENSOR_PRESENT_S) if split and sensor_on else None,
    }


def sensor_verdict(sens_s: float, sens_on_s: float) -> bool | None:
    """For Wi-Fi vs sensor agreement: True = someone there, False = nobody, None = no verdict
    (sensor offline part of the minute, or only a few seconds of presence: ambiguous)."""
    if sens_on_s < SENSOR_ONLINE_S:
        return None
    if sens_s >= SENSOR_PRESENT_S:
        return True
    return False if sens_s == 0 else None


# ---------------------------------------------------------------- why, in plain words
def ago(t: float, now: float) -> str:
    s = max(0.0, now - t)
    if s < 60:
        return "just now"
    if s < 3600:
        return f"{round(s / 60)} min ago"
    lt, ln = time.localtime(t), time.localtime(now)
    day = "" if lt.tm_yday == ln.tm_yday and lt.tm_year == ln.tm_year else time.strftime("%a %d %b ", lt)
    return (day or "at ") + time.strftime("%H:%M", lt)


def _kind(n: dict) -> str:
    return "radar" if n.get("kind") == "radar" else "CSI sensor"


def explain(zone: str, state: dict, now: float) -> list[str]:
    """Why a live room shows its state, from the sources that decided it (needs the state's
    detector timings, threshold, anchors and sensors with their `now` text)."""
    zs, det, thr = state["zones"][zone], state.get("detector") or {}, float(state.get("threshold") or 0)
    sens = [(name, n) for name, n in (state.get("csi") or {}).items() if n.get("zone") == zone and n.get("online")]
    devs = [a for a in (state.get("anchors") or {}).values() if a.get("zone") == zone and a.get("score") is not None]
    top = max(devs, key=lambda a: a["score"], default=None)
    say = lambda name, n: f"{name} ({_kind(n)}) {n.get('now', '')}."  # noqa: E731
    wifi = [(name, n) for name, n in sens if n.get("wifi_motion") and not n.get("wifi_issue")]
    st = zs.get("state")
    if st == "learning":
        return [f"No empty-room baseline yet for its devices. Press Calibrate with the room empty, "
                f"or wait about {duration(det.get('learn_s') or 600)}."]
    out = []
    if st == "movement":
        if zs.get("wifi_motion"):
            out.append(f"Wi-Fi: score {zs['wifi_score']:.1f} is over the threshold {thr:.1f}"
                       + (f", mostly from {top['name']}." if top else "."))
        out += [say(name, n) for name, n in sens if n.get("kind") == "radar" and n.get("moving")]
        if zs.get("link_motion"):
            out += [f"Wi-Fi sensing on {name} senses movement along its link to the access point." for name, n in wifi]
    elif st == "occupied":
        seen = [(name, n) for name, n in sens if n.get("motion")]
        out += [say(name, n) for name, n in seen]
        if not seen and zs.get("last_motion"):
            out.append(f"Last movement {ago(zs['last_motion'], now)}. A room stays occupied for "
                       f"{duration(det.get('hold_s') or 0)} after the last movement.")
    else:
        out.append(f"No movement since {ago(zs['last_motion'], now)}." if zs.get("last_motion") else "No movement since MIRA started.")
        if zs.get("wifi_score") is not None:
            out.append(f"Wi-Fi score {zs['wifi_score']:.1f}, threshold {thr:.1f}.")
        out += [say(name, n) for name, n in sens]
    if zs.get("link_alone"):
        out += [f"Wi-Fi sensing on {name} senses movement along its link to the access point, but nothing else "
                "in this room agrees, so it isn't counted (it may be someone elsewhere on that link)." for name, n in wifi]
    if zs.get("weak_alone"):
        out.append("A device with a weak signal moved, but nothing else in this room agrees, so it isn't counted "
                   "(weak signals drift on their own, with rain or humidity).")
    if zs.get("rain"):
        out.append("It's raining: the Wi-Fi devices of this outdoor room need twice the usual change to count.")
    out += [f"Wi-Fi sensing on {name} {n['wifi_issue']}: ignored until it recovers."
            for name, n in sens if n.get("wifi_issue")]
    return out


def annotate(state: dict) -> dict:
    """Add `why` to every zone of an evaluated state (after devicestate.annotate)."""
    for z in state["zones"]:
        state["zones"][z]["why"] = explain(z, state, state["t"])
    return state


def explain_minute(rec: dict | None, threshold: float, hold_s: float) -> list[str]:
    """Why a room showed its state in a recorded minute (a `minute()` record, or None)."""
    if rec is None:
        return ["MIRA recorded nothing for this minute (it was not running, or this is before the history starts)."]
    out = ["Replay: room state as recorded for this minute."]
    if rec["state"] == "movement":
        if rec["wifi_motion"]:
            out.append(f"Wi-Fi: score {rec['wifi_score']:.1f} was over the threshold {threshold:.1f}.")
        if rec["sensor_presence"]:
            out.append("A sensor saw someone during this minute.")
        if rec["wifi_motion"] is None:
            out.append("Movement was recorded in this minute.")
    elif rec["state"] == "occupied":
        out.append("A sensor saw someone during this minute." if rec["sensor_presence"]
                   else f"Recent movement: a room stays occupied for {duration(hold_s)} after the last movement.")
    else:
        out.append("No movement recorded in this minute.")
        if rec["wifi_score"] is not None:
            out.append(f"Wi-Fi score {rec['wifi_score']:.1f}, threshold {threshold:.1f}.")
        if rec["sensor_online"] is not None:
            out.append("The room's sensor saw nobody." if rec["sensor_online"] else "The room's sensor was offline.")
    return out
