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
from dataclasses import dataclass

from .devicestate import duration, span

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


# ---------------------------------------------------------------- the live verdict
FLAG_SHARE = 0.5          # a strong device at this share of the threshold flags a room: Wi-Fi
                          # sensing and weak devices may then back it up, never start it


@dataclass
class RoomInputs:
    """What each source says about one room at one moment (the detector gathers it)."""
    learning: bool = False         # being calibrated: empty by definition
    ready: bool = False            # some device has a baseline, or a sensor answers
    wifi_hits: int = 0             # strong devices over the threshold
    wifi_need: int = 1             # ... how many it takes
    strong_score: float = 0.0      # the highest strong-device score
    weak_hits: int = 0             # weak devices over the threshold (support only)
    sensor_moving: bool = False    # a radar's moving flag or a sensor's score
    sensor_presence: bool = False  # a radar sees someone, maybe still
    wifi_sensing: bool = False     # Wi-Fi sensing on a sensor board (support only)
    lone: bool = False             # those hits are one device, not disturbed enough to count by itself
    other_score: float = 0.0       # ... and the highest score among the room's other strong devices
    wet: bool = False              # raining, and the room is outdoor


def verdict(i: RoomInputs, t: float, last_motion: float | None, last_direct: float | None,
            hold_s: float, threshold: float, link_hold_s: float) -> dict:
    """A room's state now and the rules that decided it, in `rules` (each has its sentence in
    `explain`): movement from "wifi", "sensor", "link" (Wi-Fi sensing backing up a flagged
    room), "weak" (a weak device backing it up) or "lone" (one device, moderately disturbed,
    that another sign agrees with); "link_alone" / "weak_alone" / "lone_alone" when those
    moved with nothing to agree; "rain". Returns the new last_motion / last_direct too."""
    over = not i.learning and i.wifi_hits >= i.wifi_need and i.wifi_hits > 0
    wifi = over and not i.lone
    if wifi or i.sensor_moving or i.sensor_presence:
        last_direct = t
    held = (last_motion is not None and t - last_motion <= hold_s
            and last_direct is not None and t - last_direct <= link_hold_s)
    sensed = held or i.sensor_presence or i.sensor_moving
    lone = over and i.lone and (sensed or i.wifi_sensing or i.other_score >= FLAG_SHARE * threshold)
    flagged = held or i.sensor_presence or i.strong_score >= FLAG_SHARE * threshold
    link = i.wifi_sensing and flagged
    # a lone device that doesn't count can't be what a weak one backs up
    weak = not i.learning and i.weak_hits > 0 and (sensed or wifi or lone or (flagged and not i.lone))
    rules = [r for r, on in (("wifi", wifi), ("sensor", i.sensor_moving), ("link", link), ("weak", weak), ("lone", lone),
                             ("link_alone", i.wifi_sensing and not flagged),
                             ("weak_alone", i.weak_hits > 0 and not weak),
                             ("lone_alone", over and i.lone and not lone), ("rain", i.wet)) if on]
    motion = wifi or i.sensor_moving or link or weak or lone
    if motion:
        last_motion = t
    occupied = (last_motion is not None and t - last_motion <= hold_s) or i.sensor_presence
    out = {"motion": motion, "occupied": occupied, "ready": i.ready, "last_motion": last_motion,
           "last_direct": last_direct, "wifi_motion": wifi or lone, "link_motion": link, "rules": rules,
           "link_alone": "link_alone" in rules, "weak_alone": "weak_alone" in rules,
           "lone_alone": "lone_alone" in rules, "rain": i.wet}
    out["state"] = state_of(out)
    return out


def minute(t: float, motion_s: float, occ_s: float, max_score: float, wifi_s: float = 0.0,
           wifi_max: float = 0.0, sens_s: float = 0.0, sens_on_s: float = 0.0, split: bool = True, seen_by: str | None = None, **_) -> dict:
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
        "seen_by": seen_by,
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
    rules = zs.get("rules") or [r for r in ("wifi", "link") if zs.get({"wifi": "wifi_motion", "link": "link_motion"}[r])]
    if st == "movement":
        if "wifi" in rules:
            out.append("The Wi-Fi in this room is disturbed" + (f", most of all around {top['name']}." if top else "."))
        if "sensor" in rules:
            moving = [(name, n) for name, n in sens if n.get("moving") or (n.get("norm") or 0) >= 1]
            out += [say(name, n) for name, n in moving] or ["A sensor in this room senses movement."]
        if "link" in rules:
            out += [f"Wi-Fi sensing on {name} senses movement along its link to the access point." for name, n in wifi]
        if "weak" in rules:
            weak = [a["name"] for a in devs if a.get("weak") and a["score"] >= thr]
            out.append(f"{', '.join(weak) or 'A device with a weak signal'} moved, backing up a room "
                       "something else flagged in the last minutes (weak devices only ever back one up).")
        if "lone" in rules:
            out.append(f"The Wi-Fi around {top['name'] if top else 'one device'} is disturbed, and another sign in this room agrees.")
    elif st == "occupied":
        seen = [(name, n) for name, n in sens if n.get("motion")]
        out += [say(name, n) for name, n in seen]
        if not seen and zs.get("last_motion"):
            out.append(f"Last movement {ago(zs['last_motion'], now)}. A room stays occupied for "
                       f"{duration(det.get('hold_s') or 0)} after the last movement.")
    else:
        out.append(f"No movement since {ago(zs['last_motion'], now)}." if zs.get("last_motion") else "No movement since MIRA started.")
        if zs.get("wifi_score") is not None:
            out.append("The Wi-Fi in this room is calm." if zs["wifi_score"] < thr else "Its Wi-Fi moved, but not enough to count.")
        out += [say(name, n) for name, n in sens]
    if zs.get("link_alone"):
        out += [f"Wi-Fi sensing on {name} senses movement along its link to the access point, but nothing else "
                "in this room agrees, so it isn't counted (it may be someone elsewhere on that link)." for name, n in wifi]
    if zs.get("weak_alone"):
        out.append("A device with a weak signal moved, but nothing else in this room agrees, so it isn't counted "
                   "(weak signals drift on their own, with rain or humidity).")
    if zs.get("lone_alone"):
        out.append(f"The Wi-Fi moved around one device only ({top['name'] if top else 'unknown'}), and nothing else in this room "
                   "agrees. One device must move more than that to count by itself.")
    if zs.get("rain"):
        f = det.get("rain_factor") or 2
        out.append(f"It's raining: the Wi-Fi devices of this outdoor room need {'twice' if f == 2 else f'{f:g} times'} "
                   "the usual change to count.")
    out += [f"Wi-Fi sensing on {name} {n['wifi_issue']}: ignored until it recovers."
            for name, n in sens if n.get("wifi_issue")]
    return out


# ---------------------------------------------------------------- who is where, in one sentence
# A text with a time in it carries `{t}` and the time beside it: the browser writes the time
# in the reader's own format and time zone.
IN_USE = ("movement", "occupied")
MANY_ROOMS = 3            # more rooms in use than this are counted, not listed


def the(room: str) -> str:
    """A room's name inside a sentence: "the Office", but "Emma's room", "Room 2", "Outdoor 2F"."""
    words = room.lower().split()
    if words[:1] in (["the"], ["my"], ["our"]) or "outdoor" in words or "'s" in room or "\u2019s" in room or any(c.isdigit() for c in room):
        return room
    return f"the {room}"


def _join(names: list[str]) -> str:
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]


def _where(rooms: list[str]) -> str:
    return _join([the(r) for r in rooms]) if len(rooms) <= MANY_ROOMS else f"{len(rooms)} rooms"


def _names(rooms: list[str]) -> str:
    """Rooms as a list of names: "Office and Hall", "Office, Hall, Bedroom and 2 more"."""
    more = len(rooms) - MANY_ROOMS
    return _join(rooms if more <= 0 else [*rooms[:MANY_ROOMS], f"{more} more"])


def _others(still: list[str], empty: int, was: bool = False) -> str:
    """After a sentence on the rooms with movement: "The Hall is also in use. The other 2 rooms are empty."
    `still`: rooms in use without movement; `empty`: how many are empty."""
    one, many = ("was", "were") if was else ("is", "are")
    out = []
    if still:
        w = _where(still)
        out.append(f"{w[0].upper()}{w[1:]} {one if len(still) == 1 else many} also in use.")
    if empty:
        out.append(f"The other room {one} empty." if empty == 1 else f"The other {empty} rooms {many} empty.")
    return " ".join(out)


def _at_home(phones: dict) -> str:
    """The phones at home, as a sentence: "Ann's phone is home." ("" when none is)."""
    on = [p for p, home in phones.items() if home]
    return f"{_names(on)} {'is' if len(on) == 1 else 'are'} home." if on else ""


def wall(moving: list[str], still: list[str], home: bool, phones: bool, past: bool = False, ago_: str = "") -> tuple[str, str]:
    """The wall view's words: a state read from across the room, and under it where. `ago_`: how
    long ago the last movement was, when nothing moves."""
    if moving:
        return "Movement", _names(moving) + (f". Also in use: {_names(still)}" if still else "")
    if still:
        return "In use", _names(still) + (f", last movement {ago_}" if ago_ else "")
    return "Home, all quiet" if home else ("Nobody was home" if past else "Nobody is home") if phones else "All quiet", ""


def headline(state: dict, spells: dict[str, tuple[str, float]] | None = None) -> dict:
    """Who is where now: {title, detail, t} (`t`: the time in the detail, if any), and `wall`:
    the wall view's own [title, detail] (see `wall`)."""
    zones, now = state["zones"], state["t"]
    say = lambda title, detail="", t=None, big=None: {"title": title, "detail": detail, "t": t,  # noqa: E731
                                                      "wall": list(big or (title, detail))}
    who = _at_home(state.get("phones") or {})
    tell = lambda detail: " ".join(x for x in (detail + "." if detail and who and detail[-1] != "." else detail, who) if x)  # noqa: E731
    if not zones:
        return say("No devices yet", "Add a few Wi-Fi devices that never move: each one watches its room.")
    if state.get("calibrating") and not state.get("calib_zones"):
        sensors = any(v.get("sensor_online") for v in zones.values())
        return say("Learning the empty home", "Wi-Fi movement is ignored until the calibration ends."
                   + (" Cameras and motion sensors still count." if sensors else ""))
    known = {z: v for z, v in zones.items() if v.get("state") != "learning"}
    if not known:
        return say("Getting to know your home", "The rooms show once their quiet signal is learnt.")
    moving = [z for z, v in known.items() if v["state"] == "movement"]
    used = moving + [z for z, v in known.items() if v["state"] == "occupied"]
    # when each room last moved; after a restart, what the history knows of it
    moves = {z: t for z, v in known.items() if (t := v.get("last_motion") or (spells or {}).get(z, ("", None))[1])}
    latest = max(moves, key=moves.get, default=None)
    old = latest is not None and now - moves[latest] >= 3600
    past = ("", None) if latest is None else (
        f"Last movement in {the(latest)}, {'{t}' if old else ago(moves[latest], now)}", moves[latest] if old else None)
    phones = state.get("phones") or {}
    if used:
        still = [moves[z] for z in used if z in moves]
        big = wall(moving, used[len(moving):], True, bool(phones), ago_=ago(max(still), now) if still else "")
        if moving:
            empty = sum(v["state"] == "empty" for v in known.values())
            return say(f"Movement in {_where(moving)}", tell(_others(used[len(moving):], empty)), big=big)
        return say(f"Someone is in {_where(used)}",
                   tell(f"Last movement {ago(max(still), now)}" if still else "A sensor sees someone there"), big=big)
    big = (wall([], [], any(phones.values()), bool(phones))[0], past[0])
    if any(phones.values()):
        return say("Home, but no movement in any room", tell(past[0]), past[1], big)
    return say("Nobody is home" if phones else "No movement in any room", *past, big)


def headline_minute(states: dict[str, str], home: bool, phones: bool) -> tuple[str, str]:
    """The same for a recorded minute: the rooms' states then, whether anyone was home, and
    whether phones tell."""
    moving = [z for z, s in states.items() if s == "movement"]
    used = moving + [z for z, s in states.items() if s == "occupied"]
    if moving:
        return f"Movement in {_where(moving)}", _others(used[len(moving):], sum(s == "empty" for s in states.values()), was=True)
    if used:
        return f"Someone was in {_where(used)}", "No movement in this minute"
    if home:
        return "Home, but no movement in any room", ""
    return "Nobody was home" if phones else "No movement in any room", ""


def wall_minute(states: dict[str, str], home: bool, phones: bool) -> tuple[str, str]:
    """The wall view's words for a recorded minute (arguments as in `headline_minute`)."""
    by = lambda st: [z for z, s in states.items() if s == st]  # noqa: E731
    return wall(by("movement"), by("occupied"), home, phones, past=True)


def line(zs: dict, spell: tuple[str, float] | None, now: float) -> dict:
    """One line under a live room's name: {text, t}. `spell` is the room's last change,
    ("enter" or "empty", when), from the history."""
    st, last = zs.get("state"), zs.get("last_motion")
    since = spell[1] if spell and spell[0] == ("enter" if st in IN_USE else "empty") else None
    if st == "learning":
        return {"text": "Learning its quiet signal", "t": None}
    if st == "movement":
        return {"text": "In use since {t}", "t": since} if since else {"text": "In use", "t": None}
    if st == "occupied":
        text = f"Still for {span(now - last)}" if last and now - last >= 60 else "Moved just now" if last else "A sensor sees someone"
        return {"text": text + ", in use since {t}", "t": since} if since else {"text": text, "t": None}
    if since or last:
        return {"text": "Empty since {t}", "t": since or last}
    # in use when MIRA stopped, empty now: it never saw the room empty
    return {"text": "Last seen in use {t}", "t": spell[1]} if spell else {"text": "No movement seen yet", "t": None}


def notice(state: dict) -> dict:
    """What the header says when something needs a look: {text, fault}; text "" when all is well."""
    say = lambda text, fault=False: {"text": text, "fault": fault}  # noqa: E731
    if state.get("calibrating"):
        return say("")                              # the calibration has its own banner
    learning = sum(z.get("state") == "learning" for z in state["zones"].values())
    if learning:
        return say(f"{learning} room{'s' if learning > 1 else ''} still learning")
    n = state.get("attention") or 0
    if n:
        return say(f"{n} device{'s' if n > 1 else ''} need{'' if n > 1 else 's'} a look", True)
    return say("" if state.get("calibrated") or not state["zones"] else "Not calibrated yet")


def annotate(state: dict, spells: dict[str, tuple[str, float]] | None = None) -> dict:
    """Add `why` and `line` to every zone of an evaluated state, and the `headline` and `notice`
    of the whole home (after devicestate.annotate). `spells`: see History.spells."""
    for z, zs in state["zones"].items():
        zs["why"] = explain(z, state, state["t"])
        zs["line"] = line(zs, (spells or {}).get(z), state["t"])
    state["headline"], state["notice"] = headline(state, spells), notice(state)
    return state


def explain_minute(rec: dict | None, threshold: float, hold_s: float, sensor: bool = True) -> list[str]:
    """Why a room showed its state in a recorded minute (a `minute()` record, or None). `sensor`:
    whether the room has one."""
    if rec is None:
        return ["MIRA recorded nothing for this minute (it was not running, or this is before the history starts)."]
    out = ["Replay: room state as recorded for this minute."]
    if rec["state"] == "movement":
        if rec["wifi_motion"]:
            out.append("The Wi-Fi in this room was disturbed.")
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
            out.append("The Wi-Fi in this room was calm." if rec["wifi_score"] < threshold else "Its Wi-Fi moved, but not enough to count.")
        if sensor and rec["sensor_online"] is not None:
            out.append("The room's sensor saw nobody." if rec["sensor_online"] else "The room's sensor was offline.")
    return out
