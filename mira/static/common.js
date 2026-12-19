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
