# MIRA · Motion & Indoor Radio Analytics

Room-by-room motion and presence detection from the Wi-Fi signals your **UniFi**
router already measures, with no extra hardware. MIRA publishes Home Assistant
sensors over MQTT and has a live dashboard with a 2D / 3D floor plan, a timeline
and replay.

It runs as a **Home Assistant add-on** or as a plain **Docker container**.

![MIRA on a laptop](mira/static/screenshots/desktop.png)

## What it can and can't do

Projects such as ESPectre or RuView read *Channel State Information* (CSI):
amplitude and phase for every Wi-Fi subcarrier, many times a second. **UniFi
firmware doesn't expose CSI**, so true CSI sensing (breathing, counting people,
poses) isn't possible on a UniFi router.

What UniFi *does* give you is the **signal strength (RSSI) of each wireless
client**. MIRA uses that:

* Pick a few **anchors**: always-on Wi-Fi devices that never move (TV, smart
  plug, IR blaster, speaker). Ideally the area you want to watch lies between
  them and the router or access point.
* In an empty room their signal is very stable (±0.5 dB).
* A person **moving** through the path causes multipath swings, so the
  variance rises.
* A person **standing still** in the path absorbs signal, so the mean drops.
* Both are scored against a baseline taken from the empty room, per room.

It's coarser than CSI: expect reliable "someone is moving in that room"
signals and less reliable detection of a person sitting or lying still. It
works best with 2+ anchors per room. For still people, add a presence radar
(mmWave): MIRA combines radar and CSI sensors from Home Assistant with the
Wi-Fi results (see *CSI and radar sensors*).

## Install

### Option 1: Home Assistant add-on

1. In Home Assistant: **Settings → Add-ons → Add-on store → ⋮ → Repositories**,
   add `https://github.com/jim1982ha/mira` and close.
2. Find **MIRA** in the store, open it and press **Install**. The first install
   builds the image on your Home Assistant machine and takes a few minutes.
3. In the add-on's **Configuration** tab, enter your UniFi console's address
   and login (see *UniFi account* below). MQTT and Home Assistant are set up for you:
   * Home Assistant is reached through the Supervisor, no token needed.
   * If the **Mosquitto broker** add-on is installed, its address and login
     are used automatically. Otherwise set `mqtt:` in `config.yaml` and the
     MQTT login in the Configuration tab.
4. **Start** the add-on and open **MIRA** in the sidebar (turn on *Show in
   sidebar*).
5. Continue with *First steps*.

The add-on keeps its `config.yaml` in its own config folder
(`/addon_configs/<id>_mira/` from the Samba or SSH add-ons), and the floor
plan, calibration and history in the add-on's data, which Home Assistant
backups include. The dashboard opens inside Home Assistant; port 8099 for
access from outside Home Assistant is off by default (Configuration → Network).

### Option 2: Docker

```bash
git clone https://github.com/jim1982ha/mira.git && cd mira
mkdir config data
cp config.example.yaml config/config.yaml   # then set unifi.host, mqtt.host...
cp .env.example .env                        # passwords and tokens go here
docker compose up -d --build
```

The dashboard is at `http://<server>:8099`. `config/` must stay writable: the
Settings screen saves `config.yaml` there. Secrets come from `.env`, never from
`config.yaml`:

| variable | for |
|---|---|
| `UNIFI_USERNAME`, `UNIFI_PASSWORD` | the UniFi login |
| `UNIFI_HOST` | optional: the console address, instead of `unifi.host` |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | your MQTT broker |
| `HA_TOKEN` | a Home Assistant long-lived token (Profile → Security), with `homeassistant.url` in `config.yaml` |
| `UDR_SSH_PASSWORD` | only for `source: ssh` |

## First steps

1. **UniFi account:** in UniFi OS, create a *local* user with view-only
   access and no 2FA (cloud / SSO accounts can't log in to the local API).
   MIRA needs your console's address (UDR, UDM, UCG, Cloud Key...): the
   add-on option `unifi_host`, or `unifi.host` in `config.yaml` with Docker.
2. **Find devices:** Settings (the sliders button) → **Devices** → **Find devices** lists every Wi-Fi
   client UniFi sees, joined with Home Assistant (name, area, model), with a
   recommendation: good anchor, possible, not suitable, or phone. **Add** the
   good ones; their room comes from Home Assistant.
3. **Floor plan:** Settings → **Floor plan**. Import a
   picture or a 3D model (.glb) of your home, draw and name the rooms, and
   place the router and devices. Until then each room is drawn as a plain
   box; *Sample plan* in the editor gives a starting point.
4. **Calibrate:** leave the rooms empty and press the calibrate icon (a house with a signal in it,
   in the top bar), then *The whole home*. 10 minutes is a good
   start; choose any length up to 12 hours. *When* matters more than how long: signals
   can be calm in the day and restless in the evening, so a long one that spans such
   hours teaches MIRA more. **End now** ends one early and can keep what it learnt
   (from 5 minutes on). Pick one room instead to calibrate it while you are in
   another. Without a calibration MIRA learns a baseline on its own, but a deliberate
   one is better. Calibrate again after moving furniture or devices.
   **What stops a calibration:** restarting MIRA (an add-on update or restart,
   a container rebuild), importing a backup, starting another calibration, or
   a Save in Settings that removes every room being calibrated. A stopped
   calibration learns nothing and keeps the previous one. Anything else,
   including saving other settings or the floor plan, lets it run to its end.

### Command line checks (Docker)

* `docker compose run --rm mira probe --seconds 60` shows what your firmware
  exposes and how often each source gives a new reading (`fresh/s`).
* `docker compose run --rm mira clients --seconds 120 --ping` lists candidate
  anchors with their reading rate and noise.

## Two data sources

| source | how | refresh | use for |
|---|---|---|---|
| `api` | UniFi Network API (`stat/sta`), read-only login | slow (often 10–60 s per client) | room occupancy |
| `ssh` | SSH into the router, reads radio station stats (`iw` or `mca-dump`) | potentially ~1 s | real motion detection |

`api` is the default and needs no change on the router. `ssh` needs SSH turned
on in UniFi OS (Settings → Control Plane → Console) and that login is root on
the router, so only use it if you are comfortable with that.

With `source: api`, MIRA automatically uses settings scaled for the API's
smoothed, integer signal (`motion_threshold: 1.5`, `std_floor_db: 0.35`,
`mean_floor_db: 1.0`, `mean_weight: 1.0`, `min_anchors: 1`, `window_s: 180`).
Any value you set under `detector:` wins. The learned baseline is saved in
`/data/baseline.json`, so a restart doesn't start "Learning" again. Stale
repeats (same packet counter) are dropped, so a slow source can't fake a
"quiet" room.

## Gateways and several access points

MIRA works with any UniFi OS console: UDR, UDM / UDM Pro / UDM SE, UCG Ultra /
UCG Max, UX, Cloud Key, with or without separate UniFi access points.

- **`source: api`** reads each client's signal *and the access point it is
  connected to* (`ap_mac`), and lists your access points from `stat/device`.
  Point `unifi.host` at the console (for example your UCG Ultra). Nothing else
  to configure.
- Each device's signal path is drawn to **its own access point**. Place the
  access points on the floor plan in the editor. APs whose name contains a room
  name ("Office AP") start in that room.
- When a device **roams** to another access point, its signal level changes
  for reasons that have nothing to do with people. MIRA restarts that
  device's window and keeps a separate baseline (and calibration) per access
  point, so roaming doesn't trigger false motion. For the steadiest results,
  pick anchors that stay on one AP (UniFi can lock a client to an AP), and
  calibrate again after changing APs.
- **`source: ssh`** with several radios: list them in `ssh.hosts`. Access
  points use the "Device SSH Authentication" login from UniFi Network
  settings, not the console's root login, so you can set it per host:

  ```yaml
  ssh:
    hosts:
      - {host: 192.168.1.20, name: "Hall AP", username: ubnt-admin, password_env: AP_SSH_PASSWORD}
      - {host: 192.168.1.21, name: "Office AP", username: ubnt-admin, password_env: AP_SSH_PASSWORD}
  ```

  `password_env` names an environment variable (put it in `.env`), so the
  password stays out of `config.yaml`. A console with no WiFi radio (UCG
  Ultra) doesn't need to be listed.

`probe` and `clients` show the access points and, with several, which one each
client is connected to. `MIRA_SIM_APS=3` with `source: simulator` fakes three
access points to try the UI.

## Home Assistant is the reference

Rooms and device names are kept in Home Assistant, not twice. When `rooms_from_ha` is on (the default,
Settings → Detection), every device MIRA knows by its MAC takes the **name and area of its Home Assistant
device**. Change a room in HA and MIRA follows within 10 minutes: it reloads, renames the matching room on
the floor plan and moves that room's history. In Settings those fields are greyed ("from Home Assistant").
Only devices HA doesn't know, or that have no area, keep the room written in `config.yaml`.

Settings → **Devices** → **Find devices** lists every Wi-Fi client UniFi sees, joined with Home Assistant (name, area,
floor, model, presence/moving entities), with a recommendation: good anchor, possible, not suitable, or phone.
**Add** fills in the room and the radar entities from HA. HA's own UniFi integration is not used for
signal data: it does not expose signal strength or readings for wireless clients, so MIRA reads UniFi
directly with its read-only account.

## Using MIRA

### Live view

It answers one question first: **who is where, right now?** A sentence says it
("Movement in the Office. The Hall is also in use. The other 3 rooms are empty."),
over the floor plan (2D or 3D), which has the whole width of the page. Under it:

- **The timeline**: the whole home on one line, with the replay button.
- **The rooms**: every room, always in the same place (floor by floor, by name),
  with its own small timeline and its state, or since when it is empty. They share
  one line; a phone or an upright tablet needs several.

A side panel, closed until you ask for it, slides over the plan (Esc or × closes it):

- **A room** (click it in the bar or on the plan): the reasons in plain words, its last
  visits and its devices. How disturbed its Wi-Fi is, its score and the threshold
  are under *Numbers*.
- **Devices**: every Wi-Fi device and sensor, those that need a look first, with
  a verdict (Working, Learning, Too few readings, Signal never changes...).
  Opening one zooms the plan onto it.
- **Events**: one line per visit ("Office, 1:59 to 2:17 pm, 18 min"). Open it for
  its steps, or to replay it.
- **Week**: the busy hours.

The sentences, room states, explanations and device verdicts are decided by the
server (`roomstate.py`, `devicestate.py`); the page only draws them, so live
view, replay and Home Assistant always agree. A notice shows under the sentence only
when something needs you, and the calibrate icon stands out only until a first calibration.

Each colour has one job: **orange** is movement, **green** is a room in use,
**red** is a fault (a device MIRA can't hear), thin **blue** lines are the
Wi-Fi. A picture of the plan is shown with less colour, so a room in use stands
out. Each device is linked to its access point by a signal path; when someone
crosses it, it swells, bends and turns orange. A thin **amber** path is changing, but not
enough to count as movement. Sensors are hexagons. Each room
shows a figure (1.60 m tall in a 3D model): **walking** when there's movement,
**standing** when the room is still in use, nothing when it's empty. In 3D, the
part of a path hidden behind a wall shows as a faint dashed line. Click the MIRA
logo for what the drawing means.

The plan fills the window; glass buttons, the timeline and the rooms float over it. On a phone
(or a small tablet) a sheet at the bottom shows the home's state and four tabs: **Rooms**,
**Devices**, **Events**, **Week**. Drag it up or tap its handle to open it, half then full; drag it
down, or Android's Back, to lower it. The button with two arrows opens it over the whole screen, and puts
it back as it was; the close button leaves only the tabs, and any tab opens it again. The round buttons on the right are the **Display** menu, the
3D view's slow turn and the wall view. Text follows the size set on the phone, and the glass turns
solid when the phone asks for less transparency or more contrast.

On a computer, the bar at the bottom is the timeline; its **Rooms** button shows every room under it, and
hides them again. They start hidden. Drag the left edge of the side panel to resize it.

**Wall view** (the last button of the top bar): the home's state in large letters
("Movement", "In use", "All quiet", "Nobody is home") with the rooms under it, the time and
the plan, filling the screen, for a wall tablet. Esc or the same button leaves
it. Opening MIRA at `…/#wall` starts in it. **Replay** there opens a rewind button,
play / pause and the last 6 or 24 hours (as chosen beside the timeline) on one line,
all rooms together, to drag along. **Back to live**, or 5 minutes paused without a
touch, returns to now.
In 3D and Visit the home fills the whole screen, with the words and buttons over it.

Be clear about what this shows: signal strength can't locate a person inside
a room or read their pose. The figure is a status indicator, drawn beside the
sensor or camera that last saw someone, else on the most disturbed path; in a 3D model, on the
nearest clear floor, round the furniture. Real pose estimation needs CSI hardware.

### Settings (edit in the dashboard)

The sliders button opens **Settings**, a page of its own: every WiFi device by room
(click one for its name, room and optional radar / CSI sensor), phones, the floor
plan, and detection settings (calibration, how long a room stays occupied,
threshold, source, poll interval, history). **Save** and **Discard** in the top bar
wake up when something changed; *Back to the plan*, or the logo, leaves.
Saving rewrites `config.yaml` (the old one is kept as `config.yaml.bak`) and
Mira reloads in a few seconds, without a restart, and keeps what it learnt
live: a calibration in progress carries on, rooms stay as they were, and the
sensors' memory (which ones keep firing alone) is kept. `config.yaml` stays the one
place where devices are defined: editing it by hand works too.

With Docker, the `/config` volume must be writable for this (no `:ro`). If it is read
only, Settings shows it and opens read-only. Connection addresses (UniFi,
Home Assistant, MQTT) are shown but only editable in the file, because they
receive your passwords and tokens; those stay in `.env` (Docker) or in the
add-on's Configuration tab.

### Floor plan and 3D model (edit in the dashboard)

Settings → **Floor plan**:

- **Import** (also: the sample plan, or removing the picture or model):
  - **A picture**: a PNG, JPEG or WebP of your floor plan (a screenshot from
    Sweet Home 3D, a scan, a photo). It becomes the background of the 2D view.
  - **A 3D model (.glb)**: a binary glTF of your home (Draco compression
    is supported). The 3D view then shows your real model, and MIRA renders a
    top view of it for the 2D plan, so both line up. If the model carries room
    data (`vk_rooms_json`, written by some Home Assistant 3D exporters), the rooms
    and the router position are imported automatically.
- **Devices** and **Rooms** are the two modes, at the top left. The side shows a
  list, then only the options of what you picked. **Undo** and **Redo** (Ctrl + Z,
  Ctrl + Shift + Z) go back to the last save.
- **Devices**: drag the router, access points and devices to where they really
  are. Pick one to choose where its position comes from (the 3D model, MIRA in
  its room, or set by hand), to type how far it is from the left and top and its
  height, to change its floor, or to click its place on the plan. A device placed
  from the 3D model also takes its height from it (the middle of the object,
  above its floor). **Reset positions** puts every device back where the 3D
  model or MIRA places it.
- **Rooms**: click a room to rename, move, resize or delete it; *Draw a new room*,
  then drag, adds one (Shift + drag does it from either mode). A room whose name
  matches a zone in `config.yaml` (Living Room, Office...) shows live presence.
  Any other name (Kitchen, Bathroom...) is just a label. The list also has the
  rooms with devices that aren't on the plan yet: click one to draw it.
- **When the 3D model shows a device elsewhere, or at another height**, and you
  haven't placed it by hand, a line above the plan says which and offers to use
  it: *Apply*, then Save. Nothing moves by itself.
- **Several floors**: a 3D model with floors gets one tab per floor, each with
  its own top view and rooms (floors come from the model's `vk_level` tags or,
  for other models, from its large flat surfaces). With pictures, **Floors → Add a
  floor** adds one: import its picture and draw its rooms. Drag an access point
  on a floor to put it there; double-click a floor's name to rename it. The live
  view then has a floor picker next to 2D / 3D, and the 3D view cuts away
  everything above the floor shown.
- **Set scale** shows a line. Drag its ends onto something you know, click its
  length and type the real one: radars then place people at the right distance.

Nothing is written until you press **Save**.

**Save** stores everything in `/data` (`layout.json`, `floorplan.*`,
`model.glb`), so it survives container rebuilds. That layout overrides any
`layout:` in `config.yaml`. **Sample plan** loads a plain six-room plan to start from. Pictures over 2400 px are shrunk in the browser before upload. Models
can be up to 80 MB.

### 3D view, replay, history and events

* **2D / 3D:** the switch in the Live view's corner. The 3D view moves like a
  map:
  * drag to pan, Shift + drag to rotate and tilt, Ctrl/⌘ + drag or the wheel to
    zoom, double-click to zoom in on a spot;
  * on a touch screen: one finger pans; two fingers pinch to zoom, twist to
    rotate, slide up or down together to tilt;
  * keys: arrows or W A S D pan, Shift + arrows or Q / E rotate and tilt,
    + / − zoom.

* **Visit** (beside 2D / 3D, with a 3D model): walk through your home, among the live
  figures, Wi-Fi paths and room colours, in replay too. You arrive in the open room, else
  in the living room; choose a room under the plan, a floor or a device to go there. Walls
  and furniture stop you, stairs take you up, and the floor shown follows.
  * drag to look around, double-click a spot to walk to it, or use the joystick;
  * wheel or trackpad: walk and sidestep, with Shift look around; on a touch screen, two
    fingers walk;
  * keys: ↑ ↓ or W S walk, ← → or A D turn, Q / E sidestep, Shift + ↑ ↓ look up and down, Esc leaves.

  The 3D view turns slowly on its own when left alone for 15 s. The button right of **Display** (also in the
  wall view) turns that on or off; each browser remembers its choice.
* **Timeline and replay:** the last 6 or 24 hours, green while a room is in use
  and, over it at half the height, orange for its movement: the whole home on one line, and each room's own in the rooms bar.
  Click or drag it to replay a minute: the sentence, the plan, the rooms and their
  explanations show what was recorded then. The round button plays it: busy
  stretches at 6 minutes a second, quiet ones at 90. The one beside it goes **back to live**.
  A room's box takes the colour of its state (orange for movement, green for in use), live
  and in replay.
* **Display** menu: **Home only** turns MIRA into a plain viewer of your home, in 2D, 3D,
  Visit and the wall view: no devices, figures, waves, timeline or panels, and no room
  names unless you turn on **Room names** there (every room drawn on the plan, its name only).
  Detection goes on behind it, and each browser remembers its choice. Below it: show or hide the room names (with their state; in 3D, names
  that would overlap take turns), the device names and the Wi-Fi waves. During
  replay the waves are dimmed so people stay visible.
* **Week:** the busy hours, averaged over 7 days.
* **Events:** visits, phones arriving or leaving, calibrations. You can pick
  one room. "Enable notifications" shows alerts while the app is open.
* History is stored in `data/history.db` (SQLite, 30 days by default, see
  `history_days`).

**Phone alerts when the app is closed:** events are published on the MQTT
topic `mira/event`, so the Home Assistant app can send them:

```yaml
automation:
  - alias: "MIRA alerts"
    trigger:
      - platform: mqtt
        topic: mira/event
    condition: "{{ trigger.payload_json.kind in ['enter', 'arrive', 'leave'] }}"
    action:
      - service: notify.mobile_app_your_phone
        data:
          message: "{{ trigger.payload_json.detail }}"
```

### CSI and radar sensors

Rooms can also use sensors that do their own detection, read through Home
Assistant (REST API with a long-lived token in `HA_TOKEN`) or from MQTT topics:

* `kind: csi`: an ESP32-C6 (or S3/C3) running **ESPectre** in ESPHome. Real
  CSI motion sensing, far better at catching small movements. Point
  `motion_entity` (and optionally `score_entity`) at the entities it creates.
* `kind: radar`: an mmWave presence sensor such as the Athom one, or a node
  that fuses a radar with CSI. `motion_entity` is its presence (the room is
  **occupied** even when someone sits still). Movement comes from
  `moving_entity` (an on/off "moving" sensor, e.g. LD2450 "Presence Moving")
  or from `score_entity`, if you give one.

A sensor that is also one of your WiFi devices goes **on that device**, so
the device is defined once: the sensor takes its name, its room and its spot
on the plan. Example: an ESP32-C6 with an LD2450 radar and ESPectre (Wi-Fi
motion fused into "Presence Detected"), named "ESPHome Web 445566" in ESPHome and placed in
the Office area (Home Assistant then puts `office_` in front of its entity ids).
In practice Settings → Devices → Find devices fills this in for you:

```yaml
homeassistant:
  url: http://192.168.1.10:8123      # token comes from HA_TOKEN
anchors:
  - mac: "10:20:30:44:55:66"
    name: "ESP32-C6"
    zone: "Office"
    sensor:
      kind: radar
      motion_entity: binary_sensor.office_esphome_web_445566_presence_detected
      moving_entity: binary_sensor.office_esphome_web_445566_presence_moving
```

A sensor with no WiFi device (Zigbee, wired) goes under `csi_nodes:` with
its own `name` and `zone`. Older configs that list a device's sensor under
`csi_nodes:` still work: Mira attaches it to the device whose MAC ends the
entity id (`..._abcdef_occupancy` → `10:20:30:ab:cd:ef`) or that `mac:`
names, and uses that device's room.

A motion sensor that false alarms on its own (an outdoor camera set off by
plants, rain or headlights) can be set to **Needs a second sign** in
Settings (`confirm: true` in the sensor): a blip then counts only if, within
2 minutes, the same sensor fires again, another sensor of the room fires, or
the room's Wi-Fi score goes over the threshold. Staying on for 20 seconds
counts too (someone standing in view), on top of the sensor's own shortest
"on": many motion sensors hold on 30 s for any blip, and MIRA learns that.
A sensor that keeps firing with nothing else agreeing (on 10 of the last 30
minutes, or 8 times) is chattering: until it quiets down
(and for 6 hours more if the room has another sensor) it counts only
while another sensor or the Wi-Fi agrees, and its card says so.

A motion entity can also be a Home Assistant **event entity** (`event.…`),
as some doorbells and cameras report their ring or motion: each new event
counts as "on" for 10 seconds. A doorbell's ring makes a good sensor of its
own, without "Needs a second sign": it then also confirms the camera.

Each sensor's card in Settings → Devices shows all its fields, with a
one-line summary above that follows what you type.

If an entity id is wrong, or the token is refused, Mira logs it once at
start-up (the add-on's Log tab, or `docker logs mira`).

These sensors are combined with the UDR results per room: either source can
flag movement, and the room's score is the highest of them. They show up in
the Live view as hexagons (CSI) or radar markers, and in the Devices panel.

### Backup and moving to another machine

Settings → **Backup** downloads one zip with everything MIRA needs to start
again from scratch: `config.yaml` (devices, rooms, sensors, phones, detection
settings, connection addresses), the floor plan with your own picture and 3D
model, both calibrations and, if you want, the history. Passwords and tokens
are never in it: the zip only notes which ones were set, and an import warns
when this MIRA is missing one.

**Import** first shows what the zip holds and changes nothing. Then *Replace
everything with this backup* keeps your current files in
`/data/backup-before-import-<time>/` and restarts on the backup. A backup made
with Docker imports into the add-on and the other way round.

### Try the whole UI with fake data

```bash
python tools/demo_history.py data/history.db "Living Room" "Kitchen" "Office" "Bedroom"   # a week of fake history
# then run with source: simulator (CSI nodes are simulated too)
```

### Dashboard and installing it as an app (PWA)

The dashboard adapts to laptop and phone screens. It has light, dark and
auto (follows the system) themes, using the button in the top bar. It can be
installed as an app with its own icon, splash screen and offline shell.

Browsers only allow installing over **HTTPS** (or `localhost`). A plain
`http://192.168.x.x:8099` works in the browser but won't offer *Install*. Put
MIRA behind an HTTPS reverse proxy (Nginx Proxy Manager, Caddy, Traefik...) or
use a Tailscale HTTPS name. As an add-on, MIRA already opens inside Home
Assistant and its app, so this is only for a separate app icon. Then:

* **Android / Chrome / Edge:** tap the *Install* button in the top bar, or
  use the browser menu → *Install app*.
* **iPhone / iPad (Safari):** Share → *Add to Home Screen*. Splash screens are
  included for current iPhones and iPads, in light and dark.
* **Laptop (Chrome / Edge):** the install icon appears in the address bar.

**Nginx, Nginx Proxy Manager:** a plain proxy host to port 8099 with an SSL certificate
is enough (*Force SSL* on). MIRA needs no WebSocket and no extra header. A password in front (an access
list, `auth_basic`) is fine too: MIRA asks the browser to send it for the app's
manifest as well, without which Chrome says the page can't be installed.

All URLs are relative, so it also works under a sub-path behind a proxy.
Icons and splash screens are generated by `tools/make_assets.py`. Re-run it
if you change the colours or logo.

### Home Assistant entities (auto-discovered)

Per zone:
* `binary_sensor.<zone>_wifi_motion`: live motion
* `binary_sensor.<zone>_wifi_occupied`: motion within `hold_s`
* `sensor.<zone>_wifi_motion_score`: raw score, useful for tuning

Global:
* `binary_sensor.<phone>_on_wifi`: phone-based presence
* `binary_sensor.anyone_home_wifi`: any phone home, or any zone occupied

Debug data per anchor is on `mira/debug`.

## Quiet devices (IR blasters, air purifiers)

Idle IoT devices may only send a packet every few seconds, which gives the
UDR very few readings. With `ping_anchors: true` (the default), the app pings
every anchor from your server about twice a second. Each reply is a frame the
UDR receives and measures, so even an IR blaster becomes a dense signal source.
The traffic is negligible.

* With `source: api`, anchor IPs are learned automatically. With `source: ssh`,
  put `ip:` on each anchor.
* Reserve fixed IPs for anchors in UniFi (Client → Settings → Fixed IP).
* `clients --ping` samples while pinging, to show what each device gives
  when pinged.
* Note: pinging helps the SSH source a lot. The API source is limited by how
  often the controller refreshes its stats, so it helps less there.

## Tuning

* False alarms → raise `motion_threshold` (3 → 4–5), or set `min_anchors: 2`.
* Misses → lower `motion_threshold`, add anchors, or move an anchor so the
  path crosses where people actually walk.
* Phones, laptops and anything that moves are bad anchors.
* Devices that sleep (battery IoT) give sparse readings. Mains-powered ones
  that stream (TV, Chromecast, cameras) are best.
* **Weak devices** (Settings → Detection, default −67 dBm): a device whose
  calibrated signal is this weak or weaker drifts on its own (rain,
  humidity), so it only supports a room another source flagged (a camera, a
  sensor, a device with a strong signal); it never flags a room alone. The
  room's explanation says when only weak devices moved.
* **One device alone**: with the API source, a single device that moves a room must
  change clearly more (`alone_factor: 2` under `detector:`, which doubles the smallest
  change in dB that counts) unless another sign in the room agrees: a sensor, a second
  strong device, or movement in the last minutes. 1 turns this off.
* **Rain** (Settings → Detection): pick a rain sensor (a binary sensor, a
  weather entity, or a rain rate) and tick the outdoor rooms. While it rains,
  the Wi-Fi devices of those rooms need twice the usual change to count;
  indoor rooms are not affected.
* A camera or motion sensor that false alarms on its own (outdoors: plants,
  rain, headlights) → tick **Needs a second sign** on it (see CSI and radar
  sensors).
* Troubleshooting, read-only: `api/explain?zone=<room>&t=<unix time>` says
  why a room was flagged; `api/diag?rooms=1` (`&room=<room>` for one) says
  why each room shows its state now, with each sensor's verdict, in a few KB;
  `api/diag` gives each device's calibration and
  recent signal windows; `api/diag?aps=1` shows how the access points hear
  each other in UniFi's neighbour scans, with a summary of what those scans
  hold.

## Try it without a UniFi router

Set `source: simulator`. It fakes anchors with someone walking through a
zone every 2 minutes, so you can check the dashboard and HA entities.

## Development

```bash
tools/check.sh          # JS syntax, ruff and pytest, in Docker (also the pre-commit hook)
# or without Docker:
pip install -r requirements.txt pytest
pytest -q
```

The `addon/` folder is the Home Assistant add-on. Its image builds MIRA from the
GitHub release tagged `v<version>`, so each new add-on version needs that tag.

Where things live (each concept has one module; tests go through these interfaces):

| Module | Owns |
|---|---|
| `homeassistant.py` | every call to Home Assistant (entity reads, entity list, devices with area and floor, sensor history) |
| `roomsync.py` | names and rooms following Home Assistant, plus the plan rooms, pins and history that follow |
| `roomstate.py` | a room's state and its explanation, live and for a recorded minute, and the dashboard's sentences (`headline`, each room's `line`, the header's `notice`); `verdict()` decides a live room from what each source says and names the rules that decided it, each with its sentence |
| `options.py` | every setting the Settings screen edits, listed once (file location, type, default, range, label); loading, checking, writing and the screen all use it |
| `devicestate.py` | each device's and sensor's verdict and wording |
| `detector.py` | Wi-Fi scoring per device; `fuse_sensors` adds radar / CSI, `SecondSign` checks "needs a second sign" sensors; `carry_over` keeps what was learnt when settings are saved |
| `discover.py` | Find devices: UniFi clients joined with Home Assistant, with a recommendation |
| `history.py` | per-minute history, events, the same told as visits (`visits`) and the words of a replay (`story`), Wi-Fi vs sensor agreement and the threshold advice |
| `web.py` | the route table (`handle()` is callable without a socket) and the live hand-off (`Shared`) |
| `main.py` | `Engine` (source, Home Assistant and clock can be passed in; `tick(t, readings, raining)` returns the state; `adopt` takes over the previous engine's memory on a reload; `seed_sensors` reads the sensors' last day at a cold start) and the reload loop |

## Limits

* The SSH method depends on UniFi firmware internals. A firmware update can
  rename or remove the tools. `probe` tells you if it still works.
* Band steering or roaming can move an anchor between radios. If it causes
  jumps, pin anchors to one band (a dedicated 2.4 GHz IoT SSID is ideal).
* This is RSSI sensing, not CSI. For breathing or people counting you need
  CSI hardware (an ESP32-C6/S3 running ESPectre via ESPHome).
