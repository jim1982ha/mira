import json
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

from mira.config import HomeAssistantConfig
from mira.csi import CsiHub, CsiNode, HaCsiReader
from mira.homeassistant import HomeAssistant

STATES = {
    "binary_sensor.esphome_web_445566_presence_detected": "on",
    "binary_sensor.esphome_web_445566_presence_moving": "on",
    "binary_sensor.athom_presence": "off",
}


class FakeHA(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get("Authorization") != "Bearer tok":
            self.send_response(401); self.end_headers(); return
        ent = self.path.rsplit("/", 1)[-1]
        if ent not in STATES:
            self.send_response(404); self.end_headers(); return
        body = json.dumps({"entity_id": ent, "state": STATES[ent]}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


def _ha(srv, token="tok"):
    return HomeAssistant(HomeAssistantConfig(url=f"http://127.0.0.1:{srv.server_port}", token=token))


def test_ha_reader_radar_moving():
    srv = HTTPServer(("127.0.0.1", 0), FakeHA)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    nodes = [CsiNode(name="Office C6", zone="Office", kind="radar",
                     motion_entity="binary_sensor.esphome_web_445566_presence_detected",
                     moving_entity="binary_sensor.esphome_web_445566_presence_moving"),
             CsiNode(name="Athom", zone="Living Room", kind="radar", motion_entity="binary_sensor.athom_presence")]
    hub = CsiHub(nodes)
    r = HaCsiReader(hub, _ha(srv), interval_s=0.1)
    try:
        for _ in range(50):
            snap = hub.snapshot(time.time())
            if snap["Office C6"]["online"] and snap["Athom"]["online"]:
                break
            time.sleep(0.05)
        assert snap["Office C6"]["motion"] is True and snap["Office C6"]["moving"] is True
        assert snap["Athom"]["motion"] is False and snap["Athom"]["moving"] is None
    finally:
        r.close(); srv.shutdown()


def test_missing_entity_is_offline_not_clear():
    """A renamed / missing entity must not read as "off": the sensor shows offline and names it."""
    srv = HTTPServer(("127.0.0.1", 0), FakeHA)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    nodes = [CsiNode(name="Gone", zone="Office", kind="radar", motion_entity="binary_sensor.renamed_presence"),
             CsiNode(name="Half", zone="Office", kind="radar",
                     motion_entity="binary_sensor.athom_presence", moving_entity="binary_sensor.renamed_moving")]
    hub = CsiHub(nodes)
    r = HaCsiReader(hub, _ha(srv), interval_s=0.1)
    try:
        for _ in range(50):
            snap = hub.snapshot(time.time())
            if snap["Gone"]["missing"] and snap["Half"]["online"]:
                break
            time.sleep(0.05)
        assert snap["Gone"]["online"] is False and snap["Gone"]["motion"] is None
        assert snap["Gone"]["missing"] == ["binary_sensor.renamed_presence"]
        assert snap["Half"]["online"] and snap["Half"]["moving"] is None
        assert snap["Half"]["missing"] == ["binary_sensor.renamed_moving"]
    finally:
        r.close(); srv.shutdown()


def test_a_sensor_says_what_type_it_is():
    from mira.csi import CsiNode, sensor_type
    assert sensor_type(CsiNode(name="a", zone="Hall", kind="radar", moving_entity="binary_sensor.hall_motion")) == "motion"
    assert sensor_type(CsiNode(name="b", zone="Hall", kind="radar", motion_entity="binary_sensor.hall_presence")) == "presence"
    assert sensor_type(CsiNode(name="c", zone="Hall", kind="radar", motion_entity="binary_sensor.x",
                               moving_entity="binary_sensor.y")) == "presence"
    assert sensor_type(CsiNode(name="d", zone="Hall", kind="csi", motion_entity="binary_sensor.z")) == "wifi"
