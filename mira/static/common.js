"use strict";
/* Small helpers shared by every script of the dashboard (loaded first). */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const hexA = (hex, a) => {
  const h = hex.replace("#", ""); const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
// whether two room names mean the same room: the server's rule too (mira/roomsync.py same_room)
// names in the order a person expects (Room 2 before Room 10); "" (no room) last
const byName = (a, b) => (a === "") - (b === "") || a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
const sameRoom = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
// The views' animation clock: it stops while MIRA.frozen() says so (a paused replay), so
// walking figures and waves hold still while room states keep updating.
function sceneClock() {
  let t = 0, last = null;
  return (now) => {
    const d = last == null ? 0 : Math.min(100, Math.max(0, now - last));
    last = now;
    if (!(window.MIRA.frozen && window.MIRA.frozen())) t += d;
    return t;
  };
}
// how strongly the views draw waves, rings and ripples for the Waves setting (on | dim | off)
const waveAlpha = (mode) => (mode === "off" ? 0 : mode === "dim" ? 0.3 : 1);
// the page's lettering, for the canvases
const FONT = '"IBM Plex Sans",system-ui,sans-serif';
/* An access point's name: a small outlined tag with a Wi-Fi mark, see-through. Access points are often named after
 * a room, so their names never look like a room's (bold, straight on the plan). The plan and
 * its editor draw it on their canvas (`x` its middle, `y` its top, `u` one CSS pixel); the 3D
 * view has the same tag in HTML (.l3-udr). */
const AP_MARK = '<svg viewBox="0 0 16 12" width="13" height="10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M1.5 4.6a9.2 9.2 0 0 1 13 0M4.4 7.6a5.1 5.1 0 0 1 7.2 0"/><circle cx="8" cy="10.3" r="1.4" fill="currentColor" stroke="none"/></svg>';
const AP_TAG_H = 19;
function apTagWidth(ctx, text, u = 1) { ctx.font = `400 ${12 * u}px ${FONT}`; return ctx.measureText(text).width + 30 * u; }
function apTag(ctx, text, x, y, u = 1) {
  const w = apTagWidth(ctx, text, u), left = x - w / 2, h = AP_TAG_H * u, mx = left + 12.5 * u, my = y + 14 * u;
  ctx.save(); ctx.setLineDash([]);
  ctx.beginPath(); ctx.roundRect(left, y, w, h, 4 * u);
  ctx.strokeStyle = hexA(css("--fg"), 0.55); ctx.lineWidth = u; ctx.stroke();
  ctx.lineCap = ctx.lineJoin = "round"; ctx.textAlign = "left";
  for (const [col, more] of [[css("--card"), 3], [css("--fg"), 0]]) {      // a halo first: readable over any picture
    ctx.strokeStyle = ctx.fillStyle = col; ctx.lineWidth = (1.5 + more) * u;
    for (const r of [4, 7.5]) { ctx.beginPath(); ctx.arc(mx, my, r * u, -Math.PI * 0.75, -Math.PI * 0.25); ctx.stroke(); }
    ctx.beginPath(); ctx.arc(mx, my - 0.3 * u, (1.3 + more / 2) * u, 0, Math.PI * 2); ctx.fill();
    if (more) { ctx.lineWidth = 3.5 * u; ctx.strokeText(text, left + 23 * u, y + 13.5 * u); } else ctx.fillText(text, left + 23 * u, y + 13.5 * u);
  }
  ctx.restore();
}
const SVG = (d) => `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
/* What a device is, where its place on the plan comes from and how it does: an icon each instead of a line of words,
 * the same in every list of Settings. `say` is what the mouse and a screen reader get; iconKey explains them in an (i). */
const DEV_ICON = {
  wifi: ["Wi-Fi device", '<path d="M3.5 9.5a12.5 12.5 0 0 1 17 0M6.8 13.2a7.6 7.6 0 0 1 10.4 0"/><circle cx="12" cy="17.3" r="1.7" fill="currentColor"/>'],
  presence: ["Presence sensor", '<circle cx="12" cy="7.5" r="2.7"/><path d="M7.5 19.5v-2.7a4.5 4.5 0 0 1 9 0v2.7"/><path d="M5 5.2a7.5 7.5 0 0 0 0 6.6M19 5.2a7.5 7.5 0 0 1 0 6.6"/>'],
  motion: ["Motion sensor", '<circle cx="13.5" cy="4.8" r="1.9"/><path d="m9 20.5 2.6-5.2 2.9 2v3.2M11.6 15.3l1.1-5.6-3.6 1.5-1 3M12.7 9.7l2.3 2.6 3 .7"/>'],
  csi: ["Wi-Fi sensing board", '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M9.5 6.5v-3M14.5 6.5v-3M9.5 20.5v-3M14.5 20.5v-3M6.5 9.5h-3M6.5 14.5h-3M20.5 9.5h-3M20.5 14.5h-3"/>'],
  ap: ["Access point", '<rect x="3.5" y="13.5" width="17" height="6" rx="2"/><path d="M7 16.5h.01M17 13.5V9M13.9 6.9a4.4 4.4 0 0 1 6.2 0"/>'],
  phone: ["Phone", '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 17.8h2"/>'],
  hand: ["Place set by hand", '<path d="M12 21s6.5-5.6 6.5-11a6.5 6.5 0 0 0-13 0c0 5.4 6.5 11 6.5 11z"/><circle cx="12" cy="10" r="2.3"/>'],
  model: ["Place from the 3D model", '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9"/>'],
  auto: ["Placed by MIRA", '<path d="M11 4.5 12.8 10l5.7 2-5.7 2L11 19.5 9.2 14l-5.7-2 5.7-2zM18.5 3.5v4M16.5 5.5h4"/>'],
  hidden: ["Hidden on the plan", '<path d="M4 4l16 16M9.8 6.1A9 9 0 0 1 12 5.8c6 0 9.5 6.2 9.5 6.2a17 17 0 0 1-2.9 3.5M6.2 7.8A16 16 0 0 0 2.5 12S6 18.2 12 18.2a9 9 0 0 0 4-.9"/>'],
  draw: ["Draw it on the plan", '<path d="M4.5 19.5l1-4.2L16 4.8a1.8 1.8 0 0 1 2.6 0l.6.6a1.8 1.8 0 0 1 0 2.6L8.7 18.5zM14 6.8l3.2 3.2"/>'],
  ok: ["Working", '<path d="m5 12.5 4.7 4.7L19 7.5"/>'],
};
const devIcon = (k, say = DEV_ICON[k][0], attr = "") => `<span class="di" role="img" aria-label="${esc(say)}" title="${esc(say)}" ${attr}>${SVG(DEV_ICON[k][1])}</span>`;
const iconKey = (keys) => `<span class="di-key">${keys.map((k) => `<span class="di" aria-hidden="true">${SVG(DEV_ICON[k][1])}</span><span>${DEV_ICON[k][0]}</span>`).join("")}</span>`;
document.querySelectorAll("[data-iconkey]").forEach((e) => { e.innerHTML = iconKey(e.dataset.iconkey.split(" ")); });
/* (i): what is not needed at every visit. The text follows its button, hidden; one pop-up shows it: on a
 * tap or click, on focus by keyboard, and while a mouse rests on it. Escape, or a tap elsewhere, closes it. */
const helpTip = (about, html) => `<button type="button" class="help" aria-label="About ${esc(about)}" aria-expanded="false"></button><span class="help-text" hidden>${html}</span>`;
(function helpTips() {
  let tip = null, from = null, pinned = false;
  const close = () => { if (tip) tip.remove(); if (from) from.setAttribute("aria-expanded", "false"); tip = from = null; pinned = false; };
  function open(b) {
    if (from === b) return;
    close(); from = b; b.setAttribute("aria-expanded", "true");
    tip = document.createElement("div"); tip.className = "tip"; tip.setAttribute("role", "status"); tip.innerHTML = b.nextElementSibling.innerHTML;
    (b.closest("dialog") || document.body).append(tip);
    const r = b.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(r.left - 12, innerWidth - tip.offsetWidth - 8)) + "px";
    window.fitPop(tip, b);
  }
  const at = (e) => e.target.closest && e.target.closest(".help");
  document.addEventListener("click", (e) => { const b = at(e); if (b) { if (from === b && pinned) close(); else { open(b); pinned = true; } } else if (tip && !tip.contains(e.target)) close(); });
  document.addEventListener("pointerover", (e) => { if (e.pointerType !== "mouse") return; const b = at(e); if (b) open(b); else if (tip && !pinned && !tip.contains(e.target)) close(); });
  document.addEventListener("focusin", (e) => { const b = at(e); if (b && b.matches(":focus-visible")) open(b); });
  document.addEventListener("focusout", (e) => { if (e.target === from && !pinned) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && tip) { e.preventDefault(); e.stopPropagation(); close(); } }, true);
  document.addEventListener("scroll", (e) => { if (tip && !tip.contains(e.target)) close(); }, true);
  addEventListener("resize", close);
})();
window.MIRA = { esc, css, hexA, sameRoom, sceneClock, waveAlpha, AP_MARK };   // for the 3D view (an ES module)

/* The 3D model's file, asked for once: app.js starts it as the page opens, before the 3D view's
 * own code is there, and the view picks it up. {url, size (0: unknown), loaded, t0, t1, cached, data} */
let modelAsk = null;
window.MIRA.modelFile = (url, size = 0) => {
  if (modelAsk && modelAsk.url === url) { modelAsk.size = size || modelAsk.size; return modelAsk; }
  if (modelAsk) modelAsk.stop.abort();                          // a newer model
  const f = modelAsk = { url, size, loaded: 0, t0: performance.now(), t1: 0, cached: false, stop: new AbortController() };
  f.data = (async () => {
    const r = await fetch(url, { signal: f.stop.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const parts = [], reader = r.body.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); f.loaded += value.length; }
    const all = new Uint8Array(f.loaded); let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    f.t1 = performance.now();
    const e = performance.getEntriesByName(new URL(url, document.baseURI).href).pop();
    f.cached = !!e && e.transferSize === 0 && e.decodedBodySize > 0;
    return all.buffer;
  })();
  f.data.catch(() => { if (modelAsk === f) modelAsk = null; });   // asked again: tried again
  return f;
};
window.MIRA.modelTaken = (f) => { if (modelAsk === f) modelAsk = null; };   // unpacked: don't keep the file in memory

/* Suggestion menus. Every <input list="…"> gets MIRA's own menu instead of the browser's
 * datalist popup, which each browser draws its own way (huge, unstyled, over the window).
 * The <datalist> stays the source of the choices: an option's value, and its text as a hint.
 * Works for inputs added later too (it takes over on focus). */
(function suggestMenus() {
  let box = null, inp = null, items = [], hi = -1;
  const take = (el) => { if (el.matches && el.matches("input[list]")) { el.dataset.list = el.getAttribute("list"); el.removeAttribute("list"); el.setAttribute("autocomplete", "off"); } return el; };
  const choices = (el) => [...((document.getElementById(el.dataset.list) || {}).options || [])].map((o) => ({ v: o.value, t: o.textContent.trim() }));
  function close() { if (box) box.remove(); box = null; inp = null; items = []; hi = -1; }
  function place() {
    if (!box || !inp) return;
    const r = inp.getBoundingClientRect(), below = innerHeight - r.bottom - 8, above = r.top - 8, up = below < 160 && above > below;
    box.style.maxHeight = Math.min(280, up ? above : below) + "px";
    box.style.width = Math.max(r.width, 180) + "px";
    box.style.left = r.left + "px"; box.style.top = (up ? r.top - box.offsetHeight - 4 : r.bottom + 4) + "px";
    const b = box.getBoundingClientRect();           // inside a dialog the menu may be placed from it, not the window
    box.style.left = (parseFloat(box.style.left) + r.left - b.left) + "px";
    box.style.top = (parseFloat(box.style.top) + (up ? r.top - 4 - b.bottom : r.bottom + 4 - b.top)) + "px";
  }
  function mark(i) {
    hi = i;
    [...box.children].forEach((c, k) => c.classList.toggle("on", k === i));
    if (i >= 0) box.children[i].scrollIntoView({ block: "nearest" });
  }
  function open(el, all) {
    const q = all ? "" : el.value.trim().toLowerCase();
    items = choices(el).filter((c) => !q || c.v.toLowerCase().includes(q) || c.t.toLowerCase().includes(q)).slice(0, 300);
    if (!items.length || (items.length === 1 && items[0].v === el.value)) { close(); return; }
    if (!box) { box = document.createElement("div"); box.className = "suggest"; box.setAttribute("role", "listbox"); }
    (el.closest("dialog") || document.body).appendChild(box);
    inp = el; hi = -1;
    box.innerHTML = items.map((c) => `<div class="sg-item${c.v === el.value ? " cur" : ""}" role="option">${esc(c.v)}${c.t && c.t !== c.v ? `<small>${esc(c.t)}</small>` : ""}</div>`).join("");
    place();
  }
  function pick(i) {
    const el = inp, c = items[i]; if (!el || !c) return;
    el.value = c.v; close();
    el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  document.addEventListener("pointerdown", (e) => {
    take(e.target);
    if (box && box.contains(e.target)) { e.preventDefault(); const k = [...box.children].indexOf(e.target.closest(".sg-item")); if (k >= 0) pick(k); }
  }, true);
  document.addEventListener("focusin", (e) => { if (take(e.target).dataset && e.target.dataset.list) open(e.target, true); });
  document.addEventListener("focusout", (e) => { if (e.target === inp) close(); });
  document.addEventListener("input", (e) => { if (e.target.dataset && e.target.dataset.list && e.isTrusted) open(e.target, false); });
  document.addEventListener("keydown", (e) => {
    if (!e.target.dataset || !e.target.dataset.list) return;
    if (!box) { if (e.key === "ArrowDown") { open(e.target, true); e.preventDefault(); } return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); mark(Math.max(0, Math.min(items.length - 1, hi + (e.key === "ArrowDown" ? 1 : -1)))); }
    else if (e.key === "Enter" && hi >= 0) { e.preventDefault(); pick(hi); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === "Tab") close();
  }, true);
  addEventListener("resize", close);
  document.addEventListener("scroll", (e) => { if (box && !box.contains(e.target)) place(); }, true);
  document.querySelectorAll("input[list]").forEach(take);
})();

/* MIRA's own confirmation box, in place of the browser's confirm(): resolves true on the
 * confirming button, false on the other one, Escape or a click outside. */
function askMira(text, { ok = "OK", cancel = "Cancel", danger = false } = {}) {
  return new Promise((done) => {
    const d = document.createElement("dialog");
    d.className = "ask";
    d.innerHTML = `<p>${esc(text)}</p><div class="row"><button type="button" class="btn" data-a="0">${esc(cancel)}</button>`
      + `<button type="button" class="btn ${danger ? "danger-fill" : "primary"}" data-a="1">${esc(ok)}</button></div>`;
    let answer = false;
    d.addEventListener("click", (e) => {
      const b = e.target.closest("[data-a]");
      if (b) { answer = b.dataset.a === "1"; d.close(); } else if (e.target === d) d.close();   // the backdrop
    });
    d.addEventListener("close", () => { d.remove(); done(answer); });
    document.body.appendChild(d);
    d.showModal();
    d.querySelector('[data-a="1"]').focus();
  });
}

/* Dropdowns: a <select> opens MIRA's menu (the same look as the suggestion menus) in place
 * of the browser's list. The <select> stays the real control: its value, change events and
 * the keyboard on a closed dropdown are unchanged. */
(function selectMenus() {
  if (matchMedia("(pointer: coarse)").matches) return;      // phones and tablets: their own full-screen picker suits fingers better
  let box = null, sel = null, hi = -1;
  const close = () => { if (box) box.remove(); box = null; if (sel) sel.classList.remove("open"); sel = null; };
  function mark(i) { hi = i; [...box.children].forEach((c, k) => c.classList.toggle("on", k === i)); if (i >= 0) box.children[i].scrollIntoView({ block: "nearest" }); }
  function pick(i) {
    const s = sel, o = s && s.options[i]; close();
    if (!o || o.disabled || s.selectedIndex === i) return;
    s.selectedIndex = i;
    s.dispatchEvent(new Event("input", { bubbles: true })); s.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function open(s) {
    close(); sel = s; s.classList.add("open");
    box = document.createElement("div"); box.className = "suggest"; box.setAttribute("role", "listbox");
    box.innerHTML = [...s.options].map((o, i) => `<div class="sg-item${i === s.selectedIndex ? " cur" : ""}${o.disabled ? " off" : ""}" role="option">${esc(o.textContent)}</div>`).join("");
    (s.closest("dialog") || document.body).appendChild(box);
    const r = s.getBoundingClientRect(), below = innerHeight - r.bottom - 8, up = below < 160 && r.top > below;
    box.style.maxHeight = Math.min(280, up ? r.top - 8 : below) + "px"; box.style.width = Math.max(r.width, 160) + "px";
    box.style.left = r.left + "px"; box.style.top = (up ? r.top - box.offsetHeight - 4 : r.bottom + 4) + "px";
    const b = box.getBoundingClientRect();
    box.style.left = (parseFloat(box.style.left) + r.left - b.left) + "px";
    box.style.top = (parseFloat(box.style.top) + (up ? r.top - 4 - b.bottom : r.bottom + 4 - b.top)) + "px";
    mark(s.selectedIndex);
  }
  const usable = (t) => t && t.tagName === "SELECT" && !t.multiple && !t.disabled && t.size <= 1;
  document.addEventListener("mousedown", (e) => {
    if (box && box.contains(e.target)) { e.preventDefault(); const k = [...box.children].indexOf(e.target.closest(".sg-item")); if (k >= 0) pick(k); return; }
    if (usable(e.target) && e.button === 0) { e.preventDefault(); e.target.focus(); if (sel === e.target) close(); else open(e.target); return; }
    if (box) close();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (box && sel === e.target) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); mark(Math.max(0, Math.min(sel.options.length - 1, hi + (e.key === "ArrowDown" ? 1 : -1)))); }
      else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(hi); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === "Tab") close();
    } else if (usable(e.target) && (e.key === " " || e.key === "Enter" || (e.altKey && e.key === "ArrowDown"))) { e.preventDefault(); open(e.target); }
  }, true);
  document.addEventListener("focusout", (e) => { if (e.target === sel) close(); });
  addEventListener("resize", close);
  document.addEventListener("scroll", (e) => { if (box && !box.contains(e.target)) close(); }, true);
})();

/* Keep a pop-up (menu, popover) whole on screen: it never runs past what clips it (the
 * window, or a parent that hides or scrolls its overflow, such as the plan or a dialog);
 * too tall, it scrolls. With `anchor` (a fixed pop-up placed by its opener), it goes below
 * the anchor, or above when there is more room there. Call it again when its content grows. */
window.fitPop = (el, anchor) => {
  if (!el || el.hidden) return;
  el.style.maxHeight = ""; el.style.overflowY = "auto";
  const fixed = getComputedStyle(el).position === "fixed";
  let top = 8, bottom = innerHeight - 8;
  if (!fixed) for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (/(hidden|auto|scroll|clip)/.test(cs.overflowY + cs.overflowX)) {
      const r = p.getBoundingClientRect(); top = Math.max(top, r.top + 4); bottom = Math.min(bottom, r.bottom - 4);
    }
  }
  const h = el.scrollHeight, MIN = 120;
  if (anchor) {
    const a = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : anchor;
    const below = bottom - a.bottom - 6, above = a.top - 6 - top;
    const down = h <= below || below >= above, room = Math.max(MIN, down ? below : above), shown = Math.min(h, room);
    el.style.maxHeight = room + "px";
    el.style.top = (down ? a.bottom + 6 : a.top - 6 - shown) + "px";
  } else {
    el.style.maxHeight = Math.max(MIN, bottom - el.getBoundingClientRect().top) + "px";
  }
};
