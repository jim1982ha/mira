"""A room's verdict from what each source says, and the sentence each rule brings."""
from mira.roomstate import RoomInputs, explain, verdict

T, HOLD, THR, LINK = 10_000.0, 300.0, 1.5, 600.0


def _v(last_motion=None, last_direct=None, **kw):
    return verdict(RoomInputs(ready=True, **kw), T, last_motion, last_direct, HOLD, THR, LINK)


def test_strong_wifi_moves_a_room():
    v = _v(wifi_hits=1)
    assert v["state"] == "movement" and v["rules"] == ["wifi"] and v["last_motion"] == T


def test_a_weak_device_alone_does_not():
    v = _v(weak_hits=1)
    assert v["state"] == "empty" and v["rules"] == ["weak_alone"]


def test_a_weak_device_backs_up_a_room_a_sensor_just_flagged():
    v = _v(weak_hits=1, last_motion=T - 60, last_direct=T - 60)
    assert v["state"] == "movement" and v["rules"] == ["weak"]


def test_wifi_sensing_backs_up_but_never_starts():
    assert _v(wifi_sensing=True)["rules"] == ["link_alone"]
    assert _v(wifi_sensing=True, sensor_presence=True)["rules"] == ["link"]


def test_held_needs_a_direct_source_lately():
    """Wi-Fi sensing alone keeps a room occupied at most LINK after a direct source last agreed."""
    assert _v(wifi_sensing=True, last_motion=T - 30, last_direct=T - LINK - 1)["rules"] == ["link_alone"]


def test_a_room_being_calibrated_ignores_its_devices():
    assert _v(learning=True, wifi_hits=3, weak_hits=2)["motion"] is False


def test_every_movement_rule_has_its_sentence():
    """No room shows movement without a reason (it used to, when a weak device backed one up)."""
    for kw in ({"wifi_hits": 1}, {"sensor_moving": True}, {"wifi_sensing": True, "sensor_presence": True},
               {"weak_hits": 1, "last_motion": T - 60, "last_direct": T - 60}):
        v = _v(**kw)
        assert v["state"] == "movement"
        zone = {**v, "wifi_score": 2.0, "score": 2.0}
        state = {"zones": {"Garden": zone}, "threshold": THR, "detector": {"hold_s": HOLD},
                 "anchors": {"m": {"name": "Pump relay", "zone": "Garden", "score": 2.0, "weak": True}},
                 "csi": {"Gate": {"zone": "Garden", "online": True, "kind": "radar", "moving": True,
                                  "wifi_motion": True, "now": "senses movement"}}}
        why = explain("Garden", state, T)
        assert why, kw
        if "weak" in v["rules"]:
            assert any(s.startswith("Pump relay moved, backing up") for s in why)


def test_the_rain_sentence_uses_the_detectors_factor():
    zone = {**_v(wet=True), "wifi_score": 0.5}
    state = {"zones": {"Garden": zone}, "threshold": THR, "detector": {"rain_factor": 3}}
    assert any("3 times the usual change" in s for s in explain("Garden", state, T))


def test_diag_rooms_is_small_and_says_why():
    """api/diag?rooms=1: what a remote check needs, well under a 50 KB proxy answer."""
    import json

    from mira.web import Request, Shared, handle, Deps
    zones = {f"Room {i}": {**_v(wifi_hits=1), "score": 2.0, "wifi_score": 2.0, "why": ["Wi-Fi: score 2.0 is over the threshold 1.5."]}
             for i in range(25)}
    csi = {f"Cam {i}": {"zone": f"Room {i % 25}", "type": "motion", "online": True, "confirm": True, "waiting": True,
                        "chatter": True, "now": "keeps firing with nothing else agreeing", "missing": [], "score": None}
           for i in range(40)}
    shared = Shared()
    shared.update({"t": T, "zones": zones, "csi": csi, "threshold": THR, "calibrating": False, "anchors": {}})
    r = handle(Deps(shared, None, None, None, ""), Request("GET", "/api/diag", {"rooms": "1"}))
    body = json.loads(r.body)
    assert len(r.body) < 20_000 and body["rooms"]["Room 3"]["rules"] == ["wifi"]
    assert body["sensors"]["Cam 3"]["chatter"] is True and "missing" not in body["sensors"]["Cam 3"]
    one = json.loads(handle(Deps(shared, None, None, None, ""), Request("GET", "/api/diag", {"rooms": "1", "room": "Room 3"})).body)
    assert list(one["rooms"]) == ["Room 3"] and set(one["sensors"]) == {"Cam 3", "Cam 28"}


def test_one_moderate_device_needs_another_sign():
    lone = dict(wifi_hits=1, strong_score=1.8, lone=True)
    v = _v(**lone)
    assert v["state"] == "empty" and v["rules"] == ["lone_alone"] and not v["wifi_motion"]
    assert _v(**lone, weak_hits=1)["state"] == "empty"                       # a weak device is not a second sign
    for sign in ({"sensor_moving": True}, {"sensor_presence": True}, {"wifi_sensing": True}, {"other_score": 0.8},
                 {"last_motion": T - 60, "last_direct": T - 60}):
        v = _v(**lone, **sign)
        assert v["state"] == "movement" and "lone" in v["rules"] and "lone_alone" not in v["rules"], sign


def test_a_lone_device_keeps_a_room_going_at_most_ten_minutes():
    v = _v(wifi_hits=1, strong_score=1.8, lone=True, last_motion=T - 5, last_direct=T - LINK - 1)
    assert not v["motion"]


def test_the_lone_rules_have_their_sentences():
    for kw, words in (({}, "nothing else"), ({"sensor_presence": True}, "another sign")):
        v = _v(wifi_hits=1, strong_score=1.8, lone=True, **kw)
        state = {"zones": {"Den": {**v, "wifi_score": 1.8, "score": 1.8}}, "threshold": THR,
                 "anchors": {"m": {"name": "Cam", "zone": "Den", "score": 1.8}}, "csi": {}}
        assert any(words in x and "Cam" in x for x in explain("Den", state, T))
