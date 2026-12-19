"""Export / import of everything MIRA was set up with (mira/backup.py and its routes)."""
import io
import json
import os
import zipfile

import pytest

from mira import backup
from mira.history import History
from mira.layout import LayoutStore
from mira.web import Deps, Request, Shared, handle

CONFIG = """unifi:
  host: 192.168.1.1
  password: hunter2
homeassistant:
  url: http://192.168.1.10:8123
  token: abc
anchors:
  - {mac: "aa:00:00:00:00:01", name: TV, zone: Living Room}
  - {mac: "aa:00:00:00:00:02", name: Plug, zone: Bedroom, sensor: {kind: radar, motion_entity: binary_sensor.bed}}
phones:
  - {mac: "aa:00:00:00:00:09", name: My phone}
"""
PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 64
GLB = b"glTF" + b"\0" * 64


def _home(root):
    """A set-up MIRA: config, plan image + 3D model, baselines, history with one event."""
    cfg_dir, state = root / "config", root / "data"
    cfg_dir.mkdir()
    state.mkdir()
    (cfg_dir / "config.yaml").write_text(CONFIG)
    lay = LayoutStore.default()                                        # the sample plan, as if uploaded
    lay.update(image="user", model="user", model_frame=[0, 0, 1000, 0])
    (state / "layout.json").write_text(json.dumps(lay))
    (state / "floorplan.png").write_bytes(PNG)
    (state / "model.glb").write_bytes(GLB)
    (state / "calibration.json").write_text(json.dumps({"aa:00:00:00:00:01": {"std": 0.5, "mean": -55}}))
    (state / "baseline.json").write_text(json.dumps({"aa:00:00:00:00:01": {"ap": [[1, 0.5, -55]]}}))
    h = History(str(state / "history.db"))
    with h.lock:
        h.db.execute("INSERT INTO events (t, kind, zone, detail) VALUES (?,?,?,?)", (1000.0, "enter", "Bedroom", "x"))
        h.db.execute("INSERT INTO activity (minute, zone, motion_s, occ_s, max_score) VALUES (20, 'Bedroom', 5, 60, 2)")
        h.db.commit()
    return str(cfg_dir / "config.yaml"), str(state), h


def test_round_trip_restores_everything(tmp_path):
    cfg, state, h = _home(tmp_path)
    data = backup.export(cfg, state, h, now=0)
    names = set(zipfile.ZipFile(io.BytesIO(data)).namelist())
    assert names == {"manifest.json", "config.yaml", "layout.json", "floorplan.png", "model.glb",
                     "calibration.json", "baseline.json", "history.db"}
    text = zipfile.ZipFile(io.BytesIO(data)).read("config.yaml").decode()
    assert "hunter2" not in text and "abc" not in text and "192.168.1.10" in text   # no secrets, addresses kept

    # the home changes completely afterwards
    open(cfg, "w").write("anchors: [{mac: 'bb:00:00:00:00:01', name: Other, zone: Attic}]\n")
    for n in ("floorplan.png", "model.glb", "calibration.json"):
        os.remove(os.path.join(state, n))
    with h.lock:
        h.db.execute("DELETE FROM events")
        h.db.commit()

    summary, files = backup.check(data)
    assert summary["devices"] == 2 and summary["phones"] == 1 and summary["sensors"] == 1
    assert summary["rooms"] == ["Bedroom", "Living Room"] and summary["home_assistant"] == "http://192.168.1.10:8123"
    assert summary["floor_plan"] == "own image" and summary["model"] == "own 3D model"
    assert summary["calibrated_devices"] == 1 and summary["history"]["events"] == 1
    folder = backup.stage(files, os.path.join(state, "import-staging"))
    keep = backup.install(folder, cfg, state, h, now=0)

    assert "TV" in open(cfg).read() and "Attic" not in open(cfg).read()
    assert open(os.path.join(state, "floorplan.png"), "rb").read() == PNG
    assert open(os.path.join(state, "model.glb"), "rb").read() == GLB
    assert json.load(open(os.path.join(state, "calibration.json")))["aa:00:00:00:00:01"]["mean"] == -55
    assert h.db.execute("SELECT detail FROM events").fetchall() == [("x",)]          # into the live history
    assert "Attic" in open(os.path.join(keep, "config.yaml")).read()                  # the previous files are kept
    assert not os.path.exists(folder)


def test_import_removes_what_the_backup_does_not_have(tmp_path):
    cfg, state, h = _home(tmp_path)
    os.remove(os.path.join(state, "model.glb"))
    data = backup.export(cfg, state, None)                                            # no history either
    open(os.path.join(state, "model.glb"), "wb").write(GLB)                           # added after the export
    _, files = backup.check(data)
    backup.install(backup.stage(files, os.path.join(state, "st")), cfg, state, h)
    assert not os.path.exists(os.path.join(state, "model.glb"))
    assert h.db.execute("SELECT count(*) FROM events").fetchone()[0] == 1             # history left as it was


@pytest.mark.parametrize("make,why", [
    (lambda d: b"not a zip", "not a MIRA backup"),
    (lambda d: _rezip(d, extra={"../evil": b"x"}), "Unexpected file"),
    (lambda d: _rezip(d, drop="manifest.json"), "no MIRA manifest"),
    (lambda d: _rezip(d, extra={"config.yaml": b"anchors: [{name: x}]\n"}), "config.yaml in the backup is not valid"),
    (lambda d: _rezip(d, extra={"model.glb": b"nope"}), "not a valid 3D model"),
    (lambda d: _rezip(d, extra={"manifest.json": json.dumps({"app": "MIRA", "format": 99}).encode()}), "newer MIRA"),
])
def test_bad_backups_are_refused(tmp_path, make, why):
    cfg, state, h = _home(tmp_path)
    with pytest.raises(ValueError, match=why):
        backup.check(make(backup.export(cfg, state, h)))


def _rezip(data, drop=None, extra=None):
    src, buf = zipfile.ZipFile(io.BytesIO(data)), io.BytesIO()
    extra = extra or {}
    with zipfile.ZipFile(buf, "w") as z:
        for n in src.namelist():
            if n != drop and n not in extra:
                z.writestr(n, src.read(n))
        for n, b in extra.items():
            z.writestr(n, b)
    return buf.getvalue()


def test_routes(tmp_path):
    cfg, state, h = _home(tmp_path)
    d = Deps(Shared(), h, LayoutStore(state), None, cfg)
    r = handle(d, Request("GET", "/api/export", {}))
    assert r.code == 200 and r.ctype == "application/zip"
    assert "history.db" not in zipfile.ZipFile(io.BytesIO(handle(d, Request("GET", "/api/export", {"history": "0"})).body)).namelist()
    r = handle(d, Request("POST", "/api/import", {}, "application/zip", r.body))
    assert r.code == 200 and json.loads(r.body)["summary"]["devices"] == 2 and d.shared.take_install() is None   # only looked
    assert handle(d, Request("POST", "/api/import", {}, "application/zip", b"junk")).code == 400
    r = handle(d, Request("POST", "/api/import", {"apply": "1"}, "application/zip", handle(d, Request("GET", "/api/export", {})).body))
    folder, path, st = d.shared.take_install()
    assert r.code == 200 and path == cfg and st == state and os.path.isfile(os.path.join(folder, "config.yaml"))



def test_a_backup_carries_every_floors_picture(tmp_path):
    cfg, state, h = _home(tmp_path)
    lay = json.loads(open(os.path.join(state, "layout.json")).read())
    room = next(iter(lay["rooms"]))
    lay.update(floors=[{"name": "Ground", "y": 0}, {"name": "Up", "y": 3}], room_floors={room: 1})
    open(os.path.join(state, "layout.json"), "w").write(json.dumps(lay))
    open(os.path.join(state, "floorplan-1.png"), "wb").write(PNG)
    data = backup.export(cfg, state, h, now=0)
    assert "floorplan-1.png" in zipfile.ZipFile(io.BytesIO(data)).namelist()
    summary, files = backup.check(data)
    assert summary["floors"] == 2 and "floorplan-1.png" in files
    with pytest.raises(ValueError, match="two pictures for the same floor"):
        backup.check(_rezip(data, extra={"floorplan-1.webp": b"RIFF1234WEBPxxxx"}))
