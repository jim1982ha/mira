"""A sensor set to "needs a second sign" counts only once something confirms its blip."""
from mira.config import Anchor, DetectorConfig
from mira.detector import Detector


def _cam(on, zone="Garden", confirm=True):
    return {"zone": zone, "kind": "radar", "online": True, "motion": None, "moving": on, "norm": None, "confirm": confirm}


def _det():
    return Detector([Anchor("aa:00:00:00:00:01", "Relay", "Garden")], DetectorConfig(), extra_zones=["Garden"])


def test_a_lone_blip_does_not_count():
    det = _det()
    z = det.evaluate(100.0, {"Cam": _cam(True)})
    assert not z["zones"]["Garden"]["motion"] and z["csi"]["Cam"]["waiting"]
    z = det.evaluate(130.0, {"Cam": _cam(False)})["zones"]["Garden"]
    assert not z["motion"] and not z["occupied"]


def test_the_same_camera_again_within_two_minutes_counts():
    det = _det()
    det.evaluate(100.0, {"Cam": _cam(True)}); det.evaluate(120.0, {"Cam": _cam(False)})
    assert det.evaluate(190.0, {"Cam": _cam(True)})["zones"]["Garden"]["motion"]


def test_again_after_two_minutes_is_still_a_lone_blip():
    det = _det()
    det.evaluate(100.0, {"Cam": _cam(True)}); det.evaluate(120.0, {"Cam": _cam(False)})
    assert not det.evaluate(260.0, {"Cam": _cam(True)})["zones"]["Garden"]["motion"]


def test_another_sensor_of_the_room_confirms():
    det = _det()
    det.evaluate(100.0, {"Cam": _cam(True), "Cam 2": _cam(False)})
    z = det.evaluate(150.0, {"Cam": _cam(True), "Cam 2": _cam(True)})["zones"]["Garden"]
    assert z["motion"]
    det2 = _det()                                 # a sensor without the option, earlier in the window
    det2.evaluate(100.0, {"Cam": _cam(False), "PIR": _cam(True, confirm=False)})
    assert det2.evaluate(160.0, {"Cam": _cam(True), "PIR": _cam(False, confirm=False)})["csi"]["Cam"].get("waiting") is None


def test_another_rooms_sensor_does_not():
    det = Detector([Anchor("aa:00:00:00:00:01", "Relay", "Garden")], DetectorConfig(), extra_zones=["Garden", "Patio"])
    det.evaluate(100.0, {"Cam": _cam(False), "Patio cam": _cam(True, zone="Patio", confirm=False)})
    assert not det.evaluate(110.0, {"Cam": _cam(True), "Patio cam": _cam(False, zone="Patio", confirm=False)})["zones"]["Garden"]["motion"]


def test_without_the_option_a_blip_counts_at_once():
    assert _det().evaluate(100.0, {"Cam": _cam(True, confirm=False)})["zones"]["Garden"]["motion"]


def test_the_option_goes_from_settings_to_the_sensor():
    from mira.config import build_sensors
    from mira.settings import _sensor
    s = _sensor({"kind": "radar", "moving_entity": "binary_sensor.garden_motion", "confirm": True}, "Garden cam")
    assert s["confirm"] is True
    assert "confirm" not in _sensor({"kind": "radar", "moving_entity": "binary_sensor.garden_motion"}, "x")
    node = build_sensors([], [{"name": "Garden cam", "zone": "Garden", **s}])[0]
    assert node.confirm is True


def test_staying_on_counts_a_lone_blip_does_not():
    det = _det()
    assert not det.evaluate(100.0, {"Cam": _cam(True)})["zones"]["Garden"]["motion"]
    assert not det.evaluate(109.0, {"Cam": _cam(True)})["zones"]["Garden"]["motion"]       # 9 s: still a blip
    assert det.evaluate(121.0, {"Cam": _cam(True)})["zones"]["Garden"]["motion"]           # someone standing there


def test_event_entities_are_on_just_after_each_event():
    from mira.csi import read_bool
    now = 1_800_000_000.0
    from datetime import datetime, timezone
    iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat()   # noqa: E731
    assert read_bool("event.door_ring", iso(now - 3), now) is True
    assert read_bool("event.door_ring", iso(now - 30), now) is False
    assert read_bool("event.door_ring", "unknown", now) is False
    assert read_bool("event.door_ring", None, now) is None
    assert read_bool("binary_sensor.door_motion", "on", now) is True


def test_a_doorbell_visit_is_caught_from_its_motion_events():
    """A doorbell camera that reports motion as an event entity, 9 events over 104 s (a real visit)."""
    from datetime import datetime, timezone

    from mira.csi import read_bool
    det, t0, events = _det(), 1_800_000_000.0, [0, 10, 28, 36, 53, 62, 70, 77, 104]
    caught = None
    for s in range(0, 130):
        last = max((e for e in events if e <= s), default=None)
        state = datetime.fromtimestamp(t0 + last, timezone.utc).isoformat() if last is not None else "unknown"
        on = read_bool("event.door_motion", state, t0 + s)
        if det.evaluate(t0 + s, {"Door cam": _cam(on)})["zones"]["Garden"]["motion"] and caught is None:
            caught = s
    assert caught is not None and caught <= 30


def _run(det, spells, until, step=5.0, zone="Garden", others=None, start=0.0):
    """Feed a sensor that is on during `spells` [(on, off) seconds]; the times its room showed movement."""
    moved = []
    t = start
    while t < until:
        on = any(a <= t < b for a, b in spells)
        nodes = {"Cam": _cam(on, zone)}
        if others:
            nodes.update(others(t))
        if det.evaluate(1_800_000_000.0 + t, nodes)["zones"][zone]["motion"]:
            moved.append(t)
        t += step
    return moved


def test_a_motion_sensor_that_holds_on_30s_for_any_blip_needs_more_than_that():
    """Many motion sensors stay on 30 s for the slightest blip: once MIRA has seen that, a
    30 s spell is a blip, not someone standing there."""
    det = _det()
    spells = [(i * 600.0, i * 600.0 + 30) for i in range(8)]       # one 30 s blip every 10 minutes
    moved = _run(det, spells, 8 * 600.0)
    assert not [t for t in moved if t >= 4 * 600.0]                  # learnt after 4 blips
    assert _run(det, [(5000.0, 5100.0)], 5200.0, start=4800.0)       # but 100 s on still counts


def test_a_sensor_that_keeps_firing_alone_stops_counting():
    """A doorbell camera seeing traffic: on 10 s every 45 s for an hour, nothing else agreeing."""
    det = _det()
    spells = [(i * 45.0, i * 45.0 + 10) for i in range(80)]
    moved = _run(det, spells, 3600.0)
    assert moved and max(moved) < 600                                 # counted at first, then not


def test_a_sensor_on_for_an_hour_alone_stops_counting():
    """An outdoor sensor stuck on (plants, water in view): it counts at first, not for the hour."""
    det = _det()
    moved = _run(det, [(0.0, 3700.0)], 3700.0)
    assert moved and max(moved) <= 700


def test_a_chattering_sensor_still_counts_with_another_sign():
    det = _det()
    spells = [(i * 45.0, i * 45.0 + 10) for i in range(80)]
    other = lambda t: {"PIR": _cam(3000 <= t < 3010, confirm=False)}   # noqa: E731
    moved = _run(det, spells, 3600.0, others=other)
    assert any(3000 <= t <= 3130 for t in moved)


def test_a_chattering_sensor_counts_again_once_quiet():
    det = _det()
    spells = [(i * 45.0, i * 45.0 + 10) for i in range(40)]          # 30 minutes of chatter
    spells += [(4000.0 + i * 20, 4000.0 + i * 20 + 10) for i in range(4)]   # a visit after 20 quiet minutes
    moved = _run(det, spells, 4200.0)
    assert any(t >= 4000 for t in moved)


def test_the_room_says_why_the_sensor_is_ignored():
    from mira.devicestate import sensor_now
    det = _det()
    out = None
    for i in range(80):
        out = det.evaluate(1_800_000_000.0 + i * 45.0, {"Cam": _cam(True)})
        det.evaluate(1_800_000_000.0 + i * 45.0 + 10, {"Cam": _cam(False)})
    assert out["csi"]["Cam"]["chatter"] and "nothing else agreeing" in sensor_now(out["csi"]["Cam"])
