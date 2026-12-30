// Settings, a page over the plan: devices (with their room and optional sensor), phones, detection.
// Reads and writes config.yaml through /api/config; the server reloads itself after a save.
(() => {
  const $ = (id) => document.getElementById(id);
  const dlg = $("setDlg");
  if (!dlg) return;
  let cfg = null, dirty = false;
  let LIM = {};                                    // numbers the hints quote, from api/config (settings.limits)
  const plan = () => window.MIRA_PLAN;                         // the floor plan editor, in the Floor plan tab (planedit.js)
  const planDirty = () => !!(plan() && plan().dirty());
  const anyDirty = () => dirty || planDirty();
  let secretsAt = "the .env file";   // where passwords live: .env (Docker) or the add-on's options
  let MAC = "", ENT = "";   // input patterns, sent by the server (mira/options.py PATTERNS)
  let said = false;                                            // a message stands in the bar
  const say = (t, bad) => { said = !!t; $("stMsg").textContent = t || ""; $("stMsg").classList.toggle("bad", !!bad); paintBar(); };
  addEventListener("mira:plan", () => { said = false; paintBar(); });   // the plan editor changed something
  /* In the top bar, only while there is something to say: what waits for Save, and its two buttons. */
  let saving = false;
  function paintBar() {
    const d = anyDirty(), can = planDirty() || (dirty && cfg && cfg.writable);     // the plan saves even when config.yaml is read-only
    if (!said) $("stMsg").textContent = d ? "Unsaved changes" : "";
    $("setBar").hidden = !dlg.open || !(said || d);
    $("stSave").disabled = saving || !can; $("stCancel").disabled = saving || !d;
  }

  /* Sensor types as the form shows them. "motion" (a PIR, a camera's motion) is saved as a radar
     with only a moving entity: movement, then the room stays occupied for the hold time. */
  const TYPES = [["motion", "Motion sensor (PIR, camera)"], ["radar", "Presence sensor (mmWave radar)"], ["csi", "Wi-Fi sensing board (ESPectre)"]];
  const KIND = { motion: "radar", radar: "radar", csi: "csi" };
  const uiType = (sn) => (!sn || !sn.kind ? "" : sn.kind === "csi" ? "csi"
    : sn.moving_entity && !sn.motion_entity && !sn.motion_topic && !sn.score_entity && !sn.target_entities && !sn.wifi_motion_entity ? "motion" : "radar");
  const typeOptions = (t, none) => (none ? `<option value="">No, only its Wi-Fi signal</option>` : "") +
    TYPES.map(([v, l]) => `<option value="${v}"${v === t ? " selected" : ""}>${l}</option>`).join("");
  /* One line saying what a sensor reads, shown while its settings are folded away. */
  const senSummary = (sn, t) => { sn = sn || {};
    if (t === "motion") return `Motion sensor · ${sn.moving_entity || sn.motion_entity || "no entity yet"}${sn.confirm ? " · needs a second sign" : ""}`;
    return [t === "csi" ? "Wi-Fi sensing board" : "Presence sensor", sn.motion_entity || sn.motion_topic || (t === "csi" && sn.score_entity) || "no entity yet",
      t === "radar" && sn.moving_entity && "+ moving", sn.target_entities && "+ positions", t === "radar" && sn.wifi_motion_entity && "+ Wi-Fi sensing"].filter(Boolean).join(" · "); };
  /* Set up enough to fold away: its main entity is filled in. */
  const entField = (k, label, v, ph, list = "stEntBin", wide = false, hint = "") =>
    `<label${wide ? ' class="st-wide"' : ""}>${label}<input data-k="${k}" value="${esc(v)}" placeholder="${ph}" pattern="${ENT}" spellcheck="false" list="${list}"><small class="ent-chk"></small>${hint ? `<small class="st-hint">${hint}</small>` : ""}</label>`;
  /* People positions: one X and one Y entity per tracked person (the radar tracks up to 3),
   * stored as one "x1 y1 x2 y2" string. */
  const MAX_PEOPLE = 3;
  const posRow = (n, x = "", y = "") =>
    `<label>Person ${n} X<input data-pos="x" value="${esc(x)}" placeholder="sensor.…_target_${n}_x" pattern="${ENT}" spellcheck="false" list="stEntX"><small class="ent-chk"></small></label>` +
    `<label>Person ${n} Y<input data-pos="y" value="${esc(y)}" placeholder="sensor.…_target_${n}_y" pattern="${ENT}" spellcheck="false" list="stEntY"><small class="ent-chk"></small></label>`;
  function posFields(spec) {
    const ids = String(spec || "").replace(/,/g, " ").split(/\s+/).filter(Boolean);
    const pairs = [];
    for (let i = 0; i + 1 < ids.length && pairs.length < MAX_PEOPLE; i += 2) pairs.push([ids[i], ids[i + 1]]);
    if (!pairs.length) pairs.push(["", ""]);
    return `<div class="st-wide st-pos" data-posbox><div class="st-pos-h">People positions<small class="st-hint">Each person's X and Y in mm. The plan then draws people where the radar sees them.</small></div>
      <div class="st-pos-rows">${pairs.map((p, i) => posRow(i + 1, p[0], p[1])).join("")}</div>
      <button type="button" class="btn" data-posadd${pairs.length >= MAX_PEOPLE ? " hidden" : ""}>Another person</button></div>`;
  }
  function addPosRow(box, x = "", y = "") {
    const rows = box.querySelector(".st-pos-rows"), n = rows.querySelectorAll('[data-pos="x"]').length + 1;
    if (n > MAX_PEOPLE) return null;
    rows.insertAdjacentHTML("beforeend", posRow(n, x, y));
    box.querySelector("[data-posadd]").hidden = n >= MAX_PEOPLE;
    return rows;
  }
  /* X picked: fill its Y, and the other people when the board names them the same way (…_target_1_x → _2_, _3_) */
  function fillPos(inp) {
    if (!ents) return;
    const v = inp.value.trim(), has = (id) => ents.some((e) => e.id === id);
    const yOf = (x) => x.replace(/x(?=[^x]*$)/, "y");
    const yIn = inp.closest("label").nextElementSibling.querySelector("input");
    const free = (i) => !i.value.trim() || !has(i.value.trim());   // empty, or not an entity Home Assistant knows
    if (free(yIn) && has(yOf(v))) { yIn.value = yOf(v); checkOne(yIn); }
    const m = v.match(/^(.*\D)1(\D*x\D*)$/);
    if (!m || inp !== inp.closest("[data-posbox]").querySelector('[data-pos="x"]')) return;
    const box = inp.closest("[data-posbox]");
    for (let n = 2; n <= MAX_PEOPLE; n++) {
      const x = m[1] + n + m[2]; if (!has(x) || !has(yOf(x))) break;
      const xs = box.querySelectorAll('[data-pos="x"]');
      if (xs[n - 1]) { if (free(xs[n - 1])) { xs[n - 1].value = x; const yy = xs[n - 1].closest("label").nextElementSibling.querySelector("input"); if (free(yy)) yy.value = yOf(x); } }
      else addPosRow(box, x, yOf(x));
    }
    box.querySelectorAll("[data-pos]").forEach(checkOne);
  }
  /* A sensor's settings: only the fields of its type, the rarely needed ones under "More". */
  function sensorBox(sn, standalone, type = null) {
    sn = sn || {};
    const t = type || uiType(sn) || "motion";
    let main = "", more = "";
    if (t === "motion") {
      main = entField("moving_entity", "Motion entity", sn.moving_entity || sn.motion_entity, "binary_sensor.…_motion", "stEntBin", true,
        "On when someone moves. The room then stays occupied for the hold time (Detection settings). An event entity (a doorbell's ring or motion, event.…) works too.") +
        `<label class="st-wide st-check"><input type="checkbox" data-c="confirm"${sn.confirm ? " checked" : ""}> Needs a second sign
          <small class="st-hint">A blip counts only if, within ${LIM.confirm_min} minutes, this sensor fires again, another sensor of the room fires, or the room's Wi-Fi goes over its threshold. One that keeps firing alone (on ${LIM.chatter_on_min} of the last ${LIM.chatter_window_min} minutes, or ${LIM.chatter_edges} times) then counts only with another sign. For cameras and outdoor sensors that plants, rain or headlights set off.</small></label>`;
    } else if (t === "radar") {
      main = entField("motion_entity", "Presence entity", sn.motion_entity, "binary_sensor.…_presence", "stEntBin", false, "On while someone is there, even still.") +
        entField("moving_entity", "Moving entity · optional", sn.moving_entity, "binary_sensor.…_moving", "stEntBin", false, "On while they move.");
      more = entField("score_entity", "Movement score entity", sn.score_entity, "sensor.…_movement", "stEntNum") +
        `<label>Score that counts as movement<input data-k="score_threshold" type="number" step="any" min="0" value="${esc(sn.score_threshold ?? "")}" placeholder="1"></label>` +
        posFields(sn.target_entities) +
        entField("wifi_motion_entity", "Wi-Fi sensing on the same board", sn.wifi_motion_entity, "binary_sensor.…_wifi_motion", "stEntBin", false,
          "Supports a room already flagged, never starts presence alone.") +
        entField("wifi_rate_entity", "Its Wi-Fi reading rate", sn.wifi_rate_entity, "sensor.…_csi_rate", "stEntNum", false, `Ignored below ${LIM.min_wifi_rate} readings a second.`) +
        entField("wifi_status_entity", "Its Wi-Fi status", sn.wifi_status_entity, "sensor.…_wifi_status", "stEntNum", false, "Ignored while calibrating, no signal or off.");
    } else {
      main = entField("motion_entity", "Motion entity", sn.motion_entity, "binary_sensor.…_motion", "stEntBin", true, "On when the board senses movement.");
      more = entField("score_entity", "Movement score entity", sn.score_entity, "sensor.…_movement", "stEntNum") +
        `<label>Score that counts as movement<input data-k="score_threshold" type="number" step="any" min="0" value="${esc(sn.score_threshold ?? "")}" placeholder="1"></label>` +
        entField("wifi_rate_entity", "Reading rate entity", sn.wifi_rate_entity, "sensor.…_csi_rate", "stEntNum", false, `Ignored below ${LIM.min_wifi_rate} readings a second.`) +
        entField("wifi_status_entity", "Status entity", sn.wifi_status_entity, "sensor.…_wifi_status", "stEntNum", false, "Ignored while calibrating, no signal or off.");
    }
    return `<div class="st-sensor" data-type="${t}">
      ${standalone ? `<label class="st-wide">Type<select data-t="type">${typeOptions(t, false)}</select></label>` : ""}
      ${main}
      ${more ? `<details class="st-wide st-more"><summary>More options</summary><div class="st-more-body">${more}</div></details>` : ""}
    </div>`;
  }
  // with "rooms from Home Assistant" on, a device HA knows takes its name and room from HA: edit them there
  const fromHa = (d, k) => d.from_ha && d.ha && d.ha[k];   // the server applied Home Assistant to this device
  function devRow(d, open = false) {
    const type = uiType(d.sensor);
    const lockN = fromHa(d, "name"), lockZ = fromHa(d, "area"), known = !!d.mac;
    const ha = `<span class="st-ha" title="From Home Assistant: change it there">HA</span>`;
    const name = lockN ? `<div>Name<input data-f="name" type="hidden" value="${esc(d.name)}"><span class="st-fixed">${esc(d.name)} ${ha}</span></div>`
      : `<label>Name<input data-f="name" value="${esc(d.name)}" maxlength="60" required></label>`;
    const mac = known ? `<input data-f="mac" type="hidden" value="${esc(d.mac)}">`
      : `<label>MAC address<input data-f="mac" value="" required pattern="${MAC}" spellcheck="false" placeholder="aa:bb:cc:dd:ee:ff"></label>`;
    const zone = lockZ ? `<div>Room<input data-f="zone" type="hidden" value="${esc(d.zone)}"><span class="st-fixed">${esc(d.zone)} ${ha}</span></div>`
      : `<label>Room<input data-f="zone" value="${esc(d.zone)}" list="stZoneList" maxlength="60" required></label>`;
    const v = known && status("anchors", d.mac);
    return `<div class="st-dev${open ? " open" : ""}" data-mac="${esc(d.mac)}">
      ${headLine(d.name, v, senIcon(d.sensor), open)}
      <div class="st-edit"><div class="st-fields">${name}${zone}${mac}
          <label>Also a sensor?<select data-f="kind">${typeOptions(type, true)}</select></label></div>
        ${d.sensor ? sensorBox(d.sensor, false) : ""}
        <div class="st-edit-foot"><span>${known ? `MAC ${esc(d.mac)}` : ""}</span><button type="button" class="btn del" data-rm>Remove from MIRA</button></div></div></div>`;
  }
  // the closed line of a device or sensor: what it is (an icon), its name, how it does now (words only when it is not simply working)
  const headLine = (name, v, what, open) => `<button type="button" class="st-line" aria-expanded="${open}">${what}<span class="nm">${esc(name || "New")}</span>
      <span class="tag ${v && (v.level === "bad" || v.level === "warn") ? v.level : ""}">${!v ? "" : ["ok", "hot", "stir"].includes(v.level) ? devIcon("ok") : esc(v.label)}</span><span class="pm"></span></button>`;
  const senIcon = (sn, t = uiType(sn)) => devIcon(t === "radar" ? "presence" : t || "wifi", t ? senSummary(sn, t) : undefined, "data-sum");
  const showIcon = (dev) => { const box = dev.querySelector(".st-sensor"); dev.querySelector("[data-sum]").outerHTML = senIcon(readSensor(box), box ? box.dataset.type : ""); };
  // how the device does now, from the live state (app.js)
  function status(kind, key) {
    const s = typeof last !== "undefined" && last && last.state; if (!s) return null;
    const it = kind === "csi" ? (s.csi || {})[key] : (s.anchors || {})[key];
    return it && (it.device || it.verdict);
  }
  function openRow(dev, on = true) { dev.classList.toggle("open", on); dev.querySelector(".st-line").setAttribute("aria-expanded", String(on)); }
  /* Every settings page is made of blocks: a band with the group's title, its rows under it. */
  const block = (title, rows, cls = "") => `<section class="blk ${cls}">${title ? `<h3 class="band">${title}</h3>` : ""}<div class="rows">${rows}</div></section>`;
  /* What watches the home, one block per room: its Wi-Fi devices, then its other sensors. */
  function byRoom(devices, sensors) {
    const rooms = [...new Set([...devices, ...sensors].map((d) => d.zone || ""))].sort(byName);
    const of = (list, z, row) => list.filter((d) => (d.zone || "") === z).map((d) => row(d)).join("");
    return rooms.map((z) => block(esc(z || "No room yet"), of(devices, z, devRow) + of(sensors, z, senRow))).join("");
  }
  function addRow(html) {                               // new rows go in one block at the top, until Save; returns the row
    const box = $("stDevices");
    if (!box.querySelector(".st-new")) box.insertAdjacentHTML("afterbegin", block("Added, not saved yet", "", "st-new"));
    const rows = box.querySelector(".st-new .rows");
    rows.insertAdjacentHTML("beforeend", html);
    return rows.lastElementChild;
  }
  const addDevRow = (d, open = false) => addRow(devRow(d, open));
  const addPhoneRow = (p, open = false) => { $("stPhones").insertAdjacentHTML("beforeend", phoneRow(p, open)); return $("stPhones").lastElementChild; };
  const devEls = () => [...$("stDevices").querySelectorAll(".st-dev[data-mac]")], senEls = () => [...$("stDevices").querySelectorAll(".st-dev[data-sen]")];
  function senRow(s, open = false) {
    return `<div class="st-dev${open ? " open" : ""}" data-sen="1">
      ${headLine(s.name, s.name ? status("csi", s.name) : null, senIcon(s.sensor), open)}
      <div class="st-edit"><div class="st-fields"><label>Name<input data-f="name" value="${esc(s.name)}" maxlength="60" required></label>
        <label>Room<input data-f="zone" value="${esc(s.zone)}" list="stZoneList" maxlength="60" required></label></div>
        ${sensorBox(s.sensor, true, uiType(s.sensor) || "motion")}
        <div class="st-edit-foot"><span></span><button type="button" class="btn del" data-rm>Remove from MIRA</button></div></div></div>`;
  }
  function phoneRow(p, open = false) {
    const home = typeof last !== "undefined" && last && (last.state.phones || {})[p.name];
    return `<div class="st-dev${open ? " open" : ""}" data-phone="1">
      ${headLine(p.name, home == null ? null : { label: home ? "Home" : "Away" }, devIcon("phone"), open)}
      <div class="st-edit"><div class="st-fields"><label>Name<input data-f="name" value="${esc(p.name)}" maxlength="60" required></label>
        <label>MAC address<input data-f="mac" value="${esc(p.mac)}" required pattern="${MAC}" spellcheck="false" placeholder="aa:bb:cc:dd:ee:ff"></label></div>
        <div class="st-edit-foot"><span></span><button type="button" class="btn del" data-rm>Remove from MIRA</button></div></div></div>`;
  }

  function readSensor(box) {
    if (!box) return null;
    const o = { kind: KIND[box.dataset.type] || "radar" };
    box.querySelectorAll("[data-k]").forEach((i) => { const v = i.value.trim(); if (v !== "") o[i.dataset.k] = i.dataset.k === "score_threshold" ? Number(v) : v; });
    box.querySelectorAll("[data-c]").forEach((i) => { if (i.checked) o[i.dataset.c] = true; });
    const xs = [...box.querySelectorAll('[data-pos="x"]')], ys = [...box.querySelectorAll('[data-pos="y"]')];
    const pos = xs.map((x, i) => [x.value.trim(), (ys[i] && ys[i].value.trim()) || ""]).filter(([x, y]) => x && y).flat();
    if (pos.length) o.target_entities = pos.join(" ");
    return o;
  }
  function collect() {
    const devices = devEls().map((el) => {
      const f = (k) => el.querySelector(`[data-f="${k}"]`).value.trim();
      const kind = f("kind");
      return { mac: f("mac"), name: f("name"), zone: f("zone"), ip: (cfg.devices.find((d) => d.mac === el.dataset.mac) || {}).ip || "",
        sensor: kind ? readSensor(el.querySelector(".st-sensor")) : null };
    });
    const sensors = senEls().map((el) => ({ name: el.querySelector('[data-f="name"]').value.trim(),
      zone: el.querySelector('[data-f="zone"]').value.trim(), sensor: readSensor(el.querySelector(".st-sensor")) }));
    const phones = [...$("stPhones").children].map((el) => ({ name: el.querySelector('[data-f="name"]').value.trim(), mac: el.querySelector('[data-f="mac"]').value.trim() }));
    return { devices, sensors, phones, values: readOptions() };
  }
  /* ---------- settings from the server's table (mira/options.py): drawn and read the same way ---------- */
  const optEl = (key) => $("stOpt-" + key);
  const fmt = (v, o) => (v == null ? "" : String(+(v / o.scale).toFixed(2)));
  function optField(o, v) {
    const id = `stOpt-${esc(o.key)}`, text = `<span class="st-txt"><span class="nm-i"><label for="${id}"><b>${esc(o.label)}</b></label>${o.hint ? helpTip(o.label, esc(o.hint)) : ""}</span></span>`;
    let ctl;
    if (o.kind === "bool") ctl = `<input id="${id}" type="checkbox" class="st-switch"${v ? " checked" : ""}>`;
    else if (o.kind === "choice") ctl = `<select id="${id}">${o.choices.map(([c, t]) => `<option value="${esc(c)}"${c === v ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`;
    else if (o.kind === "entity") ctl = `<input id="${id}" class="st-ent" value="${esc(v || "")}" placeholder="binary_sensor.…_rain" pattern="${ENT}" spellcheck="false" list="stEntAll">`;
    else if (o.kind === "rooms") {
      const on = new Set(v || []), rooms = [...new Set([...(cfg.zones || []), ...on])].sort();
      ctl = `<div id="${id}" class="st-rooms">${rooms.map((z) => `<label><input type="checkbox" value="${esc(z)}"${on.has(z) ? " checked" : ""}> ${esc(z)}</label>`).join("") || "<small>No rooms yet</small>"}</div>`;
      return `<div class="st-item st-item-wide">${text}${ctl}</div>`;
    }
    else {
      const ph = o.optional ? ` placeholder="Automatic (${esc(fmt(cfg.in_use[o.key], o))})"` : "";
      ctl = `<span class="st-unit"><input id="${id}" type="number" min="${o.min}" max="${o.max}" step="${o.step}" value="${esc(fmt(v, o))}"${o.optional ? "" : " required"}${ph}>${o.unit ? ` <span>${esc(o.unit)}</span>` : ""}</span>`;
    }
    return `<div class="st-item">${text}<div class="st-ctl">${ctl}</div></div>`;
  }
  function optGroups(opts) {
    const groups = [...new Set(opts.map((o) => o.group || ""))];
    return groups.map((g) => block(esc(g), opts.filter((o) => (o.group || "") === g).map((o) => optField(o, cfg.values[o.key])).join(""))).join("");
  }
  function readOptions() {
    return Object.fromEntries(cfg.options.map((o) => {
      const el = optEl(o.key);
      if (o.kind === "bool") return [o.key, el.checked];
      if (o.kind === "choice") return [o.key, el.value];
      if (o.kind === "entity") return [o.key, el.value.trim()];
      if (o.kind === "rooms") return [o.key, [...el.querySelectorAll("input:checked")].map((i) => i.value)];
      const v = el.value.trim();
      return [o.key, v === "" ? null : Math.round(Number(v) * o.scale * 1e6) / 1e6];
    }));
  }
  function zonesList() {
    const z = new Set(cfg.zones);
    dlg.querySelectorAll('[data-f="zone"]').forEach((i) => i.value.trim() && z.add(i.value.trim()));
    $("stZoneList").innerHTML = [...z].sort().map((n) => `<option value="${esc(n)}">`).join("");
  }
  function render() {
    MAC = cfg.patterns.mac; ENT = cfg.patterns.entity; LIM = cfg.limits || LIM;
    $("stDevices").innerHTML = byRoom(cfg.devices, cfg.sensors);
    $("stPhones").innerHTML = cfg.phones.map((p) => phoneRow(p)).join("");
    zonesList();
    $("stOpts").innerHTML = optGroups(cfg.options);
    const c = cfg.connections, s = cfg.secrets, yes = (b) => b ? `<span class="st-ok">Set</span>` : `<span class="st-bad">Not set</span>`;
    // as an add-on, secrets are the add-on's options and Home Assistant is reached through the Supervisor
    const key = (label, env, opt) => `<b>${label}</b><small><code>${cfg.addon ? opt : env}</code></small>`, viaSup = cfg.addon && c.ha_url === "http://supervisor/core";
    const card = (title, rows) => block(title, rows.map(([k, v]) => `<div class="st-item"><span class="st-txt">${k[0] === "<" ? k : `<b>${k}</b>`}</span><span class="st-val">${v}</span></div>`).join(""));
    $("stConn").innerHTML = [
      card("UniFi", [["Gateway", `${esc(c.unifi_host)} · site ${esc(c.unifi_site)}`], ["User", esc(c.unifi_username || "–")], [key("Password", "UNIFI_PASSWORD", "unifi_password"), yes(s.UNIFI_PASSWORD)]]),
      card("Home Assistant", viaSup ? [["Connection", `<span class="st-ok">Through the Supervisor</span>`]]
        : [["Address", esc(c.ha_url || "not set")], [key("Token", "HA_TOKEN", "ha_token"), yes(s.HA_TOKEN)]]),
      card("MQTT", [["Broker", c.mqtt_enabled ? `${esc(c.mqtt_host)}:${esc(c.mqtt_port)}` : "off"], cfg.mqtt_from_addon ? ["Login", `<span class="st-ok">From the Mosquitto add-on</span>`] : [key("Password", "MQTT_PASSWORD", "mqtt_password"), yes(s.MQTT_PASSWORD)]]),
    ].join("");
    $("stPath").textContent = cfg.path;
    $("stVer").textContent = cfg.version ? "MIRA v" + cfg.version : "";
    secretsAt = cfg.addon ? "the add-on's Configuration tab" : "the .env file";
    document.querySelectorAll(".secrets-at").forEach((e) => { e.textContent = secretsAt; });
    $("stRo").hidden = cfg.writable; $("stRo").textContent = cfg.writable ? "" : `Read only: ${cfg.reason}`;
    const rooms = typeof last !== "undefined" && last ? Object.keys(last.state.zones || {}).sort() : [];
    $("stCalRoom").innerHTML = `<option value="">The whole home</option>` + rooms.map((z) => `<option value="${esc(z)}">${esc(z)}</option>`).join("");
    dlg.querySelectorAll(".st-body input, .st-body select").forEach((i) => { i.disabled = !cfg.writable && !i.closest('[data-stp="find"], [data-stp="plan"]') && i.id !== "bkHistory" && i.id !== "stCalRoom"; });
    dirty = false; say("");
  }
  $("stCalGo").onclick = () => window.askCalibration($("stCalRoom").value || null);

  /* ---------- entity ids checked against Home Assistant ---------- */
  let ents = null, entErr = "";
  async function loadEntities() {
    try {
      const r = await fetch("api/ha/entities", { cache: "no-store" });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      ents = j.entities; entErr = "";
    } catch (e) { ents = null; entErr = e.message; }
    if (!$("stEntBin")) dlg.insertAdjacentHTML("beforeend", '<datalist id="stEntBin"></datalist><datalist id="stEntNum"></datalist><datalist id="stEntAll"></datalist><datalist id="stEntX"></datalist><datalist id="stEntY"></datalist>');
    const opt = (e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`;
    $("stEntBin").innerHTML = (ents || []).filter((e) => /^(binary_sensor|event)\./.test(e.id)).map(opt).join("");   // event: a doorbell's ring or motion
    $("stEntNum").innerHTML = (ents || []).filter((e) => e.id.startsWith("sensor.")).map(opt).join("");
    const nums = (ents || []).filter((e) => e.id.startsWith("sensor."));
    const axis = (a) => { const hit = nums.filter((e) => new RegExp(`(^|_)${a}($|_)`).test(e.id.split(".")[1])); return (hit.length ? hit : nums).map(opt).join(""); };
    $("stEntX").innerHTML = axis("x"); $("stEntY").innerHTML = axis("y");   // a radar's target_1_x…, else every sensor
    $("stEntAll").innerHTML = (ents || []).filter((e) => /rain|weather|precip/.test(e.id) || e.id.startsWith("weather.")).map(opt).join("");
    checkAll();
  }
  /* closest known ids: same object id with a prefix added or dropped (HA adds the area,
   * e.g. office_…), else the most shared words */
  function suggest(v) {
    const [dom, obj = ""] = v.split(".");
    const pool = ents.filter((e) => e.id.startsWith(dom + "."));
    const tail = pool.filter((e) => { const o = e.id.split(".")[1]; return o.endsWith("_" + obj) || obj.endsWith("_" + o); });
    if (tail.length) return tail.slice(0, 3).map((e) => e.id);
    const words = new Set(obj.split("_").filter((w) => w.length > 2));
    return pool.map((e) => [e.id, e.id.split(".")[1].split("_").filter((w) => words.has(w)).length])
      .filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => id);
  }
  function checkOne(inp) {
    const out = inp.parentElement.querySelector(".ent-chk"); if (!out) return;
    const v = inp.value.trim();
    out.className = "ent-chk"; out.innerHTML = "";
    if (!v || !ents) { if (v && entErr) out.textContent = "Can't check: " + entErr; return; }
    const hit = ents.find((e) => e.id === v);
    if (hit) { out.classList.add("ok"); out.textContent = `${hit.name || "Found"} · now ${hit.state}`; return; }
    const sug = suggest(v);
    out.classList.add("bad");
    out.innerHTML = "Not found in Home Assistant." + (sug.length ? " Did you mean " + sug.map((id) => `<button type="button" class="link" data-use="${esc(id)}">${esc(id)}</button>`).join(" or ") + "?" : "");
  }
  const ENT_IN = '[data-k$="_entity"], [data-pos]';
  function checkAll() { dlg.querySelectorAll(ENT_IN).forEach(checkOne); }
  dlg.addEventListener("focusout", (e) => { if (e.target.matches && e.target.matches(ENT_IN)) checkOne(e.target); });
  dlg.addEventListener("change", (e) => { if (e.target.matches && e.target.matches('[data-pos="x"]')) fillPos(e.target); });
  dlg.addEventListener("click", (e) => {
    const pa = e.target.closest("[data-posadd]");
    if (pa) { addPosRow(pa.closest("[data-posbox]")); dirty = true; return; }
    const b = e.target.closest("[data-use]"); if (!b) return;
    const inp = b.closest("label").querySelector("input"); inp.value = b.dataset.use; dirty = true; checkOne(inp);
  });

  /* ---------- find devices (UniFi + Home Assistant) ---------- */
  let disc = null;
  const VERDICT = { recommended: ["Recommended", "on"], possible: ["Possible", ""], phone: ["Phone or laptop", ""], not_suitable: ["Not suitable", ""] };
  const fmtUp = (s) => s == null ? "–" : s < 3600 ? Math.round(s / 60) + " min" : s < 172800 ? Math.round(s / 3600) + " h" : Math.round(s / 86400) + " days";
  async function loadDiscover() {
    $("fdStatus").textContent = "Asking UniFi and Home Assistant…";
    try {
      const r = await fetch("api/discover", { cache: "no-store" });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      disc = j;
    } catch (e) { $("fdStatus").textContent = "Could not list devices: " + e.message; return; }
    renderDiscover();
  }
  function inForm(mac) { return devEls().some((el) => (el.querySelector('[data-f="mac"]').value.trim().toLowerCase() === mac)); }
  function phoneInForm(mac) { return [...$("stPhones").children].some((el) => el.querySelector('[data-f="mac"]').value.trim().toLowerCase() === mac); }
  /* Home Assistant is the reference for where devices are. With "rooms from Home Assistant"
   * off, devices whose room differs from their HA area are listed with one button that turns
   * it on; the server then moves them and renames the plan rooms and history (mira/roomsync.py). */
  function haDiffs() {
    const out = [];
    for (const el of devEls()) {
      const mac = el.querySelector('[data-f="mac"]').value.trim().toLowerCase();
      const c = disc.clients.find((x) => x.mac === mac), area = c && c.ha && c.ha.area;
      const zone = el.querySelector('[data-f="zone"]').value.trim();
      if (area && !sameRoom(zone, area)) out.push({ name: el.querySelector('[data-f="name"]').value.trim(), zone, area });
    }
    return out;
  }
  function renderSync() {
    const diffs = disc && !optEl("rooms_from_ha").checked ? haDiffs() : [];
    $("fdSync").hidden = !diffs.length;
    if (!diffs.length) return;
    $("fdSync").innerHTML = `<b>${diffs.length} device${diffs.length > 1 ? "s are" : " is"} in a different room than in Home Assistant.</b>
      <ul>${diffs.map((d) => `<li>${esc(d.name)}: ${esc(d.zone)} → <b>${esc(d.area)}</b></li>`).join("")}</ul>
      <button type="button" class="btn primary" id="fdSyncGo">Follow Home Assistant</button>
      <span class="pe-note">Rooms and names then come from Home Assistant; floor-plan rooms and history are renamed to match.</span>`;
    $("fdSyncGo").onclick = () => {
      if (!cfg.writable) { say("Settings are read only: " + cfg.reason, true); return; }
      optEl("rooms_from_ha").checked = true; dirty = true; renderSync();
      say("Rooms will follow Home Assistant. Press Save to apply.");
    };
  }
  function renderDiscover() {
    if (!disc) return;
    renderSync();
    const notes = [disc.unifi_ok ? "" : disc.unifi_error, disc.ha_ok ? "" : disc.ha_error].filter(Boolean);
    const watched = disc.watched_s < 600 ? ` Reading rates are measured over the last ${Math.round(disc.watched_s / 60)} min; they get more reliable after 15 min.` : "";
    $("fdStatus").textContent = `${disc.clients.length} Wi-Fi devices.${watched} ${notes.join(" · ")}`;
    $("fdAps").innerHTML = disc.aps.length ? disc.aps.map((a) => `<span>${esc(a.name)}${a.model ? " · " + esc(a.model) : ""} · ${a.clients} device${a.clients === 1 ? "" : "s"}</span>`).join("") : "";
    $("fdRooms").innerHTML = [...new Set([...cfg.zones, ...disc.zones, ...disc.areas])].sort().map((z) => `<option value="${esc(z)}">`).join("");
    const q = $("fdSearch").value.trim().toLowerCase();
    const list = disc.clients.filter((c) => !q || [c.name, c.hostname, c.mac, c.room, c.ap_name, c.essid, (c.ha || {}).area, (c.ha || {}).model].join(" ").toLowerCase().includes(q));
    const row = (c) => {
      const [vl, vc] = VERDICT[c.verdict], h = c.ha || {};
      const used = c.use === "anchor" || inForm(c.mac), isPhone = c.use === "phone" || phoneInForm(c.mac);
      const mismatch = !!c.room_differs;
      const meta = [c.ap_name && "via " + c.ap_name, c.band, c.essid, c.signal != null && Math.round(c.signal) + " dBm",
        c.rate != null ? c.rate + " readings/min" : "rate: measuring…", "on for " + fmtUp(c.uptime_s), h.floor && "floor: " + h.floor].filter(Boolean).map(esc).join(" · ");
      const why = c.reasons.filter((r) => !r.startsWith("Reading rate not measured"));
      const sen = h.sensor ? `<div class="fd-sen">${h.sensor.kind === "csi" ? "Wi-Fi sensing" : "Radar"} from Home Assistant: <code>${esc(h.sensor.motion_entity)}</code>${h.sensor.moving_entity ? `, moving: <code>${esc(h.sensor.moving_entity)}</code>` : ""}${h.sensor.kind !== "csi" && h.sensor.wifi_motion_entity ? ", with Wi-Fi sensing" : ""}${h.sensor.target_entities ? ", with positions" : ""}</div>` : "";
      const extra = used && h.sensor ? sensorExtras(c.mac, h.sensor) : [];
      let act;
      if (used) act = `<span class="tag">In use${c.zone ? " · " + esc(c.zone) : ""}</span>` + (mismatch ? `<button type="button" class="btn" data-fd-room="${esc(c.mac)}" data-room="${esc(h.area)}">Use HA room: ${esc(h.area)}</button>` : "")
        + (extra.length ? `<button type="button" class="btn primary" data-fd-extra="${esc(c.mac)}">Add ${esc(extra.join(" and "))}</button>` : "");
      else if (isPhone) act = `<span class="tag">Phone</span>`;
      else if (c.verdict === "phone") act = `<button type="button" class="btn" data-fd-phone="${esc(c.mac)}">Add as phone</button>`;
      else act = `<input class="fd-room" list="fdRooms" value="${esc(c.room)}" placeholder="${h.area ? "Room" : "Room: no area in Home Assistant, pick one"}" aria-label="Room for ${esc(c.name || c.mac)}"><button type="button" class="btn ${c.verdict === "recommended" ? "primary" : ""}" data-fd-add="${esc(c.mac)}">Add</button>`;
      return `<div class="fd">
        <div class="fd-top"><span class="fd-name">${esc(h.name || c.name || c.hostname || c.mac)}<small>${esc([[h.maker, h.model].filter(Boolean).join(" ") || c.oui, c.mac, h.area && "HA area: " + h.area].filter(Boolean).join(" · "))}</small></span>
          <span class="tag ${vc}">${vl}</span></div>
        <div class="fd-meta">${meta}</div>
        ${why.length ? `<ul class="fd-why">${why.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
        ${mismatch ? `<div class="fd-warn">MIRA has it in ${esc(c.zone)}, Home Assistant in ${esc(h.area)}. Check which is right: the room decides which room it watches.</div>` : ""}
        ${sen}<div class="fd-act">${act}</div></div>`;
    };
    const isNew = (c) => !c.use && !inForm(c.mac) && !phoneInForm(c.mac);
    const groups = [["New: recommended", list.filter((c) => isNew(c) && c.verdict === "recommended")], ["New: possible", list.filter((c) => isNew(c) && c.verdict === "possible")],
      ["Phones, tablets, laptops", list.filter((c) => isNew(c) && c.verdict === "phone")],
      ["Not suitable", list.filter((c) => isNew(c) && c.verdict === "not_suitable")]];
    const used = list.filter((c) => !isNew(c));
    const line = (c) => {                    // a device already in MIRA: one line, with what needs a look
      const h = c.ha || {}, [vl, vc] = VERDICT[c.verdict], extra = h.sensor && (c.use === "anchor" || inForm(c.mac)) ? sensorExtras(c.mac, h.sensor) : [];
      const meta = [c.zone || (c.use === "phone" || phoneInForm(c.mac) ? "phone" : "added, not saved"), c.signal != null && Math.round(c.signal) + " dBm",
        c.rate != null ? c.rate + " readings/min" : "measuring…"].filter(Boolean).map(esc).join(" · ");
      const acts = (c.room_differs ? `<button type="button" class="btn" data-fd-room="${esc(c.mac)}" data-room="${esc(h.area)}">Use HA room: ${esc(h.area)}</button>` : "")
        + (extra.length ? `<button type="button" class="btn primary" data-fd-extra="${esc(c.mac)}">Add ${esc(extra.join(" and "))}</button>` : "");
      return `<div class="fd-line"><span class="fd-name">${esc(h.name || c.name || c.hostname || c.mac)}<small>${meta}</small></span>
        <span class="tag ${vc}" title="${esc(c.reasons.join(" "))}">${vl}</span>${acts ? `<div class="fd-act">${acts}</div>` : ""}</div>`;
    };
    const attention = used.filter((c) => c.room_differs || ((c.ha || {}).sensor && sensorExtras(c.mac, c.ha.sensor).length)).length;
    $("fdList").innerHTML = (groups.filter(([, l]) => l.length).map(([t, l]) => block(`${t} <span class="hint">${l.length}</span>`, l.map(row).join(""))).join("")
      || (q ? "" : `<p class="pe-note">No new device to add: every suitable Wi-Fi device is already in MIRA.</p>`))
      + (used.length ? `<details class="blk"${attention || q ? " open" : ""}><summary class="band">Already in MIRA <span class="hint">${used.length}${attention ? ` · ${attention} to look at` : ""}</span><span class="pm"></span></summary><div class="rows">${used.map(line).join("")}</div></details>` : "")
      || `<p class="pe-note">No device matches.</p>`;
  }
  /* What Home Assistant offers for a device in use that its sensor in the form doesn't have yet. */
  const EXTRAS = [["Wi-Fi sensing", ["wifi_motion_entity", "wifi_rate_entity", "wifi_status_entity"]], ["positions", ["target_entities"]]];
  function formSensor(mac) {
    const dev = $("stDevices").querySelector(`.st-dev[data-mac="${CSS.escape(mac)}"]`);
    const type = dev && dev.querySelector('[data-f="kind"]').value;
    return dev ? { dev, type, kind: KIND[type] || "", sn: readSensor(dev.querySelector(".st-sensor")) || {} } : null;
  }
  function sensorExtras(mac, sug) {
    const f = formSensor(mac);
    if (!f || !f.kind || f.kind !== (sug.kind || "radar")) return [];
    return EXTRAS.filter(([, keys]) => keys.some((k) => sug[k] && !f.sn[k])).map(([label]) => label);
  }
  $("fdSearch").addEventListener("input", renderDiscover);
  $("fdRefresh").onclick = loadDiscover;
  $("fdList").addEventListener("click", (e) => {
    const add = e.target.closest("[data-fd-add]"), ph = e.target.closest("[data-fd-phone]"), rm = e.target.closest("[data-fd-room]");
    const ex = e.target.closest("[data-fd-extra]");
    if (!add && !ph && !rm && !ex) return;
    if (!cfg.writable) { say("Settings are read only: " + cfg.reason, true); return; }
    if (add) {
      const c = disc.clients.find((x) => x.mac === add.dataset.fdAdd), room = add.parentElement.querySelector(".fd-room").value.trim();
      if (!room) { add.parentElement.querySelector(".fd-room").focus(); say("Pick a room for this device first.", true); return; }
      const h = c.ha || {};
      addDevRow({ mac: c.mac, name: h.name || c.name || c.hostname || c.mac, zone: room, sensor: h.sensor || null });
      say(`${h.name || c.name || c.mac} added to Devices. Press Save to apply.`);
    } else if (ph) {
      const c = disc.clients.find((x) => x.mac === ph.dataset.fdPhone);
      addPhoneRow({ name: (c.ha || {}).name || c.name || c.hostname || "Phone", mac: c.mac });
      say("Phone added. Press Save to apply.");
    } else if (ex) {
      const c = disc.clients.find((x) => x.mac === ex.dataset.fdExtra), f = formSensor(ex.dataset.fdExtra), sug = (c.ha || {}).sensor || {};
      const box = f.dev.querySelector(".st-sensor"), merged = { ...sug, ...f.sn, kind: f.kind };
      for (const [, keys] of EXTRAS) for (const k of keys) if (sug[k] && !f.sn[k]) merged[k] = sug[k];
      if (box) box.remove();
      f.dev.querySelector(".st-edit-foot").insertAdjacentHTML("beforebegin", sensorBox(merged, false, uiType(merged)));
      showIcon(f.dev);
      say(`Added to ${(c.ha || {}).name || c.mac}. Press Save to apply.`);
    } else {
      const el = $("stDevices").querySelector(`.st-dev[data-mac="${CSS.escape(rm.dataset.fdRoom)}"] [data-f="zone"]`);
      if (el) { el.value = rm.dataset.room; say(`Room changed to ${rm.dataset.room}. Press Save to apply.`); }
    }
    dirty = true; zonesList(); checkAll(); renderDiscover();
  });

  let cur = "devices", bar = null;
  async function open(tab) {
    say("Loading…");
    try {
      const r = await fetch("api/config", { cache: "no-store" });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
      cfg = await r.json();
    } catch (e) {
      const err = $("error"); if (err) { err.hidden = false; err.textContent = "Could not load the settings: " + e.message; }
      return;
    }
    render(); show(tab || ((cfg.devices || []).length ? "devices" : "find"));   // no devices yet: start by finding some
    if (!dlg.open) enter();
    clearInterval(bar); bar = setInterval(paintBar, 700);      // the plan editor's changes too
    loadEntities();
  }
  $("stFindDev").onclick = () => show("find");
  $("fdBack").onclick = () => show("devices");
  function show(tab) {                                          // "find" (Find devices) is a page under Devices
    cur = tab;
    const nav = tab === "find" ? "devices" : tab;
    if (tab === "find") { if (disc) renderDiscover(); else loadDiscover(); }
    dlg.querySelectorAll("[data-st]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.st === nav)));
    const b = dlg.querySelector(`[data-st="${nav}"]`), row = b && b.parentElement;         // a phone: the tab row scrolls to show it
    if (row && row.scrollWidth > row.clientWidth) row.scrollTo({ left: b.offsetLeft - (row.clientWidth - b.offsetWidth) / 2, behavior: "smooth" });
    dlg.querySelector(".st-body").scrollTop = 0;
    dlg.querySelectorAll("[data-stp]").forEach((p) => { p.hidden = p.dataset.stp !== tab; });
    if (tab === "plan" && plan()) { plan().show(); }
  }
  dlg.querySelectorAll("[data-st]").forEach((b) => { b.onclick = () => show(b.dataset.st); });

  dlg.addEventListener("input", (e) => { if (e.target.closest('[data-stp="backup"], [data-stp="plan"]')) return;   // not a setting (the plan tracks its own)
    if (e.target.closest('[data-stp="find"]') || e.target.id === "stCalRoom") return;   // a search, or what to calibrate
    const t = e.target, dev = t.closest(".st-dev"), sb = t.closest(".st-sensor");
    dirty = true; said = false; paintBar();
    if (t.dataset.f === "zone") zonesList();
    if (dev && t.dataset.f === "name") dev.querySelector(".st-line .nm").textContent = t.value || "New";
    if (sb) showIcon(dev);   // the line says what it now reads
    if (disc && (t.dataset.f === "zone" || t.id === "stOpt-rooms_from_ha")) renderSync(); });
  dlg.addEventListener("change", (e) => {
    if (e.target.closest('[data-stp="backup"], [data-stp="plan"]')) return;
    const t = e.target;
    if (t.dataset.f === "kind" || t.dataset.t === "type") {   // sensor type: show only that type's fields
      const dev = t.closest(".st-dev"), box = dev.querySelector(".st-sensor");
      const keep = readSensor(box) || {}, standalone = t.dataset.t === "type";
      if (box) box.remove();
      if (!t.value) { showIcon(dev); return; }
      dev.querySelector(".st-edit-foot").insertAdjacentHTML("beforebegin", sensorBox(keep, standalone, t.value));
      showIcon(dev);
      dev.querySelector(`.st-sensor ${standalone ? "input" : "input, select"}`).focus();
      checkAll();
    }
  });
  dlg.addEventListener("click", (e) => {
    const line = e.target.closest(".st-line");
    if (line) { const dev = line.closest(".st-dev"); openRow(dev, !dev.classList.contains("open")); return; }
    const x = e.target.closest("[data-rm]"); if (!x) return;
    const room = x.closest("#stDevices .blk"); x.closest(".st-dev").remove();
    if (room && !room.querySelector(".st-dev")) room.remove();    // its last one: the room goes with it
    dirty = true; said = false; paintBar();
  });
  $("stAddDev").onclick = () => { addDevRow({ mac: "", name: "", zone: "" }, true).querySelector("input:not([type=hidden])").focus(); dirty = true; paintBar(); };
  $("stAddSen").onclick = () => { addRow(senRow({ name: "", zone: "", sensor: null }, true)).querySelector("input").focus(); dirty = true; paintBar(); };
  $("stAddPhone").onclick = () => { addPhoneRow({ name: "", mac: "" }, true).querySelector("input").focus(); dirty = true; paintBar(); };
  /* Backup: download everything as a .zip; import shows what a file holds, then replaces MIRA's files with it */
  const bkLink = () => { $("bkExport").href = $("bkHistory").checked ? "api/export" : "api/export?history=0";
    $("bkExport").download = `mira-backup-${new Date().toISOString().slice(0, 10)}.zip`; };
  $("bkHistory").addEventListener("change", (e) => { e.stopPropagation(); bkLink(); });
  bkLink();
  let bkData = null;
  const fmtDay = (t) => (t ? new Date(t * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "–");
  async function bkSend(apply) {
    const r = await fetch("api/import" + (apply ? "?apply=1" : ""), { method: "POST", body: bkData, headers: { "Content-Type": "application/zip" } });
    const j = await r.json().catch(() => ({ error: "MIRA did not answer" }));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j.summary;
  }
  $("bkFile").addEventListener("change", async (e) => {
    e.stopPropagation();
    const f = e.target.files[0]; e.target.value = "";
    if (!f) return;
    const box = $("bkCheck"); box.hidden = false; box.className = "box"; box.textContent = "Reading the backup…";
    bkData = await f.arrayBuffer();
    try {
      const s = await bkSend(false), sec = s.secrets_needed.filter((k) => !s.secrets_here[k]);
      const h = s.history ? `${s.history.events} events, ${fmtDay(s.history.from)} to ${fmtDay(s.history.to)}` : "not included (the current history stays)";
      box.innerHTML = `<b>${esc(f.name)}</b>, made ${esc(fmtDay(s.exported_at))}
        <ul><li>${s.devices} devices, ${s.sensors} sensors, ${s.phones} phones in ${s.rooms.length} rooms: ${esc(s.rooms.join(", "))}</li>
        <li>Home Assistant: ${esc(s.home_assistant || "not set")} · UniFi gateway: ${esc(s.unifi)}</li>
        <li>Floor plan: ${esc(s.floor_plan)} · 3D model: ${esc(s.model)} · ${s.plan_rooms} rooms drawn</li>
        <li>Calibration: ${s.calibrated_devices ? s.calibrated_devices + " devices" : "none"} · History: ${esc(h)}</li></ul>
        ${sec.length ? `<p class="fd-warn">This MIRA has no ${esc(sec.join(", "))}: add ${sec.length > 1 ? "them" : "it"} to ${esc(secretsAt)}, or those connections won't work.</p>` : ""}
        <div class="st-btns"><button type="button" id="bkGo" class="btn primary">Replace everything with this backup</button>
        <button type="button" id="bkNo" class="btn">Cancel</button></div>`;
      $("bkNo").onclick = () => { box.hidden = true; bkData = null; };
      $("bkGo").onclick = async () => {
        if (anyDirty() && !(await askMira("Your unsaved changes in Settings will be lost.", { ok: "Replace anyway", danger: true }))) return;
        try {
          await bkSend(true);
          box.innerHTML = "<b>Imported.</b> MIRA is restarting on the backup; this page reloads in a few seconds.";
          dirty = false; setTimeout(() => location.reload(), 6000);
        } catch (err) { box.className = "box bad"; box.textContent = "Import failed: " + err.message; }
      };
    } catch (err) { box.className = "box bad"; box.textContent = err.message; bkData = null; }
  });
  const leave = async () => { if (!anyDirty() || await askMira("Discard your changes?", { ok: "Discard", cancel: "Keep editing", danger: true })) dlg.close(); };
  /* Settings is a page under the one top bar of MIRA: the logo and the last buttons stand where they always do, and
   * what only serves the plan steps aside. So the window is not modal; what lies under it is put to sleep instead. */
  const head = document.querySelector("body > .top"), under = document.querySelectorAll("body > main, body > .banner");
  function enter() {
    dlg.show(); document.body.classList.add("in-set"); under.forEach((e) => { e.inert = true; }); setBtnSays(true); watchBack(); paintBar();
  }
  const gear = $("setBtn").innerHTML;
  function setBtnSays(on) {                                     // the button that opened Settings is the way back
    const b = $("setBtn"), say = on ? "Back to the plan" : "Settings";
    b.innerHTML = on ? `<span>‹ Back<span class="wide"> to the plan</span></span>` : gear; b.setAttribute("aria-label", say); b.title = on ? "Back to the plan (Esc)" : "Settings: devices, floor plan, detection";
  }
  dlg.addEventListener("close", () => {
    clearInterval(bar); document.body.classList.remove("in-set"); under.forEach((e) => { e.inert = false; }); setBtnSays(false); said = false; paintBar();
    if (back) { const b = back; back = null; b.onclose = null; b.destroy(); }
  });
  head.addEventListener("click", (e) => {                       // the logo leads home
    if (dlg.open && e.target.closest("#infoBtn")) { e.stopPropagation(); leave(); }
  }, true);
  // Esc leaves, once nothing lies over the page; Android's Back too
  let menuWas = false, back = null;
  const asked = () => document.querySelector("dialog[open]:not(#setDlg)");
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !dlg.open || asked()) return;
    menuWas = !!document.querySelector(".menu:not([hidden]), .suggest");
    e.preventDefault();                                         // else Esc would also close the page through the watcher below, whatever took the key
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dlg.open && !asked() && !menuWas) leave();
  });
  function watchBack() {
    if (back || !window.CloseWatcher) return;
    try { back = new CloseWatcher(); back.onclose = async () => { back = null; await leave(); if (dlg.open) watchBack(); }; } catch (e) { back = null; }
  }
  // Discard: back to what is saved, on the same section
  $("stCancel").onclick = async () => {
    if (!(await askMira("Discard your changes?", { ok: "Discard", cancel: "Keep editing", danger: true }))) return;
    if (plan()) plan().discard();
    await open(cur); said = false; paintBar();
  };
  const saidSaved = () => { say("Saved."); setTimeout(() => { if ($("stMsg").textContent === "Saved.") say(""); }, 4000); };
  const busy = (on) => { saving = on; paintBar(); };

  $("stSave").onclick = async () => {
    const bad = dirty && [...dlg.querySelectorAll('.st-body input')].find((i) => !i.closest('[data-stp="plan"]') && !i.checkValidity());
    if (bad) {
      show(bad.closest("[data-stp]").dataset.stp);
      if (bad.closest(".st-dev")) openRow(bad.closest(".st-dev"));
      if (bad.closest("details")) bad.closest("details").open = true;
      bad.focus(); bad.reportValidity(); return;
    }
    if (planDirty()) {                                          // the floor plan first: it has its own checks
      busy(true); say("Saving…");
      const ok = await plan().save();
      busy(false);
      if (!ok) { say("The floor plan was not saved.", true); show("plan"); return; }
      saidSaved();
    }
    if (!dirty || !(cfg && cfg.writable)) return;
    busy(true); say("Saving…");
    try {
      const r = await fetch("api/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(collect()) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || r.statusText);
      say("Saved to config.yaml. Applying…");
      const want = j.config_version;
      for (let i = 0; i < 40; i++) {           // the server reloads within one poll interval
        await new Promise((res) => setTimeout(res, 500));
        const s = await fetch("api/state", { cache: "no-store" }).then((x) => x.json()).catch(() => null);
        if (s && s.config_version >= want) {
          if (s.error && s.error.startsWith("New settings")) throw new Error(s.error);
          if (window.onPresence) window.onPresence(s);
          dirty = false; await open(cur); saidSaved(); return;
        }
      }
      dirty = false; say("Saved. MIRA is still applying the change.");
    } catch (e) { say(e.message, true); } finally { busy(false); }
  };

  $("setBtn").onclick = () => (dlg.open ? leave() : open());
  if (new URLSearchParams(location.search).has("editplan")) setTimeout(() => open("plan"), 400);
  window.addEventListener("mira:find-devices", () => open("find"));
  if ($("stEditDevs")) $("stEditDevs").onclick = () => open("devices");
  window.PresenceSettings = { open };
  if (new URLSearchParams(location.search).has("settings")) setTimeout(() => open(), 300);
})();
