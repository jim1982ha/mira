"use strict";
/* Live floor-plan view.
 * - The UDR sends WiFi waves out over the floor plan.
 * - Each anchor is linked to the UDR by a signal path. Calm = thin blue wave;
 *   disturbed = the wave grows, bends and turns orange (amplitude follows the score).
 * - A figure shows each room's status: walking = movement, standing = still presence.
 *   RSSI can't locate a person inside a room or read a pose: the figure is
 *   placed on the most disturbed path and its pose is a status icon.
 * - Where a positioning radar (targets + a direction on the plan) sees people, they are
 *   drawn where it sees them instead, walking only when they really move.
 */
(() => {
  const cv = document.getElementById("live");
  if (!cv) return;
  const ctx = cv.getContext("2d");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let data = null, plan = null, W = 0, H = 0, dpr = 1, lastKey = "", lastFrame = 0;
  const view = { z: 1, x: 0, y: 0, quiet: 0 };                  // 2D zoom: scale, then offset in CSS pixels
  const toPlan = (x, y) => ({ x: (x - view.x) / view.z, y: (y - view.y) / view.z });
  let img = null, imgUrl = null;                                // floor-plan picture
  function loadImage(url) {
    if (url === imgUrl) return;
    imgUrl = url; img = null;
    if (!url) return;
    const im = new Image();
    im.onload = () => { if (imgUrl === url) img = im; };
    im.src = url;
  }
  const anim = {}; // per zone: {walk, stand, score, drift}
  const people = {}; // per tracked radar target: {x, y, gait, phase, face, seen}
  const track = window.PeopleTracker();
  const linkScore = {};
  let selected = null;                                          // room opened in the side panel
  let names = !!window.MIRA_NAMES, rooms = !!window.MIRA_ROOMS;  // Display menu: device names, room chips
  let waves = "on";                                             // on | dim (replay: figures stay readable) | off

  const mix = (a, b, t) => {
    const p = (h) => { const n = parseInt(h.replace("#", ""), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
    const A = p(a), B = p(b);
    return `rgb(${A.map((v, i) => Math.round(v + (B[i] - v) * t)).join(",")})`;
  };

  /* ---------- layout ---------- */
  function buildPlan() {
    const L = window.PresenceLayout(data, W, H);
    const { rooms, udr, pw, ph } = L, pos = L.anchors;
    // fit plan into canvas
    const pad = 14;
    const sc = Math.min((W - pad * 2) / pw, (H - pad * 2) / ph);
    const ox = (W - pw * sc) / 2, oy = (H - ph * sc) / 2;
    const T = (p) => ({ x: ox + p.x * sc, y: oy + p.y * sc });
    const R = (r) => {
      const o = { x: ox + r.x * sc, y: oy + r.y * sc, w: r.w * sc, h: r.h * sc, unplaced: r.unplaced };
      if (r.pts) {
        o.pts = r.pts.map(T);
        const lp = T(r.label); o.lx = lp.x; o.ly = lp.y;          // label centre, well inside the room
      }
      return o;
    };
    plan = { rooms: {}, extra: {}, anchors: {}, udr: T(udr), sc, box: { x: ox, y: oy, w: pw * sc, h: ph * sc } };
    plan.radios = {}; for (const [k, r] of Object.entries(L.radios)) plan.radios[k] = { ...T(r), name: r.name, kind: r.kind };
    plan.link = L.link;
    for (const [z, r] of Object.entries(rooms)) plan.rooms[z] = R(r);
    for (const [z, r] of Object.entries(L.extra || {})) plan.extra[z] = R(r);
    plan.imgBox = L.image ? R({ x: 0, y: 0, w: L.imgSize[0], h: L.imgSize[1] }) : null;
    loadImage(L.image);
    for (const [m, p] of Object.entries(pos)) plan.anchors[m] = T(p);
    plan.csi = {}; for (const [m, p] of Object.entries(L.csi)) plan.csi[m] = { ...T(p), onDevice: !!p.onDevice };
    // positioning radars (direction set on the plan): people are drawn where they see them
    plan.T = T; plan.upm = L.upm; plan.radar = {};
    for (const name of Object.keys(L.fans || {})) plan.radar[name] = { at: L.csi[name], r: window.RadarFacing(data.layout || {}, name, data.state.csi[name]) };
  }

  function resize() {
    const r = cv.getBoundingClientRect();
    dpr = Math.min(devicePixelRatio || 1, 2); W = r.width; H = r.height;
    if (W < 50 || H < 50) return;
    cv.width = W * dpr; cv.height = H * dpr;
    if (data) buildPlan();
  }

  /* ---------- drawing helpers ---------- */
  function rrect(x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }
  function label(text, x, y, color, halo, font, align = "center") {
    ctx.font = font; ctx.textAlign = align;
    const w = ctx.measureText(text).width;
    if (align === "center") x = Math.min(W - 6 - w / 2, Math.max(6 + w / 2, x));
    ctx.lineWidth = 4; ctx.strokeStyle = halo; ctx.lineJoin = "round"; ctx.strokeText(text, x, y);
    ctx.fillStyle = color; ctx.fillText(text, x, y);
  }
  function chip(text, x, y, color, bg, font) {                 // label on a small rounded background
    ctx.font = font; ctx.textAlign = "center";
    const w = ctx.measureText(text).width;
    x = Math.min(W - 6 - w / 2, Math.max(6 + w / 2, x));
    ctx.fillStyle = bg; rrect(x - w / 2 - 5, y - 11, w + 10, 15, 5); ctx.fill();
    ctx.fillStyle = color; ctx.fillText(text, x, y);
  }
  const inside = (p, r, m = 6) => p.x > r.x + m && p.x < r.x + r.w - m && p.y > r.y + m && p.y < r.y + r.h - m &&
    (!r.pts || window.PresenceInPoly(p, r.pts));
  function shape(r, x, y, w, h, rad) {                          // room outline: polygon or rounded box
    if (r.pts) { ctx.beginPath(); r.pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); ctx.closePath(); }
    else rrect(x, y, w, h, rad);
  }

  // a short path (a device next to its access point) bows out sideways, clear of both markers
  const MIN_PATH = 70;
  function pathFrame(a, b) {
    const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy);
    const nx = L > 0.5 ? -dy / L : 0.7071, ny = L > 0.5 ? dx / L : 0.7071;
    return { dx, dy, L, nx, ny, bow: L < MIN_PATH ? (MIN_PATH - L) * 0.6 + 10 : 0 };
  }
  function pointAt(a, f, t, amp, phase, wl) {
    const env = Math.sin(Math.PI * t), o = amp * env * Math.sin((t * Math.max(f.L, 20)) / wl * 2 * Math.PI - phase) + f.bow * env;
    return { x: a.x + f.dx * t + f.nx * o, y: a.y + f.dy * t + f.ny * o };
  }
  function wavePath(a, b, amp, phase, wl) {
    const f = pathFrame(a, b), steps = Math.max(24, Math.floor(f.L / 4));
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) { const q = pointAt(a, f, i / steps, amp, phase, wl); i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); }
  }
  const pointOn = (a, b, t, amp, phase, wl) => pointAt(a, pathFrame(a, b), t, amp, phase, wl);

  function router(p, time, fg, accent, kind = "gateway", name = "Router", n = 1) {
    // radiating rings
    if (!reduce) {
      for (let k = 0; k < 4; k++) {
        const ph = ((time / 5200) + k / 4) % 1, rad = 10 + ph * Math.max(plan.box.w, plan.box.h) * (n > 1 ? 0.35 : 0.75);
        ctx.strokeStyle = hexA(accent, (n > 1 ? 0.18 : 0.28) * (1 - ph) * MIRA.waveAlpha(waves)); ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(p.x, p.y, rad, 0, Math.PI * 2); ctx.stroke();
      }
    }
    if (kind !== "gateway") {                                   // access point: white disc with a blue LED ring
      const s = Math.max(8, Math.min(14, plan.sc * 2.1));
      const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, s * 2.4);
      g.addColorStop(0, hexA(accent, 0.3)); g.addColorStop(1, hexA(accent, 0));
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(p.x, p.y, s * 2.4, 0, Math.PI * 2); ctx.fill();
      const body = ctx.createRadialGradient(p.x - s * 0.3, p.y - s * 0.3, 0, p.x, p.y, s);
      body.addColorStop(0, "#FFFFFF"); body.addColorStop(1, "#D3D8DF");
      ctx.fillStyle = body; ctx.beginPath(); ctx.arc(p.x, p.y, s, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,.2)"; ctx.lineWidth = 1; ctx.stroke();
      const pulse = reduce ? 1 : 0.7 + 0.3 * Math.sin(time / 500);
      ctx.strokeStyle = hexA(accent, pulse); ctx.lineWidth = Math.max(1.5, s * 0.16);
      ctx.beginPath(); ctx.arc(p.x, p.y, s * 0.55, 0, Math.PI * 2); ctx.stroke();
      if (rooms) chip(name, p.x, p.y + s + Math.max(14, s * 1.2), fg, hexA(css("--bg"), 0.8), `700 ${Math.max(10.5, Math.min(12.5, s * 0.9))}px system-ui,sans-serif`);
      return;
    }
    // UniFi Dream Router: a white rounded tower with a blue status light
    const s = Math.max(9, Math.min(16, plan.sc * 2.4));
    const w = s * 1.25, h = s * 2.1, x = p.x - w / 2, y = p.y - h / 2;
    const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, s * 2.6);
    g.addColorStop(0, hexA(accent, 0.35)); g.addColorStop(1, hexA(accent, 0));
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(p.x, p.y, s * 2.6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "rgba(0,0,0,.25)"; ctx.beginPath(); ctx.ellipse(p.x, y + h + 1, w * 0.55, s * 0.22, 0, 0, Math.PI * 2); ctx.fill();
    const body = ctx.createLinearGradient(x, 0, x + w, 0);
    body.addColorStop(0, "#D9DDE3"); body.addColorStop(0.45, "#FFFFFF"); body.addColorStop(1, "#C9CED6");
    ctx.fillStyle = body; rrect(x, y, w, h, w * 0.42); ctx.fill();
    ctx.strokeStyle = "rgba(0,0,0,.18)"; ctx.lineWidth = 1; rrect(x, y, w, h, w * 0.42); ctx.stroke();
    ctx.fillStyle = "rgba(0,0,0,.08)"; rrect(x + w * 0.18, y + h * 0.1, w * 0.64, h * 0.12, h * 0.06); ctx.fill();  // top vent
    const pulse = reduce ? 1 : 0.75 + 0.25 * Math.sin(time / 500);
    ctx.fillStyle = hexA(accent, pulse); rrect(p.x - w * 0.22, y + h * 0.72, w * 0.44, Math.max(2, h * 0.06), 2); ctx.fill();  // status light
    if (rooms) chip(name, p.x, y + h + Math.max(15, s * 1.3), fg, hexA(css("--bg"), 0.8), `700 ${Math.max(10.5, Math.min(13, s * 0.85))}px system-ui,sans-serif`);
  }

  /* A walking figure. `gait` (0..1) is how much it is stepping right now and
   * `phase` is its stride phase, driven by the distance it actually travels, so
   * the feet stay planted on the floor instead of sliding. It faces `dir`
   * (+1 = right, -1 = left): knees and elbows always bend the right way. */
  function figure(p, size, gait, presence, phase, time, dir, color, glow) {
    if (presence < 0.02) return;
    const S = size, idle = 1 - gait, front = idle;              // standing still: turns to face the viewer
    const swing = gait * Math.sin(phase) * 0.5;                 // thigh swing (rad)
    const bob = gait * (1 - Math.cos(2 * phase)) * S * 0.018;   // body rises twice per stride
    const sway = idle * Math.sin(time / 1400) * 0.025;          // gentle sway when standing
    ctx.save(); ctx.translate(p.x, p.y); ctx.globalAlpha = presence;
    // glow + shadow (not mirrored)
    const g = ctx.createRadialGradient(0, -S * 0.45, 0, 0, -S * 0.45, S * 1.05);
    g.addColorStop(0, hexA(glow, 0.42)); g.addColorStop(1, hexA(glow, 0));
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, -S * 0.45, S * 1.05, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "rgba(0,0,0,.18)"; ctx.beginPath(); ctx.ellipse(0, 0, S * 0.26, S * 0.05, 0, 0, Math.PI * 2); ctx.fill();
    ctx.scale(dir, 1); ctx.translate(0, -bob); ctx.rotate(sway);
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.lineWidth = S * 0.1;
    const lean = gait * 0.06;                                    // slight forward lean when walking
    const hip = { x: 0, y: -S * 0.44 };
    const neck = { x: hip.x + Math.sin(lean) * S * 0.34, y: hip.y - Math.cos(lean) * S * 0.34 };
    // angles measured from straight down; positive = towards the facing direction
    const seg = (o, ang, len) => ({ x: o.x + Math.sin(ang) * len, y: o.y + Math.cos(ang) * len });
    const limb = (o, a1, a2, l1, l2) => {
      const k = seg(o, a1, l1), f = seg(k, a2, l2);
      ctx.beginPath(); ctx.moveTo(o.x, o.y); ctx.lineTo(k.x, k.y); ctx.lineTo(f.x, f.y); ctx.stroke();
    };
    // knee bends only during the swing phase of each leg, lower leg trailing back
    const knee = (ph) => -gait * Math.max(0, Math.sin(ph + Math.PI / 2)) * 0.85;
    const legs = [[swing + front * 0.14, knee(phase)], [-swing - front * 0.14, knee(phase + Math.PI)]];
    const far = presence * (0.75 + 0.25 * front);                // facing the viewer: both sides equally near
    // far leg first (dimmer), then near leg
    ctx.globalAlpha = far; limb(hip, legs[1][0], legs[1][0] + legs[1][1], S * 0.22, S * 0.22);
    ctx.globalAlpha = presence;
    // arms swing opposite to the legs, elbows bend forward
    const sh = seg(neck, Math.PI + lean, -S * 0.04);
    const armSw = -swing * 0.8, elbow = 0.25 * (1 - front) + gait * 0.2, out = front * 0.24;   // facing: arms hang at the sides
    ctx.globalAlpha = far; limb(sh, -armSw - out, -armSw - out + elbow - front * 0.06, S * 0.16, S * 0.15);
    ctx.globalAlpha = presence;
    ctx.beginPath(); ctx.moveTo(hip.x, hip.y); ctx.lineTo(neck.x, neck.y); ctx.stroke();   // body
    limb(hip, legs[0][0], legs[0][0] + legs[0][1], S * 0.22, S * 0.22);
    limb(sh, armSw + out, armSw + out + elbow + front * 0.06, S * 0.16, S * 0.15);
    const head = seg(neck, Math.PI + lean, S * 0.13);
    ctx.beginPath(); ctx.arc(head.x, head.y, S * 0.095, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  /* Walking along a path segment: constant pace, a short pause and a turn at
   * each end, stride phase advanced by the distance covered. */
  /* Figure height in px: drawn about 1.2 m tall at the plan's scale, so it fits its room. */
  function figSize() { return Math.max(26, Math.min(56, 1.2 * (plan.upm || 6) * plan.sc)); }
  function locomote(A, lo, hi, L, size, dt) {
    if (A.t == null || A.t < lo || A.t > hi) A.t = (lo + hi) / 2;
    const moving = A.walk > 0.5 && hi > lo + 1e-3;
    let gaitTarget = 0;
    if (moving) {
      if (A.pause > 0) A.pause -= dt;
      else {
        const speed = size * 0.85;                               // px per second
        const dist = speed * dt;
        A.t += A.dir * dist / L;
        A.phase += (dist / (size * 0.8)) * Math.PI * 2;          // one stride cycle per 0.8 body heights
        gaitTarget = 1;
        if (A.t >= hi) { A.t = hi; A.dir = -1; A.pause = 0.7; }
        else if (A.t <= lo) { A.t = lo; A.dir = 1; A.pause = 0.7; }
      }
    }
    A.gait += (gaitTarget - A.gait) * Math.min(1, dt * 8);
    if (A.gait < 0.05) A.phase += (Math.round(A.phase / Math.PI) * Math.PI - A.phase) * Math.min(1, dt * 6); // settle feet together
  }

  /* ---------- frame ---------- */
  const clock = MIRA.sceneClock();
  function frame(now) {
    requestAnimationFrame(frame);
    const time = clock(now);                                    // stops while a replay is paused
    reset.hidden = view.z === 1 || cv.offsetParent === null;    // the Fit button: zoomed 2D only
    if (!data || !plan || document.hidden || cv.offsetParent === null || W < 50 || H < 50) return;
    const s = data.state, thr = s.threshold || 3;
    const dt = Math.min(0.05, Math.max(0, (time - (lastFrame || time)) / 1000)); lastFrame = time;
    const C = { fg: css("--fg"), mut: css("--mut"), line: css("--line"), card: css("--card"),
      spark: css("--spark"), sense: css("--sense"), hot: css("--score"), ok: css("--ok"), accent: css("--accent"), bg: css("--bg") };
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.setTransform(dpr * view.z, 0, 0, dpr * view.z, dpr * view.x, dpr * view.y);   // zoom and pan

    // ease per-zone animation state
    for (const [z, zs] of Object.entries(s.zones)) {
      const A = anim[z] || (anim[z] = { walk: 0, stand: 0, score: 0, t: null, dir: 1, pause: 0, phase: 0, gait: 0, key: "" });
      const tw = zs.state === "movement" ? 1 : 0, ts = zs.state === "occupied" ? 0.85 : 0;
      A.walk += (tw - A.walk) * 0.06; A.stand += (ts - A.stand) * 0.04; A.score += (zs.score - A.score) * 0.08;
    }
    for (const [m, a] of Object.entries(s.anchors)) linkScore[m] = (linkScore[m] || 0) + ((a.score || 0) - (linkScore[m] || 0)) * 0.08;

    // floor-plan picture
    const pic = plan.imgBox && img;
    if (pic) {
      const b = plan.imgBox;
      ctx.save(); rrect(b.x, b.y, b.w, b.h, 10); ctx.clip();
      ctx.globalAlpha = 0.92; ctx.drawImage(img, b.x, b.y, b.w, b.h); ctx.restore();
    }
    const roomBoxes = [];                                       // room label chips, kept clear of device labels
    const roomLabels = [];                                      // drawn last, above the signal paths
    // rooms without live status (kitchen, bathroom...)
    for (const [z, r] of Object.entries(plan.extra || {})) {
      if (!pic) {
        ctx.fillStyle = C.card; shape(r, r.x + 2, r.y + 2, r.w - 4, r.h - 4, 10); ctx.fill();
        ctx.lineWidth = 1; ctx.strokeStyle = C.line; ctx.setLineDash([4, 4]); shape(r, r.x + 2, r.y + 2, r.w - 4, r.h - 4, 10); ctx.stroke(); ctx.setLineDash([]);
      }
      const ef = `500 ${Math.max(10, Math.min(12, r.w / 9))}px system-ui,sans-serif`;
      ctx.font = ef; const ew = ctx.measureText(z).width;
      const ex = r.pts ? r.lx - ew / 2 : r.x + 8, ey = r.pts ? r.ly + 4 : r.y + 16;
      if (rooms) roomLabels.push(() => {
        ctx.font = ef; ctx.fillStyle = hexA(C.bg, pic ? 0.72 : 0); rrect(ex - 5, ey - 12, ew + 10, 17, 6); ctx.fill();
        ctx.textAlign = "left"; ctx.fillStyle = C.mut; ctx.fillText(z, ex, ey);
      });
      roomBoxes.push({ x: ex - 5, y: ey - 12, w: ew + 10, h: 17 });
    }
    // rooms
    const pad = Math.max(4, plan.sc * 0.8);
    for (const [z, r] of Object.entries(plan.rooms)) {
      const A = anim[z] || { walk: 0, stand: 0 };
      const onPic = pic && !r.unplaced;
      const p2 = onPic ? 2 : pad;
      const x = r.x + p2 / 2, y = r.y + p2 / 2, w = r.w - p2, h = r.h - p2, rad = onPic ? 6 : 12;
      if (!onPic) { ctx.fillStyle = C.card; shape(r, x, y, w, h, rad); ctx.fill(); }
      else { ctx.fillStyle = hexA(C.accent, 0.06); shape(r, x, y, w, h, rad); ctx.fill(); }
      if (A.walk > 0.02) { ctx.fillStyle = hexA(C.hot, ((onPic ? 0.22 : 0.10) + 0.05 * Math.sin(time / 300)) * A.walk); shape(r, x, y, w, h, rad); ctx.fill(); }
      if (A.stand > 0.02) { ctx.fillStyle = hexA(C.ok, (onPic ? 0.2 : 0.10) * A.stand); shape(r, x, y, w, h, rad); ctx.fill(); }
      ctx.lineWidth = onPic ? 2 : 1.5;
      ctx.strokeStyle = A.walk > 0.3 ? hexA(C.hot, 0.9) : A.stand > 0.3 ? hexA(C.ok, 0.9) : onPic ? hexA(C.accent, 0.55) : C.line;
      shape(r, x, y, w, h, rad); ctx.stroke();
      if (z === selected) {                                     // the room open in the panel
        ctx.lineWidth = 3; ctx.strokeStyle = C.accent; ctx.setLineDash([7, 5]);
        shape(r, x - 2, y - 2, w + 4, h + 4, rad + 2); ctx.stroke(); ctx.setLineDash([]);
      }
      const zs = s.zones[z] || {};
      const rs = ROOM_STATE[zs.state] || ROOM_STATE.learning, st = rs.label;
      const stc = rs.cls === "hot" ? C.hot : rs.cls === "ok" ? C.ok : C.mut;
      const f1 = `600 ${Math.max(12, Math.min(16, w / 11))}px system-ui,sans-serif`, f2 = `500 ${Math.max(10.5, Math.min(13, w / 14))}px system-ui,sans-serif`;
      const nm = z + (r.unplaced ? " (not on plan)" : "");
      ctx.font = f1; const tw = nm ? ctx.measureText(nm).width : 0; ctx.font = f2; const sw = ctx.measureText(st).width;
      const cw = Math.max(tw, sw) + 14, ch = nm ? 40 : 22;
      const lx = r.pts ? r.lx - cw / 2 - 6 : x, ly = r.pts ? r.ly - (nm ? 26 : 17) : y;   // polygon rooms: chip centred inside
      if (!rooms) continue;                                     // rooms off: no chip, the room's colour says its state
      roomBoxes.push({ x: lx + 6, y: ly + 6, w: cw, h: ch });
      roomLabels.push(() => {
        if (onPic || r.pts) { ctx.fillStyle = hexA(C.bg, 0.82); rrect(lx + 6, ly + 6, cw, ch, 8); ctx.fill(); }
        ctx.textAlign = "left";
        if (nm) { ctx.fillStyle = C.fg; ctx.font = f1; ctx.fillText(nm, lx + 12, ly + 22); }
        ctx.font = f2; ctx.fillStyle = stc; ctx.fillText(st, lx + 12, ly + (nm ? 40 : 22));
      });
    }

    // device labels: avoid stacking names on top of each other
    const taken = Object.values(plan.radios).map((r) => ({ x: r.x - 26, y: r.y - 16, w: 52, h: 52 })).concat(roomBoxes);
    function freeY(text, font, x, below, above) {
      ctx.font = font; const w = ctx.measureText(text).width + 6, hh = 14;
      const tries = [below, above, below + hh, above - hh, below + hh * 2];
      for (const y of tries) {
        const r = { x: x - w / 2, y: y - hh + 3, w, h: hh };
        if (!taken.some((t) => r.x < t.x + t.w && r.x + r.w > t.x && r.y < t.y + t.h && r.y + r.h > t.y)) { taken.push(r); return y; }
      }
      return below;
    }
    // signal paths
    const wl = Math.max(26, plan.sc * 7);
    for (const [mac, p] of Object.entries(plan.anchors)) {
      const src = plan.radios[plan.link[mac]] || (Object.keys(plan.radios).length ? plan.udr : null);
      if (!src) continue;                                        // no radio on this floor: no path
      const sc = linkScore[mac] || 0, k = Math.min(1, sc / thr);
      const amp = reduce ? 0 : 1.5 + Math.min(sc, 8) * Math.max(1.6, plan.sc * 0.55);
      const phase = reduce ? 0 : time / (420 - 220 * k);
      const col = mix(C.spark, C.hot, k);
      if (waves !== "off") {
        // replay: thin, faint and flat, so the figures in the rooms stay easy to follow
        const dim = waves === "dim", a2 = dim ? 0 : amp;
        ctx.globalAlpha = dim ? 0.35 : 1;
        ctx.strokeStyle = hexA(C.spark, 0.18); ctx.lineWidth = dim ? 3 : 6; wavePath(src, p, a2, phase, wl); ctx.stroke();
        ctx.strokeStyle = col; ctx.lineWidth = dim ? 1.2 : 1.6 + k * 1.4; wavePath(src, p, a2, phase, wl); ctx.stroke();
        if (!reduce && !dim) for (let i = 0; i < 3; i++) {      // packets flowing UDR -> device
          const t = ((time / 1800) + i / 3) % 1, q = pointOn(src, p, t, amp, phase, wl);
          ctx.fillStyle = col; ctx.beginPath(); ctx.arc(q.x, q.y, 2.4 + k, 0, Math.PI * 2); ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
      // device
      const ds = Math.max(6, plan.sc * 1.6);
      ctx.fillStyle = C.bg; ctx.strokeStyle = col; ctx.lineWidth = 2;
      rrect(p.x - ds, p.y - ds * 0.75, ds * 2, ds * 1.5, ds * 0.4); ctx.fill(); ctx.stroke();
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(p.x, p.y, ds * 0.3, 0, Math.PI * 2); ctx.fill();
      const nm = s.anchors[mac].name, maxc = W < 500 ? 18 : 24, txt = nm.length > maxc ? nm.slice(0, maxc - 1) + "…" : nm;
      const fnt = `500 ${Math.max(10, Math.min(12, plan.sc * 2.2))}px system-ui,sans-serif`;
      if (!names || (W < 500 && k < 0.5)) continue;              // names off: none; a phone: only the disturbed devices
      const ly2 = freeY(txt, fnt, p.x, p.y + ds + 13, p.y - ds - 6);
      if (plan.imgBox && img) chip(txt, p.x, ly2, C.fg, hexA(C.bg, 0.78), fnt); else label(txt, p.x, ly2, C.mut, C.card, fnt);
    }

    // CSI sensor nodes: sense their own room, drawn as hexagons with sensing ripples
    for (const [name, p] of Object.entries(plan.csi || {})) {
      const n = (s.csi || {})[name] || {}, k = Math.min(1, n.norm || 0), col = n.online ? mix(C.sense, C.hot, k) : C.mut;
      const hs = Math.max(8, plan.sc * 2.1);
      if (n.online && !reduce) for (let i = 0; i < 3; i++) {
        const ph = ((time / (3200 - 1800 * k)) + i / 3) % 1;    // half the old pace
        ctx.strokeStyle = hexA(k > 0.5 ? C.hot : C.sense, (0.25 + 0.35 * k) * (1 - ph) * MIRA.waveAlpha(waves)); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(p.x, p.y, hs + ph * hs * 4, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.beginPath();
      for (let i = 0; i < 6; i++) { const a = Math.PI / 6 + i * Math.PI / 3; ctx.lineTo(p.x + hs * Math.cos(a), p.y + hs * Math.sin(a)); }
      ctx.closePath(); ctx.fillStyle = C.bg; ctx.fill(); ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.stroke();
      // what kind of sensor: motion (PIR, camera), presence (e.g. mmWave), Wi-Fi sensing board
      const tag = { motion: "MOT", presence: "PRES", wifi: "WiFi" }[n.type] || (n.kind === "csi" ? "WiFi" : "PRES");
      label(tag, p.x, p.y + 3.5, col, C.bg, `700 ${Math.max(7, hs * (tag.length > 3 ? 0.46 : 0.55))}px system-ui,sans-serif`);
      if ((!p.onDevice && names) || n.online === false) label(name + (n.online === false ? " (offline)" : ""), p.x, p.y + hs + 14, C.mut, C.card, `500 ${Math.max(10, Math.min(12, plan.sc * 2.2))}px system-ui,sans-serif`);
    }

    const nR = Object.keys(plan.radios).length;
    for (const r of Object.values(plan.radios)) router(r, time, C.fg, C.accent, r.kind, r.name, nR);

    const fp = focusPoint();                                    // the device picked in the side panel
    if (fp) {
      if (!focus.done) { focus.done = true; const z = Math.max(view.z, 2.5); setView(z, W / 2 - fp.x * z, H / 2 - fp.y * z); }
      const age = (performance.now() - focus.at) / 1000;
      if (age > 2.4) focus = null;
      else for (let i = 0; i < 2; i++) {
        const ph = (age * 0.9 + i / 2) % 1;
        ctx.strokeStyle = hexA(C.accent, 0.9 * (1 - ph)); ctx.lineWidth = 3 / view.z;
        ctx.beginPath(); ctx.arc(fp.x, fp.y, (10 + ph * 34) / view.z, 0, Math.PI * 2); ctx.stroke();
      }
    } else if (focus && performance.now() - focus.at > 3000) focus = null;   // not on this plan
    for (const f of roomLabels) f();

    // figures where a positioning radar sees people; their rooms skip the status figure
    const placed = track(window.RadarPeople(s, plan.radar, plan.upm), time / 1000, plan.upm || 1);
    const placedZones = new Set(placed.map((p) => p.zone));
    const live = new Set();
    for (const p of placed) {
      live.add(p.key);
      const at = plan.T(p), P = people[p.key] || (people[p.key] = { x: at.x, y: at.y, gait: 0, phase: 0, face: 1 });
      const size = figSize();
      const k = reduce ? 1 : Math.min(1, dt * 3), dx = (at.x - P.x) * k, dy = (at.y - P.y) * k;
      P.x += dx; P.y += dy;
      if (Math.abs(dx) > 0.05) P.face = dx > 0 ? 1 : -1;
      P.phase += (Math.hypot(dx, dy) / (size * 0.8)) * Math.PI * 2;
      P.gait += ((p.moving && !reduce ? 1 : 0) - P.gait) * Math.min(1, dt * 6);
      if (P.gait < 0.05) P.phase += (Math.round(P.phase / Math.PI) * Math.PI - P.phase) * Math.min(1, dt * 6);
      if (p.moving && !reduce) for (let j = 0; j < 3; j++) {
        const ph = ((time / 1100) + j / 3) % 1;
        ctx.strokeStyle = hexA(C.hot, 0.45 * (1 - ph)); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.ellipse(P.x, P.y, size * (0.2 + ph * 0.7), size * (0.05 + ph * 0.2), 0, 0, Math.PI * 2); ctx.stroke();
      }
      figure(P, size, P.gait, 1, P.phase, time, P.face, p.moving ? C.hot : C.ok, p.moving ? C.hot : C.ok);
    }
    for (const k of Object.keys(people)) if (!live.has(k)) delete people[k];

    // figures: on the most disturbed path of each room, inside the room
    for (const [z, A] of Object.entries(anim)) {
      const r = plan.rooms[z]; if (!r || (A.walk < 0.02 && A.stand < 0.02) || placedZones.has(z)) continue;
      const macs = Object.keys(plan.anchors).filter((m) => s.anchors[m] && s.anchors[m].zone === z);
      const csiHere = Object.keys(plan.csi || {}).filter((n) => (s.csi[n] || {}).zone === z);
      const size = Math.min(figSize(), r.h * 0.45, r.w * 0.35);
      let a, b;                                                  // segment the person walks along
      if (macs.length) {
        const mac = window.WalkLink(macs, s.anchors, (m) => { const q = plan.radios[plan.link[m]] || plan.udr, d = plan.anchors[m]; return Math.hypot(d.x - q.x, d.y - q.y); });
        a = plan.radios[plan.link[mac]] || plan.udr; b = plan.anchors[mac];
      } else if (csiHere.length) {
        const c = plan.csi[csiHere[0]];
        a = { x: Math.max(r.x + 20, c.x - r.w * 0.35), y: c.y + size * 0.45 };
        b = { x: Math.min(r.x + r.w - 20, c.x + r.w * 0.35), y: c.y + size * 0.45 };
      } else continue;
      const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      // the stretch inside the room, kept clear of the UDR and the device
      let lo = 0, hi = 1;
      if (macs.length) {
        lo = Math.min(0.9, (size * 0.5 + Math.max(9, plan.sc * 2.6) * 1.6) / L);
        while (lo < 1 && !inside({ x: a.x + (b.x - a.x) * lo, y: a.y + (b.y - a.y) * lo }, r, size * 0.3)) lo += 0.01;
        hi = 1 - (size * 0.45 + Math.max(6, plan.sc * 1.6) * 2) / L;
        while (hi > lo && !inside({ x: a.x + (b.x - a.x) * hi, y: a.y + (b.y - a.y) * hi }, r, size * 0.3)) hi -= 0.01;
        if (lo >= 1) lo = hi = 0.5;
        if (hi < lo) hi = lo;
      }
      [lo, hi] = window.WalkStretch(lo, hi, (plan.upm || 6) * plan.sc / L);   // the same stretch as in 3D; at least 1 m
      const key = a.x.toFixed(0) + "," + b.x.toFixed(0);
      if (A.key !== key) { A.key = key; A.t = null; }           // path changed: start from its middle
      locomote(A, lo, hi, L, size, reduce ? 0 : dt);
      const pnt = { x: a.x + (b.x - a.x) * A.t, y: a.y + (b.y - a.y) * A.t };
      // face the direction of travel along the segment (screen left/right)
      const vx = (b.x - a.x) * A.dir;
      if (Math.abs(vx) > L * 0.15) A.face = vx >= 0 ? 1 : -1;
      else if (A.face == null) A.face = 1;
      if (A.walk > 0.05 && !reduce) for (let k = 0; k < 3; k++) {   // disturbance ripples
        const ph = ((time / 1100) + k / 3) % 1;
        ctx.strokeStyle = hexA(C.hot, 0.45 * (1 - ph) * A.walk); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.ellipse(pnt.x, pnt.y, size * (0.2 + ph * 0.7), size * (0.05 + ph * 0.2), 0, 0, Math.PI * 2); ctx.stroke();
      }
      const sc = A.walk > A.stand ? C.hot : C.ok;                // coloured by the room's state
      figure(pnt, size, A.gait, Math.max(A.walk, A.stand), A.phase, time, A.face, sc, sc);
    }
  }

  window.liveUpdate = (d) => {
    data = d;
    const key = Object.keys(d.state.zones || {}).join("|") + "#" + Object.keys(d.state.anchors || {}).join("|") + "#" + Object.keys(d.state.csi || {}).join("|") + "#" + JSON.stringify(d.layout || {}) + "#" + (window.MIRA_FLOOR || 0);
    if (!plan || key !== lastKey) { lastKey = key; resize(); }
  };
  /* Which live room is under a screen point (for opening it on tap / click). */
  window.liveHit = (clientX, clientY) => {
    if (!plan) return null;
    if (Date.now() < view.quiet) return null;                   // the end of a drag, not a tap
    const b = cv.getBoundingClientRect(), p = toPlan(clientX - b.left, clientY - b.top);
    for (const [z, r] of Object.entries(plan.rooms)) if (inside(p, r, 0)) return z;
    return null;
  };
  window.liveSelect = (z) => { selected = z || null; };
  /* A device picked in the side panel: the plan zooms on it and rings it for a moment. The plan
   * may still be rebuilding (its floor just changed), so the frame applies it once it is there. */
  let focus = null;
  window.liveFocus = (kind, key) => { focus = { kind, key, at: performance.now(), done: false }; };
  const focusPoint = () => focus && plan && (focus.kind === "csi" ? (plan.csi || {})[focus.key] : plan.anchors[focus.key]);
  window.liveWaves = (m) => { waves = m; };
  window.liveNames = (on) => { names = on; };
  window.liveRooms = (on) => { rooms = on; };
  cv.addEventListener("mousemove", (e) => { if (!drag) cv.style.cursor = window.liveHit(e.clientX, e.clientY) ? "pointer" : view.z > 1 ? "grab" : ""; });

  // zoom: wheel or pinch around the pointer, drag to move once zoomed, double-click or the button to see it all
  const reset = document.createElement("button");
  reset.type = "button"; reset.className = "btn live-zoom"; reset.textContent = "Fit"; reset.title = "Show the whole plan"; reset.hidden = true;
  cv.parentElement.appendChild(reset);
  const setView = (z, x, y) => {
    view.z = Math.min(6, Math.max(1, z));
    // keep the plan on screen: no panning past its edges
    view.x = Math.min(0, Math.max(W - W * view.z, x)); view.y = Math.min(0, Math.max(H - H * view.z, y));
    if (view.z < 1.01) { view.z = 1; view.x = 0; view.y = 0; }
    reset.hidden = view.z === 1;
    cv.style.touchAction = view.z > 1 ? "none" : "pan-y";
  };
  const zoomAt = (px, py, f) => { const z = Math.min(6, Math.max(1, view.z * f)), k = z / view.z; setView(z, px - (px - view.x) * k, py - (py - view.y) * k); };
  const local = (e) => { const b = cv.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
  cv.style.touchAction = "pan-y";
  cv.addEventListener("wheel", (e) => {
    const p = local(e);
    if (window.WheelIsZoom(e)) { e.preventDefault(); zoomAt(p.x, p.y, Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : e.ctrlKey ? 0.01 : 0.0018))); }
    else if (view.z > 1) { e.preventDefault(); setView(view.z, view.x - e.deltaX, view.y - e.deltaY); }   // trackpad slide: move; not zoomed: the page scrolls
  }, { passive: false });
  const ptrs = new Map(); let drag = null;
  cv.addEventListener("pointerdown", (e) => {
    ptrs.set(e.pointerId, local(e));
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; drag = { pinch: Math.hypot(a.x - b.x, a.y - b.y), z: view.z, moved: true }; }
    else if (view.z > 1) drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
    if (drag) cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener("pointermove", (e) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.set(e.pointerId, local(e));
    if (!drag) return;
    if (drag.pinch && ptrs.size === 2) {
      const [a, b] = [...ptrs.values()], d = Math.hypot(a.x - b.x, a.y - b.y);
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, (drag.z * d) / drag.pinch / view.z);
    } else if (!drag.pinch) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.hypot(dx, dy) > 4) { drag.moved = true; cv.style.cursor = "grabbing"; }
      setView(view.z, drag.vx + dx, drag.vy + dy);
    }
  });
  const up = (e) => {
    ptrs.delete(e.pointerId);
    if (drag && drag.moved) view.quiet = Date.now() + 250;     // the click that ends a drag opens nothing
    if (!ptrs.size) { drag = null; cv.style.cursor = view.z > 1 ? "grab" : ""; }
    else if (drag && drag.pinch) drag = null;
  };
  cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);
  cv.addEventListener("dblclick", () => setView(1, 0, 0));
  reset.addEventListener("click", () => setView(1, 0, 0));
  new ResizeObserver(() => resize()).observe(cv);
  requestAnimationFrame(frame);
})();
