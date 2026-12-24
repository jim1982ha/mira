/* The 3D view's camera: the gestures and keys of the VESTA map (a bird's-eye view you pan,
 * rotate, tilt and zoom), with natural scrolling: the plan follows the finger.
 *
 *   mouse / one finger        drag                 pan (the spot grabbed stays under the pointer)
 *                             Shift + drag         rotate (left / right) and tilt (up / down)
 *                             Ctrl / ⌘ + drag      zoom (up: closer)
 *                             double-click / tap   one zoom step towards that spot
 *   wheel / trackpad          vertical             zoom (a trackpad pinch too)
 *                             horizontal           pan sideways
 *   two fingers (touch)       pinch                zoom
 *                             twist                rotate
 *                             both up / down       tilt
 *   keys (3D view shown)      arrows, W A S D      pan
 *                             Shift + ← →, Q E     rotate
 *                             Shift + ↑ ↓          tilt
 *                             + −, PgUp PgDn       zoom
 *
 * Left alone for 15 s, the view turns slowly (not with reduced motion).
 */
import * as THREE from "./vendor/three.module.min.js";

const DRAG_ROT = 0.005, DRAG_TILT = 0.005, TOUCH_TILT = 0.007;   // radians per pixel
const ZOOM = 0.004;                                              // per pixel × distance (wheel and Ctrl+drag alike)
const WHEEL_PAN = 0.0009;                                        // per wheel pixel × distance
const KEY_PAN = 700, KEY_ROT = 1.2, KEY_TILT = 0.7, KEY_ZOOM = 1.9;   // per second
const STEP = 0.5, STEP_MS = 300;                                 // double tap: half the distance, eased

function keyAction(code, key, shift) {
  switch (code) {
    case "ArrowLeft": return shift ? "rotL" : "left";
    case "ArrowRight": return shift ? "rotR" : "right";
    case "ArrowUp": return shift ? "tiltUp" : "up";
    case "ArrowDown": return shift ? "tiltDown" : "down";
    case "KeyA": return "left"; case "KeyD": return "right"; case "KeyW": return "up"; case "KeyS": return "down";
    case "KeyQ": return "rotL"; case "KeyE": return "rotR";
    case "PageUp": case "NumpadAdd": return "in";
    case "PageDown": case "NumpadSubtract": return "out";
  }
  if (key === "+" || key === "=") return "in";
  if (key === "-" || key === "_") return "out";
  return null;
}

export function createNav(camera, dom, { minDist = 6, maxDist = 60, minPolar = 0.08, maxPolar = Math.PI * 0.46,
  autoRotate = true, active = () => true, onStart = () => {} } = {}) {
  const target = new THREE.Vector3();
  const sph = new THREE.Spherical(20, 0.9, 0);
  let bound = 40;                                                // how far the target may go from the middle
  let spin = false, idle = 0, step = null, on = true;            // on: it holds the camera (not during a visit, walk3d.js)
  const wake = () => { spin = false; clearTimeout(idle); if (autoRotate) idle = setTimeout(() => { spin = true; }, 15000); onStart(); };
  if (autoRotate) idle = setTimeout(() => { spin = true; }, 15000);

  const clampAll = () => {
    sph.phi = Math.min(maxPolar, Math.max(minPolar, sph.phi));
    sph.radius = Math.min(maxDist, Math.max(minDist, sph.radius));
    target.x = Math.min(bound, Math.max(-bound, target.x));
    target.z = Math.min(bound, Math.max(-bound, target.z));
  };
  const place = () => { clampAll(); camera.position.copy(target).add(new THREE.Vector3().setFromSpherical(sph)); camera.lookAt(target); };
  const zoomBy = (dyPx) => { sph.radius *= Math.exp(dyPx * ZOOM); };     // up (dy < 0): closer
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  const groundAt = (cx, cy) => {                                  // the point of the ground plane under the pointer
    const r = dom.getBoundingClientRect();
    ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const d = ray.ray.direction, o = ray.ray.origin;
    if (Math.abs(d.y) < 1e-6) return null;
    const t = (target.y - o.y) / d.y;
    return t > 0 ? o.clone().addScaledVector(d, t) : null;
  };
  const panScreen = (dx, dy, k) => {                              // a slide in screen pixels, on the ground
    const fwd = new THREE.Vector3(target.x - camera.position.x, 0, target.z - camera.position.z);
    if (fwd.lengthSq() < 1e-9) fwd.set(0, 0, -1);
    fwd.normalize();
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x), s = sph.radius * k;
    target.addScaledVector(right, -dx * s).addScaledVector(fwd, dy * s);
  };

  /* pointers */
  const pts = new Map();
  let two = null, lastTap = { t: 0, x: 0, y: 0 };
  dom.style.touchAction = "none";
  dom.addEventListener("pointerdown", (e) => {
    if (!on || (e.button > 0 && e.pointerType === "mouse")) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t0: performance.now() });
    try { dom.setPointerCapture(e.pointerId); } catch (err) { /* followed anyway */ }
    wake();
    if (pts.size > 1) { two = null; lastTap.t = 0; }               // two fingers: never part of a double tap
  });
  dom.addEventListener("pointermove", (e) => {
    const p = pts.get(e.pointerId); if (!p) return;
    const ox = p.x, oy = p.y, dx = e.clientX - ox, dy = e.clientY - oy;
    p.x = e.clientX; p.y = e.clientY;
    if (!dx && !dy) return;
    if (pts.size >= 2) { twoFingers(); place(); return; }
    if (e.shiftKey) { sph.theta -= dx * DRAG_ROT; sph.phi += dy * DRAG_TILT; }   // down: towards the horizon
    else if (e.ctrlKey || e.metaKey) zoomBy(dy);
    else {                                                        // pan: the grabbed spot stays under the pointer
      const g0 = groundAt(ox, oy), g1 = groundAt(e.clientX, e.clientY);
      if (g0 && g1) target.add(g0.sub(g1)); else panScreen(dx, dy, 0.0016);
    }
    place();
  });
  const up = (e) => {
    const p = pts.get(e.pointerId), alone = pts.size === 1;
    pts.delete(e.pointerId); two = null;
    // a double tap: two short presses that didn't move, close together; a drag is never one
    if (!p || !alone || e.type === "pointercancel") return;
    const now = performance.now(), still = Math.hypot(e.clientX - p.x0, e.clientY - p.y0) < 6 && now - p.t0 < 400;
    if (!still || e.shiftKey || e.ctrlKey || e.metaKey) { lastTap.t = 0; return; }
    if (now - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24) { zoomStep(e.clientX, e.clientY); lastTap.t = 0; }
    else lastTap = { t: now, x: e.clientX, y: e.clientY };
  };
  dom.addEventListener("pointerup", up); dom.addEventListener("pointercancel", up);

  function twoFingers() {
    const [a, b] = [...pts.values()];
    if (!two) { two = { ax: a.x, ay: a.y, bx: b.x, by: b.y, sa: a.y, sb: b.y }; return; }
    const dist = Math.hypot(b.x - a.x, b.y - a.y), was = Math.hypot(two.bx - two.ax, two.by - two.ay);
    let dA = Math.atan2(b.y - a.y, b.x - a.x) - Math.atan2(two.by - two.ay, two.bx - two.ax);
    dA = Math.atan2(Math.sin(dA), Math.cos(dA));
    sph.theta += dA;                                              // twist: the plan turns with the fingers (theta up: clockwise on screen)
    const ta = a.y - two.sa, tb = b.y - two.sb;
    const shared = ta > 0 && tb > 0 ? Math.min(ta, tb) : ta < 0 && tb < 0 ? Math.max(ta, tb) : 0;
    if (Math.abs(shared) > 6 && Math.abs(shared) >= Math.abs(ta - tb)) {
      sph.phi -= ((a.y + b.y) / 2 - (two.ay + two.by) / 2) * TOUCH_TILT;   // both fingers up: the far side tips away, towards the horizon
    } else if (was > 1 && dist > 1) sph.radius *= was / dist;   // pinch: spread = closer
    two.ax = a.x; two.ay = a.y; two.bx = b.x; two.by = b.y;
  }

  /* wheel and trackpad: vertical zooms (a pinch arrives with ctrlKey), horizontal pans */
  dom.addEventListener("wheel", (e) => {
    if (!on) return;
    e.preventDefault(); wake();
    const mul = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 300 : 1;
    if (e.deltaY) zoomBy(e.deltaY * mul);
    if (e.deltaX) panScreen(e.deltaX * mul, 0, WHEEL_PAN);
    place();
  }, { passive: false });

  /* double tap / double-click: one step closer, the view halfway to that spot */
  function zoomStep(cx, cy) {
    const g = groundAt(cx, cy);
    step = { t0: performance.now(), r0: sph.radius, r1: sph.radius * STEP, from: target.clone(), to: g ? target.clone().lerp(g, 0.5).setY(target.y) : target.clone() };
  }

  /* keys, while the 3D view is shown and nothing else wants them */
  const held = new Set();
  addEventListener("keydown", (e) => {
    if (!on || !active() || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = document.activeElement;
    if (el && (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable || el.closest("dialog[open]"))) return;
    if (document.querySelector("dialog[open]")) return;
    const a = keyAction(e.code, e.key, e.shiftKey); if (!a) return;
    e.preventDefault(); held.add(a); wake();
  });
  addEventListener("keyup", (e) => { for (const sh of [false, true]) { const a = keyAction(e.code, e.key, sh); if (a) held.delete(a); } });
  addEventListener("blur", () => held.clear());

  let last = performance.now();
  function update(now = performance.now()) {
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    if (held.size) {
      const on = (a) => (held.has(a) ? 1 : 0), px = KEY_PAN * dt;
      panScreen((on("right") - on("left")) * px, (on("up") - on("down")) * px, 0.0016);
      sph.theta -= (on("rotR") - on("rotL")) * KEY_ROT * dt;
      sph.phi += (on("tiltUp") - on("tiltDown")) * KEY_TILT * dt;
      sph.radius *= Math.pow(KEY_ZOOM, (on("out") - on("in")) * dt);
    }
    if (step) {
      const k = Math.min(1, (now - step.t0) / STEP_MS), e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      sph.radius = step.r0 + (step.r1 - step.r0) * e;
      target.lerpVectors(step.from, step.to, e);
      if (k >= 1) step = null;
    }
    if (spin && autoRotate) sph.theta += 0.037 * dt;              // a slow turn, about 3 min a round
    place();
  }

  return {
    target, update,
    /** Put the camera at `pos` looking at `at` (keeps the gestures in step with it). */
    look(pos, at = new THREE.Vector3()) { target.copy(at); sph.setFromVector3(pos.clone().sub(at)); place(); },
    /** Glide to look at `point` from `radius` away (a device picked in the side panel). */
    /* How close the camera may come (scene units): a home drawn at a smaller scale needs less. */
    setMin(d) { minDist = d; },
    /** Give the camera up (a visit) or take it back, where it was. */
    setOn(v) { on = v; held.clear(); pts.clear(); two = step = null; if (v) { wake(); place(); } },
    glide(point, radius = sph.radius) { wake(); step = { t0: performance.now(), r0: sph.radius, r1: Math.min(maxDist, Math.max(minDist, radius)), from: target.clone(), to: point.clone().setY(target.y) }; },
    /** The slow turn when left alone: on starts it at once (it was just asked for), off stops it. */
    setTurn(on) { clearTimeout(idle); autoRotate = spin = on; },
    /** How far the view may pan from the middle: about the plan's size. */
    setBounds(half) { bound = Math.max(5, half); },
  };
}
