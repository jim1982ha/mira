"""Optional sensor extras: Wi-Fi sensing (ESPectre) and radar positions.

Both are generic (recognised from Home Assistant entities, never by board) and optional:
MIRA must behave exactly as before without them, and when the sensor drops out."""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from mira import layout, roomstate, settings
from mira.config import Anchor, DetectorConfig, HomeAssistantConfig
from mira.csi import CsiHub, CsiNode, HaCsiReader, parse_targets, target_pairs, wifi_health
from mira.detector import LINK_HOLD_MAX_S, Detector
from mira.discover import sensor_suggestion
from mira.homeassistant import HomeAssistant, merge_devices

RADAR = dict(kind="radar", motion_entity="binary_sensor.r_presence", wifi_motion_entity="binary_sensor.r_wifi_motion",
             wifi_rate_entity="sensor.r_csi_rate", wifi_status_entity="sensor.r_wifi_status",
             target_entities="sensor.r_target_1_x sensor.r_target_1_y sensor.r_target_2_x sensor.r_target_2_y")


def _det(zone="Living Room"):
    return Detector([], DetectorConfig(hold_s=60), extra_zones=[zone])


def _explain(state, zone="Living Room"):
    state = {**state, "threshold": 3.0, "detector": {"hold_s": 60}}
    for n in state["csi"].values():
        n["now"] = ""
    return roomstate.explain(zone, state, state["t"])


# ---------------------------------------------------------------- Wi-Fi sensing
def test_wifi_sensing_alone_never_starts_presence():
    hub = CsiHub([CsiNode("Board", "Living Room", **RADAR)])
    det = _det()
    hub.set("Board", motion=False, wifi=True, rate=50.0, status="motion", t=10)
    s = det.evaluate(10, hub.snapshot(10))
    z = s["zones"]["Living Room"]
    assert not z["motion"] and not z["occupied"] and z["link_alone"]
    assert any("nothing else in this room agrees" in line for line in _explain(s))


def test_wifi_sensing_keeps_a_flagged_room_going_but_not_forever():
    hub = CsiHub([CsiNode("Board", "Living Room", **RADAR)])
    det = _det()
    hub.set("Board", motion=True, wifi=True, rate=50.0, t=0)        # the radar sees someone
    z = det.evaluate(0, hub.snapshot(0))["zones"]["Living Room"]
    assert z["motion"] and z["link_motion"]
    t = 0
    hub.set("Board", motion=False, wifi=True, t=1)                  # radar lost them; Wi-Fi still senses movement
    while t < LINK_HOLD_MAX_S - 10:
        t += 10
        hub.set("Board", wifi=True, t=t)
        z = det.evaluate(t, hub.snapshot(t))["zones"]["Living Room"]
        assert z["occupied"] and z["link_motion"], t
    t = int(LINK_HOLD_MAX_S) + 70                                   # cap reached, then the hold runs out
    for tt in range(int(LINK_HOLD_MAX_S), t + 1, 10):
        hub.set("Board", wifi=True, t=tt)
        z = det.evaluate(tt, hub.snapshot(tt))["zones"]["Living Room"]
    assert not z["occupied"] and z["link_alone"]


@pytest.mark.parametrize("status,rate,why", [("calibrating", 50.0, "is calibrating"), ("no signal", 50.0, "has no signal"),
                                             ("quiet", 4.0, "only 4 Wi-Fi readings a second")])
def test_unhealthy_wifi_sensing_is_ignored_and_said(status, rate, why):
    hub = CsiHub([CsiNode("Board", "Living Room", **RADAR)])
    det = _det()
    hub.set("Board", motion=True, wifi=True, rate=rate, status=status, t=5)   # radar sees someone, Wi-Fi unusable
    s = det.evaluate(5, hub.snapshot(5))
    z = s["zones"]["Living Room"]
    assert not z["link_motion"] and why in z["wifi_issue"]
    assert any(why in line and "ignored" in line for line in _explain(s))
    assert wifi_health("quiet", 50.0) == "" and wifi_health(None, None) == ""


# ---------------------------------------------------------------- radar positions
def test_targets_in_metres_and_empty_slots_dropped():
    assert target_pairs("a b, c d e") == [("a", "b"), ("c", "d")]
    assert parse_targets([("-652", "3436"), ("0", "0"), ("unavailable", "1")]) == [[-0.652, 3.436]]


class FakeHA(BaseHTTPRequestHandler):
    states = {"binary_sensor.r_presence": "on", "binary_sensor.r_wifi_motion": "off", "sensor.r_csi_rate": "50.4",
              "sensor.r_wifi_status": "quiet", "sensor.r_target_1_x": "-652", "sensor.r_target_1_y": "3436",
              "sensor.r_target_2_x": "0", "sensor.r_target_2_y": "0"}

    def do_GET(self):
        ent = self.path.rsplit("/", 1)[-1]
        if ent not in self.states:
            self.send_response(404); self.end_headers(); return
        body = json.dumps({"entity_id": ent, "state": self.states[ent]}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(body)

    def log_message(self, *a):
        pass


def test_reader_gets_targets_and_wifi_health_then_drops_them_when_stale():
    srv = HTTPServer(("127.0.0.1", 0), FakeHA)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    hub = CsiHub([CsiNode("Board", "Living Room", **RADAR)])
    r = HaCsiReader(hub, HomeAssistant(HomeAssistantConfig(url=f"http://127.0.0.1:{srv.server_port}", token="t")), interval_s=0.1)
    try:
        for _ in range(60):
            snap = hub.snapshot(time.time())["Board"]
            if snap.get("targets"):
                break
            time.sleep(0.05)
        assert snap["targets"] == [[-0.652, 3.436]] and snap["wifi_motion"] is False
        assert snap["wifi_rate"] == 50.4 and snap["wifi_issue"] == ""
    finally:
        r.close(); srv.shutdown()
    later = hub.snapshot(time.time() + 60)["Board"]                  # the sensor drops out
    assert later["online"] is False and later["targets"] is None and later["wifi_motion"] is None


# ---------------------------------------------------------------- without any of it
def test_plain_sensors_and_no_sensors_carry_no_extras():
    hub = CsiHub([CsiNode("Athom", "Office", kind="radar", motion_entity="binary_sensor.a_occupancy")])
    hub.set("Athom", motion=True, t=1)
    n = hub.snapshot(1)["Athom"]
    assert "targets" not in n and "wifi_motion" not in n
    det = Detector([Anchor("aa:00:00:00:00:01", "TV", "Office")], DetectorConfig(), extra_zones=["Office"])
    for s in (det.evaluate(1, hub.snapshot(1)), det.evaluate(2, None)):
        z = s["zones"]["Office"]
        assert not z["link_motion"] and not z["link_alone"] and z["wifi_issue"] == ""


# ---------------------------------------------------------------- recognised from Home Assistant
def test_find_devices_recognises_wifi_sensing_and_positions_by_entities():
    binary = [["binary_sensor.x_presence_detected", "occupancy"], ["binary_sensor.x_presence_moving", "motion"],
              ["binary_sensor.x_presence_wifi_motion", "motion"]]
    sensors = [["sensor.x_presence_wifi_csi_rate", "pps"], ["sensor.x_presence_wifi_status", ""],
               ["sensor.x_target_1_x", "mm"], ["sensor.x_target_1_y", "mm"], ["sensor.x_target_2_x", "mm"],
               ["sensor.x_target_2_y", "mm"], ["sensor.x_temperature", "°C"]]
    assert sensor_suggestion(binary, sensors) == {
        "kind": "radar", "motion_entity": "binary_sensor.x_presence_detected", "moving_entity": "binary_sensor.x_presence_moving",
        "target_entities": "sensor.x_target_1_x sensor.x_target_1_y sensor.x_target_2_x sensor.x_target_2_y",
        "wifi_motion_entity": "binary_sensor.x_presence_wifi_motion", "wifi_rate_entity": "sensor.x_presence_wifi_csi_rate",
        "wifi_status_entity": "sensor.x_presence_wifi_status"}
    # an ESPectre board on its own: a Wi-Fi sensing sensor
    assert sensor_suggestion([["binary_sensor.p_wifi_motion", "motion"]], [["sensor.p_wifi_csi_rate", "pps"]]) == {
        "kind": "csi", "motion_entity": "binary_sensor.p_wifi_motion", "wifi_rate_entity": "sensor.p_wifi_csi_rate"}
    # a Wi-Fi motion entity without a packet rate is not taken for ESPectre
    assert sensor_suggestion([["binary_sensor.p_wifi_motion", "motion"]], []) is None
    rows = merge_devices([{"mac": "m", "binary": [], "sensors": [["sensor.a", "mm"]]},
                          {"mac": "m", "binary": [], "sensors": [["sensor.a", "mm"], ["sensor.b", "pps"]]}])
    assert rows["m"]["sensors"] == [["sensor.a", "mm"], ["sensor.b", "pps"]]


# ---------------------------------------------------------------- saved settings and plan
def test_settings_accept_the_extras_and_check_them():
    out = settings._sensor({**RADAR, "target_entities": "sensor.r_target_1_x, sensor.r_target_1_y"}, "Board")
    assert out["target_entities"] == "sensor.r_target_1_x sensor.r_target_1_y"
    assert out["wifi_rate_entity"] == "sensor.r_csi_rate"
    with pytest.raises(ValueError, match="pairs"):
        settings._sensor({**RADAR, "target_entities": "sensor.a sensor.b sensor.c"}, "Board")
    with pytest.raises(ValueError, match="entity id"):
        settings._sensor({**RADAR, "wifi_rate_entity": "not an id"}, "Board")


def test_layout_keeps_radar_direction_and_plan_width():
    lay = layout.validate({"rooms": {}, "radars": {"10:20:30:44:55:66": [-30, True]}, "meters_wide": 11.2})
    assert lay["radars"] == {"10:20:30:44:55:66": [330.0, 1]} and lay["meters_wide"] == 11.2
    assert "meters_wide" not in layout.validate({"rooms": {}})
    with pytest.raises(ValueError):
        layout.validate({"rooms": {}, "radars": {"x": [10]}})
