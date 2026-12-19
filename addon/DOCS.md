# MIRA

Room-by-room motion and presence from the Wi-Fi signals your UniFi router
already measures, with a live 2D / 3D floor plan, a timeline and replay.

## Setup

1. Create a **local** UniFi OS user with view-only access and no 2FA.
2. Enter your console's address and that login below (`unifi_host`,
   `unifi_username`, `unifi_password`) and start the add-on.
3. Open **MIRA** from the sidebar, then Settings (gear):
   - **Find devices** lists your Wi-Fi clients with a recommendation. Add the
     always-on ones that never move.
   - **Floor plan** opens the editor: import a picture or a 3D model of your
     home and draw the rooms.
4. Leave the rooms empty and press **Calibrate**.

## Options

| option | what |
|---|---|
| `unifi_host` | your UniFi console's address (UDR, UDM, UCG, Cloud Key...) |
| `unifi_username`, `unifi_password` | the local UniFi login (required) |
| `mqtt_username`, `mqtt_password` | only if you don't use the Mosquitto add-on |
| `ha_token` | only if `homeassistant.url` in `config.yaml` points to another Home Assistant |
| `udr_ssh_password` | only for `source: ssh` (root SSH on the router) |

Home Assistant is reached through the Supervisor, and the Mosquitto broker
add-on, when installed, gives its address and login automatically. Sensors
appear in Home Assistant through MQTT discovery (`binary_sensor.<room>_wifi_motion`,
`binary_sensor.<room>_wifi_occupied`, ...).

Everything else (devices, rooms, detection) is edited in the dashboard and
saved in `config.yaml`, in the add-on's config folder (`/addon_configs/<id>_mira/`).

Full documentation: https://github.com/jim1982ha/mira
