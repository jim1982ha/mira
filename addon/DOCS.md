# MIRA

Room-by-room motion and presence from the Wi-Fi signals your UniFi router
already measures, with a live 2D / 3D floor plan, a timeline and replay.

## Setup

1. Create a **local** UniFi OS user with view-only access and no 2FA.
2. Enter your console's address and that login below (`unifi_host`,
   `unifi_username`, `unifi_password`) and start the add-on.
3. Open **MIRA** from the sidebar, then Settings (the sliders button):
   - **Devices → Find on your network** lists your Wi-Fi clients with a
     recommendation. Add the always-on ones that never move. Motion and
     presence sensors (cameras, radars, Wi-Fi sensing boards) are added on
     the same tab.
   - **Floor plan** opens the editor: import a picture or a 3D model of your
     home, draw the rooms and place the devices (from the model, by MIRA,
     or by hand). Nothing is written until you press Save.
4. Leave the rooms empty and press the calibrate icon, a house with a signal in it (10 minutes to 12 hours; a
   long one that spans the evening or the night learns more). **End now** ends it early. Don't update or restart the add-on, or import a
   backup, while it runs: that stops it (the previous calibration stays).
   Saving settings is fine.

A camera or motion sensor that false alarms on its own (outdoors: plants,
rain, headlights) can be set to **Needs a second sign** in its settings: a
blip then counts only if, within 2 minutes, it fires again, another sensor
of the room fires, or the room's Wi-Fi goes over its threshold. One that
keeps firing alone (plants or traffic in view) then counts only with another
sign, for the next 6 hours too if the room has another sensor.

A single Wi-Fi device needs a clear change to fill a room by itself; a smaller one
counts when a sensor or a second device in the room agrees.

In Settings → Detection, **Weak devices** keeps devices with a weak signal
(−67 dBm or weaker by default) from flagging a room alone, and **Rain** (a
rain sensor and your outdoor rooms) makes outdoor Wi-Fi devices need twice
the change while it rains.

The Live view says who is where in one sentence, over a 2D / 3D plan. Under it: the
whole home's timeline with replay, and every room with its own. Click a room for the
reasons, or **Devices**, **Events** or **Week** in the top bar: a side panel slides
over the plan. The button right of **Display** stops or starts the 3D view turning by
itself; the MIRA logo explains the drawing. Orange is
movement, green a room in use, red a fault; a thin amber line is a signal that changes too little to count. The last button of the top bar opens the
**wall view**: the home's state in large letters with the rooms under it, the time and the plan in full screen, for a wall
tablet (Esc leaves it); its **Replay** button plays, pauses and rewinds the day. On a phone, Calibrate is in Settings → Detection.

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
