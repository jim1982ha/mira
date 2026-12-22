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
  let picked = null;        // device picked in the list: ringed on the plan
  // what the plan shows (Display menu), kept on this device
  const pref = (k, d) => { try { const v = localStorage.getItem("mira.pe." + k); return v == null ? d : v === "1"; } catch (e) { return d; } };
  const show = { rooms: pref("rooms", true), names: pref("names", true), away: pref("away", true) };
  let selRadar = null;      // positioning radar picked on the plan: {name, key}
  let poll = null;          // live state refresh while the editor is open (radar dots)
  let base = null;          // the layout as loaded, to tell unsaved changes

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const cssv = css;
  const say = (t, bad) => { msg.textContent = t || ""; msg.classList.toggle("bad", !!bad); };

  /* ---------- open / load ---------- */
  function fromLayout(lay) {
    const size = lay.size || window.PLAN_SIZE;
    const FL = window.PlanFloors(lay);
    const e = {
      size: [...size],
      // floors: [] for a single floor; pics[i]: floor i's picture {url, el (loaded), file (new, to upload)}
      floors: FL.list.map((f) => ({ name: f.name, y: f.y })), floor: 0, apFloors: clone(lay.ap_floors || {}), devFloors: clone(lay.dev_floors || {}), byHand: new Set(lay.by_hand || []), modelIds: new Set(), typedZ: new Set(),
      pics: (FL.list.length ? FL.list.map((f) => f.image_url) : [lay.image_url]).map((url) => ({ url: url || null, el: null, file: null })),
      rooms: Object.entries(lay.rooms || {}).map(([name, r]) => ({ name, x: r[0], y: r[1], w: r[2], h: r[3], pts: Array.isArray(r[4]) ? clone(r[4]) : null, floor: FL.room(name) })),
      udr: lay.udr ? [...lay.udr] : null, anchors: clone(lay.anchors || {}), csi: clone(lay.csi || {}), aps: clone(lay.aps || {}),
      model: lay.model || null, modelUrl: lay.model_url || null, frame: lay.model_frame ? [...lay.model_frame] : null, modelFile: null,
      radars: clone(lay.radars || {}), metersWide: lay.meters_wide || null,
      autoIds: new Set(lay.auto_ids || []), heights: clone(lay.heights || {}), ruler: null,
    };
    e.pics.forEach((p) => { if (p.url) loadImg(e, p); });
    return e;
  }
  function loadImg(e, p) {
    const im = new Image();
    im.onload = () => { if (p.el !== im) { p.el = im; if (ed === e) draw(); } };
    im.src = p.url;
  }
  const pic = () => ed.pics[ed.floor] || (ed.pics[ed.floor] = { url: null, el: null, file: null });
  const nFloors = () => Math.max(1, ed.floors.length);
  const onFloor = (r) => (r.floor || 0) === ed.floor;
  const zoneFloor = (z) => { const r = ed.rooms.find((x) => x.name === z); return r ? r.floor || 0 : 0; };
  const apFloor = (k) => +ed.apFloors[k] || 0;
  // a device's floor: put there by hand, else its room's (the same rule as PlanFloors.dev)
  const devFloor = (k, zone) => (k in ed.devFloors ? +ed.devFloors[k] || 0 : zoneFloor(zone));
  const floorName = (i) => (ed.floors[i] || {}).name || `Floor ${i + 1}`;

  async function open() {
    say("");
    let d;
    try { d = await (await fetch("api/state", { cache: "no-store" })).json(); } catch (err) { d = null; }
    if (!d || !d.state || !d.state.zones) { alertMsg("Can't reach MIRA right now."); return; }
    st = d.state;
    ed = fromLayout(d.layout || {});
    // show devices where the live view currently puts them (auto-placed ones are unpinned)
    ed.auto = autoPositions(d);
    sel = null; selRadar = null; picked = null; ed.hidden = new Set(); setZoom(1, 0, 0);
    fillZones(); renderFloors(); recalcAuto();
    base = JSON.stringify(layoutBody());
    clearInterval(poll);
    poll = setInterval(async () => {
      if (!setDlg || !setDlg.open) { clearInterval(poll); return; }
      if (!on()) return;
      try { const d2 = await (await fetch("api/state", { cache: "no-store" })).json(); if (d2 && d2.state) { st = d2.state; draw(); } } catch (err) { /* offline */ }
    }, 2000);
    requestAnimationFrame(() => { resize(); updatePanel(); setRuler(show.ruler); });
    if (ed.model && ed.frame) syncFromModel(ed);
  }
  /* Opening the editor with a model: devices it places go where it puts them (the reference),
   * those placed by hand stay. Only says something when a device actually moved. */
  async function syncFromModel(mine) {
    try {
      const info = await loadedModelInfo();
      if (ed !== mine) return;                                        // closed or reopened meanwhile
      const untouched = JSON.stringify(layoutBody()) === base;          // nothing edited by hand since opening
      // floor heights as the model gives them now (an older MIRA read a level's lowest piece,
      // not where one walks): the same floors, their heights brought up to date
      const fl = info.floors || [], unit = ed.frame[2] > 200 ? 100 : 1;
      const floorsMoved = fl.length > 1 && fl.length === ed.floors.length
        && fl.some((f, i) => Math.abs(f.y - ed.floors[i].y) > 0.02 * unit);
      if (floorsMoved) fl.forEach((f, i) => { ed.floors[i].y = f.y; });
      const got = await placeFromModel(info);
      if (ed === mine) renderDevs();                                  // the rows' "from the 3D model" marks
      if (ed !== mine || ((!got.moved || !got.moved.length) && !floorsMoved)) return;
      recalcAuto(); updatePanel();
      const n = (got.moved || []).length;
      const what = (floorsMoved ? "Floor heights updated from the 3D model" + (n ? "; " : "") : "")
        + (n ? `${n} device${n === 1 ? "" : "s"} placed where the 3D model puts ${n === 1 ? "it" : "them"} (${list4(got.moved)})` : "");
      // the model is the reference: its positions are saved at once, unless other edits wait for Save
      if (untouched && await save()) say(`${what}, and saved.`);
      else say(`${what}. Save to keep.`);
    } catch (err) { console.warn("3D model placement", err); }
  }
  function alertMsg(t) { const live = document.getElementById("live"); if (live) live.title = t; }

  function autoPositions(d) {
    const lay = d.layout || {};
    const L = window.PresenceLayout({ state: d.state, layout: lay, floor: d.floor || 0 }, 1000, 620);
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
    setZoom(zoom.z, zoom.x, zoom.y);
    draw();
  }
  // zoom: the fitted plan scaled by z, then moved by (x, y) screen pixels
  const zoom = { z: 1, x: 0, y: 0 };
  const T = (x, y) => ({ x: (view.ox + x * view.sc) * zoom.z + zoom.x, y: (view.oy + y * view.sc) * zoom.z + zoom.y });
  const inv = (px, py) => ({ x: ((px - zoom.x) / zoom.z - view.ox) / view.sc, y: ((py - zoom.y) / zoom.z - view.oy) / view.sc });
  function setZoom(z, x, y) {
    zoom.z = Math.min(8, Math.max(1, z));
    if (view) {                                                // keep some of the plan on screen
      zoom.x = Math.min(view.W * 0.5, Math.max(view.W * 0.5 - view.W * zoom.z, x));
      zoom.y = Math.min(view.H * 0.5, Math.max(view.H * 0.5 - view.H * zoom.z, y));
    }
    if (zoom.z === 1) { zoom.x = 0; zoom.y = 0; }
    const fit = q("peZoomFit"); if (fit) fit.disabled = zoom.z === 1;
    if (zoom.z !== 1) { const h = document.querySelector(".pe-zoomhint"); if (h) h.hidden = true; }   // learned: out of the way
  }
  const zoomAt = (px, py, f) => { const z = Math.min(8, Math.max(1, zoom.z * f)), k = z / zoom.z; setZoom(z, px - (px - zoom.x) * k, py - (py - zoom.y) * k); draw(); };
  const clampPt = (p) => ({ x: Math.min(ed.size[0], Math.max(0, p.x)), y: Math.min(ed.size[1], Math.max(0, p.y)) });

  // every marker the plan can show (the device list too); points(): those shown, not hidden
  const points = () => allPoints().filter((p) => !ed.hidden.has(p.kind + ":" + p.key) && (show.away || !p.away || p.key === picked));
  function allPoints() {
    const out = [];
    // radios where the live view puts them (PresenceLayout applies the pins: same rule, one place)
    // several floors: every radio shows, those on another floor faded (drag one here to move it to this floor)
    const radios = { ...ed.auto.radios };
    if (ed.floors.length) for (const [k, r] of Object.entries(st.radios || {})) if (!radios[k] && ed.aps[k]) radios[k] = { p: ed.aps[k], name: r.name || k, kind: r.kind || "ap" };
    for (const [k, r] of Object.entries(radios)) {
      const p = ed.aps[k] || r.p;
      const onUdr = !!ed.udr && Math.abs(p[0] - ed.udr[0]) < 1e-6 && Math.abs(p[1] - ed.udr[1]) < 1e-6;
      const away = ed.floors.length > 0 && apFloor(k) !== ed.floor;
      out.push({ kind: "aps", key: k, x: p[0], y: p[1], pinned: !!ed.aps[k] || onUdr, label: away ? `${r.name} · ${floorName(apFloor(k))}` : r.name, radio: r.kind, away });
    }
    // devices: those of this floor; with several floors, the others faded where they were placed
    // (drag one here to put it on this floor)
    for (const [mac, a] of Object.entries(st.anchors)) {
      const f = devFloor(mac, a.zone), away = ed.floors.length > 0 && f !== ed.floor;
      const p = away ? ed.anchors[mac] || ((ed.autoAll || {}).anchors || {})[mac] : ed.anchors[mac] || ed.auto.anchors[mac]; if (!p) continue;
      out.push({ kind: "anchors", key: mac, x: p[0], y: p[1], pinned: !!ed.anchors[mac], label: away ? `${a.name || mac} · ${floorName(f)}` : a.name || mac, away, zone: a.zone });
    }
    for (const [name, n] of Object.entries(st.csi || {})) {
      if (n.on_device) continue;   // moves with its WiFi device
      const f = devFloor(name, n.zone), away = ed.floors.length > 0 && f !== ed.floor;
      const p = away ? ed.csi[name] || ((ed.autoAll || {}).csi || {})[name] : ed.csi[name] || ed.auto.csi[name]; if (!p) continue;
      out.push({ kind: "csi", key: name, x: p[0], y: p[1], pinned: !!ed.csi[name], label: away ? `${name} · ${floorName(f)}` : name, away, zone: n.zone });
    }
    return out;
  }

  function hit(px, py, rooms = true) {      // rooms: also the selected room's corners (Shift held)
    for (const p of points()) {
      const s = T(p.x, p.y);
      if (Math.hypot(s.x - px, s.y - py) < 13) return { type: "point", p };
    }
    if (rooms && sel != null && ed.rooms[sel]) {
      const r = ed.rooms[sel], a = T(r.x, r.y), b = T(r.x + r.w, r.y + r.h);
      const corners = { nw: [a.x, a.y], ne: [b.x, a.y], sw: [a.x, b.y], se: [b.x, b.y] };
      for (const [k, [cx, cy]] of Object.entries(corners)) if (Math.abs(cx - px) < 11 && Math.abs(cy - py) < 11) return { type: "resize", i: sel, corner: k };
    }
    const pt = inv(px, py);
    let best = -1, area = Infinity;
    ed.rooms.forEach((r, i) => {
      if (!onFloor(r)) return;
      if (pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h && r.w * r.h < area &&
          (!r.pts || window.PresenceInPoly(pt, polyPts(r)))) { best = i; area = r.w * r.h; }
    });
    return best >= 0 ? { type: "room", i: best } : null;
  }

  const polyPts = (r) => r.pts.map(([u, v]) => ({ x: r.x + u * r.w, y: r.y + v * r.h }));

  /* ---------- pointer ---------- */
  function local(e) { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  // moving the view: right or middle button, or Space held; two fingers pinch and move
  let space = false;
  const touches = new Map();
  window.addEventListener("keydown", (e) => { if (e.code === "Space" && on() && document.activeElement === document.body) { space = true; cv.style.cursor = "grab"; e.preventDefault(); } });
  window.addEventListener("keyup", (e) => { if (e.code === "Space") space = false; });
  cv.addEventListener("contextmenu", (e) => e.preventDefault());
  cv.addEventListener("wheel", (e) => {
    if (!ed) return; e.preventDefault(); const m = local(e);
    if (window.WheelIsZoom(e)) zoomAt(m.x, m.y, Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : e.ctrlKey ? 0.01 : 0.0018)));
    else { setZoom(zoom.z, zoom.x - e.deltaX, zoom.y - e.deltaY); draw(); }                 // trackpad slide: move the view
  }, { passive: false });
  cv.addEventListener("pointerdown", (e) => {
    if (!ed) return;
    const m = local(e);
    if (e.pointerType === "touch") {
      touches.set(e.pointerId, m);
      if (touches.size === 2) {                                // second finger: pinch, and forget the first finger's drag
        const [a, b] = [...touches.values()];
        drag = { type: "pinch", d: Math.hypot(a.x - b.x, a.y - b.y), z: zoom.z, c: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, zx: zoom.x, zy: zoom.y };
        cv.setPointerCapture(e.pointerId); return;
      }
    }
    if (e.button === 1 || e.button === 2 || space) {
      drag = { type: "pan", x0: m.x, y0: m.y, zx: zoom.x, zy: zoom.y }; cv.setPointerCapture(e.pointerId); cv.style.cursor = "grabbing"; return;
    }
    const h = hit(m.x, m.y, e.shiftKey), pt = inv(m.x, m.y);
    if (placing) { placeAt(pt); return; }                         // "click on the plan to place it"
    if (!q("peRulerBox").hidden) rulerBox(false);
    if (show.ruler && ed.ruler && !e.shiftKey) {                  // the ruler: its ends, its line, its length
      const rh = rulerHit(m);
      if (rh === "label") { rulerBox(true); return; }
      if (rh) { cv.setPointerCapture(e.pointerId); drag = { type: "ruler", part: rh, start: pt, a0: { ...ed.ruler.a }, b0: { ...ed.ruler.b } }; return; }
    }
    cv.setPointerCapture(e.pointerId);
    if (!e.shiftKey && !(h && h.type === "point")) {                // plain drag moves the view; a plain click selects a room
      drag = { type: "pan", x0: m.x, y0: m.y, zx: zoom.x, zy: zoom.y, click: h && h.type === "room" ? h.i : -1 };
      return;
    }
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
    if (touches.has(e.pointerId)) touches.set(e.pointerId, m);
    if (drag && drag.type === "pan") {
      if (Math.hypot(m.x - drag.x0, m.y - drag.y0) > 4) { drag.moved = true; cv.style.cursor = "grabbing"; }
      setZoom(zoom.z, drag.zx + m.x - drag.x0, drag.zy + m.y - drag.y0); draw(); return;
    }
    if (drag && drag.type === "pinch") {
      if (touches.size < 2) return;
      const [a, b] = [...touches.values()], d = Math.hypot(a.x - b.x, a.y - b.y), c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const z = Math.min(8, Math.max(1, drag.z * d / (drag.d || 1))), k = z / drag.z;
      setZoom(z, c.x - (drag.c.x - drag.zx) * k, c.y - (drag.c.y - drag.zy) * k); draw(); return;
    }
    if (drag && drag.type === "ruler") {
      const R = ed.ruler, dx = pt.x - drag.start.x, dy = pt.y - drag.start.y;
      if (drag.part === "a") R.a = { x: pt.x, y: pt.y };
      else if (drag.part === "b") R.b = { x: pt.x, y: pt.y };
      else { R.a = { x: drag.a0.x + dx, y: drag.a0.y + dy }; R.b = { x: drag.b0.x + dx, y: drag.b0.y + dy }; }
      rulerBox(false); draw(); return;
    }
    if (!drag) {
      if (placing) { cv.style.cursor = "crosshair"; return; }
      const rh = show.ruler && ed.ruler && !e.shiftKey ? rulerHit(m) : null;
      if (rh) { cv.style.cursor = rh === "label" ? "pointer" : rh === "line" ? "move" : "grab"; return; }
      const h = hit(m.x, m.y, e.shiftKey);
      cv.style.cursor = h && h.type === "point" ? "grab" : !e.shiftKey ? (zoom.z > 1 ? "grab" : "default")
        : !h ? "crosshair" : h.type === "resize" ? (h.corner === "nw" || h.corner === "se" ? "nwse-resize" : "nesw-resize") : "move";
      const hv = h && h.type === "point" ? h.p.key : null;
      if (hv !== hover) { hover = hv; draw(); }
      return;
    }
    const [pw, ph] = ed.size;
    if (drag.type === "point") {
      const c = clampPt(pt), p = drag.p;
      ed[p.kind][p.key] = [c.x, c.y]; ed.byHand.add(p.kind + ":" + p.key); ed.autoIds.delete(p.kind + ":" + p.key);
      if (srcFor === p.kind + ":" + p.key) fillHand(srcFor);
      if (ed.floors.length) { putOnFloor(p.kind, p.key, ed.floor, p.zone); p.away = false; }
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
  function endDrag(e) {
    if (e && e.pointerId != null) touches.delete(e.pointerId);
    if (drag && (drag.type === "pan" || drag.type === "pinch")) {
      if (drag.type === "pinch" && touches.size) return;
      if (drag.type === "pan" && !drag.moved && drag.click !== undefined) {       // a click, not a drag: select the room under it, or none
        sel = drag.click >= 0 ? drag.click : null; selRadar = null; updatePanel();
      }
      drag = null; cv.style.cursor = space ? "grab" : ""; draw(); return;
    }
    if (drag && drag.type === "new") {
      const a = drag.start, b = drag.cur, w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
      if (w > 2 && h > 2) addRoom({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w, h });
    }
    if (drag && drag.type === "ruler") { drag = null; draw(); return; }
    const wasPoint = drag && drag.type === "point";
    drag = null; draw();
    if (wasPoint) renderDevs();                                     // its row now shows the "moved by hand" mark
  }
  cv.addEventListener("pointerup", endDrag);
  cv.addEventListener("pointercancel", endDrag);

  /* Positioning radars: sensors that report targets. Their marker is their Wi-Fi device's when they are one. */
  function radarAt(p) {
    for (const [name, n] of Object.entries(st.csi || {})) {
      if (!("targets" in n)) continue;
      const onDev = n.on_device;
      if ((onDev && p.kind === "anchors" && p.key === n.mac) || (!onDev && p.kind === "csi" && p.key === name)) return { name, key: n.mac || name };
    }
    return null;
  }
  function radarPos(name) {
    const n = st.csi[name], p = n.on_device ? (ed.anchors[n.mac] || ed.auto.anchors[n.mac]) : (ed.csi[name] || ed.auto.csi[name]);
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
    q("peRadarScale").textContent = planUpm() ? "" : "Set the plan's scale with the ruler (bottom right of the plan) so MIRA can turn the radar's distances into places on the plan.";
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

  function nextName() {
    const used = new Set(ed.rooms.map((r) => r.name));
    const z = Object.keys(st.zones).find((n) => !used.has(n));
    if (z) return z;
    let i = 1; while (used.has("Room " + i)) i++;
    return "Room " + i;
  }
  function addRoom(r) {
    ed.rooms.push({ name: nextName(), ...r, floor: ed.floor });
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
    if (r) nameIn.value = r.name;
    const placed = new Set(ed.rooms.map((x) => x.name));
    q("peZones").innerHTML = Object.keys(st.zones).length ? "" : '<li class="todo"><span>○</span>No devices yet<small>add them in Settings → Devices</small></li>';
    q("peZones").innerHTML += Object.keys(st.zones).map((z) => {
      const n = Object.values(st.anchors).filter((a) => a.zone === z).length;
      return `<li class="${placed.has(z) ? "ok" : "todo"}"><span>${placed.has(z) ? "✓" : "○"}</span>${esc(z)}<small>${n} device${n === 1 ? "" : "s"}${placed.has(z) ? "" : " · not on plan"}</small></li>`;
    }).join("");
    const unknown = ed.rooms.filter((x) => !st.zones[x.name]).map((x) => x.name);
    q("peLabels").textContent = unknown.length ? `A room shows presence when it has devices. ${unknown.length} other room${unknown.length === 1 ? " is a label" : "s are labels"}.` : "";
    q("peLabels").title = unknown.join(", ");
    renderDevs();
    draw();
  }
  /* The device list: show or hide each marker, put it on the floor shown, pick it to find it on the plan. */
  const EYE = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><path d="M4 4l16 16"/></svg>';
  const HAND = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6-5.3-6-10a6 6 0 0 1 12 0c0 4.7-6 10-6 10z"/><circle cx="12" cy="11" r="2"/><path d="M19 4l2 2M21 4l-2 2"/></svg>';
  const CUBE = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 2l9 5v10l-9 5-9-5V7z"/><path d="M3 7l9 5 9-5M12 12v10"/></svg>';
  const AUTO = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/><circle cx="12" cy="12" r="4"/></svg>';
  const KIND_LABEL = { aps: "Access point", anchors: "Wi-Fi device", csi: "Sensor" };
  const ptFloor = (p) => (p.kind === "aps" ? apFloor(p.key) : devFloor(p.key, p.zone));
  /* Put a device on floor f. A height that came from the 3D model is a height in the house, so
   * it is kept there: its metres above the floor change by the floors' difference (a device the
   * model put on the wrong floor, moved to the right one, kept the old number and floated a
   * storey too high). A height typed by hand means "above this floor" and stays as typed. */
  function putOnFloor(kind, key, f, zone) {
    const id = kind + ":" + key, was = kind === "aps" ? apFloor(key) : devFloor(key, zone);
    if (kind === "aps") { if (f) ed.apFloors[key] = f; else delete ed.apFloors[key]; } else ed.devFloors[key] = f;
    const h = ed.heights[id], a = ed.floors[was], b = ed.floors[f];
    if (h == null || was === f || !ed.frame || !a || !b || !ed.modelIds.has(id) || ed.typedZ.has(id)) return;
    const unit = ed.frame[2] > 200 ? 100 : 1;
    ed.heights[id] = Math.round(Math.min(50, Math.max(0, h + (a.y - b.y) / unit)) * 100) / 100;
  }
  function renderDevs() {
    const all = allPoints(), many = ed.floors.length > 1;
    const nameOf = (p) => p.label.split(" · ")[0];
    const find = (q("peDevFind").value || "").trim().toLowerCase();
    const sorted = all.filter((p) => !find || [nameOf(p), p.zone || "", KIND_LABEL[p.kind]].join(" ").toLowerCase().includes(find))
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: "base", numeric: true }));
    q("peDevCount").textContent = all.length ? `${all.length - all.filter((p) => ed.hidden.has(p.kind + ":" + p.key)).length} of ${all.length} shown` : "";
    q("peDevs").innerHTML = sorted.map((p) => {
      const id = p.kind + ":" + p.key, shown = !ed.hidden.has(id);
      const name = p.label.split(" · ")[0];
      const fl = many ? `<select class="pe-fl" data-fl="${esc(id)}" title="Floor this device is on" aria-label="Floor of ${esc(name)}">${ed.floors.map((_, i) => `<option value="${i}"${i === ptFloor(p) ? " selected" : ""}>${esc(floorName(i))}</option>`).join("")}</select>` : "";
      const src = posSource(p.kind, p.key);
      const what = { hand: "Set by hand", model: "From the 3D model", auto: "Placed by MIRA" }[src];
      const mark = `<button class="pe-src ${src}" data-src="${esc(id)}" title="${what}. Click to change" aria-label="${what}: change where ${esc(name)}'s position comes from" aria-haspopup="dialog">${{ hand: HAND, model: CUBE, auto: AUTO }[src]}</button>`;
      return `<li class="${shown ? "" : "off"}${picked === p.key ? " picked" : ""}">
        <button class="pe-eye" data-eye="${esc(id)}" title="${shown ? "Hide on the plan" : "Show on the plan"}" aria-pressed="${shown}">${shown ? EYE : EYE_OFF}</button>
        <button class="pe-dev" data-pick="${esc(p.key)}" title="Find it on the plan"><b>${esc(name)}</b><small>${esc(KIND_LABEL[p.kind])}${p.zone ? " · " + esc(p.zone) : ""}</small></button>${mark}${fl}</li>`;
    }).join("") || `<li class="none">${all.length ? "No device matches" : "No devices yet"}</li>`;
  }
  /* Where a device's position comes from: moved by hand (or a pin kept from before, which the
   * model doesn't have), the 3D model, or MIRA's own placement in its room. */
  const SRC_COL = { auto: "#f87171", model: "#10b981", hand: null };   // hand: the theme's accent
  function posSource(kind, key) {
    const id = kind + ":" + key;
    if (ed.byHand.has(id)) return "hand";
    if (ed.autoIds.has(id)) return "auto";                           // the model has one, but MIRA's was chosen
    if (ed.modelIds.has(id)) return "model";
    return ed[kind] && ed[kind][key] ? "hand" : "auto";
  }
  q("peDevFind").addEventListener("input", () => renderDevs());
  for (const [c, svg] of [["auto", AUTO], ["model", CUBE], ["hand", HAND]]) q("peDevs").parentElement.querySelector(`.pe-legend .pe-src.${c}`).innerHTML = svg;
  q("peDevs").addEventListener("click", (e) => {
    const eye = e.target.closest("[data-eye]"), pick = e.target.closest("[data-pick]"), src = e.target.closest("[data-src]");
    if (src) { srcMenu(src.dataset.src, src); return; }
    if (eye) { const id = eye.dataset.eye; if (ed.hidden.has(id)) ed.hidden.delete(id); else ed.hidden.add(id); }
    else if (pick) {
      picked = picked === pick.dataset.pick ? null : pick.dataset.pick;
      const p = allPoints().find((x) => x.key === picked);
      if (p) {
        ed.hidden.delete(p.kind + ":" + p.key);
        const sp = T(p.x, p.y);                                    // zoomed in: bring it to the middle
        if (zoom.z > 1 && (sp.x < 40 || sp.y < 40 || sp.x > view.W - 40 || sp.y > view.H - 40)) setZoom(zoom.z, zoom.x + view.W / 2 - sp.x, zoom.y + view.H / 2 - sp.y);
      }
    } else return;
    renderDevs(); draw();
  });
  q("peDevs").addEventListener("change", (e) => {                   // floor menu: put the device on that floor
    const fl = e.target.closest("[data-fl]"); if (!fl) return;
    e.stopPropagation();
    const [kind, ...rest] = fl.dataset.fl.split(":"), key = rest.join(":"), p = allPoints().find((x) => x.kind === kind && x.key === key), f = +fl.value;
    if (!p) return;
    if (!ed[kind][key]) { const c = clampPt(p); ed[kind][key] = [c.x, c.y]; }
    ed.byHand.add(kind + ":" + key);   // keep it where it stands (inside the plan): its room may not be on that floor
    putOnFloor(kind, key, f, p.zone);
    recalcAuto(); renderDevs(); draw();
  });
  /* Display menu */
  for (const [k, id] of [["rooms", "peRoomsChk"], ["names", "peNamesChk"], ["away", "peAwayChk"]]) {
    q(id).checked = show[k];
    q(id).addEventListener("change", (e) => { e.stopPropagation(); show[k] = e.target.checked; try { localStorage.setItem("mira.pe." + k, show[k] ? "1" : "0"); } catch (err) { /* private mode */ } draw(); });
  }
  const dispMenu = (open) => { q("peDispMenu").hidden = !open; q("peDispBtn").setAttribute("aria-expanded", String(open)); fitPop(q("peDispMenu")); };
  q("peDispBtn").addEventListener("click", () => dispMenu(q("peDispMenu").hidden));
  document.addEventListener("pointerdown", (e) => { if (!q("peDispMenu").hidden && !e.target.closest("#peDispMenu, #peDispBtn")) dispMenu(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !q("peDispMenu").hidden) { e.stopPropagation(); dispMenu(false); q("peDispBtn").focus(); } }, true);
  /* Where a device's position comes from, chosen in its menu (the icon in the list):
   * MIRA's own placement in its room, the 3D model's, or set by hand (typed X, Y, Z or a
   * click on the plan). Switching to MIRA's or the model's is saved at once when nothing
   * else waits for Save. */
  const splitId = (id) => { const [kind, ...rest] = id.split(":"); return [kind, rest.join(":")]; };
  const pointOf = (id) => { const [kind, key] = splitId(id); return allPoints().find((p) => p.kind === kind && p.key === key); };
  const DEF_Z = (id) => { const [kind, key] = splitId(id); return kind === "aps" ? (((st.radios || {})[key] || {}).kind === "gateway" ? 0 : 2.5) : kind === "csi" ? 0.2 : 0.8; };
  async function setSource(id, src) {
    if (!ed) return;
    const untouched = JSON.stringify(layoutBody()) === base;
    const [kind, key] = splitId(id), p = pointOf(id), name = p ? p.label.split(" · ")[0] : key;
    if (src === "hand") {                                       // pinned where it stands now, on its floor
      if (p && !ed[kind][key]) { const c = clampPt(p); ed[kind][key] = [c.x, c.y]; }
      if (p && ed.floors.length) { const f = ptFloor(p); if (kind === "aps") { if (f) ed.apFloors[key] = f; else delete ed.apFloors[key]; } else ed.devFloors[key] = f; }
      ed.byHand.add(id); ed.autoIds.delete(id);
      recalcAuto(); updatePanel(); markSrc(id); fillHand(id);
      say(`${name}: set by hand. Type where it is, drag it, or click the plan. Save to keep.`);
      return;
    }
    delete ed[kind][key]; ed.byHand.delete(id); delete ed.heights[id];
    if (kind === "aps") delete ed.apFloors[key]; else delete ed.devFloors[key];
    let what;
    if (src === "auto") {
      if (ed.modelIds.has(id)) ed.autoIds.add(id); else ed.autoIds.delete(id);
      what = `${name} is placed by MIRA, in its room`;
    } else {
      ed.autoIds.delete(id); what = `${name} is where MIRA places it: the 3D model has no position for it`;
      if (ed.model && ed.frame) {
        try { const got = await placeFromModel(await loadedModelInfo(), id); if (got.placed && got.placed.length) what = `${name} is where the 3D model puts it`; }
        catch (err) { console.warn(err); }
      }
    }
    recalcAuto(); updatePanel(); srcMenu(null);
    if (untouched && await save()) say(`${what}. Saved.`); else say(`${what}. Save to keep.`);
  }
  /* the menu, next to the icon that opened it (null closes it) */
  let srcFor = null;
  function srcMenu(id, btn) {
    const box = q("peSrcMenu");
    if (!id || (srcFor === id && !box.hidden)) { box.hidden = true; srcFor = null; return; }
    srcFor = id;
    const p = pointOf(id); if (!p) return;
    const cur = posSource(p.kind, p.key);
    q("peSrcName").textContent = p.label.split(" · ")[0];
    markSrc(id);
    const inModel = ed.modelIds.has(id), mb = box.querySelector('[data-src="model"]');
    mb.disabled = !inModel;
    q("peSrcModelNote").textContent = !ed.model ? "no 3D model imported" : inModel ? "where the model puts it" : "the 3D model has no position for it";
    q("peHandBox").hidden = cur === "auto";                 // from the model: its X, Y, Z shown, read-only
    if (cur !== "auto") fillHand(id);
    box.hidden = false; srcAnchor = btn;
    const r = btn.getBoundingClientRect(), w = box.offsetWidth;
    box.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.right - w)) + "px";
    fitPop(box, btn);
  }
  let srcAnchor = null;
  // the menu's tick follows the device's current source (also after a choice made in it)
  function markSrc(id) {
    const p = pointOf(id); if (!p || srcFor !== id) return;
    const cur = posSource(p.kind, p.key);
    q("peSrcMenu").querySelectorAll("[data-src]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.src === cur)));
  }
  // X and Y in metres from the plan's top-left corner when the plan has a scale, else in plan units
  function fillHand(id) {
    if (srcFor !== id) return;
    const p = pointOf(id); if (!p) return;
    const grew = q("peHandBox").hidden; q("peHandBox").hidden = false;
    if (grew && srcAnchor && !q("peSrcMenu").hidden) fitPop(q("peSrcMenu"), srcAnchor);
    const upm = planUpm(), f = upm ? 1 / upm : 1, d = upm ? 2 : 1;
    for (const [inp, v] of [["peX", p.x], ["peY", p.y]]) if (document.activeElement !== q(inp)) q(inp).value = (v * f).toFixed(d);
    q("peHandBox").querySelectorAll(".u").forEach((u) => { u.textContent = upm ? "m" : ""; });
    const z = q("peZ"); z.placeholder = String(DEF_Z(id));
    if (document.activeElement !== z) z.value = ed.heights[id] != null ? ed.heights[id] : "";
    const fromModel = posSource(p.kind, p.key) === "model";
    ["peX", "peY", "peZ"].forEach((k) => { q(k).readOnly = fromModel; });
    q("pePlaceClick").hidden = fromModel;
    q("peXyzNote").textContent = fromModel
      ? "Where the 3D model puts it; Z is its height above its floor. Choose Set by hand to change it."
      : (upm ? "From the plan's top-left corner. " : "In plan units (the plan is " + Math.round(ed.size[0]) + " wide): set the scale with the ruler to use metres. ")
        + "Z: height above its floor, for the 3D view" + (upm ? "" : " once the plan has a scale") + "; empty for the usual height.";
  }
  function typedXY() {
    if (!srcFor) return;
    const [kind, key] = splitId(srcFor), upm = planUpm(), f = upm || 1;
    const x = parseFloat(q("peX").value), y = parseFloat(q("peY").value);
    if (!isFinite(x) || !isFinite(y)) return;
    const c = clampPt({ x: x * f, y: y * f });
    ed[kind][key] = [c.x, c.y]; ed.byHand.add(srcFor);
    if (kind === "aps") recalcAuto();
    draw();
  }
  q("peX").addEventListener("input", typedXY); q("peY").addEventListener("input", typedXY);
  q("peZ").addEventListener("input", () => {
    if (!srcFor) return;
    const v = parseFloat(q("peZ").value);
    if (q("peZ").value === "" || !isFinite(v)) delete ed.heights[srcFor]; else ed.heights[srcFor] = Math.min(50, Math.max(0, v));
    ed.typedZ.add(srcFor);                                     // typed: metres above its floor, whatever floor it moves to
  });
  q("peSrcMenu").addEventListener("click", (e) => { const b = e.target.closest("[data-src]"); if (b && !b.disabled && srcFor) setSource(srcFor, b.dataset.src); });
  for (const [c, svg] of [["auto", AUTO], ["model", CUBE], ["hand", HAND]]) q("peSrcMenu").querySelector(`.pe-src.${c}`).innerHTML = svg;
  // a click on the plan puts it there (on the floor shown)
  let placing = null;
  q("pePlaceClick").onclick = () => {
    placing = srcFor; q("peSrcMenu").hidden = true;
    const p = pointOf(placing);
    cv.style.cursor = "crosshair";
    say(`Click on the plan where ${p ? p.label.split(" · ")[0] : "it"} is${ed.floors.length ? ` (on ${floorName(ed.floor)})` : ""}. Esc to cancel.`);
  };
  function placeAt(pt) {
    const id = placing, [kind, key] = splitId(id), c = clampPt(pt);
    placing = null; cv.style.cursor = "";
    ed[kind][key] = [c.x, c.y]; ed.byHand.add(id); ed.autoIds.delete(id);
    const p = pointOf(id);
    if (ed.floors.length) putOnFloor(kind, key, ed.floor, p && p.zone);
    recalcAuto(); updatePanel(); say(`${p ? p.label.split(" · ")[0] : key} placed. Save to keep.`);
  }
  q("peDevsAll").addEventListener("click", () => { ed.hidden.clear(); renderDevs(); draw(); });
  q("peDevsNone").addEventListener("click", () => { for (const p of allPoints()) if (p.key !== picked) ed.hidden.add(p.kind + ":" + p.key); renderDevs(); draw(); });
  q("peZoomIn").addEventListener("click", () => zoomAt(view.W / 2, view.H / 2, 1.5));
  q("peZoomOut").addEventListener("click", () => zoomAt(view.W / 2, view.H / 2, 1 / 1.5));
  q("peZoomFit").addEventListener("click", () => { setZoom(1, 0, 0); draw(); });
  nameIn.addEventListener("input", () => { if (sel != null && ed.rooms[sel]) { ed.rooms[sel].name = nameIn.value; updatePanelSoft(); } });
  function updatePanelSoft() { const s = nameIn.selectionStart; updatePanel(); nameIn.setSelectionRange(s, s); }
  q("peDelRoom").onclick = () => { if (sel != null) { ed.rooms.splice(sel, 1); sel = null; updatePanel(); } };
  dlg.addEventListener("keydown", (e) => {
    if ((e.key === "Delete" || e.key === "Backspace") && sel != null && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      e.preventDefault(); ed.rooms.splice(sel, 1); sel = null; updatePanel();
    }
  });

  /* ---------- floors ---------- */
  function renderFloors() {
    const box = q("peFloors");
    box.hidden = ed.floors.length < 2;
    box.innerHTML = ed.floors.map((f, i) => `<button type="button" data-f="${i}" aria-pressed="${i === ed.floor}" title="Double-click to rename">${esc(f.name)}</button>`).join("");
    box.querySelectorAll("[data-f]").forEach((b) => {
      b.onclick = () => setFloor(+b.dataset.f);
      b.ondblclick = () => renameFloor(+b.dataset.f, b);
    });
  }
  function setFloor(i) {
    if (i === ed.floor) return;
    ed.floor = i; sel = null; selRadar = null;
    recalcAuto(); renderFloors(); updatePanel();
  }
  function renameFloor(i, b) {
    const inp = document.createElement("input");
    inp.value = ed.floors[i].name; inp.maxLength = 30; inp.className = "pe-floorname";
    b.replaceWith(inp); inp.focus(); inp.select();
    const done = (keep) => { if (keep && inp.value.trim()) ed.floors[i].name = inp.value.trim(); renderFloors(); updatePanel(); };
    inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); done(true); } else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(false); } };
    inp.onblur = () => done(true);
  }
  const addFloor = () => {
    const unit = ed.model && ed.frame && ed.frame[2] > 200 ? 100 : 1;   // the model's units: cm or m
    if (!ed.floors.length) { ed.floors = [{ name: "Floor 1", y: ed.frame ? ed.frame[3] : 0 }]; ed.rooms.forEach((r) => { r.floor = 0; }); }
    const last = ed.floors[ed.floors.length - 1];
    ed.floors.push({ name: `Floor ${ed.floors.length + 1}`, y: last.y + 3 * unit });
    while (ed.pics.length < ed.floors.length) ed.pics.push({ url: null, el: null, file: null });
    setFloor(ed.floors.length - 1); renderFloors();
    say(`${floorName(ed.floor)} added: import its picture, then draw its rooms. Double-click a floor's name to rename it.`);
  };
  const removeFloor = async () => {
    const i = ed.floor, n = ed.rooms.filter(onFloor).length;
    if (!(await askMira(`Remove ${floorName(i)}${n ? ` and its ${n} room${n === 1 ? "" : "s"}` : ""}?`, { ok: "Remove", danger: true }))) return;
    ed.rooms = ed.rooms.filter((r) => !onFloor(r));
    ed.rooms.forEach((r) => { if (r.floor > i) r.floor--; });
    for (const [k, f] of Object.entries(ed.apFloors)) { if (f === i) delete ed.apFloors[k]; else if (f > i) ed.apFloors[k] = f - 1; }
    for (const [k, f] of Object.entries(ed.devFloors)) { if (f === i) delete ed.devFloors[k]; else if (f > i) ed.devFloors[k] = f - 1; }
    ed.floors.splice(i, 1); ed.pics.splice(i, 1);
    if (ed.floors.length < 2) { ed.floors = []; ed.apFloors = {}; ed.devFloors = {}; ed.pics = ed.pics.slice(0, 1); ed.rooms.forEach((r) => { r.floor = 0; }); }
    ed.floor = Math.min(i, nFloors() - 1); sel = null;
    recalcAuto(); renderFloors(); updatePanel();
  };

  q("peAddRoom").onclick = () => {
    const [pw, ph] = ed.size, w = pw * 0.22, h = ph * 0.22;
    addRoom({ x: (pw - w) / 2, y: (ph - h) / 2, w, h });
  };
  /* Reset positions: every pin, floor choice and "placed by hand" mark goes; devices the 3D
   * model places go there, the others where MIRA places them. Saved at once when nothing
   * else waits for Save. */
  q("peReset").onclick = async () => {
    if (!(await askMira("Reset every device position? Devices go where the 3D model puts them; the others are placed automatically. Positions you set by hand are lost.", { ok: "Reset", danger: true }))) return;
    const untouched = JSON.stringify(layoutBody()) === base;
    ed.udr = null; ed.aps = {}; ed.anchors = {}; ed.csi = {}; ed.byHand.clear(); ed.autoIds.clear(); ed.heights = {}; ed.devFloors = {}; ed.apFloors = {};
    let note = "Devices are placed automatically.";
    if (ed.model && ed.frame) {
      say("Placing devices from the 3D model…");
      try { const got = await placeFromModel(await loadedModelInfo()); note = got.none ? `Devices are placed automatically (${got.none}).` : `${placedNote(got).trim()} The others are placed automatically.`; }
      catch (err) { console.warn(err); note = "Couldn't read the 3D model: devices are placed automatically."; }
    }
    recalcAuto(); updatePanel();
    if (untouched && await save()) say(note + " Saved."); else say(note + " Save to keep.");
  };

  /* ---------- image ---------- */
  const picked1 = (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ""; return f; };
  q("peFile").addEventListener("change", (e) => { const f = picked1(e); if (f) loadPicture(f); });
  q("peGlb").addEventListener("change", (e) => { const f = picked1(e); if (f) loadModel(f); });
  q("peAny").addEventListener("change", (e) => { const f = picked1(e); if (f) (/\.glb$/i.test(f.name) ? loadModel(f) : loadPicture(f)); });
  async function loadPicture(f) {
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
      if (ed.floors.length) {                                  // several floors share one plan: the picture fits this floor's frame
        Object.assign(pic(), { file: blob, el: im, url });
        const ratio = (h / w) / (ed.size[1] / ed.size[0]);
        updatePanel();
        say(`Picture loaded for ${floorName(ed.floor)}.` + (Math.abs(ratio - 1) > 0.08 ? " Its shape differs from the plan's, so it is stretched to fit: use pictures of the same frame for every floor." : " Save to keep it."));
        return;
      }
      const newH = Math.round((100 * h / w) * 100) / 100, ky = newH / ed.size[1], kx = 100 / ed.size[0];
      const scale = (p) => p && [p[0] * kx, p[1] * ky];
      ed.rooms.forEach((r) => { r.x *= kx; r.w *= kx; r.y *= ky; r.h *= ky; });
      ed.udr = scale(ed.udr);
      for (const k of ["anchors", "csi", "aps"]) for (const m of Object.keys(ed[k])) ed[k][m] = scale(ed[k][m]);
      for (const r of Object.values(ed.auto.radios || {})) r.p = scale(r.p);
      for (const k of ["anchors", "csi"]) for (const m of Object.keys(ed.auto[k])) ed.auto[k][m] = scale(ed.auto[k][m]);
      ed.auto.udr = scale(ed.auto.udr);
      ed.size = [100, newH]; Object.assign(pic(), { file: blob, el: im, url });
      resize(); say(ed.model ? "Picture loaded for the 2D view. The 3D view keeps your 3D model; remove it if it no longer matches."
        : "Picture loaded. Drag on it to draw each room, then Save.");
    } catch (err) { say("Couldn't read that picture.", true); }
  }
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
  async function loadModel(f) {
    if (!/\.glb$/i.test(f.name)) { say("Choose a .glb file (binary glTF).", true); return; }
    say("Reading 3D model…");
    try {
      const G = await import("./glb.js");
      const buf = await f.arrayBuffer();
      const root = await G.loadGLB(buf);
      const info = G.analyze(root), b = info.box;
      const W = b.maxX - b.minX, D = b.maxZ - b.minZ;
      if (!(W > 0 && D > 0)) throw new Error("empty model");
      const fl = info.floors || [];
      const pics = [];
      for (let i = 0; i < Math.max(1, fl.length); i++) {      // one top view per floor, all framed alike
        say(fl.length ? `Drawing a top view of ${fl[i].name} (${i + 1} of ${fl.length})…` : "Drawing a top view for the 2D plan…");
        const top = await G.topDown(root, b, 2048, fl.length ? G.floorCut(fl, i, b) : null);
        pics.push({ file: top.blob, url: URL.createObjectURL(top.blob), el: null });
      }
      const k = 100 / W, P = (x, z) => [(x - b.minX) * k, (z - b.minZ) * k];
      ed.size = [100, Math.round(D * k * 100) / 100];
      ed.model = "user"; ed.modelFile = new Blob([buf], { type: "model/gltf-binary" }); ed.frame = [b.minX, b.minZ, W, b.minY].map((v) => Math.round(v * 1000) / 1000);
      ed.floors = fl.map((f) => ({ name: f.name, y: f.y })); ed.floor = 0; ed.apFloors = {}; ed.devFloors = {};
      ed.pics = pics; pics.forEach((p) => loadImg(ed, p));
      ed.anchors = {}; ed.csi = {}; ed.aps = {}; ed.byHand = new Set(); ed.modelIds = new Set(); ed.autoIds = new Set(); ed.heights = {};   // a new model: its positions are the reference
      modelInfo = { key: ed.frame.join(",") + "|new", info };
      ed.udr = info.udr ? P(info.udr[0], info.udr[1]) : null;
      if (info.rooms.length) {
        ed.rooms = info.rooms.map((r) => {
          const pts = r.pts.map(([x, z]) => P(x, z));
          const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
          const x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) - x0 || 1, h = Math.max(...ys) - y0 || 1;
          return { name: matchZone(r.name), x: x0, y: y0, w, h, pts: pts.map(([x, y]) => [(x - x0) / w, (y - y0) / h]), floor: fl.length ? r.floor || 0 : 0 };
        });
        // the same name on two floors (a staircase): each gets its floor's name
        const count = {}; ed.rooms.forEach((r) => { count[r.name] = (count[r.name] || 0) + 1; });
        ed.rooms.forEach((r) => { if (count[r.name] > 1) r.name = `${r.name} (${floorName(r.floor)})`; });
      }
      const got = await placeFromModel(info);
      sel = null; recalcAuto(); renderFloors(); resize(); updatePanel();
      say(`3D model loaded${info.rooms.length ? ` with ${info.rooms.length} rooms` : ""}${fl.length ? ` on ${fl.length} floors` : ""}. ${placedNote(got)} Check the room names, then Save.`);
    } catch (err) { console.warn(err); say("Couldn't read that model: " + (err.message || err), true); }
  }
  /* Devices the 3D model places: a model can hold Home Assistant entities by id (an object
   * named `light.desk`, or the exporter's entity list). A device whose Home Assistant device
   * has one of them is pinned there, on the floor at that height. */
  async function placeFromModel(info, only = null) {     // only: "kind:key" of the one device to place
    const ents = info.entities || {}, fr = ed.frame;
    if (!fr || !Object.keys(ents).length) return { none: "no Home Assistant entities in the model" };
    let g;
    try { const r = await fetch("api/ha/groups", { cache: "no-store" }); g = await r.json(); if (!r.ok) throw new Error(g.error || r.status); }
    catch (err) { return { none: "Home Assistant could not be asked (" + (err.message || err) + ")" }; }
    const k = 100 / fr[2], unit = fr[2] > 200 ? 100 : 1;
    // the floor: the device's room when the model has it on one floor only; else its height,
    // an upper floor only 0.6 m above its slab (ceiling items of the floor below sit just
    // above it); else the rooms under it
    const floorAt = (e, p, zone) => {
      if (ed.floors.length < 2) return 0;
      const fz = [...new Set(ed.rooms.filter((r) => zone && (r.name === zone || r.name.startsWith(zone + " ("))).map((r) => r.floor || 0))];
      const up = fz.length === 1 && ed.floors[fz[0] + 1];   // the room's one floor, unless the entity stands a storey above it (a staircase)
      if (fz.length === 1 && !(e.y != null && up && e.y >= up.y + 0.6 * unit)) return fz[0];
      if (e.y != null) { let f = 0; ed.floors.forEach((x, i) => { if (!i || e.y >= x.y + 0.6 * unit) f = i; }); return f; }
      const r = ed.rooms.find((r) => p[0] >= r.x && p[0] <= r.x + r.w && p[1] >= r.y && p[1] <= r.y + r.h && (!r.pts || window.PresenceInPoly({ x: p[0], y: p[1] }, polyPts(r))));
      return r ? r.floor || 0 : 0;
    };
    // a model entity named after the device ("Server Room" -> camera.tapo_server_room_…),
    // only when exactly one entity of the model has that name in its id
    const slug = (n) => String(n).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
    const byName = (names) => {
      for (const n of names || []) {
        const s = slug(n); if (s.length < 6) continue;
        const hits = Object.keys(ents).filter((id) => id.split(".").slice(1).join(".").includes(s));
        if (hits.length === 1) return hits[0];
      }
      return null;
    };
    const placed = [], moved = [], kept = [];
    const put = (kind, key, list, name, floors, zone, names) => {
      const id = (list || []).find((x) => ents[x]) || byName(names); if (!id) return;
      if (only && only !== kind + ":" + key) return;
      ed.modelIds.add(kind + ":" + key);                                         // the model has a position for it
      if (ed.autoIds.has(kind + ":" + key)) return;                              // left where MIRA places it, by choice
      if (ed.byHand.has(kind + ":" + key)) { kept.push(name); return; }          // placed by hand: the person's choice wins
      const e = ents[id], c = clampPt({ x: (e.x - fr[0]) * k, y: (e.z - fr[1]) * k }), p = [c.x, c.y], f = floorAt(e, p, zone);
      const was = ed[kind][key], wasF = floors[key], id2 = kind + ":" + key, wasH = ed.heights[id2];
      ed[kind][key] = p;
      if (ed.floors.length >= 2) { if (f || kind !== "aps") floors[key] = f; else delete floors[key]; }
      // its height too, in metres above its floor: the middle of the object, where the 3D view
      // centres the device (the router stands on its height: its bottom)
      const gw = kind === "aps" && ((st.radios || {})[key] || {}).kind === "gateway", ey = gw ? e.y : e.cy;
      if (ey != null) {
        const base = ed.floors.length ? ed.floors[f].y : fr[3];
        ed.heights[id2] = Math.round(Math.min(50, Math.max(0, (ey - base) / unit)) * 100) / 100;
      }
      placed.push(name);
      if (!was || Math.hypot(was[0] - p[0], was[1] - p[1]) > 0.05 || wasF !== floors[key]
          || Math.abs((wasH ?? -1) - (ed.heights[id2] ?? -1)) > 0.02) moved.push(name);
    };
    const nm = g.names || {};
    for (const [mac, a] of Object.entries(st.anchors)) put("anchors", mac, (g.anchors || {})[mac], a.name || mac, ed.devFloors, a.zone, (nm.anchors || {})[mac] || [a.name]);
    for (const [name, n] of Object.entries(st.csi || {})) if (!n.on_device) put("csi", name, (g.sensors || {})[name], name, ed.devFloors, n.zone, (nm.sensors || {})[name] || [name]);
    for (const [mac, list] of Object.entries(g.aps || {})) if ((st.radios || {})[mac]) put("aps", mac, list, st.radios[mac].name || mac, ed.apFloors, "", []);
    return { placed, moved, kept };
  }
  /* The model already loaded, read once per editor session (it is cached by the browser). */
  let modelInfo = null;
  async function loadedModelInfo() {
    const key = (ed.frame || []).join(",") + "|" + (ed.modelFile ? "new" : ed.modelUrl);
    if (modelInfo && modelInfo.key === key) return modelInfo.info;
    if (!ed.modelFile && !ed.modelUrl) throw new Error("no saved 3D model");
    const G = await import("./glb.js");
    const root = await G.loadGLB(ed.modelFile ? await ed.modelFile.arrayBuffer() : ed.modelUrl);   // the versioned URL: never a cached older model
    modelInfo = { key, info: G.analyze(root) };
    return modelInfo.info;
  }
  const list4 = (a) => a.slice(0, 4).join(", ") + (a.length > 4 ? "…" : "");
  const placedNote = (got) => got.none ? `No device placed from the model: ${got.none}.`
    : (got.placed.length ? `${got.placed.length} device${got.placed.length === 1 ? "" : "s"} placed where the model puts them (${list4(got.placed)}).`
      : got.kept.length ? "" : "No device of MIRA's matched an entity in the model.")
      + (got.kept.length ? ` ${got.kept.length} placed by hand kept where you put ${got.kept.length === 1 ? "it" : "them"} (${list4(got.kept)}).` : "");
  const removeModel = () => { ed.model = null; ed.modelFile = null; ed.frame = null; ed.modelIds = new Set(); updatePanel(); say("3D model removed. The 3D view will use plain rooms. Save to keep."); };
  const removePicture = () => { Object.assign(pic(), { url: null, el: null, file: null }); updatePanel(); say("Picture removed. Rooms are kept. Save to keep."); };
  const loadSample = async () => {
    try {
      const lay = await (await fetch("api/layout/default", { cache: "no-store" })).json();
      const auto = ed.auto; ed = fromLayout(lay); ed.auto = auto; sel = null; renderFloors();
      ed.auto = autoPositions({ state: st, layout: lay });
      resize(); updatePanel(); say("Sample plan loaded. Save to keep it.");
    } catch (err) { say("Couldn't load the sample plan.", true); }
  };

  /* ---------- save ---------- */
  function layoutBody() {
    const r3 = (v) => Math.round(v * 1000) / 1000;
    return {
      image: ed.pics.some((p) => p.url || p.file) ? "user" : null, size: ed.size.map(r3),
      floors: ed.floors.length >= 2 ? ed.floors.map((f) => ({ name: f.name, y: r3(f.y) })) : undefined,
      room_floors: ed.floors.length >= 2 ? Object.fromEntries(ed.rooms.filter((r) => r.floor).map((r) => [r.name.trim(), r.floor])) : undefined,
      ap_floors: ed.floors.length >= 2 ? Object.fromEntries(Object.entries(ed.apFloors).filter(([, i]) => i > 0 && i < ed.floors.length)) : undefined,
      by_hand: ed.byHand.size ? [...ed.byHand] : undefined,
      auto_ids: ed.autoIds.size ? [...ed.autoIds] : undefined,
      heights: Object.keys(ed.heights).length ? Object.fromEntries(Object.entries(ed.heights).map(([k, v]) => [k, r3(v)])) : undefined,
      dev_floors: ed.floors.length >= 2 ? Object.fromEntries(Object.entries(ed.devFloors).filter(([, i]) => i >= 0 && i < ed.floors.length)) : undefined,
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
    const lay = layoutBody(); lay.image_url = pic().url; delete lay.model;
    if (lay.floors) lay.floors = lay.floors.map((f, i) => ({ ...f, image_url: (ed.pics[i] || {}).url }));
    ed.auto = autoPositions({ state: st, layout: lay, floor: ed.floor });
    ed.autoAll = { anchors: {}, csi: {} };                     // devices on the other floors: where those floors put them
    for (let i = 0; i < ed.floors.length; i++) if (i !== ed.floor) {
      const a = autoPositions({ state: st, layout: lay, floor: i });
      Object.assign(ed.autoAll.anchors, a.anchors); Object.assign(ed.autoAll.csi, a.csi);
    }
  }
  /* One piece of an upload. A stalled or dropped connection is retried, waiting longer
   * each time (a blip shows in under a minute, a slow uplink still finishes); an answer
   * from MIRA (an error status) is not: it would only say the same again. */
  async function sendPiece(url, body) {
    const WAIT = [45000, 90000, 120000], PAUSE = [700, 2000];
    for (let i = 0; ; i++) {
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), WAIT[i]);
      let r;
      try { r = await fetch(url, { method: "POST", headers: { "Content-Type": "model/gltf-binary" }, body, signal: ctl.signal }); }
      catch (err) {
        if (i + 1 >= WAIT.length) throw new Error(err.name === "AbortError" ? `no answer from MIRA within ${WAIT[i] / 1000} s` : "network error");
        await new Promise((ok) => setTimeout(ok, PAUSE[i])); continue;
      } finally { clearTimeout(timer); }
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `model upload failed (HTTP ${r.status})`);
      return;
    }
  }
  // true when saved; false with the reason shown in the editor
  async function save() {
    const names = ed.rooms.map((r) => r.name.trim());
    if (names.some((n) => !n)) { say("Every room needs a name.", true); return false; }
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) { say(`Two rooms are named “${dup}”. Names must be unique.`, true); return false; }
    const btn = q("peSave"); btn.disabled = true; say("Saving…");
    try {
      for (const [i, p] of ed.pics.entries()) {
        if (!p.file || i >= nFloors()) continue;
        if (ed.floors.length) say(`Uploading the picture of ${floorName(i)}…`);
        const r = await fetch(i ? `api/floorplan?floor=${i}` : "api/floorplan", { method: "POST", headers: { "Content-Type": p.file.type || "image/jpeg" }, body: p.file });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `picture upload failed (HTTP ${r.status})`);
      }
      if (ed.modelFile) {
        // in 8 MB pieces: Home Assistant's add-on proxy refuses one request above ~16 MB (VESTA does the same)
        const f = ed.modelFile, PART = 8 * 1024 * 1024;
        for (let off = 0; off < f.size; off += PART) {
          say(`Uploading 3D model… ${Math.round(100 * off / f.size)}%`);
          await sendPiece(`api/model?offset=${off}&total=${f.size}`, f.slice(off, off + PART));
        }
      }
      const body = layoutBody();
      const r = await fetch("api/layout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "save failed");
      ed.pics.forEach((p) => { p.file = null; }); ed.modelFile = null; base = JSON.stringify(layoutBody());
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
    dirty: () => !!(ed && (ed.pics.some((p) => p.file) || ed.modelFile || JSON.stringify(layoutBody()) !== base)),
    save,
  };

  /* ---------- ruler: the plan's scale from a known distance ----------
   * A line on the plan (5 m long by the scale MIRA has, or a guess without one): drag its
   * ends or the line itself, click its length to say how long it really is. That sets the
   * plan's width in metres (meters_wide), which turns radar distances into places. */
  show.ruler = pref("ruler", true);
  const RULER_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17L17 3l4 4L7 21z"/><path d="M7 13l2 2M10 10l2 2M13 7l2 2"/></svg>';
  q("peRuler").innerHTML = RULER_SVG;
  const rulerUpm = () => planUpm() || ed.size[0] / 20;          // no scale yet: guess a 20 m wide plan
  function rulerDefault() {
    const len = 5 * rulerUpm() * view.sc * zoom.z;              // 5 m on screen
    const zb = q("peZoomFit").getBoundingClientRect(), cr = cv.getBoundingClientRect();
    const right = view.W - 20, y = Math.min(view.H - 64, zb.top - cr.top - 22);
    const b = inv(right, y), a = inv(Math.max(20, right - len), y);
    ed.ruler = { a, b };
  }
  function setRuler(onOff) {
    show.ruler = onOff;
    try { localStorage.setItem("mira.pe.ruler", onOff ? "1" : "0"); } catch (err) { /* private mode */ }
    q("peRuler").setAttribute("aria-pressed", String(onOff));
    if (onOff && !ed.ruler) rulerDefault();
    if (!onOff) rulerBox(false);
    draw();
  }
  q("peRuler").onclick = () => setRuler(!show.ruler);
  const rulerLen = () => Math.hypot(ed.ruler.b.x - ed.ruler.a.x, ed.ruler.b.y - ed.ruler.a.y);   // plan units
  let rulerLabel = null;                                        // where its length is drawn (screen)
  function rulerHit(m) {
    const A = T(ed.ruler.a.x, ed.ruler.a.y), B = T(ed.ruler.b.x, ed.ruler.b.y);
    if (rulerLabel && m.x >= rulerLabel.x && m.x <= rulerLabel.x + rulerLabel.w && m.y >= rulerLabel.y && m.y <= rulerLabel.y + rulerLabel.h) return "label";
    if (Math.hypot(m.x - A.x, m.y - A.y) < 11) return "a";
    if (Math.hypot(m.x - B.x, m.y - B.y) < 11) return "b";
    const L2 = (B.x - A.x) ** 2 + (B.y - A.y) ** 2, t = L2 ? Math.max(0, Math.min(1, ((m.x - A.x) * (B.x - A.x) + (m.y - A.y) * (B.y - A.y)) / L2)) : 0;
    return Math.hypot(m.x - (A.x + t * (B.x - A.x)), m.y - (A.y + t * (B.y - A.y))) < 7 ? "line" : null;
  }
  function drawRuler(C) {
    const A = T(ed.ruler.a.x, ed.ruler.a.y), B = T(ed.ruler.b.x, ed.ruler.b.y), ang = Math.atan2(B.y - A.y, B.x - A.x);
    const nx = -Math.sin(ang) * 7, ny = Math.cos(ang) * 7;
    ctx.lineCap = "round";
    for (const [w, col] of [[6, hexA("#000000", 0.45)], [2.5, "#fbbf24"]]) {
      ctx.strokeStyle = col; ctx.lineWidth = w; ctx.beginPath();
      ctx.moveTo(A.x, A.y); ctx.lineTo(B.x, B.y);
      for (const P of [A, B]) { ctx.moveTo(P.x - nx, P.y - ny); ctx.lineTo(P.x + nx, P.y + ny); }
      ctx.stroke();
    }
    for (const P of [A, B]) { ctx.beginPath(); ctx.arc(P.x, P.y, 5, 0, Math.PI * 2); ctx.fillStyle = "#fbbf24"; ctx.fill(); ctx.strokeStyle = "#111"; ctx.lineWidth = 1.5; ctx.stroke(); }
    ctx.lineCap = "butt";
    const upm = planUpm(), m = rulerLen() / (upm || rulerUpm());
    const txt = upm ? `${m < 10 ? m.toFixed(2) : m.toFixed(1)} m` : `≈ ${m.toFixed(1)} m · click to set`;
    ctx.font = "600 12px system-ui,sans-serif"; ctx.textAlign = "center";
    const tw = ctx.measureText(txt).width, mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2 - 18;
    rulerLabel = { x: mx - tw / 2 - 8, y: my - 11, w: tw + 16, h: 22 };
    ctx.fillStyle = "#fbbf24"; ctx.beginPath(); ctx.roundRect(rulerLabel.x, rulerLabel.y, rulerLabel.w, rulerLabel.h, 11); ctx.fill();
    ctx.fillStyle = "#111"; ctx.fillText(txt, mx, my + 4);
  }
  function rulerBox(open) {
    const box = q("peRulerBox");
    if (!open) { box.hidden = true; return; }
    const upm = planUpm(), auto = window.PlanUnitsPerMeter({ size: ed.size, model: ed.model, model_frame: ed.frame });
    q("peRulerLen").value = upm ? (rulerLen() / upm).toFixed(2) : "";
    q("peRulerModel").hidden = !(ed.metersWide && auto);
    q("peRulerNote").textContent = ed.metersWide ? `The plan is ${ed.metersWide.toFixed(1)} m wide${auto ? ` (the 3D model says ${(ed.size[0] / auto).toFixed(1)} m)` : ""}.`
      : auto ? `The scale comes from your 3D model (${(ed.size[0] / auto).toFixed(1)} m wide). Type a length only if it is wrong.`
        : "No scale yet: put the line on something you know (a wall, a door) and type its real length.";
    box.hidden = false;
    const r = rulerLabel || { x: view.W - 260, y: view.H - 140, w: 0, h: 0 };
    box.style.left = Math.max(8, Math.min(view.W - box.offsetWidth - 8, r.x + r.w / 2 - box.offsetWidth / 2)) + "px";
    box.style.top = Math.max(8, r.y - box.offsetHeight - 8) + "px";
    fitPop(box);
    q("peRulerLen").focus(); q("peRulerLen").select();
  }
  function rulerSet() {
    const v = parseFloat(q("peRulerLen").value), len = rulerLen();
    if (!(v > 0) || !(len > 0)) { q("peRulerNote").textContent = "Type the line's real length in metres."; return; }
    const w = ed.size[0] * v / len;
    if (w < 1 || w > 1000) { q("peRulerNote").textContent = `That makes the plan ${w.toFixed(1)} m wide: check the line and the length.`; return; }
    ed.metersWide = Math.round(w * 100) / 100;
    rulerBox(false); updateRadar(); draw();
    say(`Scale set: the plan is ${ed.metersWide.toFixed(1)} m wide. Save to keep.`);
  }
  q("peRulerSet").onclick = rulerSet;
  q("peRulerLen").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); rulerSet(); } });
  q("peRulerModel").onclick = () => { ed.metersWide = null; rulerBox(false); updateRadar(); draw(); say("Scale from the 3D model again. Save to keep."); };

  /* ---------- toolbar menus: Import (picture, 3D model, sample, remove) and floors ---------- */
  function menuOf(btn, box, fill, act) {
    const close = () => { box.hidden = true; q(btn).setAttribute("aria-expanded", "false"); };
    q(btn).addEventListener("click", () => {
      if (!box.hidden) { close(); return; }
      fill(); box.hidden = false; q(btn).setAttribute("aria-expanded", "true"); fitPop(box);
    });
    box.addEventListener("click", (e) => { const b = e.target.closest("[data-act]"); if (b && !b.disabled) { close(); act(b.dataset.act); } });
    document.addEventListener("pointerdown", (e) => { if (!box.hidden && !box.parentElement.contains(e.target)) close(); });
    return close;
  }
  const hasPic = () => !!(pic().url || pic().file);
  const closeImport = menuOf("peImportMore", q("peImportMenu"), () => {
    q("peAssets").textContent = [(hasPic() ? "Picture ✓" : "No picture") + (ed.floors.length ? ` (${floorName(ed.floor)})` : ""), ed.model ? "3D model ✓" : "no 3D model"].join(" · ");
    q("peImportMenu").querySelector('[data-act="nopic"]').disabled = !hasPic();
    q("peImportMenu").querySelector('[data-act="nomodel"]').disabled = !ed.model;
  }, (a) => ({ pic: () => q("peFile").click(), glb: () => q("peGlb").click(), sample: loadSample, nopic: removePicture, nomodel: removeModel })[a]());
  q("peImport").onclick = () => q("peAny").click();
  const closeFloor = menuOf("peFloorMore", q("peFloorMenu"), () => {
    const m = q("peFloorMenu"), many = ed.floors.length > 0;
    m.querySelector('[data-act="rename"]').disabled = !many;
    m.querySelector('[data-act="delfloor"]').disabled = !many;
    m.querySelector('[data-act="rename"]').textContent = many ? `Rename ${floorName(ed.floor)}` : "Rename the floor shown";
    m.querySelector('[data-act="delfloor"]').firstChild.textContent = many ? `Remove ${floorName(ed.floor)}` : "Remove the floor shown";
  }, (a) => {
    if (a === "addfloor") addFloor();
    else if (a === "delfloor") removeFloor();
    else if (a === "rename") { const b = q("peFloors").querySelector(`[data-f="${ed.floor}"]`); if (b) renameFloor(ed.floor, b); }
  });
  q("peAddFloor").onclick = addFloor;
  // Esc closes what is open here first (not the Settings window)
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !on()) return;
    const openOne = ["peImportMenu", "peFloorMenu", "peSrcMenu", "peRulerBox"].find((id) => !q(id).hidden);
    if (!openOne && !placing) return;
    e.preventDefault(); e.stopPropagation();
    if (placing) { placing = null; cv.style.cursor = ""; say(""); return; }
    if (openOne === "peImportMenu") closeImport(); else if (openOne === "peFloorMenu") closeFloor();
    else if (openOne === "peSrcMenu") srcMenu(null); else rulerBox(false);
  }, true);
  document.addEventListener("pointerdown", (e) => {
    if (!q("peSrcMenu").hidden && !e.target.closest("#peSrcMenu, [data-src]")) srcMenu(null);
    if (!q("peRulerBox").hidden && !e.target.closest("#peRulerBox") && e.target !== cv) rulerBox(false);
  });

  /* ---------- drawing ---------- */
  function draw() {
    if (!ed || !view) return;
    const C = { fg: cssv("--fg"), mut: cssv("--mut"), line: cssv("--line"), accent: cssv("--accent"), bg: cssv("--bg"), card: cssv("--card"), ok: cssv("--ok") || "#16a34a" };
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    ctx.clearRect(0, 0, view.W, view.H);
    const o = T(0, 0), e = T(ed.size[0], ed.size[1]);
    ctx.fillStyle = C.card; ctx.fillRect(o.x, o.y, e.x - o.x, e.y - o.y);
    if (pic().el) ctx.drawImage(pic().el, o.x, o.y, e.x - o.x, e.y - o.y);
    else {                                                     // grid when there's no picture
      ctx.strokeStyle = hexA(C.mut, 0.18); ctx.lineWidth = 1;
      for (let x = 0; x <= ed.size[0]; x += 5) { const a = T(x, 0), b = T(x, ed.size[1]); ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); }
      for (let y = 0; y <= ed.size[1]; y += 5) { const a = T(0, y), b = T(ed.size[0], y); ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); }
    }
    ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.strokeRect(o.x, o.y, e.x - o.x, e.y - o.y);

    ed.rooms.forEach((r, i) => {
      if (!onFloor(r)) return;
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
      if (show.rooms || on) {
        const tw = ctx.measureText(r.name || "(no name)").width;
        ctx.fillStyle = hexA(C.bg, 0.85); ctx.fillRect(lx + 4, ly + 4, tw + 10, 19);
        ctx.fillStyle = zone ? C.fg : C.mut; ctx.fillText(r.name || "(no name)", lx + 9, ly + 18);
      }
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
      const key = n.key || name, v = ed.radars[key], at = radarPos(name);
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
      const s = T(p.x, p.y), big = p.kind === "aps", hv = hover === p.key || picked === p.key || (drag && drag.p && drag.p.key === p.key);
      ctx.globalAlpha = p.away && !hv ? 0.35 : 1;
      if (picked === p.key) { ctx.beginPath(); ctx.arc(s.x, s.y, 17, 0, Math.PI * 2); ctx.strokeStyle = C.accent; ctx.lineWidth = 3; ctx.stroke(); }
      ctx.beginPath();
      if (big && p.radio === "gateway") ctx.roundRect(s.x - 7, s.y - 11, 14, 22, 6); else if (big) ctx.arc(s.x, s.y, 10, 0, Math.PI * 2); else if (p.kind === "csi") { for (let k = 0; k < 6; k++) { const ang = Math.PI / 6 + k * Math.PI / 3; ctx.lineTo(s.x + 8 * Math.cos(ang), s.y + 8 * Math.sin(ang)); } ctx.closePath(); }
      else ctx.arc(s.x, s.y, 7, 0, Math.PI * 2);
      // the colour says where its position comes from, as the icon in the device list does
      const col = ["anchors", "csi", "aps"].includes(p.kind) ? SRC_COL[posSource(p.kind, p.key)] || C.accent : C.accent;
      ctx.fillStyle = big ? col : C.bg; ctx.fill();
      ctx.strokeStyle = big ? "#fff" : col; ctx.lineWidth = 2; ctx.setLineDash(p.pinned || big ? [] : [3, 2]); ctx.stroke(); ctx.setLineDash([]);
      ctx.font = `${hv ? 600 : 500} 11px system-ui,sans-serif`; ctx.textAlign = "center";
      if (!hv && ((compact && !big) || p.away || !show.names)) continue;   // labels: off, other floors or phones, unless pointed at / picked
      const lw = ctx.measureText(p.label).width, ly = freeY(s.x, lw, s.y + 12, s.y - 28);
      ctx.fillStyle = hexA(C.bg, 0.85); ctx.fillRect(s.x - lw / 2 - 4, ly, lw + 8, 15);
      ctx.fillStyle = C.fg; ctx.fillText(p.label, s.x, ly + 11);
    }
    ctx.globalAlpha = 1;
    rulerLabel = null;
    if (show.ruler && ed.ruler) drawRuler(C);
  }

  new ResizeObserver(() => { if (on() && ed) resize(); }).observe(cv);

  /* The side panel's width: drag the bar (nearly shut hides it), double-click hides or shows
   * it, arrow keys on the focused bar. Kept on this device. */
  (function sideSplit() {
    const bar = q("peSplit"), body = bar.parentElement, side = body.querySelector(".pe-side"), MIN = 220;
    const max = () => body.clientWidth * 0.55;
    let last = 290;
    const set = (px, keep = true) => {
      body.classList.toggle("no-side", px === 0);
      if (px) { body.style.setProperty("--pe-side", Math.round(px) + "px"); last = px; }
      if (keep) try { localStorage.setItem("mira.pe.side", String(Math.round(px))); } catch (e) { /* private mode */ }
    };
    try { const v = localStorage.getItem("mira.pe.side"); if (v !== null) set(+v, false); } catch (e) { /* private mode */ }
    bar.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      e.preventDefault();
      try { bar.setPointerCapture(e.pointerId); } catch (err) { /* window listeners follow it */ }
      bar.classList.add("drag"); document.body.classList.add("splitting");
      const start = body.classList.contains("no-side") ? 0 : side.offsetWidth, x0 = e.clientX;
      let want = start, frame = 0, moved = false;
      const apply = (keep) => set(want < MIN * 0.6 ? 0 : Math.min(max(), Math.max(MIN, want)), keep);
      const move = (ev) => { if (ev.pointerId !== e.pointerId) return; want = start + x0 - ev.clientX; moved = moved || Math.abs(want - start) > 2; if (moved && !frame) frame = requestAnimationFrame(() => { frame = 0; apply(false); }); };
      const up = (ev) => {
        if (ev.pointerId !== e.pointerId) return;
        removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up); bar.removeEventListener("lostpointercapture", up);
        cancelAnimationFrame(frame); bar.classList.remove("drag"); document.body.classList.remove("splitting");
        if (moved) apply(true);
      };
      addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up); bar.addEventListener("lostpointercapture", up);
    });
    bar.addEventListener("dblclick", () => set(body.classList.contains("no-side") ? last : 0));
    bar.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const cur = body.classList.contains("no-side") ? 0 : side.offsetWidth, next = cur + (e.key === "ArrowLeft" ? 30 : -30);
      set(next < MIN ? (e.key === "ArrowLeft" ? MIN : 0) : Math.min(max(), next));
    });
  })();
})();
