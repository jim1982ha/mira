"use strict";
/* Floor-plan editor: import a picture of the home, draw the rooms on it, name
 * them, and drag the UDR / devices to where they really are.
 * Rooms whose name matches a zone from config.yaml show live presence; other
 * names (Kitchen, Bathroom...) are plain labels. Saved to /data/layout.json. */
(() => {
  // the editor lives in the Settings window's Floor plan tab; Settings' Save and Cancel cover it (window.MIRA_PLAN)
  const dlg = document.querySelector('[data-stp="plan"]'), setDlg = document.getElementById("setDlg");
  if (!dlg) return;
  const on = () => !!(setDlg && setDlg.open && !dlg.hidden);
  const q = (id) => document.getElementById(id);
  const cv = q("peCanvas"), ctx = cv.getContext("2d");
  const nameIn = q("peName"), msg = q("peMsg");
  const MAX_SIDE = 2400;

  let ed = null;           // editor state
  let st = null;           // live state (zones, anchors, csi) when the editor opened
  let view = null;         // plan -> screen transform
  let drag = null, sel = null, hover = null;
  let selRadar = null;      // positioning radar picked on the plan: {name, key}
  let poll = null;          // live state refresh while the editor is open (radar dots)
  let base = null;          // the layout as loaded, to tell unsaved changes

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const cssv = css;
  const say = (t, bad) => { msg.textContent = t || ""; msg.classList.toggle("bad", !!bad); };

  /* ---------- open / load ---------- */
  function fromLayout(lay) {
    const size = lay.size || window.PLAN_SIZE;
    const e = {
      size: [...size], image: lay.image || null, imgUrl: lay.image_url || null, imgEl: null, newFile: null,
      rooms: Object.entries(lay.rooms || {}).map(([name, r]) => ({ name, x: r[0], y: r[1], w: r[2], h: r[3], pts: Array.isArray(r[4]) ? clone(r[4]) : null })),
      udr: lay.udr ? [...lay.udr] : null, anchors: clone(lay.anchors || {}), csi: clone(lay.csi || {}), aps: clone(lay.aps || {}),
      model: lay.model || null, modelUrl: lay.model_url || null, frame: lay.model_frame ? [...lay.model_frame] : null, modelFile: null,
      radars: clone(lay.radars || {}), metersWide: lay.meters_wide || null,
    };
    if (e.imgUrl) loadImg(e, e.imgUrl);
    return e;
  }
  function loadImg(e, url) {
    const im = new Image();
    im.onload = () => { if (ed === e) { e.imgEl = im; draw(); } };
    im.src = url;
  }

  async function open() {
    say("");
    let d;
    try { d = await (await fetch("api/state", { cache: "no-store" })).json(); } catch (err) { d = null; }
    if (!d || !d.state || !d.state.zones) { alertMsg("Can't reach MIRA right now."); return; }
    st = d.state;
    ed = fromLayout(d.layout || {});
    // show devices where the live view currently puts them (auto-placed ones are unpinned)
    ed.auto = autoPositions(d);
    sel = null; selRadar = null;
    fillZones();
    base = JSON.stringify(layoutBody());
    clearInterval(poll);
    poll = setInterval(async () => {
      if (!setDlg || !setDlg.open) { clearInterval(poll); return; }
      if (!on()) return;
      try { const d2 = await (await fetch("api/state", { cache: "no-store" })).json(); if (d2 && d2.state) { st = d2.state; draw(); } } catch (err) { /* offline */ }
    }, 2000);
    requestAnimationFrame(() => { resize(); updatePanel(); });
  }
  function alertMsg(t) { const live = document.getElementById("live"); if (live) live.title = t; }

  function autoPositions(d) {
    const lay = d.layout || {};
    const L = window.PresenceLayout({ state: d.state, layout: lay }, 1000, 620);
    return { udr: [L.udr.x, L.udr.y], radios: Object.fromEntries(Object.entries(L.radios).map(([k, r]) => [k, { p: [r.x, r.y], name: r.name, kind: r.kind }])), anchors: Object.fromEntries(Object.entries(L.anchors).map(([k, p]) => [k, [p.x, p.y]])),
      csi: Object.fromEntries(Object.entries(L.csi).map(([k, p]) => [k, [p.x, p.y]])) };
  }

  function fillZones() {
    q("peZoneList").innerHTML = Object.keys(st.zones).map((z) => `<option value="${esc(z)}"></option>`).join("");
  }

  /* ---------- geometry ---------- */
  function resize() {
    const r = cv.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
    cv.width = r.width * dpr; cv.height = r.height * dpr;
    const pad = 16, [pw, ph] = ed.size;
    const sc = Math.min((r.width - pad * 2) / pw, (r.height - pad * 2) / ph);
    view = { dpr, sc, ox: (r.width - pw * sc) / 2, oy: (r.height - ph * sc) / 2, W: r.width, H: r.height };
    draw();
  }
  const T = (x, y) => ({ x: view.ox + x * view.sc, y: view.oy + y * view.sc });
  const inv = (px, py) => ({ x: (px - view.ox) / view.sc, y: (py - view.oy) / view.sc });
  const clampPt = (p) => ({ x: Math.min(ed.size[0], Math.max(0, p.x)), y: Math.min(ed.size[1], Math.max(0, p.y)) });

  function points() {
    // every draggable marker with its current plan position
    const out = [];
    // radios where the live view puts them (PresenceLayout applies the pins: same rule, one place)
    for (const [k, r] of Object.entries(ed.auto.radios || {})) {
      const p = ed.aps[k] || r.p;
      const onUdr = !!ed.udr && Math.abs(p[0] - ed.udr[0]) < 1e-6 && Math.abs(p[1] - ed.udr[1]) < 1e-6;
      out.push({ kind: "aps", key: k, x: p[0], y: p[1], pinned: !!ed.aps[k] || onUdr, label: r.name, radio: r.kind });
    }
    for (const [mac, a] of Object.entries(st.anchors)) {
      const p = ed.anchors[mac] || ed.auto.anchors[mac]; if (!p) continue;
      out.push({ kind: "anchors", key: mac, x: p[0], y: p[1], pinned: !!ed.anchors[mac], label: a.name || mac });
    }
    for (const [name, n] of Object.entries(st.csi || {})) {
      if (n.mac && (st.anchors || {})[n.mac]) continue;   // moves with its WiFi device
      const p = ed.csi[name] || ed.auto.csi[name]; if (!p) continue;
      out.push({ kind: "csi", key: name, x: p[0], y: p[1], pinned: !!ed.csi[name], label: name });
    }
    return out;
  }

  function hit(px, py) {
    for (const p of points()) {
      const s = T(p.x, p.y);
      if (Math.hypot(s.x - px, s.y - py) < 13) return { type: "point", p };
    }
    if (sel != null && ed.rooms[sel]) {
      const r = ed.rooms[sel], a = T(r.x, r.y), b = T(r.x + r.w, r.y + r.h);
      const corners = { nw: [a.x, a.y], ne: [b.x, a.y], sw: [a.x, b.y], se: [b.x, b.y] };
      for (const [k, [cx, cy]] of Object.entries(corners)) if (Math.abs(cx - px) < 11 && Math.abs(cy - py) < 11) return { type: "resize", i: sel, corner: k };
    }
    const pt = inv(px, py);
    let best = -1, area = Infinity;
    ed.rooms.forEach((r, i) => {
      if (pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h && r.w * r.h < area &&
          (!r.pts || window.PresenceInPoly(pt, polyPts(r)))) { best = i; area = r.w * r.h; }
    });
    return best >= 0 ? { type: "room", i: best } : null;
  }

  const polyPts = (r) => r.pts.map(([u, v]) => ({ x: r.x + u * r.w, y: r.y + v * r.h }));

  /* ---------- pointer ---------- */
  function local(e) { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  cv.addEventListener("pointerdown", (e) => {
    if (!ed) return;
    const m = local(e), h = hit(m.x, m.y), pt = inv(m.x, m.y);
    cv.setPointerCapture(e.pointerId);
    if (h && h.type === "point") {
      drag = { type: "point", p: h.p };
      const r = radarAt(h.p);
      if (r) {
        selRadar = r; sel = null; updatePanel();
        if (!ed.radars[r.key]) {                                   // first pick: face the router, a sensible start
          const at = radarPos(r.name), u = ed.udr || ed.auto.udr;
          if (at && u) setFacing(Math.atan2(u[0] - at.x, -(u[1] - at.y)) * 180 / Math.PI);
        }
      }
    }
    else if (h && h.type === "resize") { drag = { type: "resize", i: h.i, corner: h.corner, r0: { ...ed.rooms[h.i] } }; }
    else if (h && h.type === "room") { sel = h.i; selRadar = null; drag = { type: "move", i: h.i, start: pt, r0: { ...ed.rooms[h.i] } }; updatePanel(); }
    else { drag = { type: "new", start: clampPt(pt), cur: clampPt(pt) }; sel = null; selRadar = null; updatePanel(); }
    draw();
  });
  cv.addEventListener("pointermove", (e) => {
    if (!ed) return;
    const m = local(e), pt = inv(m.x, m.y);
    if (!drag) {
      const h = hit(m.x, m.y);
      cv.style.cursor = !h ? "crosshair" : h.type === "point" ? "grab" : h.type === "resize" ? (h.corner === "nw" || h.corner === "se" ? "nwse-resize" : "nesw-resize") : "move";
      const hv = h && h.type === "point" ? h.p.key : null;
      if (hv !== hover) { hover = hv; draw(); }
      return;
    }
    const [pw, ph] = ed.size;
    if (drag.type === "point") {
      const c = clampPt(pt), p = drag.p;
      ed[p.kind][p.key] = [c.x, c.y];
      if (p.kind === "aps") recalcAuto();          // other radios may follow (e.g. the gateway's own Wi-Fi)
    } else if (drag.type === "move") {
      const r = ed.rooms[drag.i], r0 = drag.r0;
      r.x = Math.min(pw - r0.w, Math.max(0, r0.x + pt.x - drag.start.x));
      r.y = Math.min(ph - r0.h, Math.max(0, r0.y + pt.y - drag.start.y));
    } else if (drag.type === "resize") {
      const r = ed.rooms[drag.i], r0 = drag.r0, c = clampPt(pt), min = 2;
      let x0 = r0.x, y0 = r0.y, x1 = r0.x + r0.w, y1 = r0.y + r0.h;
      if (drag.corner.includes("w")) x0 = Math.min(c.x, x1 - min); else x1 = Math.max(c.x, x0 + min);
      if (drag.corner.includes("n")) y0 = Math.min(c.y, y1 - min); else y1 = Math.max(c.y, y0 + min);
      Object.assign(r, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    } else if (drag.type === "new") {
      drag.cur = clampPt(pt);
    }
    draw();
  });
  function endDrag() {
    if (drag && drag.type === "new") {
      const a = drag.start, b = drag.cur, w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
      if (w > 2 && h > 2) addRoom({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w, h });
    }
    drag = null; draw();
  }
  cv.addEventListener("pointerup", endDrag);
  cv.addEventListener("pointercancel", endDrag);

  /* Positioning radars: sensors that report targets. Their marker is their Wi-Fi device's when they are one. */
  function radarAt(p) {
    for (const [name, n] of Object.entries(st.csi || {})) {
      if (!("targets" in n)) continue;
      const onDev = n.mac && (st.anchors || {})[n.mac];
      if ((onDev && p.kind === "anchors" && p.key === n.mac) || (!onDev && p.kind === "csi" && p.key === name)) return { name, key: n.mac || name };
    }
    return null;
  }
  function radarPos(name) {
    const n = st.csi[name], p = n.mac && st.anchors[n.mac] ? (ed.anchors[n.mac] || ed.auto.anchors[n.mac]) : (ed.csi[name] || ed.auto.csi[name]);
    return p ? { x: p[0], y: p[1] } : null;
  }
  function planUpm() {
    return window.PlanUnitsPerMeter({ size: ed.size, meters_wide: ed.metersWide, model: ed.model, model_frame: ed.frame });
  }
  function updateRadar() {
    const box = q("peRadarBox"); box.hidden = !selRadar;
    if (!selRadar) return;
    const v = ed.radars[selRadar.key];
    q("peRadarName").textContent = selRadar.name;
    q("peFacing").value = v ? v[0] : 0; q("peMirror").checked = !!(v && v[1]);
    q("peFacingVal").textContent = v ? `${Math.round(v[0])}°` : "not set";
    q("peRadarOff").hidden = !v;
    q("peRadarScale").textContent = planUpm() ? "" : "Enter the plan width in metres (under Files) so MIRA can turn the radar's distances into places on the plan.";
  }
  function setFacing(deg, mirror) {
    if (!selRadar) return;
    const v = ed.radars[selRadar.key] || [0, 0];
    ed.radars[selRadar.key] = [((deg % 360) + 360) % 360, mirror == null ? v[1] : (mirror ? 1 : 0)];
    updateRadar(); draw();
  }
  q("peFacing").addEventListener("input", (e) => setFacing(+e.target.value));
  q("peMirror").addEventListener("change", (e) => setFacing(+q("peFacing").value, e.target.checked));
  q("peRadarOff").onclick = () => { if (selRadar) { delete ed.radars[selRadar.key]; updateRadar(); draw(); } };
  q("peMeters").addEventListener("input", (e) => { const v = parseFloat(e.target.value); ed.metersWide = v >= 1 && v <= 1000 ? v : null; updateRadar(); draw(); });

  function nextName() {
    const used = new Set(ed.rooms.map((r) => r.name));
    const z = Object.keys(st.zones).find((n) => !used.has(n));
    if (z) return z;
    let i = 1; while (used.has("Room " + i)) i++;
    return "Room " + i;
  }
  function addRoom(r) {
    ed.rooms.push({ name: nextName(), ...r });
    sel = ed.rooms.length - 1;
    updatePanel();
    nameIn.focus(); nameIn.select();
  }

  /* ---------- side panel ---------- */
  function updatePanel() {
    const r = sel != null ? ed.rooms[sel] : null;
    q("peRoomBox").hidden = !r;
    q("peHint").hidden = !!r || !!selRadar;
    updateRadar();
    const m = q("peMeters"), auto = window.PlanUnitsPerMeter({ size: ed.size, model: ed.model, model_frame: ed.frame });
    if (document.activeElement !== m) m.value = ed.metersWide || "";
    m.placeholder = auto ? `${(ed.size[0] / auto).toFixed(1)} (from the 3D model)` : "e.g. 12";
    if (r) nameIn.value = r.name;
    const placed = new Set(ed.rooms.map((x) => x.name));
    q("peZones").innerHTML = Object.keys(st.zones).map((z) => {
      const n = Object.values(st.anchors).filter((a) => a.zone === z).length;
      return `<li class="${placed.has(z) ? "ok" : "todo"}"><span>${placed.has(z) ? "✓" : "○"}</span>${esc(z)}<small>${n} device${n === 1 ? "" : "s"}${placed.has(z) ? "" : " · not on plan"}</small></li>`;
    }).join("");
    const unknown = ed.rooms.filter((x) => !st.zones[x.name]).map((x) => x.name);
    q("peLabels").textContent = unknown.length ? "Labels only: " + unknown.join(", ") : "";
    q("peNoModel").hidden = !ed.model; q("peNoImg").hidden = !ed.image;
    q("peAssets").textContent = [ed.image ? "2D picture ✓" : "no picture", ed.model ? "3D model ✓" : "no 3D model"].join(" · ");
    draw();
  }
  nameIn.addEventListener("input", () => { if (sel != null && ed.rooms[sel]) { ed.rooms[sel].name = nameIn.value; updatePanelSoft(); } });
  function updatePanelSoft() { const s = nameIn.selectionStart; updatePanel(); nameIn.setSelectionRange(s, s); }
  q("peDelRoom").onclick = () => { if (sel != null) { ed.rooms.splice(sel, 1); sel = null; updatePanel(); } };
  dlg.addEventListener("keydown", (e) => {
    if ((e.key === "Delete" || e.key === "Backspace") && sel != null && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      e.preventDefault(); ed.rooms.splice(sel, 1); sel = null; updatePanel();
    }
  });

  q("peAddRoom").onclick = () => {
    const [pw, ph] = ed.size, w = pw * 0.22, h = ph * 0.22;
    addRoom({ x: (pw - w) / 2, y: (ph - h) / 2, w, h });
  };
  q("peUnpin").onclick = () => { ed.udr = null; ed.aps = {}; ed.anchors = {}; ed.csi = {}; recalcAuto(); draw(); say("Devices will be placed automatically."); };

  /* ---------- image ---------- */
  q("peFile").addEventListener("change", async (e) => {
    const f = e.target.files && e.target.files[0]; e.target.value = "";
    if (!f) return;
    if (!/^image\/(png|jpeg|webp)$/.test(f.type)) { say("Use a PNG, JPEG or WebP picture.", true); return; }
    say("Loading picture…");
    try {
      const url = URL.createObjectURL(f);
      const im = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
      let blob = f, w = im.naturalWidth, h = im.naturalHeight;
      if (Math.max(w, h) > MAX_SIDE || f.size > 8 * 1024 * 1024) {           // shrink big photos before upload
        const k = MAX_SIDE / Math.max(w, h); w = Math.round(w * Math.min(1, k)); h = Math.round(h * Math.min(1, k));
        const c = document.createElement("canvas"); c.width = w; c.height = h;
        c.getContext("2d").drawImage(im, 0, 0, w, h);
        blob = await new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.88));
      }
      const newH = Math.round((100 * h / w) * 100) / 100, ky = newH / ed.size[1], kx = 100 / ed.size[0];
      const scale = (p) => p && [p[0] * kx, p[1] * ky];
      ed.rooms.forEach((r) => { r.x *= kx; r.w *= kx; r.y *= ky; r.h *= ky; });
      ed.udr = scale(ed.udr);
      for (const k of ["anchors", "csi", "aps"]) for (const m of Object.keys(ed[k])) ed[k][m] = scale(ed[k][m]);
      for (const r of Object.values(ed.auto.radios || {})) r.p = scale(r.p);
      for (const k of ["anchors", "csi"]) for (const m of Object.keys(ed.auto[k])) ed.auto[k][m] = scale(ed.auto[k][m]);
      ed.auto.udr = scale(ed.auto.udr);
      ed.size = [100, newH]; ed.image = "user"; ed.newFile = blob; ed.imgEl = im; ed.imgUrl = url;
      resize(); say(ed.model ? "Picture loaded for the 2D view. The 3D view keeps your 3D model; remove it if it no longer matches."
        : "Picture loaded. Drag on it to draw each room, then Save.");
    } catch (err) { say("Couldn't read that picture.", true); }
  });
  /* ---------- 3D model (GLB) ---------- */
  const SYN = new Set(["room", "bedroom", "bed"]);
  function matchZone(name) {
    const zones = Object.keys(st.zones), low = name.toLowerCase().trim();
    const exact = zones.find((z) => z.toLowerCase() === low); if (exact) return exact;
    const t = low.split(/\s+/);
    return zones.find((z) => {
      const u = z.toLowerCase().split(/\s+/);
      return u[0] === t[0] && u.slice(1).every((w) => SYN.has(w)) && t.slice(1).every((w) => SYN.has(w));
    }) || name;
  }
  q("peGlb").addEventListener("change", async (e) => {
    const f = e.target.files && e.target.files[0]; e.target.value = "";
    if (!f) return;
    if (!/\.glb$/i.test(f.name)) { say("Choose a .glb file (binary glTF).", true); return; }
    say("Reading 3D model…");
    try {
      const G = await import("./glb.js");
      const buf = await f.arrayBuffer();
      const root = await G.loadGLB(buf);
      const info = G.analyze(root), b = info.box;
      const W = b.maxX - b.minX, D = b.maxZ - b.minZ;
      if (!(W > 0 && D > 0)) throw new Error("empty model");
      say("Drawing a top view for the 2D plan…");
      const pic = await G.topDown(root, b);
      const url = URL.createObjectURL(pic.blob);
      const k = 100 / W, P = (x, z) => [(x - b.minX) * k, (z - b.minZ) * k];
      ed.size = [100, Math.round(D * k * 100) / 100];
      ed.model = "user"; ed.modelFile = new Blob([buf], { type: "model/gltf-binary" }); ed.frame = [b.minX, b.minZ, W, b.minY].map((v) => Math.round(v * 1000) / 1000);
      ed.image = "user"; ed.newFile = pic.blob; ed.imgUrl = url; ed.imgEl = null; loadImg(ed, url);
      ed.anchors = {}; ed.csi = {}; ed.aps = {};
      ed.udr = info.udr ? P(info.udr[0], info.udr[1]) : null;
      if (info.rooms.length) {
        ed.rooms = info.rooms.map((r) => {
          const pts = r.pts.map(([x, z]) => P(x, z));
          const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
          const x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) - x0 || 1, h = Math.max(...ys) - y0 || 1;
          return { name: matchZone(r.name), x: x0, y: y0, w, h, pts: pts.map(([x, y]) => [(x - x0) / w, (y - y0) / h]) };
        });
      }
      sel = null; recalcAuto(); resize(); updatePanel();
      say(`3D model loaded${info.rooms.length ? ` with ${info.rooms.length} rooms` : ""}. Check the room names, then Save.`);
    } catch (err) { console.warn(err); say("Couldn't read that model: " + (err.message || err), true); }
  });
  q("peNoModel").onclick = () => { ed.model = null; ed.modelFile = null; ed.frame = null; updatePanel(); say("3D model removed. The 3D view will use plain rooms."); };

  q("peNoImg").onclick = () => { ed.image = null; ed.imgEl = null; ed.imgUrl = null; ed.newFile = null; draw(); say("Picture removed. Rooms are kept."); };
  q("peDefault").onclick = async () => {
    try {
      const lay = await (await fetch("api/layout/default", { cache: "no-store" })).json();
      const auto = ed.auto; ed = fromLayout(lay); ed.auto = auto; sel = null;
      ed.auto = autoPositions({ state: st, layout: lay });
      resize(); updatePanel(); say("Sample plan loaded. Save to keep it.");
    } catch (err) { say("Couldn't load the sample plan.", true); }
  };

  /* ---------- save ---------- */
  function layoutBody() {
    const r3 = (v) => Math.round(v * 1000) / 1000;
    return {
      image: ed.image, size: ed.size.map(r3),
      model: ed.model, model_frame: ed.model ? ed.frame : undefined,
      rooms: Object.fromEntries(ed.rooms.map((r) => {
        const v = [r.x, r.y, r.w, r.h].map(r3);
        if (r.pts) v.push(r.pts.map(([u, w]) => [Math.round(u * 1e4) / 1e4, Math.round(w * 1e4) / 1e4]));
        return [r.name.trim(), v];
      })),
      udr: ed.udr && ed.udr.map(r3),
      aps: Object.fromEntries(Object.entries(ed.aps).map(([k, p]) => [k, p.map(r3)])),
      anchors: Object.fromEntries(Object.entries(ed.anchors).map(([k, p]) => [k, p.map(r3)])),
      csi: Object.fromEntries(Object.entries(ed.csi).map(([k, p]) => [k, p.map(r3)])),
      radars: Object.fromEntries(Object.entries(ed.radars).map(([k, v]) => [k, [Math.round(v[0] * 10) / 10, v[1] ? 1 : 0]])),
      meters_wide: ed.metersWide || undefined,
    };
  }
  function recalcAuto() {
    const lay = layoutBody(); lay.image_url = ed.imgUrl; delete lay.model;
    ed.auto = autoPositions({ state: st, layout: lay });
  }
  // true when saved; false with the reason shown in the editor
  async function save() {
    const names = ed.rooms.map((r) => r.name.trim());
    if (names.some((n) => !n)) { say("Every room needs a name.", true); return false; }
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) { say(`Two rooms are named “${dup}”. Names must be unique.`, true); return false; }
    const btn = q("peSave"); btn.disabled = true; say("Saving…");
    try {
      if (ed.newFile) {
        const r = await fetch("api/floorplan", { method: "POST", headers: { "Content-Type": ed.newFile.type || "image/jpeg" }, body: ed.newFile });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "upload failed");
      }
      if (ed.modelFile) {
        say("Uploading 3D model…");
        const r = await fetch("api/model", { method: "POST", headers: { "Content-Type": "model/gltf-binary" }, body: ed.modelFile });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "model upload failed");
      }
      const body = layoutBody();
      const r = await fetch("api/layout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "save failed");
      ed.newFile = null; ed.modelFile = null; base = JSON.stringify(layoutBody());
      say("Floor plan saved.");
      if (typeof tick === "function") tick();
      return true;
    } catch (err) { say("Couldn't save: " + err.message, true); return false; }
    finally { btn.disabled = false; }
  }
  q("peSave").onclick = save;
  if (setDlg) setDlg.addEventListener("close", () => { clearInterval(poll); ed = null; });
  window.MIRA_PLAN = {
    show: () => { if (!ed) open(); else requestAnimationFrame(resize); },   // the tab is shown
    dirty: () => !!(ed && (ed.newFile || ed.modelFile || JSON.stringify(layoutBody()) !== base)),
    save,
  };

  /* ---------- drawing ---------- */
  function draw() {
    if (!ed || !view) return;
    const C = { fg: cssv("--fg"), mut: cssv("--mut"), line: cssv("--line"), accent: cssv("--accent"), bg: cssv("--bg"), card: cssv("--card"), ok: cssv("--ok") || "#16a34a" };
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    ctx.clearRect(0, 0, view.W, view.H);
    const o = T(0, 0), e = T(ed.size[0], ed.size[1]);
    ctx.fillStyle = C.card; ctx.fillRect(o.x, o.y, e.x - o.x, e.y - o.y);
    if (ed.imgEl) ctx.drawImage(ed.imgEl, o.x, o.y, e.x - o.x, e.y - o.y);
    else {                                                     // grid when there's no picture
      ctx.strokeStyle = hexA(C.mut, 0.18); ctx.lineWidth = 1;
      for (let x = 0; x <= ed.size[0]; x += 5) { const a = T(x, 0), b = T(x, ed.size[1]); ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); }
      for (let y = 0; y <= ed.size[1]; y += 5) { const a = T(0, y), b = T(ed.size[0], y); ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); }
    }
    ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.strokeRect(o.x, o.y, e.x - o.x, e.y - o.y);

    ed.rooms.forEach((r, i) => {
      const a = T(r.x, r.y), b = T(r.x + r.w, r.y + r.h), w = b.x - a.x, h = b.y - a.y;
      const zone = !!st.zones[r.name], col = zone ? C.accent : C.mut, on = i === sel;
      ctx.beginPath();
      let lx = a.x, ly = a.y;
      if (r.pts) {
        const P = polyPts(r).map((p) => T(p.x, p.y));
        P.forEach((p, k) => (k ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); ctx.closePath();
        ctx.font = "600 12.5px system-ui,sans-serif";
        const lp = window.PresenceLabelPoint(polyPts(r), r), sp = T(lp.x, lp.y);
        lx = sp.x - ctx.measureText(r.name || "(no name)").width / 2 - 9; ly = sp.y - 13;
      } else ctx.rect(a.x, a.y, w, h);
      ctx.fillStyle = hexA(col, on ? 0.28 : 0.14); ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = on ? 2.5 : 1.5; ctx.setLineDash(zone ? [] : [5, 4]); ctx.stroke(); ctx.setLineDash([]);
      if (on && r.pts) { ctx.strokeStyle = hexA(col, 0.5); ctx.lineWidth = 1; ctx.setLineDash([2, 3]); ctx.strokeRect(a.x, a.y, w, h); ctx.setLineDash([]); }
      ctx.font = "600 12.5px system-ui,sans-serif"; ctx.textAlign = "left";
      const tw = ctx.measureText(r.name || "(no name)").width;
      ctx.fillStyle = hexA(C.bg, 0.85); ctx.fillRect(lx + 4, ly + 4, tw + 10, 19);
      ctx.fillStyle = zone ? C.fg : C.mut; ctx.fillText(r.name || "(no name)", lx + 9, ly + 18);
      if (on) for (const [cx, cy] of [[a.x, a.y], [b.x, a.y], [a.x, b.y], [b.x, b.y]]) {
        ctx.fillStyle = C.bg; ctx.strokeStyle = col; ctx.lineWidth = 2;
        ctx.fillRect(cx - 5, cy - 5, 10, 10); ctx.strokeRect(cx - 5, cy - 5, 10, 10);
      }
    });
    if (drag && drag.type === "new") {
      const a = T(drag.start.x, drag.start.y), b = T(drag.cur.x, drag.cur.y);
      ctx.strokeStyle = C.accent; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
      ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y)); ctx.setLineDash([]);
    }

    // positioning radars: their field of view (120°, 6 m) and the people they see now
    const upm = planUpm();
    for (const [name, n] of Object.entries(st.csi || {})) {
      if (!("targets" in n)) continue;
      const key = n.mac || name, v = ed.radars[key], at = radarPos(name);
      if (!v || !at) continue;
      const s0 = T(at.x, at.y), reach = (upm ? 6 * upm : 12) * view.sc, a = (v[0] - 90) * Math.PI / 180;
      const on = selRadar && selRadar.key === key;
      ctx.beginPath(); ctx.moveTo(s0.x, s0.y); ctx.arc(s0.x, s0.y, reach, a - Math.PI / 3, a + Math.PI / 3); ctx.closePath();
      ctx.fillStyle = hexA(C.accent, on ? 0.16 : 0.08); ctx.fill();
      ctx.strokeStyle = hexA(C.accent, on ? 0.8 : 0.4); ctx.lineWidth = 1.5; ctx.setLineDash(upm ? [] : [4, 4]); ctx.stroke(); ctx.setLineDash([]);
      if (!upm) continue;
      for (const t of n.targets || []) {
        const p = window.RadarToPlan(at, { facing: v[0], mirror: !!v[1] }, upm, t), sp = T(p.x, p.y);
        ctx.beginPath(); ctx.arc(sp.x, sp.y, 7, 0, Math.PI * 2); ctx.fillStyle = cssv("--score") || "#e5533d"; ctx.fill();
        ctx.strokeStyle = "#fff"; ctx.lineWidth = 2; ctx.stroke();
      }
    }

    const pts = points();
    const taken = pts.map((p) => { const q = T(p.x, p.y); return { x: q.x - 11, y: q.y - 11, w: 22, h: 22 }; });
    const freeY = (x, w, below, above) => {
      for (const y of [below, above, below + 16, above - 16, below + 32]) {
        const r = { x: x - w / 2 - 4, y, w: w + 8, h: 15 };
        if (!taken.some((t) => r.x < t.x + t.w && r.x + r.w > t.x && r.y < t.y + t.h && r.y + r.h > t.y)) { taken.push(r); return y; }
      }
      return below;
    };
    const compact = view.W < 520;                               // phones: device names only on hover / drag
    for (const p of pts) {
      const s = T(p.x, p.y), big = p.kind === "aps", hv = hover === p.key || (drag && drag.p && drag.p.key === p.key);
      ctx.beginPath();
      if (big && p.radio === "gateway") ctx.roundRect(s.x - 7, s.y - 11, 14, 22, 6); else if (big) ctx.arc(s.x, s.y, 10, 0, Math.PI * 2); else if (p.kind === "csi") { for (let k = 0; k < 6; k++) { const ang = Math.PI / 6 + k * Math.PI / 3; ctx.lineTo(s.x + 8 * Math.cos(ang), s.y + 8 * Math.sin(ang)); } ctx.closePath(); }
      else ctx.arc(s.x, s.y, 7, 0, Math.PI * 2);
      ctx.fillStyle = big ? C.accent : C.bg; ctx.fill();
      ctx.strokeStyle = big ? "#fff" : C.accent; ctx.lineWidth = 2; ctx.setLineDash(p.pinned || big ? [] : [3, 2]); ctx.stroke(); ctx.setLineDash([]);
      ctx.font = `${hv ? 600 : 500} 11px system-ui,sans-serif`; ctx.textAlign = "center";
      if (compact && !hv && !big) continue;
      const lw = ctx.measureText(p.label).width, ly = freeY(s.x, lw, s.y + 12, s.y - 28);
      ctx.fillStyle = hexA(C.bg, 0.85); ctx.fillRect(s.x - lw / 2 - 4, ly, lw + 8, 15);
      ctx.fillStyle = C.fg; ctx.fillText(p.label, s.x, ly + 11);
    }
  }

  new ResizeObserver(() => { if (on() && ed) resize(); }).observe(cv);
})();
