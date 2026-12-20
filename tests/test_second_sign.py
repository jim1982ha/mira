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
