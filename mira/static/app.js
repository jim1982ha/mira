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
let turnOn = store.get("turn", matchMedia("(prefers-reduced-motion: reduce)").matches ? "off" : "on") === "on";   // the 3D view turns when left alone
let namesOn = store.get("names", "off") === "on";             // device names on the plans
let roomsOn = store.get("rooms", "on") === "on";              // room names (and state) on the plans

/* ---------------- formatting ---------------- */
const fmtTime = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function dayLabel(t) {
  const d = new Date(t * 1000), today = new Date(), y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}
// a time as short as it can be: the day only when it isn't today
const when = (t) => { const d = dayLabel(t); return (d === "Today" ? "" : d + " ") + fmtTime(t); };
// a server text with a time in it: `{t}` in the text, the time beside it
const timed = (text, t) => String(text || "").replace("{t}", t ? when(t) : "");
const mins = (s) => { const m = s / 60; return m >= 1 ? (Math.round(m * 10) / 10) + " min" : Math.round(s) + " s"; };
const n1 = (v) => (v == null ? "–" : (+v).toFixed(1));
const pct = (a, b) => (b ? Math.round((100 * a) / b) + "%" : "–");

/* ---------------- theme ---------------- */
const THEMES = ["auto", "light", "dark"];
const SVG = (d) => `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const THEME_ICON = {
  auto: SVG('<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor"/>'),
  light: SVG('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  dark: SVG('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
};
$("setBtn").innerHTML = SVG('<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.6"/><circle cx="8" cy="17" r="2.6"/>');
function applyTheme(t) {
  if (!THEMES.includes(t)) t = "auto";
  document.documentElement.dataset.theme = t;
  $("themeBtn").innerHTML = THEME_ICON[t];
  $("themeBtn").title = "Theme: " + t;
  const dark = t === "dark" || (t === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
    m.content = t === "auto" ? (m.media.includes("dark") ? "#15191A" : "#FFFFFF") : dark ? "#15191A" : "#FFFFFF";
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
    : "Leave every room empty while MIRA learns the quiet signal. 10 minutes is a good start; several hours also teach it how the signal changes with the time of day.";
  closeCalibMenu(); paintCalibEnds(); $("calibDlg").showModal();
}
/* the chosen length in seconds, or null when it is not one (1 minute to 12 hours) */
function calibSeconds() {
  if ($("calibDur").value !== "own") return Number($("calibDur").value);
  const s = Number($("calibH").value) * 3600 + Number($("calibM").value) * 60;
  return $("calibH").validity.valid && $("calibM").validity.valid && s >= 60 && s <= 12 * 3600 ? s : null;
}
function paintCalibEnds() {
  $("calibOwn").hidden = $("calibDur").value !== "own";
  const s = calibSeconds();
  $("calibGo").disabled = s == null;
  $("calibEnds").textContent = s == null ? "Choose between 1 minute and 12 hours."
    : `Ends at ${fmtTime(now() + s)}${new Date((now() + s) * 1000).toDateString() === new Date().toDateString() ? "" : " tomorrow"}.` + (s > 3600 ? " Don't restart or update MIRA before then: that would stop it." : "");
}
for (const id of ["calibDur", "calibH", "calibM"]) $(id).addEventListener("input", paintCalibEnds);
$("calibCancel").onclick = () => $("calibDlg").close("");
setInterval(() => { if ($("calibDlg").open) paintCalibEnds(); }, 20000);
window.askCalibration = askCalibration;                         // Settings > Detection offers it too
function closeCalibMenu() { $("calibMenu").hidden = true; $("calibMore").setAttribute("aria-expanded", "false"); }
$("calibBtn").onclick = () => askCalibration(null);
$("calibMore").onclick = () => {
  if (!$("calibMenu").hidden) { closeCalibMenu(); return; }
  const zones = last ? Object.keys(last.state.zones).sort() : [];
  $("calibMenu").innerHTML = `<div class="mh">Calibrate one room</div>` + (zones.length
    ? zones.map((z) => `<button type="button" class="mi" data-zone="${esc(z)}">${esc(z)}</button>`).join("")
    : `<div class="mh">No rooms yet</div>`);
  $("calibMenu").hidden = false; $("calibMore").setAttribute("aria-expanded", "true"); fitPop($("calibMenu"));
};
$("calibMenu").onclick = (e) => { const b = e.target.closest("[data-zone]"); if (b) askCalibration(b.dataset.zone); };
document.addEventListener("pointerdown", (e) => { if (!$("calibMenu").hidden && !e.target.closest(".calwrap")) closeCalibMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("calibMenu").hidden) { closeCalibMenu(); $("calibMore").focus(); } });
$("calibDlg").addEventListener("close", async () => {
  if ($("calibDlg").returnValue !== "ok") return;
  const s = calibSeconds(); if (s == null) return;
  const body = calZone ? JSON.stringify({ seconds: s, zones: [calZone] }) : String(s);
  await fetch("api/calibrate", { method: "POST", body, headers: { "Content-Type": calZone ? "application/json" : "text/plain" } }).catch(() => {});
  tick();
});
/* The banner counts down every second between polls. The end time is taken
   against the server's clock (state.t), so a phone with a wrong clock still counts right. */
$("calibEnd").onclick = () => {
  if (!calib) return;
  const enough = now() - calib.from >= calib.keep;
  $("calibKeepGo").hidden = !enough;
  $("calibEndText").textContent = enough
    ? "Keep what it has learnt so far, or stop and go back to the previous calibration. If someone was already in the home, don't keep it."
    : "It has only just started, so there is nothing to keep yet. Stopping goes back to the previous calibration.";
  $("calibEndDlg").returnValue = ""; $("calibEndDlg").showModal();
};
$("calibEndDlg").addEventListener("close", async () => {
  const how = $("calibEndDlg").returnValue; if (!how) return;
  await fetch("api/calibrate/end", { method: "POST", body: how, headers: { "Content-Type": "text/plain" } }).catch(() => {});
  tick();
});
let calib = null;                       // {from, until} in local seconds, or null
function setCalibration(s) {
  if (!s.calibrating || !s.calib_until) { calib = null; }
  else {
    const skew = now() - (s.t || now());
    calib = { from: (s.calib_from || s.calib_until) + skew, until: s.calib_until + skew, zones: s.calib_zones || null, keep: s.calib_keep_s || 0 };
  }
  renderCalibration();
}
function renderCalibration() {
  $("calibBanner").hidden = !calib;
  $("calibBtn").disabled = $("calibMore").disabled = !!calib;
  if (!calib) { $("calibBtn").textContent = "Calibrate"; if ($("calibEndDlg").open) $("calibEndDlg").close(""); return; }
  const what = calib.zones ? calib.zones.join(", ") : null;
  $("calibWhat").textContent = what ? `Calibrating ${what}` : "Calibrating the whole home";
  $("calibKeep").textContent = what ? `Keep ${what} empty; the other rooms keep working` : "Keep every room empty";
  const left = Math.max(0, Math.ceil(calib.until - now()));
  const two = (n) => String(n).padStart(2, "0"), h = Math.floor(left / 3600), m = Math.floor(left / 60) % 60;
  const clock = h ? `${h} h ${two(m)} min` : `${m}:${two(left % 60)}`;
  $("calibLeft").textContent = left ? `${clock} left, until ${fmtTime(calib.until)}` : "finishing…";
  $("calibBtn").textContent = `Calibrating ${clock}`;
  const span = calib.until - calib.from;
  $("calibFill").style.width = `${span > 0 ? Math.min(100, (100 * (now() - calib.from)) / span) : 0}%`;
}
setInterval(() => calib && renderCalibration(), 1000);
if (new URLSearchParams(location.search).has("calibrate")) setTimeout(() => askCalibration(null), 300);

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
  c.lineWidth = 1.7; c.lineJoin = "round"; c.beginPath();
  pts.forEach((p, i) => (i ? c.lineTo(X(p[0]), Y(p[1])) : c.moveTo(X(p[0]), Y(p[1]))));
  c.strokeStyle = thr != null ? css("--mut") : color; c.stroke();
  if (thr != null) {                                            // what counts as movement: over the line, in its colour
    c.save(); const clip = new Path2D(); clip.rect(0, 0, w, Y(thr)); c.clip(clip); c.strokeStyle = color; c.stroke(); c.restore();
  }
}
const spanLabel = (pts) => (pts.length > 1 ? "last " + Math.max(1, Math.round((pts[pts.length - 1][0] - pts[0][0]) / 60)) + " min" : "collecting…");

/* ---------------- what each room / device / sensor means ---------------- */
const roomState = (zs) => ROOM_STATE[zs.state] || ROOM_STATE.learning;   // the server decides zs.state
const sensorsIn = (s, z) => Object.entries(s.csi || {}).filter(([, n]) => n.zone === z);
// a sensor that is also one of the Wi-Fi devices is shown with that device, once
const ownSensor = (s, mac) => Object.entries(s.csi || {}).find(([, n]) => n.on_device && n.mac === mac);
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
  const hold = Math.round((((last && last.state.detector) || {}).hold_s || 300) / 60);
  if (zs.state === "nodata") return ["Nothing recorded for this minute."];
  if (zs.state === "movement") return [zs.wifi_motion === false ? "The room's sensor saw movement." : "The Wi-Fi in this room was disturbed."];
  if (zs.state === "occupied") return [zs.sensor_presence ? "The room's sensor saw someone." : `Recent movement: a room stays occupied for ${hold} min after the last movement.`];
  return ["No movement recorded in this minute."];
}

/* Each device's and sensor's verdict {level, label, text} comes from the server (mira/devicestate.py). */
const verdict = (x) => x.device || x.verdict || { level: "info", label: "…", text: "" };

/* ---------------- header and the sentence ---------------- */
function renderHeader(d) {
  const s = d.state, phones = Object.entries(s.phones || {}), home = phones.filter(([, on]) => on).map(([p]) => p), away = phones.filter(([, on]) => !on).map(([p]) => p);
  $("homeText").textContent = s.anyone_home ? "Home" : "Away";
  $("phones").textContent = home.join(", ");
  $("homePill").title = [home.length ? `On the Wi-Fi: ${home.join(", ")}` : "", away.length ? `Away: ${away.join(", ")}` : ""].filter(Boolean).join(" · ")
    || "Someone is home when a phone is on the Wi-Fi or a room is in use";
  setCalibration(s);
  const note = s.notice || {};
  $("statusPill").hidden = !note.text; $("statusPill").textContent = note.text || ""; $("statusPill").classList.toggle("badc", !!note.fault);
  document.querySelector(".topcal").classList.toggle("due", !s.calibrated && !s.calibrating && Object.keys(s.zones).length > 0);
  $("error").hidden = !d.error; $("error").textContent = d.error || "";
}
/* Who is where: the server's sentence, now or for the replayed minute. */
const runAt = (runs, t) => { let hit = null; for (const r of runs || []) { if (r[0] > t) break; hit = r; } return hit; };
function renderSay(d) {
  let title, detail;
  const wall = document.body.classList.contains("wall");         // its words are shorter: a state, then where
  if (replay == null) { const h = d.state.headline || {}; [title, detail] = wall && h.wall ? h.wall : [h.title, h.detail]; detail = timed(detail, h.t); }
  else if (!Object.values(d.state.zones).some((z) => z.state !== "nodata")) { title = "Nothing recorded"; detail = "MIRA has no data for this minute"; }
  else { const h = runAt((wall && tl.wall) || tl.headlines, replay); title = h ? h[1] : ""; detail = h ? h[2] : ""; }
  if ($("sayTitle").textContent !== title) $("sayTitle").textContent = title || "\u00a0";
  if ($("sayDetail").textContent !== detail) $("sayDetail").textContent = detail || "";
  $("sayTitle").setAttribute("aria-live", replay == null ? "polite" : "off");      // a replay doesn't read itself aloud
  $("wallClock").textContent = fmtTime(replay ?? now());
  fitSay();
}
/* Wall view: the sentence has a fixed space, so the plan under it never moves. A long one gets
 * the largest letters that fit there (on one line, or on two small ones). */
function fitSay() {
  const h = $("sayTitle"), wall = document.body.classList.contains("wall");
  const key = wall ? [h.textContent, h.clientWidth, innerWidth, innerHeight].join("|") : "";
  if (fitSay.key === key) return;
  fitSay.key = key; h.style.removeProperty("--fit");
  if (!wall) return;
  const room = h.clientHeight + 1, fits = (f) => { h.style.setProperty("--fit", f); return h.offsetHeight <= room; };
  h.style.height = "auto";
  if (!fits(1)) {
    let lo = 0.3, hi = 1;
    for (let i = 0; i < 7; i++) { const mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; }
    fits(lo);
  }
  h.style.height = "";
}

/* Replace a list's HTML only when it changed, keeping what is folded open in it. */
function fill(box, html) {
  if (box.dataset.html === html) return false;
  const open = new Set([...box.querySelectorAll("details[open][data-k]")].map((e) => e.dataset.k));
  box.dataset.html = html; box.innerHTML = html;
  box.querySelectorAll("details[data-k]").forEach((e) => { if (open.has(e.dataset.k)) e.open = true; });
  return true;
}

/* ---------------- rooms panel ---------------- */
function shown() { return replay == null ? last : replayState(replay); }
const ROOM_RANK = { movement: 0, occupied: 1, learning: 2, empty: 3, nodata: 4 };
// the line under a room's name: the server's words, live or for the replayed minute
function roomLine(z, zs) {
  if (!zs.replay) return zs.line ? timed(zs.line.text, zs.line.t) : "";
  const r = zs.state === "nodata" ? null : runAt(tl && tl.lines[z], replay);
  return r ? timed(r[1], r[2]) : "Nothing recorded";
}

function renderRooms(d) {
  const s = d.state;
  if (selRoom && s.zones[selRoom]) return renderRoomDetail(d);
  $("roomDetail").hidden = true; $("roomList").hidden = false;
  const list = $("roomList"), zones = Object.keys(s.zones), key = zones.join("\u0001");
  // the rows are built once and then only updated: a replay changes the minute many times a second
  if (list.dataset.key !== key) {
    list.dataset.key = key; list.dataset.order = "";
    list.innerHTML = zones.length ? zones.map((z) => `<button class="row1 room" data-z="${esc(z)}"><i class="mk"></i><span class="nm">${esc(z)}</span><span class="tag"></span><small></small></button>`).join("")
      : `<p class="note">Open Settings and find a few Wi-Fi devices that never move: each one watches its room.</p><button class="btn primary" id="firstDevs">Find devices</button>`;
    list.querySelectorAll(".room").forEach((b) => (b.onclick = () => openRoom(b.dataset.z)));
    if ($("firstDevs")) $("firstDevs").onclick = () => $("findDevs").click();
  }
  const rows = [...list.querySelectorAll(".room")];
  for (const b of rows) {
    const z = b.dataset.z, zs = s.zones[z], st = roomState(zs), text = roomLine(z, zs);
    b.className = `row1 room ${st.cls ? "" : "off"}`;
    b.children[0].className = `mk ${st.cls}`;
    const tag = b.children[2]; tag.className = `tag ${st.cls === "ok" ? "on" : st.cls}`; if (tag.textContent !== st.label) tag.textContent = st.label;
    if (b.children[3].textContent !== text) b.children[3].textContent = text;
  }
  // rooms in use first; the order waits while one has the keyboard, and during a replay
  const order = [...zones].sort((a, b) => ROOM_RANK[s.zones[a].state] - ROOM_RANK[s.zones[b].state]);
  if (list.dataset.order !== order.join("\u0001") && !playing && !list.contains(document.activeElement)) {
    list.dataset.order = order.join("\u0001");
    for (const z of order) list.append(rows.find((b) => b.dataset.z === z));
  }
}

/* A room's states around a replay minute: 45 min before, 15 after; the line is that minute. */
function roomStrip(cv, z, t) {
  const r = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  if (cv.width !== Math.round(w * r)) { cv.width = Math.round(w * r); cv.height = Math.round(h * r); }
  const c = cv.getContext("2d"); c.setTransform(r, 0, 0, r, 0, 0); c.clearRect(0, 0, w, h);
  const from = Math.floor(t / 60) * 60 - 45 * 60, to = from + 60 * 60, X = (u) => ((u - from) / (to - from)) * w, y = h - 8;
  c.fillStyle = css("--line"); c.fillRect(0, y, w, 1);
  const idx = tl && tl.index[z];
  if (idx) for (let u = from; u < to; u += 60) { const row = idx.get(u); if (row) laneBar(c, row.state, X(u), Math.max(1, X(u + 60) - X(u)), y); }
  c.fillStyle = css("--accent"); c.fillRect(X(Math.floor(t / 60) * 60) - 1, 0, 2, h);
}
// one minute (or a stretch) of a room: tall for movement, low for in use, so it reads without colour too
function laneBar(c, state, x, w, y) {
  if (state === "movement") { c.fillStyle = css("--hot"); c.fillRect(x, y - 15, w, 15); }
  else if (state === "occupied") { c.fillStyle = css("--ok"); c.fillRect(x, y - 6, w, 6); }
}

function openRoom(z) {
  selRoom = z;
  if (last && last.layout && last.layout.rooms && z in last.layout.rooms) setFloor(window.PlanFloors(last.layout).room(z));   // show the floor it is on
  if (window.liveSelect) window.liveSelect(z);
  if (window.live3dSelect) window.live3dSelect(z);
  showPanel("rooms");
  $("roomDetail").closest(".pbody").scrollTop = 0;
  if (!agreement || now() - agreement.at > 300) loadAgreement();
  loadRoomVisits(z);
  if (matchMedia("(max-width: 999px)").matches) document.querySelector(".panel").scrollIntoView({ behavior: "smooth", block: "start" });
}
function closeRoom() {
  selRoom = null;
  if (window.liveSelect) window.liveSelect(null);
  if (window.live3dSelect) window.live3dSelect(null);
  renderAll();
}
window.onRoomPick = (z) => { if (!document.body.classList.contains("wall")) openRoom(z); };
$("live").addEventListener("click", (e) => { const z = window.liveHit && window.liveHit(e.clientX, e.clientY); if (z) window.onRoomPick(z); });

let roomVisits = { z: null, list: [] };
async function loadRoomVisits(z) {
  try {
    const list = await (await fetch(`api/visits?limit=8&zone=${encodeURIComponent(z)}`, { cache: "no-store" })).json();
    roomVisits = { z, list }; renderAll();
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
  const wrap = (body) => `<details class="tune" data-k="tune"><summary class="grp">Wi-Fi compared with the ${sensorsIn(s, z).some(([, n]) => n.kind === "radar") ? "radar" : "sensor"}, last 24 h</summary>${body}</details>`;
  if (!a || !a.enough) return wrap(`<p class="mut">Not enough minutes recorded yet with the sensor online (${a ? a.present + a.empty : 0} so far; this needs ${a ? a.needed : 30}).</p>`);
  const cur = agreement.threshold, best = a.rows.find((r) => r.threshold === a.suggested);   // the server suggests (mira/history.py advise)
  const advice = !best ? "" : best.current ? `<p>The current threshold (${cur}) keeps false alarms at 5% or less.</p>`
    : `<p>Suggested threshold: <b>${best.threshold}</b>, the lowest that keeps false alarms at 5% or less. It applies to every room. <button class="link" id="goThr">Change it in Settings</button></p>`;
  const rows = a.rows.map((r) => ({ t: r.threshold, caught: r.caught, falseR: r.false_alarms, cur: r.current }));
  const sawSome = a.present ? `The sensor saw someone for ${a.present} min: Wi-Fi flagged movement in ${pct(a.hit_present, a.present)} of them.` : "The sensor hasn't seen anyone yet in this period.";
  return wrap(`<p>${sawSome} It saw nobody for ${a.empty} min: Wi-Fi still flagged movement in ${pct(a.hit_empty, a.empty)} (false alarms).</p>
    <table class="thr"><thead><tr><th>Threshold</th><th>Caught</th><th>False alarms</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="${r.cur ? "cur" : ""}"><td>${r.t}${r.cur ? " (now)" : ""}</td><td>${r.caught == null ? "–" : Math.round(r.caught * 100) + "%"}</td><td>${r.falseR == null ? "–" : Math.round(r.falseR * 100) + "%"}</td></tr>`).join("")}
    </tbody></table>
    <p class="mut">A radar also sees people sitting still, which Wi-Fi can't, so "caught" is a low estimate.</p>${advice}`);
}

// what a device says in its room: a fault first, else what its sensor sees, else how its Wi-Fi does
function roomSays(s, mac, v) {
  const own = ownSensor(s, mac);
  return NEEDS(v) ? v.label : own ? sensorText(own[1]) : v.level === "hot" ? "Disturbed" : v.label;
}
function renderRoomDetail(d) {
  const s = d.state, z = selRoom, zs = s.zones[z], thr = s.threshold, st = roomState(zs);
  const live = last.state;                                     // devices and sensors: always live
  const devs = devicesIn(live, z), sens = sensorsIn(live, z);
  const pts = (d.scores[z] || []).map((p) => [p[0], p[2] ?? p[1]]);
  const box = $("roomDetail"), mode = replay == null ? "live" : "replay";
  $("roomList").hidden = true; box.hidden = false;
  // built once per room and mode, then updated in place: rebuilding it all each minute made the panel jump
  if (box.dataset.key !== z + "|" + mode) {
    box.dataset.key = z + "|" + mode;
    box.innerHTML = `
      <button class="btn bare back" id="backRooms">‹ All rooms</button>
      <h2>${esc(z)}</h2><p class="now" id="rdNow"></p>
      <ul class="why" id="rdWhy"></ul>
      ${mode === "replay" ? `<canvas id="rdStrip" class="chart sm" aria-label="The room over the hour around the replay time"></canvas><p class="cap">45 min before and 15 min after; the line is the minute shown.</p>`
        : `<canvas id="roomChart" class="chart"></canvas><p class="cap">How disturbed the Wi-Fi is, <span id="rdSpan"></span>. Over the dashed line counts as movement.</p>`}
      <div id="rdRest"></div>
      <details class="tune"><summary class="grp">Numbers</summary><dl class="nums"><dt>Score</dt><dd id="rdScore"></dd><dt>Threshold</dt><dd id="rdThr"></dd></dl></details>`;
    $("backRooms").onclick = closeRoom;
  }
  const set = (id, t) => { const el = $(id); if (el.textContent !== t) el.textContent = t; };
  $("rdNow").className = `now tag ${st.cls === "ok" ? "on" : st.cls}`; $("rdNow").style.whiteSpace = "normal";
  const said = roomLine(z, zs); set("rdNow", said.startsWith(st.label) || !said ? (said || st.label) + "." : `${st.label}. ${said}.`);
  fill($("rdWhy"), roomWhy(z, zs).filter((l) => !l.startsWith("Replay:")).map((l) => `<li>${esc(l)}</li>`).join(""));
  set("rdScore", zs.wifi_score == null ? "not recorded" : n1(zs.wifi_score)); set("rdThr", n1(thr));
  if (mode === "replay") roomStrip($("rdStrip"), z, replay);
  else { set("rdSpan", spanLabel(pts)); spark($("roomChart"), pts, css("--hot"), thr); }
  const v2 = (v) => (v.level === "bad" || v.level === "warn" ? v.level : "");
  const nowTag = mode === "replay" ? ", as they are now" : "";
  const rest = `<h4 class="grp">Devices${nowTag}</h4>
    ${devs.map(([mac, a]) => { const v = verdict(a); return `<button class="row1" data-dev="${esc(mac)}"><i class="mk ${v2(v) && "bad"}"></i><span class="nm">${esc(a.name)}</span><span class="tag ${v2(v)}">${esc(roomSays(live, mac, v))}</span></button>`; }).join("")}
    ${sens.filter(([, n]) => !n.on_device).map(([name, n]) => { const v = verdict(n); return `<button class="row1" data-dev="s:${esc(name)}"><i class="mk ${v2(v) && "bad"}"></i><span class="nm">${esc(name)}</span><span class="tag ${v2(v)}">${esc(sensorText(n))}</span></button>`; }).join("")}
    ${devs.length || sens.length ? "" : `<p class="mut">No devices in this room.</p>`}
    <h4 class="grp">Visits</h4>
    ${roomVisits.z === z && roomVisits.list.length ? roomVisits.list.map((v) => visitRow(v, true)).join("") : `<p class="mut">None yet.</p>`}
    ${agreementHtml(z, live)}`;
  const rd = $("rdRest");
  if (fill(rd, rest)) {
    if ($("goThr") && window.PresenceSettings) $("goThr").onclick = () => window.PresenceSettings.open("detection");
    rd.querySelectorAll("[data-dev]").forEach((b) => (b.onclick = () => openDevice(b.dataset.dev)));
    wireVisits(rd);
  }
}

/* ---------------- devices panel ---------------- */
const NEEDS = (v) => v.level === "bad" || v.level === "warn";
function openDevice(k) {
  $("devFind").value = ""; showPanel("devices");
  const el = [...$("devList").querySelectorAll("details")].find((e) => e.dataset.k === k);
  if (el) { el.open = true; el.scrollIntoView({ block: "nearest" }); }
}
function renderDevices(d) {
  const s = d.state, multiAp = Object.keys(s.radios || {}).length > 1, radios = s.radios || {};
  const n = s.attention || 0, total = Object.keys(s.anchors).length + Object.values(s.csi || {}).filter((c) => !c.on_device).length;
  $("devBadge").hidden = !n; $("devBadge").textContent = n;
  $("devSummary").textContent = `${total} device${total === 1 ? "" : "s"}${n || !total ? "" : ", all working"}`;
  if (ptab !== "devices") return;
  const row = (k, name, sub, v, body) => `<details data-k="${esc(k)}"><summary class="row1"><i class="mk ${NEEDS(v) ? "bad" : ""}"></i><span class="nm">${esc(name)}</span><span class="tag ${NEEDS(v) ? v.level : ""}">${esc(v.level === "hot" ? "Disturbed" : v.label)}</span>${sub ? `<small>${esc(sub)}</small>` : ""}</summary><div class="more">${body}</div></details>`;
  const dl = (rows) => `<dl class="nums">${rows.filter(Boolean).map(([a, b]) => `<dt>${a}</dt><dd>${esc(b)}</dd>`).join("")}</dl>`;
  const items = Object.entries(s.anchors).map(([mac, a]) => [mac, a, ownSensor(s, mac)]).map(([mac, a, own]) => ({ k: mac, name: a.name || mac, zone: a.zone, v: verdict(a), find: mac + " wi-fi" + (own ? ` ${own[0]} ${kindName(own[1])} sensor` : ""), html(sub) {
    return row(mac, this.name, sub, this.v, `<p>${esc(this.v.text)}</p>` + dl([["Type", own ? "Wi-Fi device and " + kindName(own[1]) : "Wi-Fi device"], own && ["Its sensor", sensorText(own[1])], ["Signal", a.rssi == null ? "–" : a.rssi + " dBm"],
      ["New readings", a.rate == null ? "measuring" : a.rate + " a minute"], ["Last reading", a.age == null ? "–" : a.age < 60 ? a.age + " s ago" : mins(a.age) + " ago"],
      ["Score / threshold", `${n1(a.score)} / ${n1(s.threshold)}`], ["Readings in window", a.n], ["Spread now / empty", `${a.std ?? "–"} / ${a.base_std ?? "–"} dB`],
      ["Level now / empty", `${a.mean ?? "–"} / ${a.base_mean ?? "–"} dBm`], multiAp && ["Access point", ((radios[a.ap] || {}).name || a.ap || "–") + (a.roams ? `, switched ${a.roams}×` : "")], ["MAC", mac]])
      + `<p class="cap">Signal, ${spanLabel(d.series[mac] || [])}</p><canvas class="chart sm" data-mac="${esc(mac)}"></canvas>`); } }))
    .concat(Object.entries(s.csi || {}).filter(([, n]) => !n.on_device).map(([name, n]) => ({ k: "s:" + name, name, zone: n.zone, v: verdict(n), find: kindName(n) + " sensor", html(sub) {
      return row(this.k, name, sub, this.v, `<p>${esc(this.v.text)}</p>` + dl([["Type", kindName(n)], n.score != null && ["Score", n.score]])); } })));
  const find = ($("devFind").value || "").trim().toLowerCase(), abc = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  const hit = items.filter((i) => !find || [i.name, i.zone, i.find].join(" ").toLowerCase().includes(find)).sort((a, b) => abc(a.name, b.name));
  const look = hit.filter((i) => NEEDS(i.v)), ok = hit.filter((i) => !NEEDS(i.v)), zones = [...new Set(ok.map((i) => i.zone || "No room"))].sort(abc);
  const html = (look.length ? `<h4 class="grp">Needs a look</h4>` + look.map((i) => i.html(`${i.zone || "No room"}. ${i.v.text}`)).join("") : "")
    + zones.map((z) => `<h4 class="grp">${esc(z)}</h4>` + ok.filter((i) => (i.zone || "No room") === z).map((i) => i.html("")).join("")).join("");
  if (fill($("devList"), html || `<p class="mut">${find ? "No device matches." : "No devices yet."}</p>`)) {
    // opened by hand: the plan zooms on it (a re-drawn list opens them again by itself: not a new pick)
    $("devList").querySelectorAll("details").forEach((el) => {
      let was = el.open;
      el.addEventListener("toggle", () => {
        if (el.open && !was) { const sensor = el.dataset.k.startsWith("s:"); focusDevice(sensor ? "csi" : "anchors", sensor ? el.dataset.k.slice(2) : el.dataset.k); }
        was = el.open; drawDevCharts();
      });
    });
  }
  drawDevCharts();
}
/* A device opened in the side panel: show its floor, then zoom the plan (2D or 3D) on it. */
function focusDevice(kind, key) {
  if (!last) return;
  const s = last.state, it = kind === "csi" ? (s.csi || {})[key] : s.anchors[key];
  if (!it) return;
  const FL = window.PlanFloors(last.layout || {});
  const onDev = kind === "csi" && it.on_device;         // a sensor on a Wi-Fi device sits where that device is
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

/* ---------------- events panel: one line per visit ---------------- */
const HOME_LANE = "Home";            // timeline row: a phone on the Wi-Fi or any room in use
let evFilter = "", visits = [], lastEventT = 0, unseen = 0;
async function loadEvents(seen) {
  try {
    const q = evFilter ? `&zone=${encodeURIComponent(evFilter)}` : "";
    visits = await (await fetch(`api/visits?limit=80${q}`, { cache: "no-store" })).json();
    renderEvents();
    if (seen) { unseen = 0; $("evBadge").hidden = true; }
  } catch (e) { /* offline */ }
}
function visitRow(v, inRoom = false) {
  if (v.kind !== "visit") return `<button class="row1 off" data-t="${v.t}"><i class="mk ${v.kind === "arrive" ? "ok" : ""}"></i><span class="nm">${esc(v.text)}</span><span class="mut">${fmtTime(v.t)}</span></button>`;
  const at = inRoom ? when : fmtTime;                           // the Events list has a heading per day
  const span = v.start == null ? `Until ${at(v.end)}` : v.open ? `${at(v.start)} to now` : v.end == null ? `From ${at(v.start)}, end not recorded` : `${at(v.start)} to ${fmtTime(v.end)}`;
  const zs = v.open && last && last.state.zones[v.zone], cls = zs ? roomState(zs).cls : "";
  return `<details data-k="${esc(v.zone)}@${v.t}"><summary class="row1"><i class="mk ${cls}"></i><span class="nm">${esc(inRoom ? span : v.zone)}</span><span class="mut">${esc(v.length || "")}</span>${inRoom ? "" : `<small>${esc(span)}</small>`}</summary>
    <div class="more"><ol class="steps">${[...v.steps].reverse().map((s) => `<li><button data-t="${s.t}" title="Replay this moment"><span>${esc(s.text)}</span><span>${fmtTime(s.t)}</span></button></li>`).join("")}</ol>
    ${now() - v.t < 24 * 3600 ? `<button class="btn" data-t="${v.t}">Replay this visit</button>` : ""}</div></details>`;
}
const wireVisits = (box) => box.querySelectorAll("[data-t]").forEach((b) => (b.onclick = () => jumpTo(+b.dataset.t)));
function renderEvents() {
  const zones = last ? Object.keys(last.state.zones) : [], ef = $("evFilter"), key = zones.join("|");
  if (ef.dataset.key !== key) {
    ef.dataset.key = key;
    ef.innerHTML = `<option value="">All rooms</option>` + zones.map((z) => `<option value="${esc(z)}">${esc(z)}</option>`).join("");
    ef.value = zones.includes(evFilter) ? evFilter : (evFilter = "");
  }
  let html = "", day = "";
  for (const v of visits) {
    const dl = dayLabel(v.t);
    if (dl !== day) { day = dl; html += `<h4 class="grp">${esc(dl)}</h4>`; }
    html += visitRow(v);
  }
  if (fill($("events"), html || `<p class="mut">No events yet.</p>`)) wireVisits($("events"));
}
$("evFilter").onchange = (e) => { evFilter = e.target.value; loadEvents(true); };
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
    tlEvents = tlEvents.concat(news); loadTimeline();
    const fold = news.filter((e) => e.kind === "enter" || e.zone == null).length;       // a new visit, a phone, a calibration
    if (ptab !== "events") { unseen += fold; $("evBadge").textContent = unseen; $("evBadge").hidden = !unseen; }
    else loadEvents(true);
    if (selRoom && news.some((e) => e.zone === selRoom)) loadRoomVisits(selRoom);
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
  const max = Math.max(1, ...Object.values(hmData.zones).flat());
  let html = `<div class="hm-z"></div>` + Array.from({ length: 24 }, (_, h) => `<div class="hm-h">${h % 6 === 0 ? h : ""}</div>`).join("");
  for (const z of zones) {
    const row = hmData.zones[z] || new Array(24).fill(0);
    html += `<div class="hm-z" title="${esc(z)}">${esc(z)}</div>` + row.map((v, h) => {
      const a = v / max;
      return `<div class="hm-c" title="${esc(z)}, ${h}:00–${h + 1}:00: ${v.toFixed(1)} min of movement a day" style="${a > 0.02 ? `background:color-mix(in srgb, var(--hot) ${Math.round(12 + a * 88)}%, var(--chip))` : ""}"></div>`;
    }).join("");
  }
  $("heatmap").innerHTML = html;
  $("hmHint").textContent = hmDays === 1 ? "Movement in each hour today; stronger means more." : `Movement in each hour of the day; stronger means more. From the ${hmData.days} day${hmData.days > 1 ? "s" : ""} with data in the last ${hmDays}.`;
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
$("statusPill").onclick = () => { if (last && !last.state.attention && !last.state.calibrated) askCalibration(null); else showPanel("devices"); };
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
  renderSay(d);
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
  view = v; store.set("view", v); $("turnBtn").hidden = v !== "3d";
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
const closeLegend = () => { $("legend").hidden = true; $("infoBtn").setAttribute("aria-expanded", "false"); };
$("dispBtn").onclick = () => { closeLegend(); const m = $("dispMenu"), open = m.hidden; m.hidden = !open; $("dispBtn").setAttribute("aria-expanded", String(open)); fitPop(m); };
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
/* the 3D view's slow turn: struck through when off */
function paintTurn() {
  window.MIRA_TURN = turnOn;                                     // the 3D view reads it when it loads
  const b = $("turnBtn"), say = turnOn ? "Stop the 3D view turning by itself" : "Let the 3D view turn by itself";
  b.innerHTML = SVG('<path d="M12 2.5v5M12 16.5v5"/><path d="M8 8.3C4.8 8.9 2.5 10.3 2.5 12c0 2.4 4.3 4.3 9.5 4.3s9.5-1.9 9.5-4.3c0-1.7-2.3-3.1-5.5-3.7"/><path d="m18.7 5.6-3 2.6 2.7 2.9"/>' + (turnOn ? "" : '<path d="M4 3.5 20 20.5"/>'));
  b.title = say; b.setAttribute("aria-label", say); b.classList.toggle("off", !turnOn);
}
$("turnBtn").onclick = () => { turnOn = !turnOn; store.set("turn", turnOn ? "on" : "off"); paintTurn(); if (window.live3dTurn) window.live3dTurn(turnOn); };
$("infoBtn").innerHTML = SVG('<circle cx="12" cy="12" r="9.5"/><path d="M12 11v6"/><circle cx="12" cy="7.6" r=".6" fill="currentColor"/>');
$("infoBtn").onclick = () => { const open = $("legend").hidden; $("legend").hidden = !open; $("infoBtn").setAttribute("aria-expanded", String(open)); fitPop($("legend")); };

document.addEventListener("pointerdown", (e) => { if (!$("legend").hidden && !e.target.closest("#legend, #infoBtn")) closeLegend(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("legend").hidden) { closeLegend(); $("infoBtn").focus(); } });

/* wall view: who is where and the plan, full screen (#wall) */
function applyWall() {
  const on = location.hash === "#wall";
  document.body.classList.toggle("wall", on);
  $("wallBtn").innerHTML = SVG(on ? WALL_OUT : WALL_IN);
  $("wallBtn").setAttribute("aria-label", on ? "Leave the wall view" : "Wall view");
  $("wallBtn").title = on ? "Leave the wall view (Esc)" : "Wall view: who is where and the plan, full screen (for a wall tablet). Esc to leave.";
  if (last) renderSay(shown());
  fitSay();
  setTimeout(() => { drawLanes(); if (last) emit(shown()); }, 50);
}
/* Resize the side panel and the timeline by dragging the bars between them and the plan.
 * Dragged nearly shut, or double-clicked, a part hides; the bar stays to bring it back.
 * Sizes are kept on this device. */
(function splits() {
  const app = document.querySelector(".app");
  const parts = {
    panel: { bar: $("splitPanel"), v: "--pw", min: 280, max: () => app.clientWidth * 0.6, def: 372, key: "pw",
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
      const r = app.getBoundingClientRect();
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
    if (replay == null && last) renderSay(last);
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
  for (const [m, a] of Object.entries(live.state.anchors)) {
    const z = zones[a.zone] || {};
    anchors[m] = { ...a, score: z.wifi_score ?? z.score ?? 0, counts: !!z.motion && z.wifi_motion !== false };
  }
  const csi = {};
  for (const [n, c] of Object.entries(live.state.csi || {})) {
    const zs = zones[c.zone] || {};
    const online = zs.sensor_online == null ? null : zs.sensor_online;   // null = not recorded
    const now = online == null ? "not recorded for this minute" : !online ? "was offline" : zs.sensor_presence ? "saw someone" : "saw nobody";
    csi[n] = { ...c, online, motion: zs.sensor_presence, moving: null, score: null, norm: null, missing: [], now };
  }
  return { ...live, scores: {}, state: { ...live.state, zones, anchors, csi, calibrating: false } };
}

const fmtReplay = (t) => `${dayLabel(t)} ${fmtTime(t)}`;      // the moment itself, always with its day
function setReplay(t, ff = false) {
  replay = t;
  const isLive = t == null;
  $("replayTag").hidden = isLive;
  $("liveBtn").hidden = isLive;
  const hadFocus = $("wallBar").contains(document.activeElement);
  $("wallBar").hidden = isLive; $("wallReplay").hidden = !isLive;
  if (isLive && hadFocus) $("wallReplay").focus();
  $("tlTime").textContent = isLive ? "Live" : fmtReplay(t) + (ff ? ", skipping a quiet stretch" : "");
  $("lanes").setAttribute("aria-valuetext", isLive ? "Live" : fmtReplay(t));
  if (isLive) { stopPlay(); setReplay.lastMinute = null; if (last) emit(last); renderAll(); drawLanes(); return; }
  const minute = Math.floor(t / 60);
  const d = replayState(t);
  const any = d && Object.values(d.state.zones).some((z) => z.state !== "nodata");
  $("replayTag").textContent = any ? "Replay, " + fmtReplay(t) : "No data recorded, " + fmtReplay(t);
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
  const go = () => setReplay(Math.max(tl ? tl.start : 0, Math.min(t, now() - 60)));
  if (!tl || t < tl.start) loadTimeline().then(go); else go();
}
$("liveBtn").onclick = () => setReplay(null);

/* the stretch of time the timeline covers */
function tlSpan() { const end = tl ? tl.end : now(); return { start: end - tlHours * 3600, end }; }

/* a room's minutes (the same states the replay shows); those in the same state are one bar: no hairlines between them */
function stateRuns(z, start, end) {
  const out = []; let run = null;
  for (const row of (tl && tl.zones[z]) || []) {
    if (row.t < start) continue;
    if (run && run.state === row.state && row.t - run.b < 1) run.b = row.t + 60;
    else out.push(run = { state: row.state, a: row.t, b: Math.min(end, row.t + 60) });
  }
  return out;
}

/* lanes: one row per room, a bar per minute of movement (tall) or use (low); the home on top */
let lanesGeo = null;
function drawLanes() {
  drawStrip();
  const cv = $("lanes"), w = cv.clientWidth;
  if (!w || !last) return;
  const r = devicePixelRatio || 1, live = Object.keys(last.state.zones);
  // rooms that no longer exist keep a lane while they have history in the range
  const gone = tl ? Object.keys(tl.zones).filter((z) => !live.includes(z) && tl.zones[z].some((row) => row.state !== "empty")) : [];
  const lanes = [HOME_LANE].concat(live, gone), lane = 22, top = 2, h = top + lanes.length * lane + 22;
  const laneY = (i) => top + i * lane;
  cv.style.height = h + "px"; cv.width = w * r; cv.height = h * r;
  const c = cv.getContext("2d"); c.scale(r, r);
  c.font = `400 14px ${FONT}`; c.textBaseline = "alphabetic";
  const left = Math.min(w * 0.3, 150, Math.max(...lanes.map((z) => c.measureText(z).width)) + 16);
  const fit = (z) => { if (c.measureText(z).width <= left - 10) return z; let t = z; while (t && c.measureText(t + "…").width > left - 10) t = t.slice(0, -1); return t + "…"; };
  const { start, end } = tlSpan();
  const X = (t) => left + ((t - start) / (end - start)) * (w - left - 2);
  lanesGeo = { left, w, start, end, top, lane, lanes, X, laneY };
  const mut = css("--mut"), fg = css("--fg"), line = css("--line"), acc = css("--accent");
  // calibrations: a faint band across every row (they are not a room's or the home's event)
  for (const [a, b] of calibrations(start, end)) { c.fillStyle = acc; c.globalAlpha = 0.08; c.fillRect(X(Math.max(a, start)), top, Math.max(2, X(b) - X(Math.max(a, start))), lanes.length * lane); c.globalAlpha = 1; }
  lanes.forEach((z, i) => {
    const y = laneY(i) + lane - 1;
    c.textAlign = "left"; c.fillStyle = !i || gone.includes(z) ? mut : fg; c.font = `${z === selRoom ? 600 : 400} 14px ${FONT}`;
    c.fillText(fit(z), 0, y - 5);
    c.fillStyle = line; c.fillRect(left, y, w - left, 1);
    if (!i) {                                                       // the home: a line while someone is there, "away" in the gaps
      const spans = ((tl && tl.home) || []).filter(([a, b]) => b > start && a < end).map(([a, b]) => [Math.max(a, start), Math.min(b, end)]);
      c.fillStyle = mut;
      for (const [a, b] of spans) c.fillRect(X(a), y - 3, Math.max(1, X(b) - X(a)), 3);
      c.font = `400 13px ${FONT}`;
      let from = start; const said = c.measureText("away").width + 10;
      if (tl) for (const [a, b] of spans.concat([[end, end]])) { if (X(a) - X(from) > said) c.fillText("away", X(from) + 5, y - 5); from = b; }
      return;
    }
    for (const q of stateRuns(z, start, end)) laneBar(c, q.state, X(q.a), Math.max(1, X(q.b) - X(q.a)), y);
  });
  // hour labels
  c.fillStyle = mut; c.font = `400 13px ${FONT}`; c.textAlign = "center";
  const step = tlHours <= 6 ? 3600 : 3 * 3600, d0 = new Date(start * 1000); d0.setMinutes(0, 0, 0);
  while (d0.getTime() / 1000 < start || (step > 3600 && d0.getHours() % 3)) d0.setHours(d0.getHours() + 1);
  let lastEnd = left - 8;                                     // a narrow screen: skip labels that would touch
  for (let t = d0.getTime() / 1000; t < end; t += step) {
    const label = new Date(t * 1000).toLocaleTimeString([], { hour: "numeric" }), x = X(t), half = c.measureText(label).width / 2;
    if (x + half < w && x - half > lastEnd + 8) { c.fillText(label, x, h - 5); lastEnd = x + half; }
  }
  // playhead
  const px = Math.min(w - 2, replay == null ? X(end) : X(replay));
  c.fillStyle = acc; c.fillRect(px, 0, 2, top + lanes.length * lane);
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
function laneTime(clientX) {
  const g = lanesGeo, b = $("lanes").getBoundingClientRect(), x = clientX - b.left;
  return g.start + Math.max(0, Math.min(1, (x - g.left) / (g.w - g.left - 2))) * (g.end - g.start);
}
let dragging = false;
$("lanes").addEventListener("pointerdown", (e) => {
  if (!lanesGeo) return;
  const b = $("lanes").getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top;
  if (x < lanesGeo.left - 4) { const i = lanesGeo.lanes.findIndex((_, k) => y >= lanesGeo.laneY(k) && y < lanesGeo.laneY(k) + lanesGeo.lane), z = lanesGeo.lanes[i]; if (z && last.state.zones[z]) openRoom(z); return; }
  stopPlay(); dragging = true;
  try { $("lanes").setPointerCapture(e.pointerId); } catch (err) { /* synthetic or finished pointer */ }
  const t = laneTime(e.clientX); setReplay(t > lanesGeo.end - 90 ? null : t);
});
$("lanes").addEventListener("pointermove", (e) => {
  if (!lanesGeo) return;
  if (dragging) { const t = laneTime(e.clientX); setReplay(t > lanesGeo.end - 90 ? null : t); return; }
  const b = $("lanes").getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top;
  $("lanes").style.cursor = x < lanesGeo.left - 4 ? "pointer" : "ew-resize";
  // the home's row: who came or left, near the pointer
  const ev = y < lanesGeo.top + lanesGeo.lane && tlEvents.find((q) => (q.kind === "arrive" || q.kind === "leave") && Math.abs(lanesGeo.X(q.t) - x) < 7);
  $("lanes").title = ev ? `${ev.detail}, ${when(ev.t)}` : "";
});
addEventListener("pointerup", () => { dragging = false; });
function timeKeys(e) {
  const { start, end } = tlSpan(), cur = replay ?? end, step = 300;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
  e.preventDefault(); e.stopPropagation(); stopPlay();              // the 3D view doesn't pan with the same key
  if (e.key === "ArrowLeft") setReplay(Math.max(start, cur - step));
  else if (e.key === "ArrowRight") setReplay(cur + step >= end - 90 ? null : cur + step);
  else setReplay(e.key === "End" ? null : firstRecorded() || start);
}
$("lanes").addEventListener("keydown", timeKeys);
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
let playDir = 1;             // 1 plays, -1 rewinds
function stopPlay() {
  if (playFrame) cancelAnimationFrame(playFrame);
  playFrame = 0; playing = false; paintPlay();
}
function playStep(ts) {
  const dt = Math.min(0.1, (ts - (playLast || ts)) / 1000); playLast = ts;
  // rewinding looks back for what comes next; forward looks ahead
  const busy = activeSoon(playDir > 0 ? replay : replay - 15 * 60), { start, end } = tlSpan(), first = Math.max(start, firstRecorded() || start);
  const t = replay + playDir * dt * (busy ? 6 : 90) * 60;
  if (t >= end - 60) { stopPlay(); setReplay(null); return; }
  if (t <= first && playDir < 0) { stopPlay(); setReplay(first); return; }
  setReplay(t, !busy);
  playFrame = requestAnimationFrame(playStep);
}
async function startPlay(dir) {
  if (!tl) await loadTimeline();
  if (!tl) return;
  stopPlay();
  const { start } = tlSpan();
  if (replay == null) setReplay(Math.max(start, firstRecorded() || start));
  playing = true; playDir = dir; playLast = 0; paintPlay();
  playFrame = requestAnimationFrame(playStep);
}
const togglePlay = () => (playing ? stopPlay() : startPlay(1));
$("playBtn").onclick = togglePlay;
function paintPlay() {
  $("playBtn").textContent = playing ? "Pause" : "Replay";
  const say = playing ? "Pause" : "Play";
  if ($("wallPlay").title !== say) { $("wallPlay").innerHTML = SVG(playing ? ICON_PAUSE : ICON_PLAY); $("wallPlay").title = say; $("wallPlay").setAttribute("aria-label", say); }
  $("wallRew").setAttribute("aria-pressed", String(playing && playDir < 0));
}

/* the wall view's replay: rewind, play / pause and the whole home's time on one line */
const ICON_PLAY = '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/>', ICON_PAUSE = '<path d="M8.5 5.5v13M15.5 5.5v13" stroke-width="3"/>';
$("wallRew").innerHTML = SVG('<path d="M11.5 6.5v11L3.5 12zM20.5 6.5v11L12.5 12z" fill="currentColor"/>');
$("wallRew").title = "Rewind"; $("wallRew").setAttribute("aria-label", "Rewind");
$("wallReplay").innerHTML = SVG('<path d="M4 5v5h5M4.6 10A8.2 8.2 0 1 1 4 14"/>') + "Replay";
$("wallReplay").onclick = async () => { await startPlay(1); if (replay != null) $("wallPlay").focus({ focusVisible: false }); };
$("wallPlay").onclick = togglePlay;
$("wallRew").onclick = () => (playing && playDir < 0 ? stopPlay() : startPlay(-1));
$("wallLive").onclick = () => setReplay(null);
function drawStrip() {
  const cv = $("wallStrip"), w = cv.clientWidth, h = cv.clientHeight;
  if (!w || replay == null) return;
  $("wallWhen").textContent = fmtReplay(replay); $("wallClock").textContent = fmtTime(replay);
  cv.setAttribute("aria-valuetext", fmtReplay(replay));
  const r = devicePixelRatio || 1, W = Math.round(w * r), H = Math.round(h * r);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const c = cv.getContext("2d"), { start, end } = tlSpan(), X = (t) => ((t - start) / (end - start)) * w, y = h / 2 + 8;
  c.setTransform(r, 0, 0, r, 0, 0); c.clearRect(0, 0, w, h);
  c.fillStyle = css("--line"); c.fillRect(0, y, w, 1);
  // every room on the same line; movement last, so it is never hidden by a room in use
  const runs = Object.keys((tl && tl.zones) || {}).flatMap((z) => stateRuns(z, start, end));
  for (const state of ["occupied", "movement"]) for (const q of runs) if (q.state === state) laneBar(c, state, X(q.a), Math.max(1, X(q.b) - X(q.a)), y);
  c.fillStyle = css("--accent"); c.fillRect(Math.max(0, Math.min(w - 2, X(replay) - 1)), y - 22, 2, 28);
}
/* Drag along the line; let go at its right end for live (not before: the line would vanish under the finger). */
(function stripDrag() {
  const cv = $("wallStrip"); let on = false, want = null;
  const go = (e) => {
    const b = cv.getBoundingClientRect(), { start, end } = tlSpan();
    want = start + Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)) * (end - start);
    setReplay(Math.min(want, end - 90));
  };
  cv.addEventListener("pointerdown", (e) => { if (e.button) return; stopPlay(); on = true; try { cv.setPointerCapture(e.pointerId); } catch (err) { /* finished pointer */ } go(e); });
  cv.addEventListener("pointermove", (e) => { if (on) go(e); });
  cv.addEventListener("pointerup", () => { if (on && want > tlSpan().end - 90) setReplay(null); on = false; });
  cv.addEventListener("pointercancel", () => { on = false; });
  cv.addEventListener("keydown", timeKeys);
})();
/* a wall tablet left on a paused replay goes back to live: it would show the past as if it were now */
let touchedAt = Date.now();
for (const k of ["pointerdown", "pointermove", "keydown", "wheel"]) addEventListener(k, () => { touchedAt = Date.now(); }, { passive: true, capture: true });
setInterval(() => { if (replay != null && !playing && document.body.classList.contains("wall") && Date.now() - touchedAt > 5 * 60000) setReplay(null); }, 10000);
paintPlay();

document.addEventListener("keydown", (e) => {        // space = play / pause
  if (e.code !== "Space" || /INPUT|TEXTAREA|SELECT|BUTTON|SUMMARY/.test(document.activeElement.tagName) || document.querySelector("dialog[open]")) return;
  e.preventDefault(); togglePlay();
});

setInterval(() => { if (replay == null) $("wallClock").textContent = fmtTime(now()); }, 5000);
if (document.fonts) document.fonts.load(`500 14px ${FONT}`).then(() => { drawLanes(); fitSay.key = null; fitSay(); }).catch(() => {});   // the canvases wait for the lettering

/* ---------------- start ---------------- */
applyTheme(document.documentElement.dataset.theme || "auto");
paintWaves(); paintNames(); paintRooms(); paintNotifBtn();
paintTurn(); setView(view);
showPanel(["rooms", "devices", "events", "week"].includes(ptab) ? ptab : "rooms");
applyWall();
tick().then(loadTimeline);
