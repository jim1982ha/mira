"use strict";
/* Shared floor-plan layout (plan units) for the 2D and 3D live views. */

/* How each room state (decided by the server, mira/roomstate.py) is shown: one table for
 * the panel, the timeline, the 2D plan and the 3D view. */
/* A plan without a saved size is 100 x 62 plan units (the server's default too: mira/layout.py). */
window.PLAN_SIZE = [100, 62];

window.ROOM_STATE = {
  nodata: { label: "No data", cls: "" },
  learning: { label: "Learning", cls: "" },
  movement: { label: "Movement", cls: "hot" },
  occupied: { label: "In use", cls: "ok" },
  empty: { label: "Empty", cls: "" },
};
const _inPoly = (p, pts) => {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
};
window.PresenceInPoly = _inPoly;
/* A wheel event that should zoom: a trackpad pinch (sent with ctrlKey) or a mouse wheel
 * (whole lines, or big vertical-only steps). A two-finger trackpad slide moves the view. */
window.WheelIsZoom = (e) => e.ctrlKey || e.metaKey || e.deltaMode === 1 ||
  (e.deltaX === 0 && Math.abs(e.deltaY) >= 40 && Number.isInteger(e.deltaY));
const _segDist = (p, a, b) => {
  const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
};
/* A point well inside a polygon (where a label fits best): the grid sample
 * farthest from every edge. */
const _labelPoint = (pts, bb) => {
  let best = { x: bb.x + bb.w / 2, y: bb.y + bb.h / 2 }, bestD = -1;
  for (let i = 1; i < 16; i++) for (let j = 1; j < 16; j++) {
    const p = { x: bb.x + bb.w * i / 16, y: bb.y + bb.h * j / 16 };
    if (!_inPoly(p, pts)) continue;
    let d = Infinity;
    for (let k = 0, m = pts.length - 1; k < pts.length; m = k++) d = Math.min(d, _segDist(p, pts[m], pts[k]));
    d -= Math.abs(p.y - (bb.y + bb.h * 0.35)) * 0.15;          // slight preference for the upper part
    if (d > bestD) { bestD = d; best = p; }
  }
  return best;
};
window.PresenceLabelPoint = _labelPoint;
/* A home on several floors (layout.floors): which floor each room and radio is on. */
window.PlanFloors = function (lay) {
  const list = Array.isArray(lay && lay.floors) && lay.floors.length >= 2 ? lay.floors : [];
  const rf = (lay && lay.room_floors) || {}, af = (lay && lay.ap_floors) || {}, df = (lay && lay.dev_floors) || {};
  const rooms = (lay && lay.rooms) || {};
  // the name a room is drawn under on a floor, or null. A room on several floors (a staircase) is
  // drawn once on each, as "Staircase (Floor 1)", "Staircase (Floor 2)" (the editor names them so)
  const on = (name, i) => {
    if (name in rooms) return (+rf[name] || 0) === i || !list.length ? name : null;
    return (list[i] && [list[i].name, `Floor ${i + 1}`].map((f) => `${name} (${f})`).find((n) => n in rooms && (+rf[n] || 0) === i)) || null;
  };
  // the floor a room is on: the lowest one it is drawn on; not drawn: the first floor
  const room = (name) => Math.max(0, list.findIndex((_, i) => on(name, i)));
  const drawn = (name) => name in rooms || list.some((_, i) => on(name, i));
  // a device's floor: where it was put by hand, else its room's
  const dev = (key, zone) => (!list.length ? 0 : key in df ? +df[key] || 0 : room(zone));
  return { list, room, on, drawn, ap: (k) => (list.length ? +af[k] || 0 : 0), dev };
};
window.PresenceLayout = function (data, W, H) {
  const s = data.state, lay = data.layout || {};
  // the floor shown: data.floor (the editor), else the one picked in the live view
  const FL = window.PlanFloors(lay);
  const cur = FL.list.length ? Math.min(FL.list.length - 1, Math.max(0, +(data.floor ?? window.MIRA_FLOOR ?? 0) || 0)) : 0;
  // the rooms on this floor; rooms not drawn yet show on the first floor
  const zones = Object.keys(s.zones).filter((z) => (FL.drawn(z) ? FL.on(z, cur) : cur === 0));
  const zoneOf = {};                                          // name on the plan -> the room MIRA watches there
  for (const z of zones) if (FL.on(z, cur)) zoneOf[FL.on(z, cur)] = z;
  const anchors = Object.entries(s.anchors).filter(([mac, a]) => FL.dev(mac, a.zone) === cur);
  const rooms = {}, extra = {};
  const image = (FL.list.length ? (FL.list[cur] || {}).image_url : lay.image_url) || null;
  let pw, ph;
  if (image || (lay.rooms && Object.keys(lay.rooms).length)) { // user floor plan
    [pw, ph] = lay.size || PLAN_SIZE;
    for (const [name, r] of Object.entries(lay.rooms || {})) {
      if (FL.room(name) !== cur) continue;                     // on another floor
      const rr = { x: r[0], y: r[1], w: r[2], h: r[3] };
      if (Array.isArray(r[4]) && r[4].length >= 3) {
        rr.pts = r[4].map(([u, v]) => ({ x: r[0] + u * r[2], y: r[1] + v * r[3] }));
        rr.label = _labelPoint(rr.pts, rr);
      }
      if (zoneOf[name]) rooms[zoneOf[name]] = rr; else extra[name] = rr;
    }
  }
  const missing = zones.filter((z) => !rooms[z]);
  if (missing.length && pw) {                                  // plan exists: unplaced zones go in a strip below it
    const n = missing.length, cw = pw / n, hh = Math.min(pw / 5, Math.max(cw * 0.6, pw / 8));
    missing.forEach((z, i) => { rooms[z] = { x: i * cw, y: ph + pw * 0.03, w: cw, h: hh, unplaced: true }; });
    ph = ph + pw * 0.03 + hh;
  } else if (missing.length) {                                 // auto grid
    const portrait = H > W * 1.1;
    const cols = portrait ? 2 : Math.min(3, Math.max(2, Math.ceil(Math.sqrt(missing.length))));
    const rows = Math.ceil(missing.length / cols);
    const tall = portrait ? Math.max(110, 100 * (H - 28) / Math.max(1, W - 28)) : 62;
    const cw = 100 / cols, chh = tall / rows;
    pw = 100; ph = tall;
    missing.forEach((z, i) => {
      const c = i % cols, r = Math.floor(i / cols);
      const spanLast = i === missing.length - 1 && missing.length % cols ? cols - c : 1;
      rooms[z] = { x: c * cw, y: r * chh, w: cw * spanLast, h: chh };
    });
  }
  pw = pw || PLAN_SIZE[0]; ph = ph || PLAN_SIZE[1];
  const imgSize = image ? (lay.size || PLAN_SIZE) : null;
  // UDR position
  let udr;
  if (lay.udr) udr = { x: lay.udr[0], y: lay.udr[1] };
  else {
    const z = zones.find((n) => /living/i.test(n)) || zones[0];
    const r = rooms[z] || { x: 0, y: 0, w: pw, h: ph }; udr = { x: r.x + r.w * 0.5, y: r.y + r.h * 0.55 };
  }
  // WiFi radios: the gateway's own WiFi (UDR...) and/or access points.
  // Each anchor's path goes to the radio it is connected to.
  const center = (r) => (r.pts ? { x: r.pts.reduce((a, p) => a + p.x, 0) / r.pts.length, y: r.pts.reduce((a, p) => a + p.y, 0) / r.pts.length }
    : { x: r.x + r.w / 2, y: r.y + r.h / 2 });
  const known = s.radios || {};
  const used = new Set(anchors.map(([, a]) => a.ap).filter((m) => m && known[m]));
  const radios = {}, link = {};
  // radios that devices use; all of them while no device is set up yet (or when there are few).
  // Several floors: only the radios on this floor (a device using one upstairs links to one here).
  const keys = Object.keys(known).filter((m) => (FL.list.length ? FL.ap(m) === cur : used.has(m) || !used.size || Object.keys(known).length <= 4));
  if (FL.list.length && !keys.length && Object.keys(known).length) {
    /* no radio on this floor: none drawn */
  } else if (keys.length <= 1) {                                       // single radio: one router in the middle
    const k = keys[0] || "udr", info = known[k] || {};
    radios[k] = { ...((lay.aps && lay.aps[k]) ? { x: lay.aps[k][0], y: lay.aps[k][1] } : udr), name: info.name || "Router", kind: info.kind || "gateway" };
  } else {
    let first = true;
    for (const k of keys) {
      const info = known[k], fixed = lay.aps && lay.aps[k];
      let p = fixed ? { x: fixed[0], y: fixed[1] } : null;
      if (!p) {                                                 // AP named after a room -> that room
        const room = Object.entries({ ...rooms, ...extra }).find(([n]) => (info.name || "").toLowerCase().includes(n.toLowerCase()));
        if (room) p = center(room[1]);
      }
      if (!p && info.kind === "gateway" && lay.udr) p = { ...udr };
      if (!p) {                                                 // middle of the rooms its anchors are in
        const zs = [...new Set(anchors.filter(([, a]) => a.ap === k).map(([, a]) => a.zone))].map((z) => rooms[z]).filter(Boolean);
        if (zs.length) { const cs = zs.map(center); p = { x: cs.reduce((a, c) => a + c.x, 0) / cs.length, y: cs.reduce((a, c) => a + c.y, 0) / cs.length }; }
      }
      if (!p && first) p = { ...udr };
      if (!p) { const i = keys.indexOf(k); p = { x: pw * (0.2 + 0.6 * ((i * 0.618) % 1)), y: ph * (0.3 + 0.4 * ((i * 0.382) % 1)) }; }
      first = false;
      radios[k] = { ...p, name: info.name || k, kind: info.kind || "ap" };
    }
  }
  const rkeys = Object.keys(radios);
  for (const [mac, a] of anchors) link[mac] = radios[a.ap] ? a.ap : rkeys[0];
  udr = radios[rkeys[0]] || udr;

  // anchor positions: greedy pick of spots that are far from their radio and whose
  // paths don't overlap the paths already placed
  const pos = {};
  const placedAng = [];
  const span = Math.max(pw, ph);
  const angle = (p, o) => Math.atan2(p.y - o.y, p.x - o.x);
  const angDiff = (x, y) => { const d = Math.abs(x - y) % (2 * Math.PI); return d > Math.PI ? 2 * Math.PI - d : d; };
  // a room drawn on another floor, for a device put on this floor by hand: the same spot, above or below
  const elsewhere = (z) => { const v = lay.rooms && lay.rooms[z]; return v ? { x: v[0], y: v[1], w: v[2], h: v[3] } : null; };
  for (const [mac, a] of anchors) {
    const r = rooms[a.zone] || elsewhere(a.zone), fixed = lay.anchors && lay.anchors[mac];
    if (!r && !fixed) continue;
    const o = radios[link[mac]] || udr;                        // no access point on this floor
    if (fixed) { pos[mac] = { x: fixed[0], y: fixed[1] }; placedAng.push(angle(pos[mac], o)); continue; }
    let best = null, bestScore = -1e9;
    const FX = r.pts ? [0.1, 0.22, 0.34, 0.46, 0.58, 0.7, 0.82, 0.92] : [0.18, 0.35, 0.5, 0.65, 0.82];
    const FY = r.pts ? [0.12, 0.26, 0.4, 0.54, 0.68, 0.82, 0.92] : [0.45, 0.62, 0.8];
    for (const fx of FX) for (const fy of FY) {
      const c = { x: r.x + r.w * fx, y: r.y + r.h * fy };
      if (r.pts && !_inPoly(c, r.pts)) continue;
      if (r.label && Math.abs(c.x - r.label.x) < span * 0.09 && Math.abs(c.y - r.label.y) < span * 0.045) continue;  // keep the room name readable
      const dist = Math.hypot(c.x - o.x, c.y - o.y) / span;
      const sep = placedAng.length ? Math.min(...placedAng.map((g) => angDiff(g, angle(c, o)))) : 1;
      const near = Math.min(1, ...Object.values(pos).map((q) => Math.hypot(q.x - c.x, q.y - c.y) / span));
      const sc = 1.5 * Math.min(dist, 0.4) + Math.min(sep, 0.5) - (dist < 0.16 ? 1 : 0) - (near < 0.09 ? 2 * (0.09 - near) / 0.09 : 0);
      if (sc > bestScore) { bestScore = sc; best = c; }
    }
    if (!best) best = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    pos[mac] = best; placedAng.push(angle(best, o));
  }

  // CSI / radar sensors: on their WiFi device when they are one, else placed in their room, away from the UDR paths
  const csi = {};
  for (const [name, n] of Object.entries(s.csi || {})) {
    if (n.on_device && pos[n.mac]) { csi[name] = { ...pos[n.mac], onDevice: true, mac: n.mac }; continue; }   // the sensor is that WiFi device
    if (FL.dev(name, n.zone) !== cur) continue;                // on another floor
    const r = rooms[n.zone] || elsewhere(n.zone), fixed = lay.csi && lay.csi[name];
    if (fixed) { csi[name] = { x: fixed[0], y: fixed[1] }; continue; }
    if (!r) continue;
    let best = null, bestScore = -1e9;
    for (const fx of [0.2, 0.5, 0.8]) for (const fy of [0.5, 0.75]) {
      const c = { x: r.x + r.w * fx, y: r.y + r.h * fy };
      if (r.pts && !_inPoly(c, r.pts)) continue;
      const near = Math.min(1e9, ...Object.values(pos).map((p) => Math.hypot(p.x - c.x, p.y - c.y)),
        Math.hypot(udr.x - c.x, udr.y - c.y) * 0.8);
      const sc = Math.min(near, r.w * 0.5);
      if (sc > bestScore) { bestScore = sc; best = c; }
    }
    csi[name] = best || { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  }
  const model = lay.model_url && lay.model_frame ? { url: lay.model_url, size: lay.model_size || 0, frame: lay.model_frame, planW: (lay.size || PLAN_SIZE)[0] } : null;
  const upm = window.PlanUnitsPerMeter(lay);
  const people = [], fans = {};
  for (const [name, n] of Object.entries(s.csi || {})) {
    const at = csi[name], r = window.RadarFacing(lay, name, n);
    if (!at || !r || !upm || !Array.isArray(n.targets)) continue;     // no direction or scale yet: no positions
    fans[name] = { x: at.x, y: at.y, facing: r.facing, reach: 6 * upm };
    n.targets.forEach((t, i) => {
      const p = window.RadarToPlan(at, r, upm, t);
      people.push({ key: `${name}#${i}`, zone: n.zone, sensor: name, x: p.x, y: p.y });
    });
  }
  // a staircase: drawn on two floors or more, or named so
  const stairs = (z) => FL.list.filter((_, i) => FL.on(z, i)).length > 1 || /\b(stair(s|case|way|well)?|escaliers?|treppe|escaleras?)\b/i.test(z);
  return { stairs, rooms, extra, udr, radios, link, anchors: pos, csi, pw, ph, image, imgSize, model, upm, people, fans,
    floor: { i: cur, list: FL.list } };
};

/* Plan units per metre: from `meters_wide` if set, else from the 3D model's size
 * (the same rule as the 3D view: a model wider than 200 units is in centimetres). */
/* A signal path's look, eased from frame to frame: `stir` 0..1, its signal changes (blue to pale
 * amber, still thin); `hot` 0..1, that counts as movement (orange, thick, bending). The server
 * decides what counts (`counts`): a change can be over the threshold and still not be enough. */
window.LinkEase = function (L, a, thr) {
  const sc = a.score || 0, on = a.counts ?? sc >= thr, to = (k, v) => { L[k] = (L[k] || 0) + (v - (L[k] || 0)) * 0.08; };
  to("sc", sc); to("hot", on ? 1 : 0); to("stir", Math.max(0, Math.min(1, 2 * sc / thr - 1)));
  return L;
};
window.DeviceLost = (a) => !!a && (a.verdict || {}).level === "bad";   // its Wi-Fi says nothing (the server decides)
/* Which of a room's devices the status figure walks towards: the most disturbed one.
 * A tie (within 0.2, so noise doesn't make it hop) goes to the longest line, which
 * leaves room to walk, then to the first by MAC: 2D and 3D pick the same one. A device
 * MIRA can't hear is never picked while another one is heard: it saw nobody.
 * `len(mac)`: the line's length in the view's own units (only the order matters). */
window.WalkLink = function (macs, anchors, len) {     // anchors: the live state's, with each score
  const s = (m) => (anchors[m] && anchors[m].score) || 0;
  const heard = macs.filter((m) => !window.DeviceLost(anchors[m]));
  const byLen = [...(heard.length ? heard : macs)].sort((a, b) => len(b) - len(a) || (a < b ? -1 : 1));
  return byLen.reduce((best, m) => (s(m) > s(best) + 0.2 ? m : best));
};
/* Where a room's status figure walks: {a, b, key}, the two ends in plan units, for 2D and 3D alike.
 * `L` is a PresenceLayout, `z` the room. Beside the sensor that saw them last (`seen_by`, the
 * server's word), when it is on this floor; else on the room's most disturbed signal line, the
 * middle half of its part inside the room; else beside the room's sensor, or in its middle.
 * Always inside the room as drawn, not the box around it: an L-shaped room's box covers others. */
window.FigureWalk = function (L, z, state) {
  const r = L.rooms[z], m = L.upm || L.pw * 0.06, here = (n) => L.csi[n] && (state.csi[n] || {}).zone === z;
  const macs = Object.keys(L.anchors).filter((k) => (state.anchors[k] || {}).zone === z && L.radios[L.link[k]]);
  const by = (state.zones[z] || {}).seen_by, from = (k) => L.radios[L.link[k]];
  const mac = here(by) || !macs.length ? null : window.WalkLink(macs, state.anchors, (k) => Math.hypot(L.anchors[k].x - from(k).x, L.anchors[k].y - from(k).y));
  const sensor = here(by) ? by : mac ? null : Object.keys(L.csi).find(here);
  const key = `${z}|${sensor || mac || ""}`, kept = L.walks || (L.walks = {});
  return kept[key] || (kept[key] = { key, ...(mac ? _walkLine(r, from(mac), L.anchors[mac], m) : _walkBeside(r, sensor ? L.csi[sensor] : null, m)) });
};
// how far inside a room's outline a point is (negative: outside)
const _depth = (r, p) => {
  const pts = r.pts || [{ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y }, { x: r.x + r.w, y: r.y + r.h }, { x: r.x, y: r.y + r.h }];
  let d = Infinity;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) d = Math.min(d, _segDist(p, pts[j], pts[i]));
  return _inPoly(p, pts) ? d : -d;
};
const _mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
/* On a signal line, clear of both ends: its longest stretch inside the room. */
function _walkLine(r, a, b, m) {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1, N = 80;
  let best = null, run = null;
  for (let i = 0; i <= N; i++) {
    const t = i / N, ok = t * len >= 0.7 * m && (1 - t) * len >= 0.5 * m && _depth(r, _mix(a, b, t)) >= 0.3 * m;
    if (!ok) { run = null; continue; }
    run = run ? [run[0], t] : [t, t];
    if (!best || run[1] - run[0] > best[1] - best[0]) best = run;
  }
  if (!best || (best[1] - best[0]) * len < 0.3 * m) return _walkBeside(r, b, m);   // the line hardly crosses the room: by its device
  const mid = (best[0] + best[1]) / 2, half = Math.min((best[1] - best[0]) / 2, Math.max((best[1] - best[0]) / 4, 0.5 * m / len));   // at least 1 m, where it fits
  return { a: _mix(a, b, mid - half), b: _mix(a, b, mid + half) };
}
/* Beside a device or a sensor (null: the middle of the room): a step away from it, clear of the
 * walls, walking 1.2 m across its view. */
function _walkBeside(r, at, m) {
  let spot = null;
  for (const far of at ? [1.2, 0.8, 1.8, 2.5, 4] : []) {
    let most = 0.35;
    for (let i = 0; i < 24; i++) {
      const g = (i * Math.PI) / 12, p = { x: at.x + Math.cos(g) * far * m, y: at.y + Math.sin(g) * far * m }, d = Math.min(1, _depth(r, p) / m);
      if (d > most + 0.01) { most = d; spot = p; }
    }
    if (spot) break;
  }
  if (!spot) { const c = r.label || { x: r.x + r.w / 2, y: r.y + r.h / 2 }; spot = { x: c.x, y: c.y }; }
  const o = at && (at.x !== spot.x || at.y !== spot.y) ? at : { x: spot.x, y: spot.y - 1 }, n = Math.hypot(spot.x - o.x, spot.y - o.y) || 1;
  const side = { x: -(spot.y - o.y) / n, y: (spot.x - o.x) / n };
  const reach = (s) => { let d = 0; while (d < 0.6 && _depth(r, { x: spot.x + side.x * s * (d + 0.1) * m, y: spot.y + side.y * s * (d + 0.1) * m }) >= 0.3 * m) d += 0.1; return { x: spot.x + side.x * s * d * m, y: spot.y + side.y * s * d * m }; };
  return { a: reach(-1), b: reach(1) };
}
window.PlanUnitsPerMeter = function (lay) {
  const pw = (lay.size || PLAN_SIZE)[0];
  if (lay.meters_wide) return pw / lay.meters_wide;
  const f = lay.model_frame;
  if (lay.model && f && f[2] > 0) return pw / (f[2] / (f[2] > 200 ? 100 : 1));
  return null;
};
/* A positioning radar's direction on the plan, or null if it has none yet. Keyed by its
 * Wi-Fi device's MAC when it is one (survives renames), else by its name. */
window.RadarFacing = function (lay, name, n) {
  const v = (lay.radars || {})[(n && n.mac) || name] || (lay.radars || {})[name];
  return v ? { facing: v[0], mirror: !!v[1] } : null;
};
/* A radar target [x, y] in metres (x to the radar's right, y straight ahead) to plan units.
 * `facing` is degrees clockwise from plan up. */
window.RadarToPlan = function (at, r, upm, t) {
  const a = (r.facing * Math.PI) / 180, x = (r.mirror ? -t[0] : t[0]) * upm, y = t[1] * upm;
  return { x: at.x + x * Math.cos(a) + y * Math.sin(a), y: at.y + x * Math.sin(a) - y * Math.cos(a) };
};

/* People a positioning radar tracks, in plan units, from the live state: one entry per
 * target of every online radar with a direction (see RadarFacing) and a plan scale.
 * `radar` is {name: {at, r}} as built by the views from PresenceLayout. */
window.RadarPeople = function (state, radar, upm) {
  const out = [];
  if (!upm) return out;
  for (const [name, R] of Object.entries(radar || {})) {
    const n = (state.csi || {})[name];
    if (!n || !n.online || !Array.isArray(n.targets)) continue;
    n.targets.forEach((t, i) => out.push({ key: `${name}#${i}`, zone: n.zone, ...window.RadarToPlan(R.at, R.r, upm, t) }));
  }
  return out;
};
/* Walking or still, per tracked person: walking when it moved more than 30 cm within the
 * last 3 s. Positions only arrive every couple of seconds, so this keeps a short history. */
window.PeopleTracker = function () {
  const tracks = {};
  return function update(people, tSec, upm) {
    const seen = new Set();
    for (const p of people) {
      seen.add(p.key);
      const tr = tracks[p.key] || (tracks[p.key] = { hist: [] });
      const last = tr.hist[tr.hist.length - 1];
      if (!last || last[1] !== p.x || last[2] !== p.y) tr.hist.push([tSec, p.x, p.y]);
      while (tr.hist.length && tr.hist[0][0] < tSec - 3) tr.hist.shift();
      p.moving = tr.hist.some(([, x, y]) => Math.hypot(x - p.x, y - p.y) > 0.3 * upm);
    }
    for (const k of Object.keys(tracks)) if (!seen.has(k)) delete tracks[k];
    return people;
  };
};
