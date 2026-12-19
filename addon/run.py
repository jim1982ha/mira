"""Start MIRA inside Home Assistant.

The add-on options (passwords and tokens) become the environment variables MIRA
reads. Home Assistant is reached through the Supervisor, and the Mosquitto add-on,
if installed, gives the MQTT address and login. On the first start a small
config.yaml is written to the add-on's config folder; Settings edits it from then on.
"""
import json
import os
import urllib.request

CONFIG = "/config/config.yaml"
OPTIONS = {"unifi_host": "UNIFI_HOST", "unifi_username": "UNIFI_USERNAME", "unifi_password": "UNIFI_PASSWORD",
           "mqtt_username": "MQTT_USERNAME", "mqtt_password": "MQTT_PASSWORD",
           "udr_ssh_password": "UDR_SSH_PASSWORD", "ha_token": "HA_TOKEN"}


def options() -> dict:
    try:
        with open("/data/options.json") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def mqtt_service() -> dict:
    token = os.environ.get("SUPERVISOR_TOKEN")
    if not token:
        return {}
    req = urllib.request.Request("http://supervisor/services/mqtt", headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.load(r).get("data") or {}
    except Exception:            # no Mosquitto add-on: MQTT is set up by hand in config.yaml
        return {}


def first_config(mqtt: dict) -> str:
    host = mqtt.get("host", "")
    return f"""# MIRA configuration. Edit it from the dashboard (Settings) or by hand.
# Passwords and tokens go in the add-on's Configuration tab, never here.
source: api
poll_interval_s: 5

unifi:                       # the console address is the add-on option unifi_host
  site: default
  verify_ssl: false

# Wi-Fi devices that never move, with their room. Add them from Settings > Find devices.
anchors: []

phones: []

mqtt:
  enabled: {"true" if host else "false"}
  host: "{host}"
  port: {mqtt.get("port", 1883)}
"""


def main():
    opts = options()
    for key, env in OPTIONS.items():
        if opts.get(key):
            os.environ[env] = str(opts[key])
    mqtt = mqtt_service()
    if mqtt and not opts.get("mqtt_username"):
        os.environ.setdefault("MQTT_USERNAME", str(mqtt.get("username", "")))
        os.environ.setdefault("MQTT_PASSWORD", str(mqtt.get("password", "")))
        os.environ["MIRA_MQTT_FROM_ADDON"] = "1"
    if not os.path.exists(CONFIG):
        os.makedirs(os.path.dirname(CONFIG), exist_ok=True)
        with open(CONFIG, "w") as f:
            f.write(first_config(mqtt))
    os.chdir("/app")
    os.execvp("python", ["python", "-m", "mira", "-c", CONFIG, "run"])


if __name__ == "__main__":
    main()
