"""Weak devices only support a room; outdoor rooms need more while it rains."""
from mira.config import Anchor, DetectorConfig
from mira.detector import Detector
from mira.main import parse_rain

MAC = "aa:00:00:00:00:01"


def _det(cal_mean, outdoor=("Garden",)):
    cfg = DetectorConfig(window_s=180, min_samples=3, motion_threshold=1.5, std_floor_db=0.7, mean_floor_db=1.0,
                         mean_weight=1.0, outdoor_rooms=tuple(outdoor))
    det = Detector([Anchor(MAC, "Relay", "Garden")], cfg, extra_zones=["Garden"])
    det.calibration[MAC] = {"std": 0.0, "mean": cal_mean, "std_noise": 0.3, "mean_noise": 0.5}
    return det


def _feed(det, t0, values):
    """One reading every 10 s; returns the last evaluated Garden zone."""
    from mira.sources import Reading
    z = None
    for i, v in enumerate(values):
        t = t0 + 10 * i
        det.ingest(t, {MAC: Reading(rssi=v, counter=i + 1)})
        z = det.evaluate(t)["zones"]["Garden"]
    return z


def test_a_weak_device_alone_does_not_flag_a_room():
    det = _det(-78.0)
    z = _feed(det, 1000.0, [-78] * 6 + [-81, -82, -81, -82, -81, -82])     # a 3-4 dB drop, as in the rain
    assert not z["motion"] and z["weak_alone"]
    assert z["score"] >= 1.5                                                 # it did move: shown, not counted


def test_a_strong_device_still_does():
    det = _det(-55.0)
    assert _feed(det, 1000.0, [-55] * 6 + [-58, -59, -58, -59, -58, -59])["motion"]


def test_a_weak_device_supports_a_room_a_sensor_flagged():
    det = _det(-78.0)
    from mira.sources import Reading
    cam = {"Cam": {"zone": "Garden", "kind": "radar", "online": True, "motion": True, "moving": False, "norm": None}}
    for i, v in enumerate([-78] * 6 + [-81, -82, -81, -82, -81, -82]):
        t = 1000.0 + 10 * i
        det.ingest(t, {MAC: Reading(rssi=v, counter=i + 1)})
        z = det.evaluate(t, cam)["zones"]["Garden"]
    assert z["motion"] and not z["weak_alone"]


def test_rain_doubles_what_an_outdoor_device_needs():
    swing = [-55] * 6 + [-58] * 6                                           # score 2.8: counts dry, 1.4 in the rain
    assert _feed(_det(-55.0), 1000.0, swing)["motion"]
    det = _det(-55.0); det.raining = True
    z = _feed(det, 1000.0, swing)
    assert not z["motion"] and z["rain"]
    det = _det(-55.0, outdoor=()); det.raining = True                      # an indoor room: rain changes nothing
    assert _feed(det, 1000.0, swing)["motion"]


def test_rain_from_any_kind_of_sensor():
    assert parse_rain("on") and parse_rain("rainy") and parse_rain("lightning-rainy") and parse_rain("pouring")
    assert parse_rain("0.6") and not parse_rain("0.0") and not parse_rain("off") and not parse_rain("sunny")
    assert not parse_rain(None) and not parse_rain("unavailable")


def test_the_settings_check_rooms_and_the_rain_entity():
    from mira.options import BY_KEY
    assert BY_KEY["outdoor_rooms"].check(["Garden", "Garden", " Pool "]) == ["Garden", "Pool"]
    assert BY_KEY["rain_entity"].check("") == "" and BY_KEY["rain_entity"].check("binary_sensor.rain") == "binary_sensor.rain"
    import pytest
    with pytest.raises(ValueError):
        BY_KEY["rain_entity"].check("not an id")
