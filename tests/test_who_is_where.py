"""The dashboard's words: the sentence for the whole home, each room's line, visits and the replay's story."""
import json

import pytest

from mira import devicestate, roomstate
from mira.history import History
from mira.web import Deps, Request, Shared, handle

T = 1_000_020.0                       # on a minute


def _state(zones, phones=None, t=T, **k):
    return {"t": t, "zones": {z: {"state": s, "last_motion": m} for z, (s, m) in zones.items()},
            "phones": phones or {}, "calibrated": True, **k}


@pytest.mark.parametrize("zones,phones,title,detail", [
    ({}, {}, "No devices yet", "Add a few"),
    ({"Office": ("learning", None)}, {}, "Getting to know your home", "quiet signal"),
    ({"Office": ("movement", T), "Living Room": ("occupied", T - 300)}, {},
     "Movement in the Office", "The Living Room is also in use."),
    ({"Office": ("movement", T), "Hall": ("occupied", T), "Den": ("empty", None), "Bath": ("empty", None)}, {},
     "Movement in the Office", "The Hall is also in use. The other 2 rooms are empty."),
    ({"Office": ("movement", T), "Den": ("empty", None), "Attic": ("learning", None)}, {"Ann": True, "Bo": True, "Cy": False},
     "Movement in the Office", "The other room is empty. Ann and Bo are home."),
    ({"Office": ("occupied", T - 300)}, {"Ann": True}, "Someone is in the Office", "Last movement 5 min ago. Ann is home."),
    ({"Office": ("occupied", T - 300)}, {}, "Someone is in the Office", "Last movement 5 min ago"),
    ({"Emma's room": ("movement", T), "Room 2": ("movement", T)}, {}, "Movement in Emma's room and Room 2", ""),
    ({"Outdoor 2F": ("movement", T), "Onsen Outdoor": ("movement", T)}, {},
     "Movement in Outdoor 2F and Onsen Outdoor", ""),
    ({f"R{c}": ("movement", T) for c in "abcd"}, {}, "Movement in 4 rooms", ""),
    ({"Office": ("empty", T - 600)}, {"Ann": True}, "Home, but no movement in any room",
     "Last movement in the Office, 10 min ago. Ann is home."),
    ({"Office": ("empty", T - 7200)}, {"Ann": False}, "Nobody is home", "Last movement in the Office, {t}"),
    ({"Office": ("empty", None)}, {}, "No movement in any room", ""),
])
def test_the_sentence_says_who_is_where(zones, phones, title, detail):
    h = roomstate.headline(_state(zones, phones))
    assert h["title"] == title and detail in h["detail"]
    assert ("{t}" in h["detail"]) == (h["t"] is not None)


def test_a_whole_home_calibration_replaces_the_sentence_but_one_rooms_does_not():
    s = _state({"Office": ("movement", T)})
    whole = {**s, "calibrating": True, "calib_zones": None}
    h = roomstate.headline(whole)
    assert (h["title"], h["detail"]) == ("Learning the empty home", "Wi-Fi movement is ignored until the calibration ends.")
    whole["zones"]["Office"]["sensor_online"] = True            # sensors keep working meanwhile, and it says so
    assert roomstate.headline(whole)["detail"].endswith(" Cameras and motion sensors still count.")
    assert roomstate.headline({**s, "calibrating": True, "calib_zones": ["Hall"]})["title"] == "Movement in the Office"


@pytest.mark.parametrize("zones,phones,title,detail", [
    ({"Office": ("movement", T), "Hall": ("occupied", T - 300)}, {}, "Movement", "Office. Also in use: Hall"),
    ({"Office": ("occupied", T - 300), "Hall": ("occupied", T - 600)}, {}, "In use", "Office and Hall, last movement 5 min ago"),
    ({"Office": ("occupied", None)}, {}, "In use", "Office"),
    ({f"R{c}": ("movement", T) for c in "abcde"}, {}, "Movement", "Ra, Rb, Rc and 2 more"),
    ({"Office": ("empty", T - 600)}, {"Ann": True}, "Home, all quiet", "Last movement in the Office, 10 min ago"),
    ({"Office": ("empty", T - 7200)}, {"Ann": False}, "Nobody is home", "Last movement in the Office, {t}"),
    ({"Office": ("empty", None)}, {}, "All quiet", ""),
    ({"Office": ("learning", None)}, {}, "Getting to know your home", "The rooms show once their quiet signal is learnt."),
])
def test_the_wall_view_names_the_state_then_the_rooms_once(zones, phones, title, detail):
    assert roomstate.headline(_state(zones, phones))["wall"] == [title, detail]


@pytest.mark.parametrize("st,last,spell,text,t", [
    ("movement", T, ("enter", T - 900), "In use since {t}", T - 900),
    ("movement", T, ("empty", T - 900), "In use", None),
    ("occupied", T - 1080, ("enter", T - 6000), "Still for 18 min, in use since {t}", T - 6000),
    ("occupied", None, None, "A sensor sees someone", None),
    ("empty", T - 900, ("empty", T - 600), "Empty since {t}", T - 600),
    ("empty", None, None, "No movement seen yet", None),
    ("empty", None, ("enter", T - 600), "Last seen in use {t}", T - 600),
    ("learning", None, None, "Learning its quiet signal", None),
])
def test_a_rooms_line(st, last, spell, text, t):
    assert roomstate.line({"state": st, "last_motion": last}, spell, T) == {"text": text, "t": t}


def test_the_header_speaks_only_when_something_needs_a_look():
    ok = _state({"Office": ("empty", None)})
    text = lambda **k: roomstate.notice({**ok, **k})["text"]  # noqa: E731
    assert text() == "" and text(attention=1) == "1 device needs a look" and text(attention=3) == "3 devices need a look"
    assert text(calibrated=False) == "Not calibrated yet" and text(attention=3, calibrating=True) == ""
    assert roomstate.notice(_state({"Office": ("learning", None)})) == {"text": "1 room still learning", "fault": False}
    assert roomstate.notice({**ok, "attention": 1})["fault"]


@pytest.mark.parametrize("wifi,sensor,label,count", [
    ("bad", "bad", "Offline", 1), ("ok", "bad", "Sensor: offline", 1), ("bad", "ok", "Not seen", 1), ("ok", "ok", "Working", 0),
    ("bad", None, "Not seen", 1)])
def test_a_device_that_is_also_a_sensor_is_reported_once(wifi, sensor, label, count):
    mac = "aa:00:00:00:00:01"
    a = {"n": 9, "age": 1, "rate": 9, "std": 1, "base_std": 1, "score": 0} if wifi == "ok" else {"n": 0, "age": None}
    csi = {} if sensor is None else {"Board": {"on_device": True, "mac": mac, "kind": "radar", "online": sensor == "ok"}}
    s = devicestate.annotate({"anchors": {mac: a}, "csi": csi, "threshold": 1.5})
    assert s["anchors"][mac]["device"]["label"] == label and s["attention"] == count


def _rec(h, t, office=(0, 0), phone=True):
    motion, occ = office
    office = {"motion": bool(motion), "occupied": bool(occ), "score": 2.0 * motion}
    h.record({"t": t, "phones": {"Ann": phone}, "zones": {"Office": office}})


def _day(tmp_path):
    """Ann in the office from minute 10 to 20 (a second movement at 15), leaves home at 30, back at 40."""
    h = History(str(tmp_path / "h.db"))
    for s in range(0, 50 * 60, 5):
        m = s / 60
        _rec(h, T + s, (10 <= m < 12 or 15 <= m < 16, 10 <= m < 20), not 30 <= m < 40)
    return h


def test_visits_tell_a_stay_as_one_entry(tmp_path):
    h = _day(tmp_path)
    vs = h.visits(now=T + 3000)
    assert [v["kind"] for v in vs] == ["arrive", "leave", "visit"]
    v = vs[-1]
    assert (v["zone"], v["start"], v["end"], v["open"], v["length"]) == ("Office", T + 600, T + 1200, False, "10 min")
    assert [s["text"] for s in v["steps"]] == ["First movement", "Movement", "Empty"]
    assert [v["kind"] for v in h.visits(zone="Office")] == ["visit"] and len(h.visits(limit=1)) == 1


def test_a_visit_still_going_on_and_one_cut_by_a_restart(tmp_path):
    h = _day(tmp_path)
    _rec(h, T + 3000, (1, 1))
    v = h.visits(now=T + 3300)[0]
    assert v["open"] and v["end"] is None and v["length"] == "5 min"
    assert h.spells()["Office"] == ("enter", T + 3000)
    h.close()
    again = History(str(tmp_path / "h.db"))                    # restarted: the room is empty, its end was never seen
    _rec(again, T + 4000)
    v = again.visits(now=T + 4000)[0]
    assert not v["open"] and v["end"] is None and v["length"] is None
    assert again.spells()["Office"] == ("enter", T + 3000)
    again.rename_zone("Office", "Study")
    assert again.spells() == {"Study": ("enter", T + 3000)}


def test_the_story_has_the_words_of_every_replayed_minute(tmp_path):
    h = _day(tmp_path)
    s = h.story(T, T + 3000, {"Ann": True}, ["Office"])
    at = lambda runs, m: [r for r in runs if r[0] <= T + 60 * m][-1][1:]  # noqa: E731
    assert at(s["headlines"], 5)[0] == "Home, but no movement in any room"
    assert at(s["headlines"], 10) == ["Movement in the Office", ""]
    assert at(s["headlines"], 13) == ["Someone was in the Office", "No movement in this minute"]
    assert at(s["headlines"], 35)[0] == "Nobody was home"
    assert at(s["headlines"], 45)[0] == "Home, but no movement in any room"
    assert [at(s["wall"], m) for m in (5, 10, 13, 35)] == [
        ["Home, all quiet", ""], ["Movement", "Office"], ["In use", "Office"], ["Nobody was home", ""]]
    assert at(s["lines"]["Office"], 5) == ["Empty", None]
    assert at(s["lines"]["Office"], 13) == ["In use since {t}", T + 600]
    assert at(s["lines"]["Office"], 25) == ["Empty since {t}", T + 1200]
    assert [[round((a - T) / 60), round((b - T) / 60)] for a, b in s["home"]] == [[0, 30], [40, 50]]
    # a range that starts in the middle of a stay knows when it began
    assert h.story(T + 720, T + 1000)["lines"]["Office"][0][1:] == ["In use since {t}", T + 600]


def test_the_routes_serve_them(tmp_path):
    d = Deps(Shared(), _day(tmp_path), None, None, "")
    vs = json.loads(handle(d, Request("GET", "/api/visits", {"zone": "Office"})).body)
    assert [v["zone"] for v in vs] == ["Office"]
    tl = json.loads(handle(d, Request("GET", "/api/timeline", {"start": str(T), "end": str(T + 3000)})).body)
    assert {"zones", "home", "headlines", "lines"} <= set(tl) and tl["zones"]["Office"][0]["state"] == "empty"
