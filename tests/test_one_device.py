"""One Wi-Fi device whose signal turns restless by itself doesn't fill an empty room; a person does."""
from mira.config import Anchor, DetectorConfig
from mira.detector import CHATTER_MEMORY_S, CHATTER_WINDOW_S, Detector, SecondSign
from mira.sources import Reading

A, B = "aa:00:00:00:00:01", "aa:00:00:00:00:02"


def _det(macs=(A,), factor=2.0):
    cfg = DetectorConfig(window_s=180, min_samples=3, motion_threshold=1.5, std_floor_db=0.7, mean_floor_db=1.0,
                         mean_weight=1.0, alone_factor=factor)
    det = Detector([Anchor(m, m[-1], "Store") for m in macs], cfg, extra_zones=["Store"])
    for m in macs:
        det.calibration[m] = {"std": 0.45, "mean": -63.4, "std_noise": 0.5, "mean_noise": 0.96}
    return det


def _run(det, rows, t0=0.0, step=30.0):
    """rows: per moment, one level per device. Returns the Store's zone at each moment."""
    out = []
    for i, row in enumerate(rows):
        t = t0 + i * step
        det.ingest(t, {m: Reading(rssi=v, counter=i + 1) for m, v in zip(det.anchors, row)})
        out.append(det.evaluate(t)["zones"]["Store"])
    return out


RESTLESS = [-61, -63, -61, -60, -62, -61]      # stronger than calibrated, and swinging by itself


def test_a_restless_device_alone_does_not_count():
    zones = _run(_det(), [(v,) for v in RESTLESS * 20])
    assert any(z["lone_alone"] for z in zones) and not any(z["motion"] for z in zones)
    assert any(z["motion"] for z in _run(_det(factor=1.0), [(v,) for v in RESTLESS * 20]))    # what it used to do


def test_a_person_does():
    assert _run(_det(), [(-63,)] * 10 + [(v,) for v in (-63, -70, -58, -69, -60, -71)])[-1]["motion"]


def test_two_devices_agree():
    assert any(z["motion"] for z in _run(_det((A, B)), [(v, v) for v in RESTLESS * 5]))


def test_a_level_that_moved_slowly_is_not_someone():
    """6 dB away from the calibration for an hour, still swinging a little (so never adopted as the new level)."""
    zones = _run(_det(), [(v,) for v in [-57, -59, -57, -56, -58, -57] * 20])
    assert not any(z["motion"] for z in zones[-40:])


def _cam(on, name="Bell", confirm=True):
    return {"zone": "Yard", "kind": "radar", "online": True, "confirm": confirm, "moving": on, "motion": False, "norm": None}


def _blips(s, t, n, gap, other=True):
    """n blips of 5 s, `gap` s apart; whether any counted."""
    hit = False
    for i in range(n):
        for on, at in ((True, t + i * gap), (False, t + i * gap + 5)):
            csi = {"Bell": _cam(on), **({"Door": _cam(False)} if other else {})}
            hit |= bool(s.apply(at, csi, {})["Bell"]["moving"])
    return hit


def test_a_sensor_that_kept_firing_alone_is_not_trusted_after_a_pause():
    for other, trusted in ((True, False), (False, True)):         # with no other sensor in the room, it is all there is
        s = SecondSign()
        _blips(s, 0.0, 20, 100.0, other)
        assert _blips(s, 2000 + CHATTER_WINDOW_S + 600, 2, 60.0, other) is trusted
        assert _blips(s, 4000 + CHATTER_WINDOW_S * 2 + CHATTER_MEMORY_S, 2, 60.0, other)       # forgiven in the end


def test_another_sign_makes_it_trusted_again():
    s = SecondSign()
    _blips(s, 0.0, 20, 100.0)
    s.apply(2100.0, {"Bell": _cam(False), "Door": _cam(True, confirm=False)}, {})
    assert _blips(s, 2100 + CHATTER_WINDOW_S + 600, 2, 60.0)


def _counts(det, rows):
    """Per moment: (is a device over the threshold, does its change count, does the room move)."""
    out = []
    for i, row in enumerate(rows):
        det.ingest(i * 30.0, {m: Reading(rssi=v, counter=i + 1) for m, v in zip(det.anchors, row)})
        st = det.evaluate(i * 30.0)
        out.append((st["anchors"][A]["score"] >= 1.5, st["anchors"][A]["counts"], st["zones"]["Store"]["motion"]))
    return out


def test_a_device_says_whether_its_change_counts():
    """The plan draws a path orange only when it does, so it never contradicts the room."""
    restless = _counts(_det(), [(v,) for v in RESTLESS * 20])
    assert any(over for over, _, _ in restless) and not any(counts for _, counts, _ in restless)
    person = _counts(_det(), [(-63,)] * 10 + [(v,) for v in (-63, -70, -58, -69, -60, -71)])
    assert person[-1] == (True, True, True)
    assert all(moves for _, counts, moves in person if counts)


def test_a_weak_device_alone_does_not_count():
    det = _det()
    det.cfg.weak_dbm = -60                                        # its -63 dBm is now a weak signal
    weak = _counts(det, [(-63,)] * 10 + [(v,) for v in (-63, -70, -58, -69, -60, -71)])
    assert weak[-1] == (True, False, False)
