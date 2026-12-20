"use strict";
/* MIRA dashboard: the live plan (2D / 3D) is the centre; one timeline under it
 * drives replay; a side panel explains rooms, checks devices, lists events and
 * shows the busy hours. Everything shown comes from /api/state (live) or the
 * stored per-minute history (replay); nothing is made up for display. */
const $ = (id) => document.getElementById(id);
// Keys carry a "mira." prefix: inside Home Assistant (add-on panel) the page shares
// Home Assistant's origin, so its storage holds Home Assistant's own keys too.
const store = { get: (k, d) => { try { return localStorage.getItem("mira." + k) ?? d; } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem("mira." + k, v); } catch (e) {} } };
const now = () => Date.now() / 1000;

let last = null;            // latest /api/state
let replay = null;          // replay time (s) or null = live
let tl = null;              // timeline data for the lanes / replay
let tlHours = +store.get("tlHours", 6);
let tlEvents = [];          // events shown as pins on the timeline
let agreement = null;       // Wi-Fi vs sensor agreement, per room
let selRoom = null;         // room open in the panel
let ptab = store.get("ptab", "rooms");
let view = store.get("view", "2d");
let wavesOn = store.get("waves2", "on") !== "off";            // new key: everyone starts with waves on
let namesOn = store.get("names", "off") === "on";             // device names on the plans
let roomsOn = store.get("rooms", "off") === "on";             // room chips (name and state) on the plans

/* ---------------- formatting ---------------- */
const fmtTime = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function dayLabel(t) {
  const d = new Date(t * 1000), today = new Date(), y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}
function ago(t) {
  if (!t) return "";
  const s = Math.max(0, now() - t);
  if (s < 60) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  const dl = dayLabel(t);
  return (dl === "Today" ? "at " : dl + " ") + fmtTime(t);
}
const mins = (s) => { const m = s / 60; return m >= 1 ? (Math.round(m * 10) / 10) + " min" : Math.round(s) + " s"; };
const n1 = (v) => (v == null ? "–" : (+v).toFixed(1));
const pct = (a, b) => (b ? Math.round((100 * a) / b) + "%" : "–");

/* ---------------- theme ---------------- */
const THEMES = ["auto", "light", "dark"];
const SVG = (d) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const THEME_ICON = {
  auto: SVG('<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor"/>'),
  light: SVG('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  dark: SVG('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
};
$("setBtn").innerHTML = SVG('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>');
function applyTheme(t) {
  if (!THEMES.includes(t)) t = "auto";
  document.documentElement.dataset.theme = t;
  $("themeBtn").innerHTML = THEME_ICON[t];
  $("themeBtn").title = "Theme: " + t;
  const dark = t === "dark" || (t === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
    m.content = t === "auto" ? (m.media.includes("dark") ? "#0F1115" : "#F6F7F9") : dark ? "#0F1115" : "#F6F7F9";
  });
  if (window.live3dRetheme) setTimeout(window.live3dRetheme, 30);
  setTimeout(() => { drawLanes(); renderAll(); }, 30);
}
$("themeBtn").onclick = () => {
  const t = THEMES[(THEMES.indexOf(document.documentElement.dataset.theme) + 1) % 3];
  store.set("theme", t); applyTheme(t);
};
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(document.documentElement.dataset.theme));

/* ---------------- PWA ---------------- */
if ("serviceWorker" in navigator) {
  // after an update the new files take over in the background: reload once to show them
  const hadWorker = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadWorker) location.reload(); });
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
let deferred = null;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e; $("installBtn").hidden = false; });
$("installBtn").onclick = async () => { if (!deferred) return; deferred.prompt(); await deferred.userChoice; deferred = null; $("installBtn").hidden = true; };
addEventListener("appinstalled", () => { $("installBtn").hidden = true; });

/* ---------------- calibration ---------------- */
/* The button calibrates the whole home; its ▾ menu calibrates one room, whose devices
   relearn while the other rooms keep their baseline (you can stay in another room). */
let calZone = null;
function askCalibration(zone) {
  calZone = zone;
  $("calibTitle").textContent = zone ? `Calibrate ${zone}` : "Calibrate the whole home";
  $("calibText").textContent = zone
    ? `Only the devices in ${zone} relearn its empty-room baseline; the other rooms keep theirs. Leave ${zone} empty: you can stay in another room.`
    : "Leave every room empty while it records the baseline. Recalibrate after moving furniture or devices.";
  closeCalibMenu(); $("calibDlg").showModal();
}
function closeCalibMenu() { $("calibMenu").hidden = true; $("calibMore").setAttribute("aria-expanded", "false"); }
$("calibBtn").onclick = () => askCalibration(null);
$("calibMore").onclick = () => {
  if (!$("calibMenu").hidden) { closeCalibMenu(); return; }
  const zones = last ? Object.keys(last.state.zones).sort() : [];
  $("calibMenu").innerHTML = `<div class="cm-head">Calibrate one room</div>` + (zones.length
    ? zones.map((z) => `<button type="button" class="cm-room" data-zone="${esc(z)}">${esc(z)}</button>`).join("")
    : `<div class="cm-head">No rooms yet</div>`);
  $("calibMenu").hidden = false; $("calibMore").setAttribute("aria-expanded", "true"); fitPop($("calibMenu"));
};
$("calibMenu").onclick = (e) => { const b = e.target.closest("[data-zone]"); if (b) askCalibration(b.dataset.zone); };
document.addEventListener("pointerdown", (e) => { if (!$("calibMenu").hidden && !e.target.closest(".calwrap")) closeCalibMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("calibMenu").hidden) { closeCalibMenu(); $("calibMore").focus(); } });
$("calibDlg").addEventListener("close", async () => {
  if ($("calibDlg").returnValue !== "ok") return;
  const body = calZone ? JSON.stringify({ seconds: Number($("calibDur").value), zones: [calZone] }) : $("calibDur").value;
  await fetch("api/calibrate", { method: "POST", body, headers: { "Content-Type": calZone ? "application/json" : "text/plain" } }).catch(() => {});
  tick();
});
/* The banner counts down every second between polls. The end time is taken
   against the server's clock (state.t), so a phone with a wrong clock still counts right. */
let calib = null;                       // {from, until} in local seconds, or null
function setCalibration(s) {
  if (!s.calibrating || !s.calib_until) { calib = null; }
  else {
    const skew = now() - (s.t || now());
    calib = { from: (s.calib_from || s.calib_until) + skew, until: s.calib_until + skew, zones: s.calib_zones || null };
  }
  renderCalibration();
}
function renderCalibration() {
  $("calibBanner").hidden = !calib;
  $("calibBtn").disabled = $("calibMore").disabled = !!calib;
  if (!calib) { $("calibBtn").textContent = "Calibrate"; return; }
  const what = calib.zones ? calib.zones.join(", ") : null;
  $("calibWhat").textContent = what ? `Calibrating ${what}` : "Calibrating the whole home";
  $("calibKeep").textContent = what ? `Keep ${what} empty; the other rooms keep working` : "Keep every room empty";
  const left = Math.max(0, Math.ceil(calib.until - now()));
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  $("calibLeft").textContent = left ? `${clock} left` : "finishing…";
  $("calibBtn").textContent = `Calibrating ${clock}`;
  const span = calib.until - calib.from;
  $("calibFill").style.width = `${span > 0 ? Math.min(100, (100 * (now() - calib.from)) / span) : 0}%`;
}
setInterval(() => calib && renderCalibration(), 1000);
if (new URLSearchParams(location.search).has("calibrate")) setTimeout(() => $("calibDlg").showModal(), 300);

/* ---------------- small chart ---------------- */
function spark(cv, pts, color, thr) {
  const r = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  cv.width = w * r; cv.height = h * r;
  const c = cv.getContext("2d"); c.scale(r, r); c.clearRect(0, 0, w, h);
  if (pts.length < 2) return;
  const ys = pts.map((p) => p[1]);
  let lo = Math.min(...ys), hi = Math.max(...ys);
  if (thr != null) { lo = 0; hi = Math.max(hi, thr * 1.4); }
  else if (hi - lo < 8) { const m = (hi + lo) / 2; hi = m + 4; lo = m - 4; }
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
  const X = (t) => ((t - t0) / (t1 - t0 || 1)) * w, Y = (v) => h - 3 - ((v - lo) / (hi - lo || 1)) * (h - 6);
  if (thr != null) {
    c.strokeStyle = css("--mut"); c.globalAlpha = 0.6; c.setLineDash([4, 4]); c.lineWidth = 1;
    c.beginPath(); c.moveTo(0, Y(thr)); c.lineTo(w, Y(thr)); c.stroke(); c.setLineDash([]); c.globalAlpha = 1;
  }
  c.strokeStyle = color; c.lineWidth = 1.6; c.lineJoin = "round"; c.beginPath();
  pts.forEach((p, i) => (i ? c.lineTo(X(p[0]), Y(p[1])) : c.moveTo(X(p[0]), Y(p[1]))));
  c.stroke();
}
const spanLabel = (pts) => (pts.length > 1 ? "last " + Math.max(1, Math.round((pts[pts.length - 1][0] - pts[0][0]) / 60)) + " min" : "collecting…");

/* ---------------- what each room / device / sensor means ---------------- */
const roomState = (zs) => ROOM_STATE[zs.state] || ROOM_STATE.learning;   // the server decides zs.state
const sensorsIn = (s, z) => Object.entries(s.csi || {}).filter(([, n]) => n.zone === z);
const devicesIn = (s, z) => Object.entries(s.anchors || {}).filter(([, a]) => a.zone === z);
const kindName = (n) => ({ motion: "motion sensor", presence: "presence sensor", wifi: "Wi-Fi sensing" }[n.type] || (n.kind === "radar" ? "presence sensor" : "Wi-Fi sensing"));

const sensorText = (n) => n.now || "";   // the server phrases it (mira/devicestate.py); replay sets its own

/* Why a room shows its state: written by the server (mira/roomstate.py). Live rooms carry
 * it in the state; for a replayed minute it is asked for once and kept. */
const whyCache = new Map();
function roomWhy(z, zs) {
  if (!zs.replay) return zs.why || [];
  const minute = Math.floor(replay / 60) * 60, key = z + "@" + minute;
  if (whyCache.has(key)) return whyCache.get(key);
  // while playing: worked out here from the recorded minute (no request per minute played);
  // paused on a minute: the server's full explanation, asked once it has settled
  clearTimeout(roomWhy.timer);
  if (!playing) roomWhy.timer = setTimeout(() => {
    fetch(`api/explain?zone=${encodeURIComponent(z)}&t=${minute}`, { cache: "no-store" }).then((r) => r.json())
      .then((j) => { whyCache.set(key, j.why || []); if (whyCache.size > 500) whyCache.delete(whyCache.keys().next().value); renderAll(); })
      .catch(() => {});
  }, 300);
  return localWhy(zs);
}
function localWhy(zs) {
  const thr = (last && last.state.threshold) || 3, hold = Math.round((((last && last.state.detector) || {}).hold_s || 300) / 60);
  if (zs.state === "nodata") return ["Nothing recorded for this minute."];
  if (zs.state === "movement") return [zs.wifi_score != null && zs.wifi_score >= thr ? `Wi-Fi: score ${n1(zs.wifi_score)} was over the threshold ${n1(thr)}.` : "The room's sensor saw movement."];
  if (zs.state === "occupied") return [zs.sensor_presence ? "The room's sensor saw someone." : `Recent movement: a room stays occupied for ${hold} min after the last movement.`];
  return ["No movement recorded in this minute."];
}

/* Each device's and sensor's verdict {level, label, text} comes from the server (mira/devicestate.py). */
const verdict = (x) => x.verdict || { level: "info", label: "…", text: "" };

/* ---------------- header ---------------- */
function renderHeader(d) {
  const s = d.state;
  $("homePill").classList.toggle("on", !!s.anyone_home);
  $("homeText").textContent = s.anyone_home ? "Someone home" : "Nobody detected";
  $("phones").innerHTML = Object.entries(s.phones || {}).map(([p, on]) =>
    `<span class="chip ${on ? "on" : ""}" title="${on ? "On the Wi-Fi" : "Not seen on the Wi-Fi recently"}">${esc(p)} · ${on ? "home" : "away"}</span>`).join("");
  let st;
  const learning = Object.values(s.zones).filter((z) => z.state === "learning").length;
  setCalibration(s);
  if (s.calibrating) st = "Calibrating";
  else if (learning) st = `Learning · ${learning} room${learning > 1 ? "s" : ""}`;
  else st = s.calibrated ? "Calibrated" : "Self-learned baseline";
  $("statusPill").textContent = `${d.source_label || d.source} · ${st}`;
  $("statusPill").classList.toggle("hot", !!s.calibrating);
  $("error").hidden = !d.error; $("error").textContent = d.error || "";
}

/* ---------------- rooms panel ---------------- */
function shown() { return replay == null ? last : replayState(replay); }

function renderRooms(d) {
  const s = d.state, thr = s.threshold;
  if (selRoom && s.zones[selRoom]) return renderRoomDetail(d);
  $("roomDetail").hidden = true; $("roomList").hidden = false;
  const list = $("roomList"), zones = Object.keys(s.zones), mode = replay == null ? "live" : "replay";
  // the cards are built once (same rooms, same mode) and then only updated: a replay changes the
  // minute many times a second, and rebuilding them made the list jump
  const key = mode + "|" + zones.join("\u0001");
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    const empty = zones.length ? "" : `<p class="note">No devices yet. Open Settings (gear) → <b>Devices</b> and add a few Wi-Fi devices that never move: each one watches its room.</p>`;
    const note = mode === "replay" ? `<p class="note">Replay: each room as recorded. The strip shows the hour around the replay time; the line is that minute.</p>` : "";
    list.innerHTML = note + empty + zones.map((z) => `<button class="room" data-z="${esc(z)}">
      <span class="rname">${esc(z)}</span><span class="state"></span><span class="rsub"></span>
      <canvas data-z="${esc(z)}"></canvas><span class="chev">›</span></button>`).join("");
    list.querySelectorAll(".room").forEach((b) => (b.onclick = () => openRoom(b.dataset.z)));
  }
  for (const b of list.querySelectorAll(".room")) {
    const z = b.dataset.z, zs = s.zones[z], st = roomState(zs);
    const bits = [];
    if (zs.wifi_score != null) bits.push(`Wi-Fi ${n1(zs.wifi_score)} / ${n1(thr)}`);
    for (const [name, n] of sensorsIn(s, z)) bits.push(`${name}: ${sensorText(n)}`);
    if (!zs.replay && zs.last_motion) bits.push(`moved ${ago(zs.last_motion)}`);
    b.className = `room ${st.cls}`;
    const badge = b.querySelector(".state"); badge.className = `state ${st.cls}`; badge.textContent = st.label;
    const sub = b.querySelector(".rsub"), text = bits.join(" · ") || (mode === "replay" ? "Nothing recorded" : "");
    if (sub.textContent !== text) { sub.textContent = text; sub.title = text; }
    const cv = b.querySelector("canvas");
    if (mode === "live") spark(cv, (d.scores[z] || []).map((p) => [p[0], p[2] ?? p[1]]), css("--score"), thr);
    else roomStrip(cv, z, replay);
  }
}

/* A room's states around a replay minute: 45 min before, 15 after; the line is that minute. */
function roomStrip(cv, z, t) {
  const r = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  if (cv.width !== Math.round(w * r)) { cv.width = Math.round(w * r); cv.height = Math.round(h * r); }
  const c = cv.getContext("2d"); c.setTransform(r, 0, 0, r, 0, 0); c.clearRect(0, 0, w, h);
  const from = Math.floor(t / 60) * 60 - 45 * 60, to = from + 60 * 60, X = (u) => ((u - from) / (to - from)) * w;
  c.fillStyle = css("--chip"); c.fillRect(0, 6, w, h - 12);
  const idx = tl && tl.index[z], hot = css("--score"), ok = css("--ok");
  if (idx) for (let u = from; u < to; u += 60) {
    const row = idx.get(u); if (!row || row.state === "empty" || row.state === "nodata") continue;
    c.fillStyle = row.state === "movement" ? hot : ok; c.globalAlpha = row.state === "movement" ? 0.85 : 0.45;
    c.fillRect(X(u), 6, Math.max(1, X(u + 60) - X(u)), h - 12);
  }
  c.globalAlpha = 1; c.fillStyle = css("--accent"); c.fillRect(X(Math.floor(t / 60) * 60) - 1, 2, 2, h - 4);
}

function openRoom(z) {
  selRoom = z;
  if (last && last.layout && last.layout.rooms && z in last.layout.rooms) setFloor(window.PlanFloors(last.layout).room(z));   // show the floor it is on
  if (window.liveSelect) window.liveSelect(z);
  if (window.live3dSelect) window.live3dSelect(z);
  showPanel("rooms");
  if (!agreement || now() - agreement.at > 300) loadAgreement();
  loadRoomEvents(z);
  if (matchMedia("(max-width: 999px)").matches) document.querySelector(".panel").scrollIntoView({ behavior: "smooth", block: "start" });
}
function closeRoom() {
  selRoom = null;
  if (window.liveSelect) window.liveSelect(null);
  if (window.live3dSelect) window.live3dSelect(null);
  renderAll();
}
window.onRoomPick = openRoom;
$("live").addEventListener("click", (e) => { const z = window.liveHit && window.liveHit(e.clientX, e.clientY); if (z) openRoom(z); });

let roomEvents = { z: null, list: [] };
async function loadRoomEvents(z) {
  try {
    const list = await (await fetch(`api/events?limit=8&zone=${encodeURIComponent(z)}`, { cache: "no-store" })).json();
    roomEvents = { z, list }; renderAll();
  } catch (e) { /* offline */ }
}
async function loadAgreement() {
  try {
    agreement = await (await fetch("api/agreement?hours=24", { cache: "no-store" })).json();
    agreement.at = now(); renderAll();
  } catch (e) { /* offline */ }
}

function agreementHtml(z, s) {
  const a = agreement && agreement.zones[z];
  if (!sensorsIn(s, z).length) return "";
  const head = `<h4>Wi-Fi compared with the ${sensorsIn(s, z).some(([, n]) => n.kind === "radar") ? "radar" : "sensor"} <span class="mut">· last 24 h</span></h4>`;
  if (!a || !a.enough) return head + `<p class="mut small">Not enough minutes recorded yet with the sensor online (${a ? a.present + a.empty : 0} so far; this needs ${a ? a.needed : 30}). Minutes are recorded from this update on.</p>`;
  const cur = agreement.threshold, best = a.rows.find((r) => r.threshold === a.suggested);   // the server suggests (mira/history.py advise)
  const advice = !best ? "" : best.current ? `<p class="good small">The current threshold (${cur}) keeps false alarms at 5% or less.</p>`
    : `<p class="small">Suggested threshold: <b>${best.threshold}</b>, the lowest that keeps false alarms at 5% or less. It applies to every room. <button class="link" id="goThr">Change it in Settings</button></p>`;
  const rows = a.rows.map((r) => ({ t: r.threshold, caught: r.caught, falseR: r.false_alarms, cur: r.current }));
  const sawSome = a.present ? `The sensor saw someone for ${a.present} min: Wi-Fi flagged movement in <b>${pct(a.hit_present, a.present)}</b> of them.` : "The sensor hasn't seen anyone yet in this period.";
  return head + `<p class="small">${sawSome}
    It saw nobody for ${a.empty} min: Wi-Fi still flagged movement (false alarms) in <b>${pct(a.hit_empty, a.empty)}</b>.</p>
    <table class="thr"><thead><tr><th>Threshold</th><th>Caught</th><th>False alarms</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="${r.cur ? "cur" : ""}"><td>${r.t}${r.cur ? " (now)" : ""}</td><td>${r.caught == null ? "–" : Math.round(r.caught * 100) + "%"}</td><td>${r.falseR == null ? "–" : Math.round(r.falseR * 100) + "%"}</td></tr>`).join("")}
    </tbody></table>
    <p class="mut small">A radar also sees people sitting still, which Wi-Fi signal strength can't, so "caught" is a low estimate.</p>${advice}`;
}

function renderRoomDetail(d) {
  const s = d.state, z = selRoom, zs = s.zones[z], thr = s.threshold, st = roomState(zs);
  const live = last.state;                                     // devices and sensors: always live
  const devs = devicesIn(live, z), sens = sensorsIn(live, z);
  const pts = (d.scores[z] || []).map((p) => [p[0], p[2] ?? p[1]]);
  const box = $("roomDetail"), mode = replay == null ? "live" : "replay";
  $("roomList").hidden = true; box.hidden = false;
  // built once per room and mode, then updated in place: a replay changes the minute many times
  // a second, and rebuilding it all (lines of different length) made the panel jump
  if (box.dataset.key !== z + "|" + mode) {
    box.dataset.key = z + "|" + mode;
    box.innerHTML = `
      <div class="dhead"><button class="btn small ghost" id="backRooms" aria-label="Back to all rooms">‹ Rooms</button>
        <h3>${esc(z)}</h3><span class="state" id="rdState"></span></div>
      ${mode === "replay" ? `<div class="rd-replay">
          <dl class="rd-rows"><dt>At</dt><dd id="rdAt"></dd><dt>Wi-Fi score</dt><dd id="rdWifi"></dd>
            <dt>Sensor</dt><dd id="rdSensor"></dd><dt>Why</dt><dd id="rdWhy"></dd></dl>
          <canvas id="rdStrip" class="rd-strip" aria-label="The room's state over the hour around the replay time"></canvas>
          <p class="mut small">The strip: 45 min before and 15 min after; orange movement, green occupied; the line is the replay minute.</p>
        </div>` : `<ul class="why" id="rdWhyList"></ul>
        <h4>Wi-Fi score <span class="mut" id="rdSpan"></span></h4><canvas id="roomChart" class="chart"></canvas>`}
      <div id="rdRest"></div>`;
    $("backRooms").onclick = closeRoom;
  }
  const badge = $("rdState"); badge.className = `state ${st.cls}`; badge.textContent = st.label;
  const why = roomWhy(z, zs).filter((l) => !l.startsWith("Replay:"));
  if (mode === "replay") {
    const set = (id, t) => { const el = $(id); if (el.textContent !== t) { el.textContent = t; el.title = t; } };
    set("rdAt", `${dayLabel(replay)} ${fmtTime(replay)}`);
    set("rdWifi", zs.wifi_score == null ? "not recorded" : `${n1(zs.wifi_score)} / ${n1(thr)}${zs.wifi_score >= thr ? " · over" : ""}`);
    set("rdSensor", zs.sensor_online == null ? (sens.length ? "not recorded" : "no sensor") : !zs.sensor_online ? "offline" : zs.sensor_presence ? "saw someone" : "saw nobody");
    set("rdWhy", why.join(" · ") || "Nothing recorded for this minute.");
    roomStrip($("rdStrip"), z, replay);
  } else {
    $("rdWhyList").innerHTML = why.map((l) => `<li>${esc(l)}</li>`).join("");
    $("rdSpan").textContent = `· ${spanLabel(pts)} · dashed line = threshold ${n1(thr)}`;
    spark($("roomChart"), pts, css("--score"), thr);
  }
  const rest = `
    <h4>Devices in this room${mode === "replay" ? ' <span class="mut">· live now</span>' : ""}</h4>
    ${devs.length ? devs.map(([mac, a]) => { const v = verdict(a); return `<div class="dv"><span>${esc(a.name)}</span><span class="tag ${v.level}">${esc(v.label)}</span><span class="num">${n1(a.score)}</span></div>`; }).join("") : `<p class="mut small">No Wi-Fi devices in this room.</p>`}
    ${sens.length ? `<h4>Sensors${mode === "replay" ? ' <span class="mut">· live now</span>' : ""}</h4>` + sens.map(([name, n]) => { const v = verdict(n); return `<div class="dv"><span>${esc(name)} <small class="mut">${kindName(n)}</small></span><span class="tag ${v.level}">${esc(sensorText(n))}</span><span></span></div>`; }).join("") : ""}
    ${agreementHtml(z, live)}
    <h4>Recent events</h4>
    ${roomEvents.z === z && roomEvents.list.length ? roomEvents.list.map((e) => `<button class="evrow" data-t="${e.t}"><span>${esc(e.detail)}</span><span class="mut">${esc(dayLabel(e.t))} ${fmtTime(e.t)}</span></button>`).join("") : `<p class="mut small">None yet.</p>`}`;
  const rd = $("rdRest");
  if (rd.dataset.html !== rest) {                               // only when it really changed
    rd.dataset.html = rest; rd.innerHTML = rest;
    if ($("goThr") && window.PresenceSettings) $("goThr").onclick = () => window.PresenceSettings.open("detection");
    rd.querySelectorAll(".evrow").forEach((b) => (b.onclick = () => jumpTo(+b.dataset.t)));
  }
}

/* ---------------- devices panel ---------------- */
function renderDevices(d) {
  const s = d.state, multiAp = Object.keys(s.radios || {}).length > 1, radios = s.radios || {};
  const ORDER = { bad: 0, warn: 1, info: 2, hot: 3, ok: 4 };
  const items = Object.entries(s.anchors).map(([mac, a]) => ({ mac, a, v: verdict(a) }))
    .sort((x, y) => ORDER[x.v.level] - ORDER[y.v.level] || x.a.zone.localeCompare(y.a.zone));
  const sens = Object.entries(s.csi || {}).map(([name, n]) => ({ name, n, v: verdict(n) }));
  const attention = items.filter((i) => i.v.level === "bad" || i.v.level === "warn").length + sens.filter((i) => i.v.level === "bad").length;
  $("devBadge").hidden = !attention; $("devBadge").textContent = attention;
  $("devSummary").textContent = attention ? `${attention} of ${items.length + sens.length} need attention.` : `All ${items.length + sens.length} devices and sensors are working.`;
  if (ptab !== "devices") return;
  const open = new Set([...$("devList").querySelectorAll("details[open]")].map((e) => e.dataset.k));
  const devRow = ({ mac, a, v }) => `
    <details class="dev ${v.level}" data-k="${esc(mac)}" ${open.has(mac) ? 'open data-was="1"' : ""}>
      <summary><span class="dname">${esc(a.name)}<small>Wi-Fi device</small></span><span class="tag ${v.level}">${esc(v.label)}</span></summary>
      <p class="small">${esc(v.text)}</p>
      <dl class="nums">
        <dt>Signal</dt><dd>${a.rssi == null ? "–" : a.rssi + " dBm"}</dd>
        <dt>New readings</dt><dd>${a.rate == null ? "measuring…" : a.rate + " / min"}</dd>
        <dt>Last reading</dt><dd>${a.age == null ? "–" : a.age < 60 ? a.age + " s ago" : mins(a.age) + " ago"}</dd>
        <dt>Readings in window</dt><dd>${a.n}</dd>
        <dt>Spread (std) now / empty</dt><dd>${a.std ?? "–"} / ${a.base_std ?? "–"} dB</dd>
        <dt>Level (mean) now / empty</dt><dd>${a.mean ?? "–"} / ${a.base_mean ?? "–"} dBm</dd>
        <dt>Score / threshold</dt><dd>${n1(a.score)} / ${n1(s.threshold)}</dd>
        ${multiAp ? `<dt>Access point</dt><dd>${esc((radios[a.ap] || {}).name || a.ap || "–")}${a.roams ? ` · switched ${a.roams}×` : ""}</dd>` : ""}
        <dt>MAC</dt><dd class="mono">${esc(mac)}</dd>
      </dl>
      <h5>Signal <span class="mut">· ${spanLabel(d.series[mac] || [])}</span></h5>
      <canvas class="chart sm" data-mac="${esc(mac)}"></canvas>
    </details>`;
  const senRow = ({ name, n, v }) => `
    <details class="dev ${v.level}" data-k="s:${esc(name)}" ${open.has("s:" + name) ? 'open data-was="1"' : ""}>
      <summary><span class="dname">${esc(name)}<small>${kindName(n)}</small></span><span class="tag ${v.level}">${esc(v.label)}</span></summary>
      <p class="small">${esc(v.text)}</p>
      ${n.score != null ? `<dl class="nums"><dt>Score</dt><dd>${esc(n.score)}</dd></dl>` : ""}
    </details>`;
  // one group per room (A to Z); in each, what needs attention first, then by name
  const find = ($("devFind").value || "").trim().toLowerCase();
  const match = (...t) => !find || t.join(" ").toLowerCase().includes(find);
  const groups = new Map();
  const add = (zone, row, level, name) => { if (!groups.has(zone)) groups.set(zone, []); groups.get(zone).push({ row, level, name }); };
  for (const it of items) if (match(it.a.name, it.a.zone, it.mac, "wi-fi")) add(it.a.zone || "No room", devRow(it), it.v.level, it.a.name || it.mac);
  for (const it of sens) if (match(it.name, it.n.zone, kindName(it.n), "sensor")) add(it.n.zone || "No room", senRow(it), it.v.level, it.name);
  const zones = [...groups.keys()].sort((x, y) => x.localeCompare(y, undefined, { sensitivity: "base", numeric: true }));
  $("devList").innerHTML = zones.map((z) => {
    const list = groups.get(z).sort((x, y) => ORDER[x.level] - ORDER[y.level] || x.name.localeCompare(y.name, undefined, { sensitivity: "base", numeric: true }));
    const warn = list.filter((x) => x.level === "bad" || x.level === "warn").length;
    return `<section class="devgroup"><h4 class="devroom">${esc(z)} <span class="mut">· ${list.length}${warn ? ` · <span class="hotc">${warn} need${warn === 1 ? "s" : ""} attention</span>` : ""}</span></h4>${list.map((x) => x.row).join("")}</section>`;
  }).join("") || `<p class="mut pad">${find ? "No device matches." : "No devices yet."}</p>`;
  $("devList").querySelectorAll("details").forEach((el) => el.addEventListener("toggle", () => {
    if (!el.open) return;
    drawDevCharts();
    if (el.dataset.was) { delete el.dataset.was; return; }   // re-drawn open (the list refreshes): not a new pick
    const sensor = el.dataset.k.startsWith("s:"), key = sensor ? el.dataset.k.slice(2) : el.dataset.k;
    focusDevice(sensor ? "csi" : "anchors", key);
  }));
  drawDevCharts();
}
/* A device opened in the side panel: show its floor, then zoom the plan (2D or 3D) on it. */
function focusDevice(kind, key) {
  if (!last) return;
  const s = last.state, it = kind === "csi" ? (s.csi || {})[key] : s.anchors[key];
  if (!it) return;
  const FL = window.PlanFloors(last.layout || {});
  const onDev = kind === "csi" && it.mac && s.anchors[it.mac];         // a sensor on a Wi-Fi device sits where that device is
  setFloor(FL.dev(onDev ? it.mac : key, it.zone));
  requestAnimationFrame(() => {
    if (window.liveFocus) window.liveFocus(onDev ? "anchors" : kind, onDev ? it.mac : key);
    if (window.live3dFocus) window.live3dFocus(onDev ? "anchors" : kind, onDev ? it.mac : key);
  });
}
function drawDevCharts() {
  if (!last) return;
  $("devList").querySelectorAll("details[open] canvas[data-mac]").forEach((cv) => spark(cv, last.series[cv.dataset.mac] || [], css("--spark")));
}

$("devFind").addEventListener("input", () => { if (last) renderDevices(last); });

/* A row of chips on one line: arrows at the ends while there is more that way, swipe or
 * drag sideways, and a mouse wheel scrolls it sideways. */
function hscrollUpdate(row) {
  const box = row.parentElement, max = row.scrollWidth - row.clientWidth;
  box.querySelector('[data-d="-1"]').hidden = row.scrollLeft <= 2;
  box.querySelector('[data-d="1"]').hidden = row.scrollLeft >= max - 2;
}
function hscroll(row) {
  const box = row.parentElement;
  box.querySelectorAll(".hs-btn").forEach((b) => (b.onclick = () => row.scrollBy({ left: +b.dataset.d * row.clientWidth * 0.7, behavior: "smooth" })));
  row.addEventListener("scroll", () => hscrollUpdate(row), { passive: true });
  new ResizeObserver(() => hscrollUpdate(row)).observe(row);
  row.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || row.scrollWidth <= row.clientWidth) return;
    e.preventDefault(); row.scrollLeft += e.deltaY;
  }, { passive: false });
  row.addEventListener("pointerdown", (e) => {                   // a mouse drags it like a finger
    if (e.pointerType !== "mouse" || e.button) return;
    const x0 = e.clientX, s0 = row.scrollLeft; let moved = false;
    const move = (ev) => { if (Math.abs(ev.clientX - x0) > 4) moved = true; if (moved) { row.scrollLeft = s0 - (ev.clientX - x0); row.classList.add("dragging"); } };
    const up = () => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up);
      row.classList.remove("dragging");
      if (moved) { row.dataset.dragged = "1"; setTimeout(() => delete row.dataset.dragged, 0); }   // the click that ends a drag picks nothing
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  });
}
hscroll($("evFilter"));

/* ---------------- events panel ---------------- */
const HOME_LANE = "Someone home";   // timeline row: a phone on the Wi-Fi or any room occupied (the header's "Someone home")
const EV_ICON = { enter: ["●", "hot"], motion: ["↯", "hot"], empty: ["○", ""], arrive: ["⌂", "ok"], leave: ["→", ""], calibration: ["◎", ""] };
let evFilter = "", events = [], lastEventT = 0, unseen = 0, lastSeenRender = Infinity;
async function loadEvents(seen) {
  try {
    const q = evFilter ? `&zone=${encodeURIComponent(evFilter)}` : "";
    events = await (await fetch(`api/events?limit=150${q}`, { cache: "no-store" })).json();
    renderEvents();
    if (seen) { unseen = 0; $("evBadge").hidden = true; }
  } catch (e) { /* offline */ }
}
function renderEvents() {
  const zones = last ? Object.keys(last.state.zones) : [], ef = $("evFilter"), key = zones.join("|");
  if (ef.dataset.key !== key) {                                // built when the rooms change: the row keeps its scroll
    ef.dataset.key = key;
    ef.innerHTML = [`<button class="chip btnchip" data-z="">All</button>`].concat(zones.map((z) => `<button class="chip btnchip" data-z="${esc(z)}">${esc(z)}</button>`)).join("");
    ef.querySelectorAll("button").forEach((b) => (b.onclick = () => { if (ef.dataset.dragged) return; evFilter = b.dataset.z; loadEvents(true); }));
  }
  ef.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.z === evFilter));
  const cur = ef.querySelector(".on");
  if (cur && ef.dataset.sel !== evFilter) {                     // a new pick: in view, clear of the arrows
    ef.dataset.sel = evFilter;
    if (cur.offsetLeft < ef.scrollLeft + 30) ef.scrollLeft = cur.offsetLeft - 34;
    else if (cur.offsetLeft + cur.offsetWidth > ef.scrollLeft + ef.clientWidth - 30) ef.scrollLeft = cur.offsetLeft + cur.offsetWidth - ef.clientWidth + 34;
  }
  hscrollUpdate(ef);
  if (!events.length) { $("events").innerHTML = `<p class="mut pad">No events yet.</p>`; return; }
  let html = "", day = "";
  for (const e of events) {
    const dl = dayLabel(e.t);
    if (dl !== day) { day = dl; html += `<div class="evday">${esc(dl)}</div>`; }
    const [ic, cls] = EV_ICON[e.kind] || ["•", ""];
    html += `<button class="ev ${e.t > lastSeenRender ? "new" : ""}" data-t="${e.t}"><span class="ic ${cls}">${ic}</span>
      <span class="d">${esc(e.detail)}${e.zone ? `<small>${esc(e.zone)}</small>` : ""}</span><span class="t">${fmtTime(e.t)}</span></button>`;
  }
  $("events").innerHTML = html;
  $("events").querySelectorAll(".ev").forEach((b) => (b.onclick = () => jumpTo(+b.dataset.t)));
  lastSeenRender = events[0].t;
}
let evPollAt = 0;
async function checkNewEvents() {
  if (Date.now() - evPollAt < 4000) return;
  evPollAt = Date.now();
  try {
    const fresh = await (await fetch("api/events?limit=10", { cache: "no-store" })).json();
    if (!lastEventT) { lastEventT = fresh[0] ? fresh[0].t : now(); return; }
    const news = fresh.filter((e) => e.t > lastEventT).reverse();
    if (!news.length) return;
    lastEventT = news[news.length - 1].t;
    tlEvents = tlEvents.concat(news); drawLanes();
    if (ptab !== "events") { unseen += news.length; $("evBadge").textContent = unseen; $("evBadge").hidden = false; }
    else loadEvents(true);
    if (selRoom && news.some((e) => e.zone === selRoom)) loadRoomEvents(selRoom);
    notify(news);
  } catch (e) { /* offline */ }
}
function notifState() {
  if (!("Notification" in window)) return "unsupported";
  return Notification.permission === "granted" && store.get("notify") === "1" ? "on" : Notification.permission === "denied" ? "denied" : "off";
}
function paintNotifBtn() {
  const s = notifState();
  $("notifBtn").textContent = { on: "Notifications on", off: "Enable notifications", denied: "Notifications blocked", unsupported: "Notifications unavailable" }[s];
  $("notifBtn").disabled = s === "denied" || s === "unsupported";
}
$("notifBtn").onclick = async () => {
  if (notifState() === "on") { store.set("notify", "0"); return paintNotifBtn(); }
  const p = await Notification.requestPermission();
  if (p === "granted") store.set("notify", "1");
  paintNotifBtn();
};
async function notify(news) {
  if (notifState() !== "on") return;
  const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
  for (const e of news.filter((x) => ["enter", "motion", "arrive", "leave"].includes(x.kind)).slice(-3)) {
    const opts = { body: fmtTime(e.t), icon: "icons/icon-192.png", badge: "icons/icon-96.png", tag: "presence-" + (e.zone || e.kind) };
    if (reg && reg.showNotification) reg.showNotification(e.detail, opts); else new Notification(e.detail, opts);
  }
}

/* ---------------- week panel (heatmap) ---------------- */
let hmDays = 7, hmData = null;
async function loadHeatmap() {
  try {
    const tz = -new Date().getTimezoneOffset();
    hmData = await (await fetch(`api/heatmap?days=${hmDays}&tz=${tz}`, { cache: "no-store" })).json();
    renderHeatmap();
  } catch (e) { /* offline */ }
}
function renderHeatmap() {
  if (!hmData) return;
  const zones = last ? Object.keys(last.state.zones) : Object.keys(hmData.zones);
  const max = Math.max(1, ...Object.values(hmData.zones).flat()), hot = css("--score");
  let html = `<div class="hm-z"></div>` + Array.from({ length: 24 }, (_, h) => `<div class="hm-h">${h % 6 === 0 ? h : ""}</div>`).join("");
  for (const z of zones) {
    const row = hmData.zones[z] || new Array(24).fill(0);
    html += `<div class="hm-z" title="${esc(z)}">${esc(z)}</div>` + row.map((v, h) => {
      const a = v / max;
      return `<div class="hm-c" title="${esc(z)}, ${h}:00–${h + 1}:00: ${v.toFixed(1)} min of movement a day" style="${a > 0.02 ? `background:color-mix(in srgb, ${hot} ${Math.round(15 + a * 85)}%, var(--chip))` : ""}"></div>`;
    }).join("");
  }
  $("heatmap").innerHTML = html;
  $("hmHint").textContent = hmDays === 1 ? "Minutes of movement in each hour today." : `Average minutes of movement in each hour, over the ${hmData.days} day${hmData.days > 1 ? "s" : ""} with data in the last ${hmDays}.`;
}

/* ---------------- panel tabs ---------------- */
function showPanel(p) {
  ptab = p; store.set("ptab", p);
  document.querySelectorAll(".ptabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.p === p)));
  for (const k of ["rooms", "devices", "events", "week"]) $("p-" + k).hidden = k !== p;
  if (p === "events") loadEvents(true);
  if (p === "week") loadHeatmap();
  renderAll();
}
document.querySelectorAll(".ptabs button").forEach((b) => (b.onclick = () => { if (b.dataset.p === "rooms" && ptab === "rooms" && selRoom) closeRoom(); showPanel(b.dataset.p); }));
$("statusPill").onclick = () => showPanel("devices");
$("findDevs").onclick = () => dispatchEvent(new Event("mira:find-devices"));
$("homePill").onclick = () => { if (selRoom) closeRoom(); showPanel("rooms"); };
function segInit(id, attr, cb) {
  $(id).querySelectorAll("button").forEach((b) => (b.onclick = () => {
    $(id).querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    cb(+b.dataset[attr]);
  }));
}
segInit("hmRange", "d", (v) => { hmDays = v; loadHeatmap(); });

/* ---------------- render loop ---------------- */
function renderAll() {
  if (!last || !last.state || !last.state.zones) return;
  renderHeader(last);
  const d = shown();
  if (ptab === "rooms") renderRooms(d);
  renderDevices(last);
}
async function tick() {
  try {
    const r = await fetch("api/state", { cache: "no-store" });
    if (!r.ok) throw new Error(r.status);
    last = await r.json();
    $("offline").hidden = true;
    if (replay == null) emit(last);
    renderAll();
    checkNewEvents();
  } catch (e) { $("offline").hidden = false; }
}
window.onPresence = (d) => { last = d; if (replay == null) emit(d); renderAll(); };   // settings.js after a save
document.addEventListener("visibilitychange", () => !document.hidden && tick());
setInterval(() => !document.hidden && tick(), 2000);
addEventListener("resize", () => { drawLanes(); renderAll(); });

/* ---------------- live views ---------------- */
let threeLoading = false;
// a replay that is not playing is a still picture: the views stop their animation clock
window.MIRA.frozen = () => replay != null && !playing;
function wavesMode() { return !wavesOn ? "off" : replay != null ? "dim" : "on"; }
function emit(d) {
  window.__lastPresence = d;
  paintFloors(d);
  const m = wavesMode();
  if (window.liveWaves) window.liveWaves(m);
  if (window.live3dWaves) window.live3dWaves(m);
  if (view === "2d" && window.liveUpdate) window.liveUpdate(d);
  if (view === "3d" && window.live3dUpdate) window.live3dUpdate(d);
}
function setView(v) {
  view = v; store.set("view", v);
  document.querySelectorAll(".stage .seg [data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === v)));
  $("live").hidden = v !== "2d"; $("live3d").hidden = v !== "3d";
  if (v === "3d" && !window.live3dUpdate && !threeLoading) {
    threeLoading = true;
    import("./live3d.js").then(() => { if (selRoom && window.live3dSelect) window.live3dSelect(selRoom); emit(shown() || last); })
      .catch((e) => { $("error").hidden = false; $("error").textContent = "3D view couldn't start: " + e.message; });
  }
  if (last) emit(shown());
}
document.querySelectorAll(".stage .seg [data-view]").forEach((b) => (b.onclick = () => setView(b.dataset.view)));
/* Floor picker: a home on several floors shows one floor at a time (layout.floors) */
window.MIRA_FLOOR = +store.get("floor", 0) || 0;
let floorsKey = "";
function setFloor(i) {
  if (i === window.MIRA_FLOOR) return;
  window.MIRA_FLOOR = i; store.set("floor", i); paintFloors(last);
  if (last) emit(shown());
}
function paintFloors(d) {
  const list = window.PlanFloors((d && d.layout) || {}).list, seg = $("floorSeg");
  if (window.MIRA_FLOOR >= list.length) window.MIRA_FLOOR = 0;
  seg.hidden = list.length < 2;
  const k = list.map((f) => f.name).join("|");
  if (k !== floorsKey) {
    floorsKey = k;
    seg.innerHTML = list.map((f, i) => `<button type="button" data-floor="${i}">${esc(f.name)}</button>`).join("");
    seg.querySelectorAll("[data-floor]").forEach((b) => (b.onclick = () => setFloor(+b.dataset.floor)));
  }
  seg.querySelectorAll("[data-floor]").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.floor === window.MIRA_FLOOR)));
}
/* Display menu: Names and Waves switches for the floor plan */
function paintWaves() { $("wavesChk").checked = wavesOn; }
$("wavesChk").onchange = (e) => { wavesOn = e.target.checked; store.set("waves2", wavesOn ? "on" : "off"); if (last) emit(shown()); };
$("dispBtn").onclick = () => { const m = $("dispMenu"), open = m.hidden; m.hidden = !open; $("dispBtn").setAttribute("aria-expanded", String(open)); fitPop(m); };
document.addEventListener("pointerdown", (e) => { if (!$("dispMenu").hidden && !e.target.closest(".dispwrap")) { $("dispMenu").hidden = true; $("dispBtn").setAttribute("aria-expanded", "false"); } });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("dispMenu").hidden) { $("dispMenu").hidden = true; $("dispBtn").setAttribute("aria-expanded", "false"); $("dispBtn").focus(); } });
function paintNames() {
  window.MIRA_NAMES = namesOn;                                   // views that load later read it
  $("namesChk").checked = namesOn;
  if (window.liveNames) window.liveNames(namesOn);
  if (window.live3dNames) window.live3dNames(namesOn);
}
$("namesChk").onchange = (e) => { namesOn = e.target.checked; store.set("names", namesOn ? "on" : "off"); paintNames(); };
function paintRooms() {
  window.MIRA_ROOMS = roomsOn; $("roomsChk").checked = roomsOn;
  if (window.liveRooms) window.liveRooms(roomsOn);
  if (window.live3dRooms) window.live3dRooms(roomsOn);
}
$("roomsChk").onchange = (e) => { roomsOn = e.target.checked; store.set("rooms", roomsOn ? "on" : "off"); paintRooms(); };
$("infoBtn").innerHTML = SVG('<circle cx="12" cy="12" r="9.5"/><path d="M12 11v6"/><circle cx="12" cy="7.6" r=".6" fill="currentColor"/>');
$("infoBtn").onclick = () => { const open = $("legend").hidden; $("legend").hidden = !open; $("infoBtn").setAttribute("aria-expanded", String(open)); fitPop($("legend")); };

/* wall view: the plan alone, full screen (#wall) */
function applyWall() {
  const on = location.hash === "#wall";
  document.body.classList.toggle("wall", on);
  $("wallExit").hidden = !on;
  $("wallBtn").innerHTML = SVG(on ? WALL_OUT : WALL_IN);
  $("wallBtn").title = on ? "Leave the wall view (Esc)" : "Wall view: the plan alone, full screen (for a wall tablet). Esc to leave.";
  setTimeout(() => { drawLanes(); if (last) emit(shown()); }, 50);
}
/* Resize the side panel and the timeline by dragging the bars between them and the plan.
 * Dragged nearly shut, or double-clicked, a part hides; the bar stays to bring it back.
 * Sizes are kept on this device. */
(function splits() {
  const app = document.querySelector(".app");
  const parts = {
    panel: { bar: $("splitPanel"), v: "--pw", min: 260, max: () => app.clientWidth * 0.6, def: 420, key: "pw",
      at: (e, r) => r.right - e.clientX },
    tl: { bar: $("splitTl"), v: "--th", min: 90, max: () => app.clientHeight * 0.7, def: null, key: "th",
      at: (e, r) => r.bottom - e.clientY },
  };
  // the plan's canvases follow their own size (ResizeObserver); the timeline redraws on "resize",
  // at most every 120 ms while dragging and once at the end
  let redrawAt = 0, redrawTimer = 0;
  const redraw = (now) => {
    clearTimeout(redrawTimer);
    if (now || Date.now() - redrawAt > 120) { redrawAt = Date.now(); dispatchEvent(new Event("resize")); }
    else redrawTimer = setTimeout(() => redraw(true), 120);
  };
  function set(name, px, keep = true) {          // px: a size, 0 hidden, null automatic (the timeline's own height)
    const p = parts[name];
    app.classList.toggle(name === "panel" ? "no-panel" : "no-tl", px === 0);
    if (px) app.style.setProperty(p.v, Math.round(px) + "px"); else app.style.removeProperty(p.v);
    if (keep) store.set(p.key, px == null ? "" : String(Math.round(px)));
    if (px) p.last = px;
    p.bar.setAttribute("aria-valuetext", px === 0 ? "hidden" : px ? Math.round(px) + " px" : "automatic");
    redraw();
  }
  // an event picked for replay: the timeline it plays on comes back if it was hidden
  window.showTimeline = () => { if (app.classList.contains("no-tl")) set("tl", parts.tl.last || null); };
  for (const [name, p] of Object.entries(parts)) {
    const saved = store.get(p.key, "");
    if (saved !== "") set(name, Math.min(+saved, p.max()) || 0, false);
    p.bar.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      e.preventDefault();
      try { p.bar.setPointerCapture(e.pointerId); } catch (err) { /* the window listeners below still follow it */ }
      p.bar.classList.add("drag"); document.body.classList.add("splitting");
      const r = app.getBoundingClientRect(), pad = name === "panel" ? parseFloat(getComputedStyle(app).paddingRight) : parseFloat(getComputedStyle(app).paddingBottom);
      // the size follows the pointer from where it was grabbed (no jump on the first move)
      const el = name === "panel" ? document.querySelector(".panel") : document.querySelector(".timeline");
      const hidden = app.classList.contains(name === "panel" ? "no-panel" : "no-tl");
      const start = hidden ? 0 : (name === "panel" ? el.offsetWidth : el.offsetHeight), grab = p.at(e, r);
      let frame = 0, want = start, moved = false;
      const apply = (keep) => set(name, want < p.min * 0.6 ? 0 : Math.min(p.max(), Math.max(p.min, want)), keep);
      const move = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        want = start + p.at(ev, r) - grab; moved = moved || Math.abs(want - start) > 2;
        if (moved && !frame) frame = requestAnimationFrame(() => { frame = 0; apply(false); });
      };
      const up = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
        p.bar.removeEventListener("lostpointercapture", up);
        cancelAnimationFrame(frame); frame = 0;
        p.bar.classList.remove("drag"); document.body.classList.remove("splitting");
        if (moved) { apply(true); redraw(true); }                    // kept once, at the end
      };
      addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
      p.bar.addEventListener("lostpointercapture", up);
    });
    p.bar.addEventListener("dblclick", () => {
      const hidden = app.classList.contains(name === "panel" ? "no-panel" : "no-tl");
      set(name, hidden ? (p.last || p.def) : 0);
    });
    p.bar.addEventListener("keydown", (e) => {
      const grow = { panel: ["ArrowLeft", "ArrowRight"], tl: ["ArrowUp", "ArrowDown"] }[name];
      if (!grow.includes(e.key)) return;
      e.preventDefault();
      const el = name === "panel" ? document.querySelector(".panel") : document.querySelector(".timeline");
      const cur = app.classList.contains(name === "panel" ? "no-panel" : "no-tl") ? 0 : (name === "panel" ? el.offsetWidth : el.offsetHeight);
      const next = cur + (e.key === grow[0] ? 30 : -30);
      set(name, next < p.min ? (e.key === grow[0] ? p.min : 0) : Math.min(p.max(), next));
    });
  }
})();
const WALL_IN = '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>', WALL_OUT = '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>';
function leaveWall() { history.replaceState(null, "", location.pathname + location.search); applyWall(); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); }
$("wallBtn").onclick = () => {
  if (document.body.classList.contains("wall")) { leaveWall(); return; }
  location.hash = "wall"; document.documentElement.requestFullscreen?.().catch(() => {});
};
$("wallExit").onclick = leaveWall;
// Esc leaves full screen (the browser does that): the wall view goes with it
document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement && document.body.classList.contains("wall")) leaveWall(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && document.body.classList.contains("wall") && !document.querySelector("dialog[open]")) leaveWall(); });
addEventListener("hashchange", applyWall);

/* ---------------- timeline + replay ---------------- */
async function loadTimeline() {
  try {
    const [t, ev] = await Promise.all([
      fetch(`api/timeline?hours=${tlHours}`, { cache: "no-store" }).then((r) => r.json()),
      fetch(`api/events?limit=500`, { cache: "no-store" }).then((r) => r.json()),
    ]);
    t.index = {};
    for (const [z, rows] of Object.entries(t.zones)) { const m = new Map(); rows.forEach((row) => m.set(row.t, row)); t.index[z] = m; }
    tl = t; tlEvents = ev;
    drawLanes();
    if (replay != null) { setReplay.lastMinute = null; setReplay(replay); }
  } catch (e) { /* offline */ }
}
segInit("tlRange", "h", (h) => { tlHours = h; store.set("tlHours", h); loadTimeline(); });
document.querySelectorAll("#tlRange button").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.h === tlHours)));
setInterval(() => { if (!document.hidden) loadTimeline(); }, 60000);

/* A past minute, from what was stored for it (the server sends each minute's state
 * and named fields; see mira/roomstate.py). Devices and sensors have no per-device
 * history: device paths show the room's peak score that minute, sensors show the
 * presence recorded for the room. Unknown fields stay null. */
function replayState(t) {
  const live = last;
  if (!live || !tl) return live;
  const minute = Math.floor(t / 60) * 60;
  const zones = {};
  for (const z of Object.keys(live.state.zones)) {
    const row = tl.index[z] && tl.index[z].get(minute);
    if (!row) { zones[z] = { state: "nodata", motion: false, occupied: false, score: 0, ready: false, last_motion: null, wifi_score: null, wifi_motion: null, sensor_online: null, sensor_presence: null, replay: true }; continue; }
    zones[z] = { ...row, ready: true, last_motion: null, sensor_moving: null, replay: true };   // motion / occupied come with the row
  }
  const anchors = {};
  for (const [m, a] of Object.entries(live.state.anchors)) anchors[m] = { ...a, score: zones[a.zone] ? zones[a.zone].score : 0 };
  const csi = {};
  for (const [n, c] of Object.entries(live.state.csi || {})) {
    const zs = zones[c.zone] || {};
    const online = zs.sensor_online == null ? null : zs.sensor_online;   // null = not recorded
    const now = online == null ? "not recorded for this minute" : !online ? "was offline" : zs.sensor_presence ? "saw someone" : "saw nobody";
    csi[n] = { ...c, online, motion: zs.sensor_presence, moving: null, score: null, norm: null, missing: [], now };
  }
  return { ...live, scores: {}, state: { ...live.state, zones, anchors, csi, calibrating: false } };
}

function fmtReplay(t) {
  const m = Math.round((now() - t) / 60);
  const rel = m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
  return `${dayLabel(t)} ${fmtTime(t)} · ${rel}`;
}
function setReplay(t, ff = false) {
  replay = t;
  const isLive = t == null;
  $("replayTag").hidden = isLive;
  $("liveBtn").classList.toggle("live-on", isLive);
  $("tlTime").textContent = isLive ? "Now" : (ff ? "⏩ " : "") + fmtReplay(t);
  $("lanes").setAttribute("aria-valuetext", isLive ? "Now" : fmtReplay(t));
  if (isLive) { stopPlay(); setReplay.lastMinute = null; if (last) emit(last); renderAll(); drawLanes(); return; }
  const minute = Math.floor(t / 60);
  const d = replayState(t);
  const any = d && Object.values(d.state.zones).some((z) => z.state !== "nodata");
  $("replayTag").textContent = any ? "Replay · " + dayLabel(t) + " " + fmtTime(t) : "No data recorded at " + fmtTime(t);
  if (minute !== setReplay.lastMinute) {
    setReplay.lastMinute = minute; emit(d);
    // the side panel at most 4 times a second while playing (the plan follows every minute)
    clearTimeout(setReplay.panelTimer);
    const since = performance.now() - (setReplay.panelAt || 0);
    if (!playing || since > 250) { setReplay.panelAt = performance.now(); renderAll(); }
    else setReplay.panelTimer = setTimeout(() => { setReplay.panelAt = performance.now(); renderAll(); }, 250 - since);
  }
  drawLanes();
}
function jumpTo(t) {
  if (window.showTimeline) window.showTimeline();
  if (!tl || t < tl.start) { tlHours = 24; document.querySelectorAll("#tlRange button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.h === "24"))); }
  if (now() - t > 24 * 3600) { $("tlTime").textContent = "Replay only covers the last 24 hours"; return; }
  stopPlay();
  const go = () => setReplay(Math.min(t, now() - 60));
  if (!tl || t < tl.start) loadTimeline().then(go); else go();
}
$("liveBtn").onclick = () => setReplay(null);

/* lanes: one row per room, movement / occupied per minute, events as pins */
let lanesGeo = null;
function drawLanes() {
  const cv = $("lanes"), w = cv.clientWidth;
  if (!w || !last) return;
  const r = devicePixelRatio || 1, live = Object.keys(last.state.zones);
  // rooms that no longer exist keep a lane while they have history in the range
  const gone = tl ? Object.keys(tl.zones).filter((z) => !live.includes(z) && tl.zones[z].some((row) => row.state !== "empty")) : [];
  const zones = live.concat(gone);
  const lanes = [HOME_LANE].concat(zones);
  const lane = 22, top = 4, gap = 8, left = Math.min(120, w * 0.26), h = top + lanes.length * lane + gap + 18;
  const laneY = (i) => top + i * lane + (i > 0 ? gap : 0);      // "Someone home" on top, set apart from the rooms below
  cv.style.height = h + "px"; cv.width = w * r; cv.height = h * r;
  const c = cv.getContext("2d"); c.scale(r, r); c.clearRect(0, 0, w, h);
  const end = tl ? tl.end : now(), start = end - tlHours * 3600;
  const X = (t) => left + ((t - start) / (end - start)) * (w - left - 6);
  lanesGeo = { left, w, start, end, top, lane, lanes, X, laneY };
  const hot = css("--score"), ok = css("--ok"), mut = css("--mut"), chip = css("--chip"), fg = css("--fg"), acc = css("--accent"), card = css("--card");
  c.font = "500 12px system-ui,sans-serif"; c.textBaseline = "middle";
  // calibrations: a band across every row (they are not a room's or the home's event)
  const cal = calibrations(start, end);
  for (const [a, b] of cal) { c.fillStyle = acc; c.globalAlpha = 0.12; c.fillRect(X(a), top, Math.max(2, X(b) - X(a)), laneY(lanes.length - 1) + lane - top); c.globalAlpha = 1; }
  lanes.forEach((z, i) => {
    const y = laneY(i);
    if (z === HOME_LANE) {                                          // someone home: any room occupied, or a phone on the Wi-Fi
      c.fillStyle = mut; c.globalAlpha = 0.5; c.fillRect(0, y + lane + gap / 2 - 1, w - 6, 1); c.globalAlpha = 1;
      c.fillStyle = fg; c.textAlign = "left"; c.fillText(z, 0, y + lane / 2);
      c.fillStyle = chip; c.fillRect(left, y + 4, w - left - 6, lane - 8);
      c.fillStyle = acc; c.globalAlpha = 0.45;
      for (const [a, b] of homeSpans(zones, start, end)) c.fillRect(X(a), y + 4, Math.max(1, X(b) - X(a)), lane - 8);
      c.globalAlpha = 1;
      return;
    }
    c.fillStyle = z === selRoom ? acc : gone.includes(z) ? mut : fg; c.textAlign = "left";
    c.fillText(z.length > 15 ? z.slice(0, 14) + "…" : z, 0, y + lane / 2);
    c.fillStyle = chip; c.fillRect(left, y + 4, w - left - 6, lane - 8);
    if (tl && tl.zones[z]) for (const row of tl.zones[z]) {         // the same state the replay shows
      if (row.t < start || row.state === "empty") continue;
      const x = X(row.t), bw = Math.max(1, X(row.t + 60) - x);
      if (row.state === "movement") { c.fillStyle = hot; c.globalAlpha = 0.35 + 0.65 * Math.min(1, row.motion_s / 40); }
      else { c.fillStyle = ok; c.globalAlpha = 0.4; }
      c.fillRect(x, y + 4, bw, lane - 8);
      c.globalAlpha = 1;
    }
  });
  // event pins
  const pins = [];
  for (const e of tlEvents) {
    if (e.t < start || e.t > end || e.kind === "calibration") continue;   // calibrations are the bands above
    const i = e.zone ? lanes.indexOf(e.zone) : lanes.indexOf(HOME_LANE);
    if (i < 0) continue;
    const x = X(e.t), y = laneY(i) + 4;
    const col = ["enter", "motion"].includes(e.kind) ? hot : e.kind === "arrive" ? ok : mut;
    c.fillStyle = card; c.beginPath(); c.arc(x, y, 3.6, 0, Math.PI * 2); c.fill();
    c.strokeStyle = col; c.lineWidth = 2; c.stroke();
    pins.push({ x, y, e });
  }
  lanesGeo.pins = pins;
  // hour labels
  c.fillStyle = mut; c.font = "11px system-ui,sans-serif"; c.textAlign = "center";
  const step = tlHours <= 6 ? 3600 : 3 * 3600;
  let lastEnd = -Infinity;                                   // a narrow screen: skip labels that would touch
  for (let t = Math.ceil(start / step) * step; t < end; t += step) {
    const x = X(t); c.globalAlpha = 0.35; c.fillRect(x, top, 1, laneY(lanes.length - 1) + lane - top); c.globalAlpha = 1;
    const label = fmtTime(t), half = c.measureText(label).width / 2;
    if (x + half < w - 4 && x - half > left && x - half > lastEnd + 8) { c.fillText(label, x, h - 8); lastEnd = x + half; }
  }
  // playhead
  const px = replay == null ? X(end) : X(replay);
  c.fillStyle = replay == null ? hot : acc; c.fillRect(px - 1, top - 2, 2, laneY(lanes.length - 1) + lane - top + 4);
}
/* [start, end] of each calibration in the range, from its started / finished events. */
function calibrations(start, end) {
  const out = []; let from = null;
  for (const e of tlEvents.filter((x) => x.kind === "calibration").sort((a, b) => a.t - b.t)) {
    if (/started/i.test(e.detail)) from = e.t;
    else { out.push([from ?? Math.max(start, e.t - 300), e.t]); from = null; }
  }
  if (from != null) out.push([from, last && last.state.calibrating ? end : from + 60]);
  return out.filter(([a, b]) => b >= start && a <= end);
}
/* Minutes when someone was home: any room occupied or moving that minute, or a phone on the
 * Wi-Fi (between its arrive and leave events; before its first event, the opposite of it). */
function homeSpans(zones, start, end) {
  const spans = [];
  for (const z of zones) for (const row of (tl && tl.zones[z]) || []) if (row.state === "movement" || row.state === "occupied") spans.push([row.t, row.t + 60]);
  const byPhone = {};
  for (const e of tlEvents) if (e.kind === "arrive" || e.kind === "leave") (byPhone[e.detail.replace(/ (arrived home|left)$/, "")] ||= []).push(e);
  for (const [ph, evs] of Object.entries(byPhone)) {
    evs.sort((a, b) => a.t - b.t);
    let from = evs[0].kind === "leave" ? start : null;
    for (const e of evs) {
      if (e.kind === "arrive") from = from ?? e.t;
      else if (from != null) { spans.push([from, e.t]); from = null; }
    }
    if (from != null) spans.push([from, end]);
    delete byPhone[ph];
  }
  for (const [ph, home] of Object.entries((last && last.state.phones) || {}))      // phones with no event in range: as they are now
    if (home && !tlEvents.some((e) => (e.kind === "arrive" || e.kind === "leave") && e.detail.startsWith(ph + " "))) spans.push([start, end]);
  spans.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const sp of spans) { const l = out[out.length - 1]; if (l && sp[0] <= l[1] + 1) l[1] = Math.max(l[1], sp[1]); else out.push([...sp]); }
  return out;
}
function laneTime(clientX) {
  const g = lanesGeo, b = $("lanes").getBoundingClientRect(), x = clientX - b.left;
  return g.start + Math.max(0, Math.min(1, (x - g.left) / (g.w - g.left - 6))) * (g.end - g.start);
}
let dragging = false;
$("lanes").addEventListener("pointerdown", (e) => {
  if (!lanesGeo) return;
  const b = $("lanes").getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top;
  const pin = (lanesGeo.pins || []).find((p) => Math.hypot(p.x - x, p.y - y) < 8);
  if (pin) { jumpTo(pin.e.t); return; }
  if (x < lanesGeo.left - 4) { const i = lanesGeo.lanes.findIndex((_, k) => y >= lanesGeo.laneY(k) && y < lanesGeo.laneY(k) + lanesGeo.lane), z = lanesGeo.lanes[i]; if (z && last.state.zones[z]) openRoom(z); return; }
  stopPlay(); dragging = true;
  try { $("lanes").setPointerCapture(e.pointerId); } catch (err) { /* synthetic or finished pointer */ }
  const t = laneTime(e.clientX); setReplay(t > lanesGeo.end - 90 ? null : t);
});
$("lanes").addEventListener("pointermove", (e) => {
  if (!lanesGeo) return;
  if (dragging) { const t = laneTime(e.clientX); setReplay(t > lanesGeo.end - 90 ? null : t); return; }
  const b = $("lanes").getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top;
  const pin = (lanesGeo.pins || []).find((p) => Math.hypot(p.x - x, p.y - y) < 8);
  $("lanes").style.cursor = pin || x < lanesGeo.left - 4 ? "pointer" : "ew-resize";
  $("lanes").title = pin ? `${pin.e.detail} · ${dayLabel(pin.e.t)} ${fmtTime(pin.e.t)}` : "";
});
addEventListener("pointerup", () => { dragging = false; });
$("lanes").addEventListener("keydown", (e) => {
  if (!lanesGeo) return;
  const cur = replay ?? lanesGeo.end, step = 300;
  if (e.key === "ArrowLeft") { e.preventDefault(); stopPlay(); setReplay(Math.max(lanesGeo.start, cur - step)); }
  else if (e.key === "ArrowRight") { e.preventDefault(); stopPlay(); const t = cur + step; setReplay(t >= lanesGeo.end - 90 ? null : t); }
  else if (e.key === "End") { e.preventDefault(); setReplay(null); }
  else if (e.key === "Home") { e.preventDefault(); stopPlay(); setReplay(firstRecorded() || lanesGeo.start); }
});
function firstRecorded() {
  let first = Infinity;
  if (tl) for (const rows of Object.values(tl.zones)) if (rows.length) first = Math.min(first, rows[0].t);
  return isFinite(first) ? first : null;
}

/* playback: busy stretches at 6 min/s, quiet ones (nothing in the next 15 min) at 90 min/s */
let playFrame = 0, playLast = 0, playing = false;
function activeSoon(t, n = 15) {
  if (!tl) return false;
  const m0 = Math.floor(t / 60) * 60;
  for (const idx of Object.values(tl.index || {})) for (let k = 0; k <= n; k++) {
    const row = idx.get(m0 + k * 60);
    if (row && row.state !== "empty") return true;
  }
  return false;
}
function stopPlay() {
  if (playFrame) cancelAnimationFrame(playFrame);
  playFrame = 0; playing = false;
  $("playBtn").textContent = "▶"; $("playBtn").setAttribute("aria-label", "Replay the timeline");
}
function playStep(ts) {
  const dt = Math.min(0.1, (ts - (playLast || ts)) / 1000); playLast = ts;
  const busy = activeSoon(replay);
  const t = replay + dt * (busy ? 6 : 90) * 60;
  if (t >= lanesGeo.end - 60) { stopPlay(); setReplay(null); return; }
  setReplay(t, !busy);
  playFrame = requestAnimationFrame(playStep);
}
$("playBtn").onclick = async () => {
  if (playing) return stopPlay();
  if (!tl) await loadTimeline();
  if (!lanesGeo) return;
  if (replay == null) setReplay(Math.max(lanesGeo.start, firstRecorded() || lanesGeo.start));
  playing = true; playLast = 0;
  $("playBtn").textContent = "❚❚"; $("playBtn").setAttribute("aria-label", "Pause replay");
  playFrame = requestAnimationFrame(playStep);
};
document.addEventListener("keydown", (e) => {        // space = play / pause
  if (e.code !== "Space" || /INPUT|TEXTAREA|SELECT|BUTTON|SUMMARY/.test(document.activeElement.tagName) || document.querySelector("dialog[open]")) return;
  e.preventDefault(); $("playBtn").click();
});

/* ---------------- start ---------------- */
applyTheme(document.documentElement.dataset.theme || "auto");
paintWaves(); paintNames(); paintRooms(); paintNotifBtn();
setView(view);
showPanel(["rooms", "devices", "events", "week"].includes(ptab) ? ptab : "rooms");
applyWall();
tick().then(loadTimeline);
