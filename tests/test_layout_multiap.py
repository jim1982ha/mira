import os

import pytest

from mira.config import Anchor, DetectorConfig
from mira.detector import Detector
from mira.layout import LayoutStore, sniff_image, validate
from mira.sources import Reading, parse_stat_device, parse_stat_sta


def test_stat_device_lists_radios():
    payload = {"data": [
        {"mac": "AA:00:00:00:00:01", "type": "udm", "model": "UDR", "name": "Dream Router", "radio_table": [{}]},
        {"mac": "aa:00:00:00:00:02", "type": "uap", "model": "U7PRO", "name": "Hall AP"},
        {"mac": "aa:00:00:00:00:03", "type": "udm", "model": "UCGULTRA", "name": "Gateway"},  # no WiFi
        {"mac": "aa:00:00:00:00:04", "type": "usw", "name": "Switch"},
    ]}
    r = parse_stat_device(payload)
    assert set(r) == {"aa:00:00:00:00:01", "aa:00:00:00:00:02"}
    assert r["aa:00:00:00:00:01"].kind == "gateway" and r["aa:00:00:00:00:02"].kind == "ap"


def test_stat_sta_keeps_ap():
    r = parse_stat_sta({"data": [{"mac": "11:22:33:44:55:66", "signal": -50, "ap_mac": "AA:00:00:00:00:02"}]})
    assert r["11:22:33:44:55:66"].ap == "aa:00:00:00:00:02"


def test_roaming_restarts_window():
    a = Anchor(mac="11:22:33:44:55:66", name="TV", zone="Living Room")
    det = Detector([a], DetectorConfig(window_s=60, min_samples=3))
    for i in range(5):
        det.ingest(100 + i, {a.mac: Reading(rssi=-50, counter=i, ap="ap1")})
    assert len(det.anchors[a.mac].samples) == 5
    det.ingest(106, {a.mac: Reading(rssi=-70, counter=6, ap="ap2")})
    st = det.anchors[a.mac]
    assert len(st.samples) == 1 and st.ap == "ap2" and st.roams == 1
    assert det.evaluate(106)["anchors"][a.mac]["ap"] == "ap2"


def test_validate_layout():
    lay = validate({"image": "user", "size": [100, 80], "rooms": {"Office": [1, 2, 30, 20, [[0, 0], [1, 0], [1, 1]]]},
                    "udr": [5, 5], "aps": {"aa:00:00:00:00:02": [50, 40]}, "model": "user", "model_frame": [0, 0, 1100, 0]})
    assert lay["rooms"]["Office"][4] == [[0, 0], [1, 0], [1, 1]]
    assert lay["aps"]["aa:00:00:00:00:02"] == [50, 40]
    hand = validate({"by_hand": ["anchors:aa:bb:cc:00:00:01", "csi:Porch", "junk:x"]})["by_hand"]
    assert hand == ["anchors:aa:bb:cc:00:00:01", "csi:Porch"]
    lay = validate({"auto_ids": ["aps:aa:00:00:00:00:02", "junk:x"], "heights": {"anchors:aa:bb:cc:00:00:01": 1.2, "junk:x": 3}})
    assert lay["auto_ids"] == ["aps:aa:00:00:00:00:02"] and lay["heights"] == {"anchors:aa:bb:cc:00:00:01": 1.2}
    with pytest.raises(ValueError):
        validate({"heights": {"csi:Porch": 99}})
    for bad in ({"rooms": {"x": [0, 0, -1, 2]}}, {"image": "http://evil"}, {"model": "user"},
                {"rooms": {"": [0, 0, 1, 1]}}, {"size": [float("nan"), 2]}):
        with pytest.raises((ValueError, TypeError)):
            validate(bad)


def test_store_roundtrip(tmp_path):
    s = LayoutStore(str(tmp_path))
    assert s.current()["source"] == "default" and s.current()["model_url"] is None
    s.save_image(b"\x89PNG\r\n\x1a\n" + b"0" * 10)
    s.save_model(b"glTF" + b"0" * 10)
    cur = s.save({"image": "user", "model": "user", "model_frame": [0, 0, 10, 0], "size": [100, 50], "rooms": {}})
    assert cur["source"] == "ui" and cur["image_url"].startswith("api/floorplan") and cur["model_url"].startswith("api/model")
    s.save({"image": None, "size": [100, 50], "rooms": {}})       # dropping the files removes them
    assert s.image_file() == (None, None) and s.model_file() is None
    with pytest.raises(ValueError):
        s.save_image(b"GIF89a....")
    with pytest.raises(ValueError):
        s.save_model(b"not a glb")
    s.reset()
    assert not os.path.exists(os.path.join(str(tmp_path), "layout.json"))
    assert sniff_image(b"RIFF1234WEBPxxxx") == "webp"


def test_default_layout_is_valid():
    d = LayoutStore.default()
    validate(d)
    assert "Living Room" in d["rooms"] and d["image"] is None and d["model"] is None
    old = validate({"image": "default", "model": "default", "model_frame": [0, 0, 1, 0], "rooms": {}})
    assert old["image"] is None and old["model"] is None           # layouts saved with the old bundled plan


def test_baseline_survives_restart(tmp_path):
    a = Anchor(mac="11:22:33:44:55:66", name="TV", zone="Living Room")
    cfg = DetectorConfig(window_s=60, min_samples=3)
    det = Detector([a], cfg, state_dir=str(tmp_path))
    import time as _t
    t0 = _t.time() - 900
    for i in range(90):                       # 15 minutes of quiet readings on ap1
        det.ingest(t0 + i * 10, {a.mac: Reading(rssi=-50 - (i % 2), counter=i, ap="ap1")})
        det.evaluate(t0 + i * 10)
    det.save_baseline(t0 + 900, every_s=0)
    det2 = Detector([a], cfg, state_dir=str(tmp_path))
    t1 = t0 + 910
    for i in range(4):
        det2.ingest(t1 + i * 5, {a.mac: Reading(rssi=-50, counter=100 + i, ap="ap1")})
    assert det2.evaluate(t1 + 20)["zones"]["Living Room"]["ready"]


def test_api_preset(tmp_path):
    from mira.config import load_config
    p = tmp_path / "c.yaml"
    p.write_text("source: api\ndetector:\n  motion_threshold: 2.5\n")
    c = load_config(str(p))
    assert c.detector.motion_threshold == 2.5 and c.detector.std_floor_db == 0.7 and c.detector.window_s == 180
    p.write_text("source: ssh\n")
    assert load_config(str(p)).detector.motion_threshold == 3.0


def test_version_matches_the_addon():
    import yaml

    from mira import __version__
    with open(os.path.join(os.path.dirname(__file__), "..", "addon", "config.yaml")) as f:
        assert yaml.safe_load(f)["version"] == __version__        # bump both together


def test_floors_rooms_and_pictures(tmp_path):
    from mira import web
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 10
    raw = {"image": "user", "size": [100, 60], "rooms": {"Living": [0, 0, 50, 30], "Gym": [0, 0, 40, 30]},
           "floors": [{"name": "Ground", "y": 0}, {"name": "Up", "y": 3}],
           "room_floors": {"Gym": 1, "Living": 0, "Nowhere": 1}, "ap_floors": {"aa:bb": 1, "udr": 0}}
    v = validate(raw)                                                 # a room no longer on the plan is dropped
    assert "Nowhere" not in v["room_floors"]
    assert v["floors"] == [{"name": "Ground", "y": 0}, {"name": "Up", "y": 3}]
    assert v["room_floors"] == {"Gym": 1} and v["ap_floors"] == {"aa:bb": 1}   # floor 0 is the default
    with pytest.raises(ValueError):
        validate({**raw, "room_floors": {"Gym": 2}})                  # no such floor
    assert "floors" not in validate({**raw, "floors": [{"name": "Only", "y": 0}], "room_floors": {}, "ap_floors": {}})
    s = LayoutStore(str(tmp_path))
    s.save_image(png); s.save_image(png, 1)
    cur = s.save(raw)
    assert cur["floors"][1]["image_url"].startswith("api/floorplan?floor=1&")
    assert os.path.isfile(tmp_path / "floorplan-1.png")
    s.save({**raw, "floors": [], "room_floors": {}, "ap_floors": {}})   # back to one floor: the upper picture goes
    assert not os.path.isfile(tmp_path / "floorplan-1.png") and os.path.isfile(tmp_path / "floorplan.png")
    assert web._floor({"floor": "1"}) == 1 and web._floor({}) == 0 and web._floor({"floor": "x"}) == -1
    with pytest.raises(ValueError):
        s.save_image(png, -1)


def test_a_model_sent_in_pieces(tmp_path):
    s = LayoutStore(str(tmp_path))
    glb = b"glTF" + bytes(range(256)) * 40
    parts = [glb[i:i + 3000] for i in range(0, len(glb), 3000)]
    off = 0
    for i, p in enumerate(parts):
        done = s.save_model_part(p, off, len(glb))
        off += len(p)
        assert done == (i == len(parts) - 1)
        assert os.path.isfile(tmp_path / "model.glb") == done
    assert open(tmp_path / "model.glb", "rb").read() == glb
    with pytest.raises(ValueError, match="out of order"):
        s.save_model_part(parts[1], 3000, len(glb))          # no first piece for this upload
    with pytest.raises(ValueError, match="binary glTF"):
        s.save_model_part(b"nope", 0, 10)


def test_a_piece_sent_twice_is_kept_once(tmp_path):
    s = LayoutStore(str(tmp_path))
    glb = b"glTF" + b"x" * 96
    assert not s.save_model_part(glb[:50], 0, 100)
    assert not s.save_model_part(glb[50:80], 50, 100)
    assert not s.save_model_part(glb[50:80], 50, 100)       # the retry of a stalled piece
    assert s.save_model_part(glb[80:], 80, 100)
    assert open(tmp_path / "model.glb", "rb").read() == glb


def test_a_device_put_on_a_floor_by_hand():
    raw = {"rooms": {"Living": [0, 0, 50, 30], "Gym": [0, 0, 40, 30]}, "floors": [{"name": "A", "y": 0}, {"name": "B", "y": 3}],
           "room_floors": {"Gym": 1}, "dev_floors": {"10:20:30:00:00:01": 0, "10:20:30:00:00:02": 1}}
    assert validate(raw)["dev_floors"] == {"10:20:30:00:00:01": 0, "10:20:30:00:00:02": 1}   # floor 0 kept: it overrides the room's


def test_the_page_can_report_how_long_the_3d_home_took(caplog):
    import json
    import logging

    from mira.web import Request, handle
    post = lambda body, ctype="application/json": handle(None, Request("POST", "/api/loadtime", {}, ctype, body))   # noqa: E731
    good = {"total": 9.5, "wait": 0.4, "download": 5, "unpack": 3, "draw": 1.1, "size": 26.7e6, "cached": False,
            "complete": 12, "moved": 3, "fps": 41.6, "freeze": 0.12}
    with caplog.at_level(logging.INFO, "mira.web"):
        assert post(json.dumps(good).encode()).code == 200
    assert "3D home shown in 9.5 s (every detail in 12.0) on a computer" in caplog.text and "26.7 MB" in caplog.text
    assert "moved for 3.0 s at 42 frames a second, longest freeze 0.12 s" in caplog.text
    assert "in the background" not in caplog.text and "asked for" not in caplog.text
    assert "batches" not in caplog.text                         # a page from before 0.4.5, still open
    with caplog.at_level(logging.INFO, "mira.web"):
        assert post(json.dumps({**good, "shaders": 0.44, "batches": 10, "batching": 7.31}).encode()).code == 200
    assert "first picture 1.1 (shaders 0.4, then 10 batches of parts in 7.3); " in caplog.text
    with caplog.at_level(logging.INFO, "mira.web"):
        assert post(json.dumps({**good, "hidden": True, "tries": 3}).encode()).code == 200
    assert "in the background" in caplog.text and "asked for 3 times" in caplog.text
    n = len(caplog.records)
    for bad in (b"{}", b"[]", b"junk", json.dumps({**good, "total": "x\nfake line"}).encode()):
        assert post(bad).code == 400
    assert post(json.dumps(good).encode(), "text/plain").code == 400
    assert len(caplog.records) == n
