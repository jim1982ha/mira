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
