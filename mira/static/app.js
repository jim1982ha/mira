"use strict";
/* MIRA dashboard: the live plan (2D / 3D) is the centre; under it one timeline for the
 * whole home drives replay, and a bar shows every room. A side panel, closed until asked
 * for, explains a room, checks devices, lists events and shows the busy hours. Everything shown comes from /api/state (live) or the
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
let ptab = null;            // what the side panel shows: "room" (selRoom), "devices", "events", "week", or null: closed
let view = store.get("view", "2d");
// opening on 3D: its model first (the one shown last time; a new one replaces it), it is by far the largest file
/* The last picture of the 3D home, shown while the real one loads. Only the home itself: no
 * people, names or states. For the same model, floor, theme and window shape, or not at all. */
window.MIRA.still = (() => {
  const dark = () => { const t = document.documentElement.dataset.theme; return t === "dark" || (t !== "light" && matchMedia("(prefers-color-scheme: dark)").matches); };
  const key = () => [store.get("model", ""), store.get("floor", 0), dark(), location.hash === "#wall", "clear"].join("|");
  const saved = () => { try { const s = JSON.parse(store.get("still", "null")); return s && s.key === key() && Math.abs(s.w - $("live3d").clientWidth) < s.w * 0.04 ? s : null; } catch (e) { return null; } };
  const leave = () => { const im = $("live3d").querySelector(".still"); if (im) { im.classList.add("off"); setTimeout(() => im.remove(), 450); } };
  return {
    show() {
      const s = saved(); if (!s) return;
      const im = new Image(); im.className = "still"; im.alt = ""; im.src = s.src; im.dataset.key = s.key; $("live3d").prepend(im);
    },
    check() { const im = $("live3d").querySelector(".still"); if (im && im.dataset.key !== key()) leave(); },   // the home changed since
    leave, kept: () => !!saved(),
    keep(cv, w, h) {
      const c = document.createElement("canvas"), webp = c.toDataURL("image/webp").startsWith("data:image/webp"), k = Math.min(1, (webp ? 1400 : 800) / cv.width); c.width = Math.round(cv.width * k); c.height = Math.round(cv.height * k);
      c.getContext("2d").drawImage(cv, 0, 0, c.width, c.height);   // see-through round the home (Safari only makes a PNG: smaller)
      const src = c.toDataURL(webp ? "image/webp" : "image/png", 0.8);
      if (src.length < 900000) store.set("still", JSON.stringify({ key: key(), w, h, src }));
    },
  };
})();
window.MIRA.opened3d = view === "3d";                         // the wait is then counted from the page's start
if (view === "3d" && store.get("model", "")) window.MIRA.modelFile(store.get("model", ""));
let wavesOn = store.get("waves2", "on") !== "off";            // new key: everyone starts with waves on
let turnOn = store.get("turn", matchMedia("(prefers-reduced-motion: reduce)").matches ? "off" : "on") === "on";   // the 3D view turns when left alone
let namesOn = store.get("names", "off") === "on";             // device names on the plans
let plainOn = store.get("plain", "off") === "on";             // "Home only": the plan and the 3D home, nothing about rooms, devices or detection
let roomsOn = store.get("rooms", "on") === "on";              // room names (and state) on the plans
let plainRooms = store.get("plainrooms", "off") === "on";     // the same switch in Home only, where it starts off: the names alone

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
// the same in little room: "08:43", "Yest. 22:54", "Mon, 21 Dec"
const whenShort = (t, tight) => {
  const d = dayLabel(t), at = fmtTime(t);
  return d === "Today" ? at : d === "Yesterday" ? (tight && at.length > 5 ? d : "Yest. " + at) : d;       // "Yest. 11:34 pm" is too long for a narrow room
};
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
const ICON_CLOSE = '<path d="m6.5 6.5 11 11M17.5 6.5l-11 11"/>';
// calibrating: MIRA learns the Wi-Fi of the empty home
$("calibBtn").innerHTML = SVG('<path d="M3 11.2 12 3.5l9 7.7"/><path d="M5.5 9.2v11.3h13V9.2"/><path d="M8.5 13.5a5 5 0 0 1 7 0"/><circle cx="12" cy="16.8" r="1.2" fill="currentColor"/>');
$("lgAp").innerHTML = AP_MARK;
document.querySelector("#dispBtn .ico").innerHTML = SVG('<path d="m12 3.5 9 4.8-9 4.8-9-4.8z"/><path d="m3.6 12.4 8.4 4.4 8.4-4.4M3.6 16.3l8.4 4.4 8.4-4.4"/>');
const TAB_ICON = {
  rooms: '<path d="M4 4h16v16H4zM4 12h7M11 4v5M11 12v8M15.5 12H20"/>',
  devices: '<path d="M4.5 9.5a11 11 0 0 1 15 0M7.5 13a6.6 6.6 0 0 1 9 0"/><circle cx="12" cy="17" r="1.6" fill="currentColor"/>',
  events: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01" stroke-width="2.6"/>',
  week: '<path d="M4 5.5h16v14H4zM4 10h16M8.5 3.5v3.5M15.5 3.5v3.5"/>',
};
for (const [k, d] of Object.entries(TAB_ICON)) document.querySelector(`.ptabs [data-p="${k}"] .ico`).innerHTML = SVG(d);
$("panelClose").innerHTML = $("sayClose").innerHTML = $("legendClose").innerHTML = SVG(ICON_CLOSE);
$("setBtn").innerHTML = SVG('<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.6"/><circle cx="8" cy="17" r="2.6"/>');
function applyTheme(t) {
  if (!THEMES.includes(t)) t = "auto";
  document.documentElement.dataset.theme = t;
  $("themeBtn").innerHTML = THEME_ICON[t];
  $("themeBtn").title = "Theme: " + t; $("themeBtn").setAttribute("aria-label", "Theme: " + t); $("dmTheme").textContent = "Theme: " + { auto: "as the phone", light: "light", dark: "dark" }[t];
  const dark = t === "dark" || (t === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
    m.content = (t === "auto" ? m.media.includes("dark") : dark) ? "#11394F" : "#E0ECF1";   // the top of --sky: Android's status bar joins the page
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
  // only for opening MIRA offline. No reload when a new one takes over: the page itself is never
  // cached and names its files by version, so it is up to date already (a reload showed it twice)
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
let deferred = null;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e; $("installBtn").hidden = false; });
$("installBtn").onclick = async () => { if (!deferred) return; deferred.prompt(); await deferred.userChoice; deferred = null; $("installBtn").hidden = true; };
addEventListener("appinstalled", () => { $("installBtn").hidden = true; });

/* ---------------- the order of the rooms ---------------- */
/* Everywhere the same and never changing by itself: floor by floor, by name on each. */
const floors = () => window.PlanFloors((last && last.layout) || {});
function roomOrder(zones) { const FL = floors(); return [...zones].sort((a, b) => FL.room(a) - FL.room(b) || byName(a, b)); }

/* ---------------- calibration ---------------- */
/* The button offers the whole home, or one room, whose devices relearn while the other
   rooms keep their baseline (you can stay in another room). Both ask before starting. */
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
function closeCalibMenu() { $("calibMenu").hidden = true; $("calibBtn").setAttribute("aria-expanded", "false"); }
$("calibBtn").onclick = () => {
  if (!$("calibMenu").hidden) { closeCalibMenu(); return; }
  const zones = last ? roomOrder(Object.keys(last.state.zones)) : [], item = (z, text) => `<button type="button" class="mi" data-zone="${esc(z)}">${esc(text)}</button>`;
  $("calibMenu").innerHTML = `<div class="mh">Calibrate</div>` + item("", "The whole home")
    + (zones.length ? `<div class="mh">Or one room</div>` + zones.map((z) => item(z, z)).join("") : "");
  $("calibMenu").hidden = false; $("calibBtn").setAttribute("aria-expanded", "true"); fitPop($("calibMenu"));
};
$("calibMenu").onclick = (e) => { const b = e.target.closest("[data-zone]"); if (b) askCalibration(b.dataset.zone || null); };
document.addEventListener("pointerdown", (e) => { if (!$("calibMenu").hidden && !e.target.closest(".topcal")) closeCalibMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("calibMenu").hidden) { closeCalibMenu(); $("calibBtn").focus(); } });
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
  $("calibBtn").disabled = !!calib; $("calibBtn").title = calib ? "Calibrating" : "Calibrate";
  if (!calib) { if ($("calibEndDlg").open) $("calibEndDlg").close(""); return; }
  const what = calib.zones ? calib.zones.join(", ") : null;
  $("calibWhat").textContent = what ? `Calibrating ${what}` : "Calibrating the whole home";
  $("calibKeep").textContent = what ? `Keep ${what} empty; the other rooms keep working` : "Keep every room empty";
  const left = Math.max(0, Math.ceil(calib.until - now()));
  const two = (n) => String(n).padStart(2, "0"), h = Math.floor(left / 3600), m = Math.floor(left / 60) % 60;
  const clock = h ? `${h} h ${two(m)} min` : `${m}:${two(left % 60)}`;
  $("calibLeft").textContent = left ? `${clock} left, until ${fmtTime(calib.until)}` : "finishing…";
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
  const s = d.state;
  setCalibration(s);
  const note = s.notice || {};
  $("statusPill").hidden = !note.text; $("statusPill").textContent = note.text || ""; $("statusPill").classList.toggle("badc", !!note.fault);
  document.querySelector(".topcal").classList.toggle("due", !s.calibrated && !s.calibrating && Object.keys(s.zones).length > 0);
  $("error").hidden = !d.error || plainOn; $("error").textContent = d.error || "";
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

/* ---------------- the rooms bar ---------------- */
function shown() { return replay == null ? last : replayState(replay); }
// a room's line in the panel: the server's words, live or for the replayed minute
function roomLine(z, zs) {
  if (!zs.replay) return zs.line ? timed(zs.line.text, zs.line.t) : "";
  const r = zs.state === "nodata" ? null : runAt(tl && tl.lines[z], replay);
  return r ? timed(r[1], r[2]) : "Nothing recorded";
}

// what a room says in the bar: its state, or since when it is empty
function roomTag(zs) {
  return zs.state === "empty" && !zs.replay && zs.line && zs.line.t ? whenShort(zs.line.t, $("roomBar").classList.contains("tight")) : roomState(zs).label;
}
/* Every room, always, in the same place: on one line where there is width for it, else on several. */
function renderRoomBar(d) {
  const s = d.state, box = $("roomBar"), FL = floors(), zones = roomOrder(Object.keys(s.zones));
  const key = JSON.stringify([zones, FL.list.map((f) => f.name), zones.map(FL.room)]);
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    const floor = (i) => (zones.length && FL.list.length && (!i || FL.room(zones[i]) !== FL.room(zones[i - 1])) ? FL.list[FL.room(zones[i])].name : "");
    box.innerHTML = zones.map((z, i) => `<button class="rm${i && floor(i) ? " nf" : ""}" data-z="${esc(z)}">${FL.list.length ? `<small class="fl">${esc(floor(i))}</small>` : ""}<b>${esc(z)}</b><span class="tlane"><canvas></canvas></span><span class="st"></span></button>`).join("")
      || `<div class="none"><p>Open Settings and find a few Wi-Fi devices that never move: each one watches its room.</p><button class="btn primary" id="firstDevs">Find devices</button></div>`;
    box.querySelectorAll(".rm").forEach((b) => (b.onclick = () => (selRoom === b.dataset.z ? closePanel() : openRoom(b.dataset.z))));
    if ($("firstDevs")) $("firstDevs").onclick = () => $("findDevs").click();
    fitRooms(); drawRoomLanes();
  }
  for (const b of box.querySelectorAll(".rm")) {
    const z = b.dataset.z, zs = s.zones[z], cls = roomState(zs).cls, tag = b.lastElementChild, text = roomTag(zs), line = roomLine(z, zs);
    if (tag.textContent !== text) tag.textContent = text;
    tag.className = `st ${cls}`;
    b.classList.toggle("hot", cls === "hot"); b.classList.toggle("ok", cls === "ok");
    const say = `${z}: ${line || text}`;
    if (b.title !== say) { b.title = say; b.setAttribute("aria-label", say); }
    b.setAttribute("aria-expanded", String(z === selRoom));
  }
}
/* How many rooms on a line: all of them, unless their names would no longer fit; then several
 * lines of the same length. Smaller letters before a second line. */
function fitRooms() {
  const box = $("roomBar"), n = box.querySelectorAll(".rm").length, w = box.clientWidth;
  if (!n || !w) return;
  if (matchMedia("(max-width: 999px)").matches) { box.classList.remove("tight", "tighter"); return; }   // the sheet: a list
  const most = Math.max(1, Math.floor(w / 74));
  const cols = Math.ceil(n / Math.ceil(n / most)), wide = w / cols;
  box.style.setProperty("--cols", cols);
  box.classList.toggle("tight", wide < 104); box.classList.toggle("tighter", wide < 86);
}
new ResizeObserver(() => { fitRooms(); drawRoomLanes(); }).observe($("roomBar"));
/* A computer: the rooms are put away under the timeline each time the page opens, and this button brings
 * them out (app.css .rooms-on). A phone has them in its sheet. */
$("roomsBtn").onclick = () => {
  const on = document.body.classList.toggle("rooms-on");
  $("roomsBtn").setAttribute("aria-expanded", String(on));
  $("roomsBtn").title = on ? "Hide the rooms" : "Show every room under the timeline";
};

/* Stretches of time standing on the line `y`: full height while a room is in use, and over it, half as
 * high, its movement (someone who moves is there too), so it reads without colour. All the green
 * first: with every room on one line, one room's time in use never hides another's movement. */
function laneBars(c, runs, X, w, y, tall, thin = 1) {
  const r = devicePixelRatio || 1, at = (t) => Math.round(X(t) * r) / r;      // on whole pixels: no seams between two bars
  for (const [colour, high, states] of [["--ok", tall, ["occupied", "movement"]], ["--hot", Math.round(tall / 2), ["movement"]]]) {
    c.fillStyle = css(colour);
    for (const q of runs) if (states.includes(q.state)) { const wide = Math.max(thin, at(q.b) - at(q.a)); c.fillRect(Math.min(at(q.a), w - wide), y - high, wide, high); }
  }
}

function openRoom(z) {
  selRoom = z;
  const FL = floors();
  if (FL.drawn(z) && !FL.on(z, window.MIRA_FLOOR || 0)) setFloor(FL.room(z));   // show a floor it is on
  if (window.liveSelect) window.liveSelect(z);
  if (window.live3dSelect) window.live3dSelect(z);
  showPanel("room");
  $("roomDetail").closest(".pbody").scrollTop = 0;
  if (!agreement || now() - agreement.at > 300) loadAgreement();
  loadRoomVisits(z);
}
function deselectRoom() {
  selRoom = null;
  if (window.liveSelect) window.liveSelect(null);
  if (window.live3dSelect) window.live3dSelect(null);
}
window.onRoomPick = (z) => { if (!plainOn && !document.body.classList.contains("wall")) openRoom(z); };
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
  // built once per room and mode, then updated in place: rebuilding it all each minute made the panel jump
  if (box.dataset.key !== z + "|" + mode) {
    box.dataset.key = z + "|" + mode;
    box.innerHTML = `
      <p class="now" id="rdNow"></p>
      <ul class="why" id="rdWhy"></ul>
      <span class="tlane"><canvas id="rdLane" data-hours></canvas></span>
      <div id="rdRest"></div>
      <details class="tune" id="rdNums"><summary class="grp">Numbers</summary><dl class="nums"><dt>Score</dt><dd id="rdScore"></dd><dt>Threshold</dt><dd id="rdThr"></dd></dl>
      ${mode === "live" ? `<canvas id="roomChart" class="chart"></canvas><p class="cap">How disturbed the Wi-Fi is, <span id="rdSpan"></span>. Over the dashed line counts as movement.</p>` : ""}</details>`;
    $("rdNums").ontoggle = () => renderAll();
    drawRoomLanes();
  }
  const set = (id, t) => { const el = $(id); if (el.textContent !== t) el.textContent = t; };
  $("rdNow").className = `now tag ${st.cls === "ok" ? "on" : st.cls}`; $("rdNow").style.whiteSpace = "normal";
  const said = roomLine(z, zs); set("rdNow", said.startsWith(st.label) || !said ? (said || st.label) + "." : `${st.label}. ${said}.`);
  fill($("rdWhy"), roomWhy(z, zs).filter((l) => !l.startsWith("Replay:")).map((l) => `<li>${esc(l)}</li>`).join(""));
  set("rdScore", zs.wifi_score == null ? "not recorded" : n1(zs.wifi_score)); set("rdThr", n1(thr));
  if (mode === "live") { set("rdSpan", spanLabel(pts)); spark($("roomChart"), pts, css("--hot"), thr); }
  const v2 = (v) => (v.level === "bad" || v.level === "warn" ? v.level : "");
  const nowTag = mode === "replay" ? ", as they are now" : "";
  const rest = `<h4 class="grp">Visits</h4>
    ${roomVisits.z === z && roomVisits.list.length ? roomVisits.list.map((v) => visitRow(v, true)).join("") : `<p class="mut">None yet.</p>`}
    <h4 class="grp">Devices${nowTag}</h4>
    ${devs.map(([mac, a]) => { const v = verdict(a); return `<button class="row1" data-dev="${esc(mac)}"><i class="mk ${v2(v) && "bad"}"></i><span class="nm">${esc(a.name)}</span><span class="tag ${v2(v)}">${esc(roomSays(live, mac, v))}</span></button>`; }).join("")}
    ${sens.filter(([, n]) => !n.on_device).map(([name, n]) => { const v = verdict(n); return `<button class="row1" data-dev="s:${esc(name)}"><i class="mk ${v2(v) && "bad"}"></i><span class="nm">${esc(name)}</span><span class="tag ${v2(v)}">${esc(sensorText(n))}</span></button>`; }).join("")}
    ${devs.length || sens.length ? "" : `<p class="mut">No devices in this room.</p>`}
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
  const find = ($("devFind").value || "").trim().toLowerCase();
  const hit = items.filter((i) => !find || [i.name, i.zone, i.find].join(" ").toLowerCase().includes(find)).sort((a, b) => byName(a.name, b.name));
  const look = hit.filter((i) => NEEDS(i.v)), ok = hit.filter((i) => !NEEDS(i.v)), zones = roomOrder(new Set(ok.map((i) => i.zone).filter(Boolean)));
  if (ok.some((i) => !i.zone)) zones.push("No room");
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
  const zones = last ? roomOrder(Object.keys(last.state.zones)) : [], ef = $("evFilter"), key = zones.join("|");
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
  const zones = roomOrder(Object.keys(last ? last.state.zones : hmData.zones));
  const max = Math.max(1, ...Object.values(hmData.zones).flat());
  let html = `<div class="hm-z"></div>` + Array.from({ length: 24 }, (_, h) => `<div class="hm-h">${h % 6 === 0 ? h : ""}</div>`).join("");
  const FL = floors();
  for (const [i, z] of zones.entries()) {
    const row = hmData.zones[z] || new Array(24).fill(0);
    if (i && FL.room(z) !== FL.room(zones[i - 1])) html += `<div class="hm-gap"></div>`;      // the next floor
    html += `<div class="hm-z" title="${esc(z)}">${esc(z)}</div>` + row.map((v, h) => {
      const a = v / max;
      return `<div class="hm-c" title="${esc(z)}, ${h}:00–${h + 1}:00: ${v.toFixed(1)} min of movement a day" style="${a > 0.02 ? `background:color-mix(in srgb, var(--hot) ${Math.round(12 + a * 88)}%, var(--chip))` : ""}"></div>`;
    }).join("");
  }
  $("heatmap").innerHTML = html;
  $("hmHint").innerHTML = "Movement in each hour" + helpTip("the week", "Stronger means more movement." + (hmDays === 1 ? "" : ` From the ${Math.min(hmData.days, hmDays)} day${hmData.days > 1 ? "s" : ""} with data in the last ${hmDays}.`));
}

/* ---------------- the side panel ---------------- */
const PANELS = { devices: "Devices", events: "Events", week: "Week" };
let panelFrom = null;                    // what opened it: the keyboard goes back there
function showPanel(p) {
  if (!ptab) panelFrom = document.activeElement;
  ptab = p; $("panel").hidden = false; document.body.classList.add("p-open");
  if (p !== "room" && selRoom) deselectRoom();
  $("panel").dataset.p = p; sizePanel();
  $("panelTitle").textContent = p === "room" ? selRoom : PANELS[p];
  document.querySelectorAll("[data-for]").forEach((e) => (e.hidden = e.dataset.for !== p));
  for (const k of ["room", "devices", "events", "week"]) $("p-" + k).hidden = k !== p;
  paintTabs();
  if (p === "events") loadEvents(true);
  if (p === "week") loadHeatmap();
  renderAll();
  MIRA.sheet.raise();
}
function closePanel() {
  if (!ptab) return;
  const inside = $("panel").contains(document.activeElement);
  ptab = null; $("panel").hidden = true; document.body.classList.remove("p-open"); deselectRoom(); paintTabs(); renderAll();
  if (inside && panelFrom && panelFrom.isConnected) panelFrom.focus({ preventScroll: true });
}
function paintTabs() {
  document.querySelector(".app").classList.toggle("open", !!ptab);
  document.querySelectorAll(".ptabs button").forEach((b) => {
    const cur = !(MIRA.sheet.on() && MIRA.sheet.at === "shut") && (b.dataset.p === ptab || (b.dataset.p === "rooms" && (!ptab || ptab === "room")));
    if (b.dataset.p !== "rooms") b.setAttribute("aria-expanded", String(cur));
    if (cur) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
  });
}
/* The tabs: on a computer they open and close the side panel. On the phone's sheet one of them is always
 * the current one: the other tabs raise the sheet, and the current one, tapped again, raises or lowers it. */
document.querySelectorAll(".ptabs button").forEach((b) => (b.onclick = () => {
  const p = b.dataset.p, S = MIRA.sheet, cur = b.hasAttribute("aria-current");
  if (!S.on()) return ptab === p ? closePanel() : showPanel(p);
  if (cur && ptab !== "room") return S.at === "full" ? S.smaller() : S.to(S.at === "peek" ? "half" : "peek");
  if (p === "rooms") closePanel(); else showPanel(p);
  S.raise();
}));
paintTabs();
// The close button: on the phone's sheet only the tabs stay; a computer has no sheet, its panel just goes
function shut() {
  if (!MIRA.sheet.on()) return closePanel();
  const tab = document.querySelector(`.ptabs [data-p="${PANELS[ptab] ? ptab : "rooms"}"]`);
  closePanel(); MIRA.sheet.to("shut"); tab.focus({ preventScroll: true });
}
$("panelClose").onclick = $("sayClose").onclick = shut;
addEventListener("mira:panel-back", closePanel);        // Android's Back leaves a tab for the rooms
addEventListener("mira:sheet", paintTabs);
// Esc closes what is on top first: a dialog, a menu, a search being typed, then the panel
document.addEventListener("keydown", (e) => {
  const whole = MIRA.sheet.on() && MIRA.sheet.at === "full";
  if (e.key !== "Escape" || !(ptab || whole) || document.body.classList.contains("wall") || document.querySelector("dialog[open], .top .menu:not([hidden]), .suggest") || e.target.value) return;
  if (whole) { MIRA.sheet.smaller(); e.preventDefault(); } else closePanel();
  e.stopImmediatePropagation();
}, true);
$("statusPill").onclick = () => { if (last && !last.state.attention && !last.state.calibrated) askCalibration(null); else showPanel("devices"); };
$("findDevs").onclick = () => dispatchEvent(new Event("mira:find-devices"));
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
  if (selRoom && !d.state.zones[selRoom]) closePanel();
  renderRoomBar(d);
  if (selRoom) renderRoomDetail(d);
  paintVisit(d);
  renderDevices(last);
}
let leaving = false;                                             // a refresh cuts the request short: not a lost connection
addEventListener("beforeunload", () => { leaving = true; setTimeout(() => { leaving = false; }, 5000); });
async function tick() {
  try {
    const r = await fetch("api/state", { cache: "no-store" });
    if (!r.ok) throw new Error(r.status);
    last = await r.json();
    store.set("model", (last.layout && last.layout.model_url) || ""); window.MIRA.still.check();
    $("offline").hidden = true;
    if (replay == null) emit(last);
    renderAll();
    checkNewEvents();
  } catch (e) { $("offline").hidden = leaving; }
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
/* Home only: the views get the home without what is watched in it. A home that isn't drawn yet keeps
 * its rooms' outlines, or there would be nothing to see. With Room names on: every room drawn on the
 * plan, watched or not, as a calm one (a staircase drawn on two floors keeps one name). */
function homeOnly(d) {
  const L = d.layout || {}, drawn = L.image_url || L.model_url || Object.keys(L.rooms || {}).length;
  const rooms = L.rooms || {}, ends = (L.floors || []).flatMap((f, i) => [` (${f.name})`, ` (Floor ${i + 1})`]);
  const plain = (n) => { const e = ends.find((x) => n.endsWith(x)), short = e ? n.slice(0, -e.length) : n; return short in rooms ? n : short; };
  const names = !drawn ? Object.keys(d.state.zones) : plainRooms ? Object.keys(rooms).map(plain) : [];
  const zones = Object.fromEntries(names.map((z) => [z, { state: "empty", score: 0 }]));
  return { ...d, state: { ...d.state, zones, anchors: {}, csi: {}, radios: {} } };
}
function emit(d) {
  if (plainOn) d = homeOnly(d);
  window.__lastPresence = d;
  paintFloors(d);
  const m = wavesMode();
  if (window.liveWaves) window.liveWaves(m);
  if (window.live3dWaves) window.live3dWaves(m);
  if (view === "2d" && window.liveUpdate) window.liveUpdate(d);
  if (view === "3d" && window.live3dUpdate) window.live3dUpdate(d);
}
let visiting = false;                                            // walking through the 3D home; not kept: MIRA opens on the plan
function setView(want) {
  const v = want === "visit" ? "3d" : want; visiting = want === "visit";
  view = v; store.set("view", v); $("turnBtn").hidden = v !== "3d" || visiting; document.body.classList.toggle("v3d", v === "3d");
  document.querySelectorAll("#viewSeg [data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === want)));
  document.body.classList.toggle("visiting", visiting); $("visit").hidden = !visiting; if (visiting) startVisit();
  if (window.live3dVisit) window.live3dVisit(visiting);
  $("live").hidden = v !== "2d"; $("live3d").hidden = v !== "3d";
  if (v === "3d" && !window.live3dUpdate && !threeLoading) {
    threeLoading = true;
    import("./live3d.js").then(() => { if (selRoom && window.live3dSelect) window.live3dSelect(selRoom); window.live3dVisit(visiting); if (last) emit(shown()); })   // no data yet: the first answer draws it
      .catch((e) => { $("error").hidden = false; $("error").textContent = "3D view couldn't start: " + e.message; });
  }
  if (last) emit(shown());
}
document.querySelectorAll("#viewSeg [data-view]").forEach((b) => (b.onclick = () => setView(b.dataset.view)));
/* The virtual visit (walk3d.js), only with a 3D model of the home: the room one is in, with its state,
 * and a joystick. The first time, how to move, until one does. */
let visitZone = null;
const VISIT_HOW = matchMedia("(pointer: coarse)").matches
  ? "Drag to look around. The joystick walks, and so do two fingers. Double-tap a spot to go there."
  : "Drag to look around. Arrow keys or the joystick walk (Q and E step sideways). Double-click a spot to go there. Esc leaves.";
function startVisit() {
  window.onVisitRoom("", null); $("visitRoom").firstElementChild.textContent = "Preparing the visit\u2026"; $("visitRoom").hidden = false;
  $("visitHint").textContent = VISIT_HOW; $("visitHint").hidden = store.get("visited", "") === "yes";
}
const hintRead = () => { $("visitHint").hidden = true; store.set("visited", "yes"); };
window.onVisitRoom = (name, zone) => {
  visitZone = zone; $("visitRoom").hidden = plainOn; $("visitRoom").firstElementChild.textContent = name || "Outside the rooms"; $("visitRoom").disabled = !zone;
  $("visitRoom").title = zone ? `Details of ${zone}` : ""; if (last) paintVisit(shown());
};
window.onVisitFloor = (i) => setFloor(i);
window.onVisitEnd = () => setView("3d");                         // the model is gone
function paintVisit(d) {
  document.querySelector('[data-view="visit"]').hidden = !(last.layout && last.layout.model_url);
  if (!visiting) return;
  const zs = visitZone && d.state.zones[visitZone], tag = $("visitRoom").lastElementChild, st = zs ? roomState(zs) : { label: "", cls: "" };
  if (tag.textContent !== st.label) tag.textContent = st.label;
  tag.className = st.cls;
}
$("visitRoom").onclick = () => { if (visitZone) openRoom(visitZone); };
(function joystick() {
  const base = $("stick"), knob = base.firstElementChild, R = 47; let id = null;
  const to = (x, y) => { knob.style.setProperty("--x", x + "px"); knob.style.setProperty("--y", y + "px"); if (window.live3dMove) window.live3dMove(x / R, -y / R); };
  const move = (e) => {
    if (e.pointerId !== id) return;
    const b = base.getBoundingClientRect(), x = e.clientX - b.left - b.width / 2, y = e.clientY - b.top - b.height / 2, k = Math.min(1, R / (Math.hypot(x, y) || 1)); to(x * k, y * k);
  };
  const end = (e) => { if (e.pointerId === id) { id = null; to(0, 0); } };
  base.addEventListener("pointerdown", (e) => { if (e.button) return; e.preventDefault(); id = e.pointerId; try { base.setPointerCapture(id); } catch (err) { /* followed anyway */ } move(e); hintRead(); });
  base.addEventListener("pointermove", move);
  for (const k of ["pointerup", "pointercancel", "lostpointercapture"]) base.addEventListener(k, end);
})();
$("live3d").addEventListener("pointerdown", () => { if (visiting) hintRead(); }, true);   // the first touch: it has been read
document.addEventListener("keydown", (e) => {
  if (!visiting) return;
  if (/^(Arrow|Key[WASDQE]$)/.test(e.code)) hintRead();
  // Esc: back to the 3D view, once nothing lies over it (a dialog, a menu, the side panel close first)
  if (e.key !== "Escape" || (ptab && !document.body.classList.contains("wall")) || document.querySelector("dialog[open], .top .menu:not([hidden]), .suggest")) return;
  e.stopImmediatePropagation(); setView("3d");
}, true);
/* Floor picker: a home on several floors shows one floor at a time (layout.floors) */
window.MIRA_FLOOR = +store.get("floor", 0) || 0;
let floorsKey = "";
function setFloor(i) {
  if (i === window.MIRA_FLOOR) return;
  window.MIRA_FLOOR = i; store.set("floor", i); window.MIRA.still.check(); paintFloors(last);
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
/* Display menu: Home only, then what the floor plan shows */
function paintPlain() {
  window.MIRA_PLAIN = plainOn; document.body.classList.toggle("plain", plainOn);
  $("plainChk").checked = plainOn; $("infoBtn").disabled = plainOn;
  for (const id of ["namesChk", "wavesChk"]) $(id).disabled = plainOn;
  $("roomsSub").textContent = plainOn ? "the name of each room, nothing else" : "with their state, and the access point tags";
  $("visitRoom").hidden = plainOn;
}
$("plainChk").onchange = (e) => {
  plainOn = e.target.checked; store.set("plain", plainOn ? "on" : "off");
  if (plainOn) { closePanel(); if (replay != null) setReplay(null); }
  paintPlain(); paintRooms();
  if (last) { emit(shown()); renderAll(); }
  drawLanes(); fitRooms(); drawRoomLanes();                      // they had no size while hidden
};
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
  const on = plainOn ? plainRooms : roomsOn; window.MIRA_ROOMS = on; $("roomsChk").checked = on;
  if (window.liveRooms) window.liveRooms(on);
  if (window.live3dRooms) window.live3dRooms(on);
}
$("roomsChk").onchange = (e) => {
  const on = e.target.checked;
  if (plainOn) { plainRooms = on; store.set("plainrooms", on ? "on" : "off"); } else { roomsOn = on; store.set("rooms", on ? "on" : "off"); }
  paintRooms(); if (plainOn && last) emit(shown());
};
/* the 3D view's slow turn: struck through when off */
function paintTurn() {
  window.MIRA_TURN = turnOn;                                     // the 3D view reads it when it loads
  const b = $("turnBtn"), say = turnOn ? "Stop the 3D view turning by itself" : "Let the 3D view turn by itself";
  b.innerHTML = SVG('<path d="M12 2.5v5M12 16.5v5"/><path d="M8 8.3C4.8 8.9 2.5 10.3 2.5 12c0 2.4 4.3 4.3 9.5 4.3s9.5-1.9 9.5-4.3c0-1.7-2.3-3.1-5.5-3.7"/><path d="m18.7 5.6-3 2.6 2.7 2.9"/>' + (turnOn ? "" : '<path d="M4 3.5 20 20.5"/>'));
  b.title = say; b.setAttribute("aria-label", say); b.classList.toggle("off", !turnOn);
}
$("turnBtn").onclick = () => { turnOn = !turnOn; store.set("turn", turnOn ? "on" : "off"); paintTurn(); if (window.live3dTurn) window.live3dTurn(turnOn); };
$("dmTheme").onclick = () => $("themeBtn").click();
$("dmLegend").onclick = () => { $("dispMenu").hidden = true; $("dispBtn").setAttribute("aria-expanded", "false"); $("infoBtn").click(); };
$("infoBtn").onclick = () => { const open = $("legend").hidden; $("legend").hidden = !open; $("infoBtn").setAttribute("aria-expanded", String(open)); fitPop($("legend")); };

document.addEventListener("pointerdown", (e) => { if (!$("legend").hidden && !e.target.closest("#legend, #infoBtn, #dmLegend")) closeLegend(); });
$("legendClose").onclick = () => { closeLegend(); $("infoBtn").focus(); };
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
/* The side panel's width, kept on this device: dragged by its edge, or with the arrow keys on it.
 * The Week needs more room than the others, so it has its own. */
const PANEL = { key: () => (ptab === "week" ? "pwWeek" : "pwSide"), def: () => (ptab === "week" ? 600 : 360), min: 300, max: () => document.querySelector(".app").clientWidth * 0.7 };
function sizePanel(px) {
  const w = Math.round(Math.max(PANEL.min, Math.min(PANEL.max(), px || +store.get(PANEL.key(), 0) || PANEL.def())));
  document.querySelector(".app").style.setProperty("--pw", w + "px");
  if (px) store.set(PANEL.key(), w);
  requestAnimationFrame(() => { drawRoomLanes(); drawDevCharts(); });
}
(function panelEdge() {
  const bar = $("splitPanel");
  bar.addEventListener("pointerdown", (e) => {
    if (e.button) return;
    e.preventDefault(); try { bar.setPointerCapture(e.pointerId); } catch (err) { /* finished pointer */ }
    // the size follows the pointer from where it was grabbed (no jump on the first move)
    const start = $("panel").offsetWidth, from = e.clientX;
    bar.classList.add("drag"); document.body.classList.add("splitting");
    const move = (ev) => { if (ev.pointerId === e.pointerId && Math.abs(ev.clientX - from) > 2) sizePanel(start + ev.clientX - from); };
    const up = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      for (const [k, f] of [["pointermove", move], ["pointerup", up], ["pointercancel", up]]) removeEventListener(k, f);
      bar.classList.remove("drag"); document.body.classList.remove("splitting");
    };
    for (const [k, f] of [["pointermove", move], ["pointerup", up], ["pointercancel", up]]) addEventListener(k, f);
  });
  bar.addEventListener("keydown", (e) => {
    const by = { ArrowLeft: -30, ArrowRight: 30 }[e.key];
    if (by) { e.preventDefault(); sizePanel($("panel").offsetWidth + by); }
  });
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
if (![6, 24].includes(tlHours)) tlHours = 24;
$("tlRange").value = tlHours;
$("tlRange").onchange = () => { tlHours = +$("tlRange").value; store.set("tlHours", tlHours); loadTimeline(); };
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
  if (isLive && document.activeElement === $("liveBtn")) $("playBtn").focus({ focusVisible: false });
  $("liveBtn").disabled = isLive;                            // always there: the timeline keeps its size
  const hadFocus = $("wallBar").contains(document.activeElement);
  $("wallBar").hidden = isLive; $("wallReplay").hidden = !isLive;
  if (isLive && hadFocus) $("wallReplay").focus();
  document.body.classList.toggle("replaying", !isLive);
  $("lanes").setAttribute("aria-valuetext", isLive ? "Live" : fmtReplay(t));
  if (isLive) { stopPlay(); setReplay.lastMinute = null; if (last) emit(last); renderAll(); paintHead(); return; }
  const minute = Math.floor(t / 60);
  const d = replayState(t);
  const any = d && Object.values(d.state.zones).some((z) => z.state !== "nodata");
  $("replayTag").textContent = (any ? "Replay, " : "No data recorded, ") + fmtReplay(t) + (ff ? ", skipping a quiet stretch" : "");
  if (minute !== setReplay.lastMinute) {
    setReplay.lastMinute = minute; emit(d);
    if (d) renderRoomBar(d);                                 // every minute: a visit of one minute lights its room too
    // the rest at most 4 times a second while playing (the plan and the rooms follow every minute)
    clearTimeout(setReplay.panelTimer);
    const since = performance.now() - (setReplay.panelAt || 0);
    if (!playing || since > 250) { setReplay.panelAt = performance.now(); renderAll(); }
    else setReplay.panelTimer = setTimeout(() => { setReplay.panelAt = performance.now(); renderAll(); }, 250 - since);
  }
  paintHead();
}
/* The replayed minute, as a line across the timeline and every room's own (app.css draws it at --ph). */
function paintHead() {
  if (replay != null) {
    const { start, end } = tlSpan(), at = Math.max(0, Math.min(1, (replay - start) / (end - start))), app = document.querySelector(".app").style;
    app.setProperty("--ph", (100 * at).toFixed(2) + "%"); app.setProperty("--ph1", at.toFixed(4));   // the same as a number, where the line has margins
  }
  drawStrip();
}
function jumpTo(t) {
  if (matchMedia("(max-width: 999px)").matches) { closePanel(); scrollTo({ top: 0, behavior: "smooth" }); }     // the panel covers the plan there
  if (now() - t > 24 * 3600) {
    if (replay == null) { $("replayTag").textContent = "Replay only covers the last 24 hours"; $("replayTag").hidden = false; setTimeout(() => { if (replay == null) $("replayTag").hidden = true; }, 4000); }
    return;
  }
  if (!tl || t < tl.start) { tlHours = 24; $("tlRange").value = 24; }
  stopPlay();
  const go = () => setReplay(Math.max(tl ? tl.start : 0, Math.min(t, now() - 60)));
  if (!tl || t < tl.start) loadTimeline().then(go); else go();
}
$("liveBtn").innerHTML = SVG('<path d="M6 5.5v13l9.5-6.5z" fill="currentColor"/><path d="M18.5 5.5v13" stroke-width="2.4"/>');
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

/* the whole home on one line: every room's runs */
function homeRuns(start, end) { return Object.keys((tl && tl.zones) || {}).flatMap((z) => stateRuns(z, start, end)); }
/* One stretch of time as a lane on a canvas, with the hours under it if asked. A bar is never
 * thinner than `thin` pixels: a visit of a minute still shows in a room's small lane. */
function drawTime(cv, runs, { hours = false, bands = [], thin = 1 } = {}) {
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return;
  const r = devicePixelRatio || 1, lane = hours ? h - 20 : h, { start, end } = tlSpan(), X = (t) => ((t - start) / (end - start)) * w;
  cv.width = Math.round(w * r); cv.height = Math.round(h * r);
  const c = cv.getContext("2d"); c.scale(r, r);
  c.globalAlpha = 0.1; c.fillStyle = css("--fg"); c.fillRect(0, 0, w, lane); c.globalAlpha = 1;
  for (const [a, b] of bands) { c.fillStyle = css("--accent"); c.globalAlpha = 0.12; c.fillRect(X(Math.max(a, start)), 0, Math.max(2, X(b) - X(Math.max(a, start))), lane); c.globalAlpha = 1; }
  laneBars(c, runs, X, w, lane, lane, thin);
  if (!hours) return;
  c.fillStyle = css("--mut"); c.font = `400 13px ${FONT}`; c.textAlign = "center"; c.textBaseline = "alphabetic";
  const step = (tlHours <= 6 ? 1 : w < 420 ? 6 : 3), d0 = new Date(start * 1000); d0.setMinutes(0, 0, 0);
  while (d0.getTime() / 1000 < start || d0.getHours() % step) d0.setHours(d0.getHours() + 1);
  let lastEnd = -8;                                           // a narrow lane: skip labels that would touch
  for (let t = d0.getTime() / 1000; t < end; t += step * 3600) {
    const label = fmtTime(t), x = X(t), half = c.measureText(label).width / 2;
    if (x + half < w && x - half > lastEnd + 8) { c.fillText(label, x, h - 4); lastEnd = x + half; }
  }
}
function drawLanes() {
  const { start, end } = tlSpan();
  drawTime($("lanes"), homeRuns(start, end), { hours: true, bands: calibrations(start, end) });
  drawRoomLanes(); paintHead();
}
function drawRoomLanes() {
  const { start, end } = tlSpan();
  document.querySelectorAll("#roomBar .rm").forEach((b) => drawTime(b.querySelector("canvas"), stateRuns(b.dataset.z, start, end), { thin: 2 }));
  if (selRoom && $("rdLane")) drawTime($("rdLane"), stateRuns(selRoom, start, end), { hours: true });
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
/* pointing at the timeline: which rooms were in use then, or who came or left */
$("lanes").addEventListener("pointermove", (e) => {
  if (!tl || e.buttons) return;
  const b = $("lanes").getBoundingClientRect(), { start, end } = tlSpan(), t = start + ((e.clientX - b.left) / b.width) * (end - start), near = ((end - start) / b.width) * 5;
  const ev = tlEvents.find((q) => (q.kind === "arrive" || q.kind === "leave") && Math.abs(q.t - t) < near);
  const busy = roomOrder(Object.keys(tl.zones)).filter((z) => stateRuns(z, start, end).some((q) => q.state !== "empty" && q.state !== "nodata" && q.a <= t + near && q.b >= t - near));
  $("lanes").title = [when(t), ev && ev.detail, busy.join(", ")].filter(Boolean).join(" · ");
});
function timeKeys(e) {
  const { start, end } = tlSpan(), cur = replay ?? end, step = 300;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
  e.preventDefault(); e.stopPropagation(); stopPlay();              // the 3D view doesn't pan with the same key
  if (e.key === "ArrowLeft") setReplay(Math.max(start, cur - step));
  else if (e.key === "ArrowRight") setReplay(cur + step >= end - 90 ? null : cur + step);
  else setReplay(e.key === "End" ? null : firstRecorded() || start);
}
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
const togglePlay = () => plainOn ? null : (playing ? stopPlay() : startPlay(1));
$("playBtn").onclick = togglePlay;
function paintPlay() {
  const say = playing ? "Pause" : "Play", big = playing ? "Pause (space)" : "Replay (space). Quiet stretches are skipped quickly.";
  if ($("playBtn").title !== big) { $("playBtn").innerHTML = SVG(playing ? ICON_PAUSE : ICON_PLAY); $("playBtn").title = big; $("playBtn").setAttribute("aria-label", playing ? "Pause" : "Replay"); }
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
  laneBars(c, homeRuns(start, end), X, w, y, 16);
  c.fillStyle = css("--accent"); c.fillRect(Math.max(0, Math.min(w - 2, X(replay) - 1)), y - 22, 2, 28);
}
/* Drag along the line (this one, or the timeline); let go at its right end for live (not before: the line would vanish under the finger). */
for (const cv of [$("wallStrip"), $("lanes")]) {
  let on = false, want = null;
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
}
/* a wall tablet left on a paused replay goes back to live: it would show the past as if it were now */
let touchedAt = Date.now();
for (const k of ["pointerdown", "pointermove", "keydown", "wheel"]) addEventListener(k, () => { touchedAt = Date.now(); }, { passive: true, capture: true });
setInterval(() => {
  if (!document.body.classList.contains("wall") || Date.now() - touchedAt < 5 * 60000) return;
  if (replay != null && !playing) setReplay(null);
  if (visiting) setView("3d");                                   // the same for a visit: back to the whole home
}, 10000);
paintPlay();

document.addEventListener("keydown", (e) => {        // space = play / pause
  if (e.code !== "Space" || /INPUT|TEXTAREA|SELECT|BUTTON|SUMMARY/.test(document.activeElement.tagName) || document.querySelector("dialog[open]")) return;
  e.preventDefault(); togglePlay();
});

setInterval(() => { if (replay == null) $("wallClock").textContent = fmtTime(now()); }, 5000);
if (document.fonts) document.fonts.load(`500 14px ${FONT}`).then(() => { drawLanes(); fitSay.key = null; fitSay(); }).catch(() => {});   // the canvases wait for the lettering

/* ---------------- start ---------------- */
applyTheme(document.documentElement.dataset.theme || "auto");
paintPlain(); paintWaves(); paintNames(); paintRooms(); paintNotifBtn();
paintTurn(); setView(view); if (view === "3d") window.MIRA.still.show();
applyWall();
tick().then(loadTimeline);
