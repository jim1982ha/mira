"use strict";
/* Small helpers shared by every script of the dashboard (loaded first). */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const hexA = (hex, a) => {
  const h = hex.replace("#", ""); const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
// whether two room names mean the same room: the server's rule too (mira/roomsync.py same_room)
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
window.MIRA = { esc, css, hexA, sameRoom, sceneClock, waveAlpha };   // for the 3D view (an ES module)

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
