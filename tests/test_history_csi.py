from mira.config import Anchor, DetectorConfig
from mira.csi import CsiHub, CsiNode, parse_bool
from mira.detector import Detector
from mira.history import History


def _state(t, motion=False, occupied=False, score=0.0, phone=False, zone="Office"):
    return {"t": t, "calibrating": False, "phones": {"My phone": phone},
            "zones": {zone: {"motion": motion, "occupied": occupied, "score": score}}}


def test_history_events_and_timeline(tmp_path):
    h = History(str(tmp_path / "h.db"))
    t0 = 1_800_000_000 - (1_800_000_000 % 60)
    for i in range(60):
        h.record(_state(t0 + i, phone=i >= 5))
    for i in range(60, 180):
        h.record(_state(t0 + i, motion=True, occupied=True, score=5, phone=True))
    for i in range(180, 600):
        h.record(_state(t0 + i, occupied=i < 480, score=0.5, phone=True))
    kinds = [e["kind"] for e in reversed(h.events())]
    assert kinds == ["arrive", "enter", "empty"]
    tl = h.timeline(t0, t0 + 600)["Office"]
    assert len(tl) >= 9
    assert sum(r["motion_s"] for r in tl) > 110          # ~120 s of movement
    assert max(r["score"] for r in tl) == 5
    assert [r["state"] for r in tl][:4] == ["empty", "movement", "movement", "occupied"]
    hm = h.heatmap(days=7, now=t0 + 600)
    assert hm["days"] == 1 and abs(sum(hm["zones"]["Office"]) - 2.0) < 0.2   # ~2 minutes
    h.close()


def test_motion_event_gap(tmp_path):
    h = History(str(tmp_path / "h.db"))
    t = 1_800_000_000
    h.record(_state(t, occupied=True))                       # baseline: already occupied
    h.record(_state(t + 1, motion=True, occupied=True))      # movement event
    h.record(_state(t + 2, motion=False, occupied=True))
    h.record(_state(t + 30, motion=True, occupied=True))     # too soon: no new event
    h.record(_state(t + 200, motion=False, occupied=True))
    h.record(_state(t + 201, motion=True, occupied=True))    # after gap: new event
    assert [e["kind"] for e in h.events()] == ["motion", "motion"]


def test_csi_fusion():
    """A Wi-Fi sensing (CSI) node supports a room another source flagged; alone it starts nothing."""
    nodes = [CsiNode("office-c6", "Office", score_threshold=2.0), CsiNode("office-radar", "Office", kind="radar")]
    hub = CsiHub(nodes)
    det = Detector([Anchor("aa:00:00:00:00:01", "TV", "Living Room")], DetectorConfig(),
                   extra_zones=["Office"])
    assert "Office" in det.zones
    hub.set("office-c6", motion=False, score=0.4, t=100)
    hub.set("office-radar", motion=False, t=100)
    s = det.evaluate(100, hub.snapshot(100))
    assert s["zones"]["Office"]["ready"] and not s["zones"]["Office"]["motion"]
    hub.set("office-c6", score=3.0, t=101)                   # 1.5x threshold, but nothing else agrees
    s = det.evaluate(101, hub.snapshot(101))
    z = s["zones"]["Office"]
    assert not z["motion"] and z["link_alone"] and z["score"] == 4.5
    hub.set("office-radar", motion=True, t=102)              # the radar sees someone: Wi-Fi sensing now counts
    hub.set("office-c6", score=3.0, t=102)
    z = det.evaluate(102, hub.snapshot(102))["zones"]["Office"]
    assert z["motion"] and z["link_motion"] and z["occupied"]
    s = det.evaluate(200, hub.snapshot(200))                  # stale -> ignored
    assert not s["zones"]["Office"]["motion"] and s["csi"]["office-c6"]["online"] is False
    assert parse_bool("ON") and parse_bool("off") is False and parse_bool("x") is None


def test_radar_presence_means_occupied_not_motion():
    hub = CsiHub([CsiNode("athom", "Living Room", kind="radar")])
    det = Detector([], DetectorConfig(), extra_zones=["Living Room"])
    hub.set("athom", motion=True, t=10)
    z = det.evaluate(10, hub.snapshot(10))["zones"]["Living Room"]
    assert z["occupied"] and not z["motion"]
