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
  let mode = "devices";     // what the plan edits: "devices" or "rooms"
  let drawing = false;      // rooms: the next drag draws a new room (pendingName: the name it gets)
  let pendingName = null;
  let picked = null;        // the device open in the side panel (its key): ringed on the plan
  let srcFor = null;        // ... the same as "kind:key"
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
  // which rooms are drawn, and on which floor: the live view's own rule, on the plan being edited
  const planNow = () => window.PlanFloors({ floors: ed.floors, rooms: Object.fromEntries(ed.rooms.map((r) => [r.name, r])), room_floors: Object.fromEntries(ed.rooms.map((r) => [r.name, r.floor || 0])) });
  const zoneFloor = (z) => planNow().room(z);
  // the rooms of the floor shown that MIRA watches: name on the plan -> its name in MIRA
  const watchedHere = () => { const FL = planNow(); return new Map(Object.keys(st.zones).map((z) => [FL.on(z, ed.floor), z]).filter(([n]) => n)); };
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
    sel = null; selRadar = null; picked = srcFor = null; placing = null; drawing = false; ed.hidden = new Set(); setZoom(1, 0, 0);
    q("peOffer").hidden = true;
    fillZones(); renderFloors(); recalcAuto();
    base = JSON.stringify(layoutBody());
    undoStart();
    clearInterval(poll);
    poll = setInterval(async () => {
      if (!setDlg || !setDlg.open) { clearInterval(poll); return; }
      if (!on()) return;
      try { const d2 = await (await fetch("api/state", { cache: "no-store" })).json(); if (d2 && d2.state) { st = d2.state; draw(); } } catch (err) { /* offline */ }
    }, 2000);
    requestAnimationFrame(() => { resize(); show.ruler = false; q("peRuler").setAttribute("aria-pressed", "false"); updatePanel(); });
    if (ed.model && ed.frame) syncFromModel(ed);
  }
  /* Opening the editor with a model: when it has a better place for some devices (or newer floor
   * heights), a line offers to apply it. Nothing moves, and nothing is saved, by itself. */
  async function syncFromModel(mine) {
    try {
      const info = await loadedModelInfo();
      if (ed !== mine) return;                                        // closed or reopened meanwhile
      const got = await placeFromModel(info, null, true);
      if (ed !== mine) return;
      ed.newFloors = floorsFromModel(info, true);
      updatePanel();                                                  // the offer, and the rows' "from the 3D model" marks
    } catch (err) { console.warn("3D model placement", err); }
  }
  /* What the model would change for a device that follows it: "place", "height" or "" (nothing to
   * see). Compared with where the plan draws it now, pinned or not. */
  function modelDiff(id) {
    const at = (ed.modelAt || {})[id], p = at && pointOf(id);
    if (!p || ed.byHand.has(id) || ed.autoIds.has(id)) return "";
    if (Math.hypot(p.x - at.x, p.y - at.y) > 0.3 || (ed.floors.length > 1 && ptFloor(p) !== at.f)) return "place";
    return at.h != null && Math.abs((ed.heights[id] ?? DEF_Z(id)) - at.h) > 0.05 ? "height" : "";
  }
  /* The line above the plan: said only while something really differs, and what. */
  function paintOffer() {
    const ids = Object.keys(ed.modelAt || {}), by = (d) => ids.filter((id) => modelDiff(id) === d), names = (l) => list4(l.map((id) => nameOf(pointOf(id))));
    const place = by("place"), high = by("height"), out = [];
    if (place.length) out.push(`Your 3D model shows ${names(place)} in ${place.length > 1 ? "different places" : "a different place"}. Move ${place.length > 1 ? "them" : "it"} there?`);
    if (high.length === 1) out.push(`In your 3D model, ${names(high)} is ${ed.modelAt[high[0]].h.toFixed(1)} m above the floor. Use that height in the 3D view?`);
    else if (high.length) out.push(`Your 3D model knows how high ${names(high)} are. Use those heights in the 3D view?`);
    if (ed.newFloors) out.push("Your 3D model has newer floor heights. Use them?");
    q("peOfferText").textContent = out.join(" "); q("peOffer").hidden = !out.length || !!ed.offerOff;
  }
  // floor heights as the model gives them now, for the same floors; `ask`: only say whether they differ
  function floorsFromModel(info, ask = false) {
    const fl = info.floors || [], unit = ed.frame[2] > 200 ? 100 : 1;
    const moved = fl.length > 1 && fl.length === ed.floors.length && fl.some((f, i) => Math.abs(f.y - ed.floors[i].y) > 0.02 * unit);
    if (moved && !ask) fl.forEach((f, i) => { ed.floors[i].y = f.y; });
    return moved;
  }
  q("peOfferNo").onclick = () => { ed.offerOff = true; paintOffer(); };
  q("peOfferGo").onclick = async () => {
    const mine = ed;
    try {
      const info = await loadedModelInfo(); if (ed !== mine) return;
      floorsFromModel(info); ed.newFloors = false;
      const got = await placeFromModel(info); if (ed !== mine) return;
      recalcAuto(); updatePanel(); commit();
      say(got.none ? `Nothing applied: ${got.none}.` : "Applied. Save to keep, or Undo.");
    } catch (err) { say("Couldn't read the 3D model: " + (err.message || err), true); }
  };

  /* ---------- undo ----------
   * Every finished change (a drag, a choice, a typed value) is one step, back to the last save. */
  const past = [], future = [];
  let now_ = null;                                              // {key, snap}: the plan as it stands
  const KEEP = ["size", "floors", "floor", "apFloors", "devFloors", "rooms", "udr", "anchors", "csi", "aps", "model", "modelUrl", "frame", "radars", "metersWide", "heights"];
  const SETS = ["byHand", "modelIds", "typedZ", "autoIds"];
  const snapshot = () => ({ plain: clone(Object.fromEntries(KEEP.map((k) => [k, ed[k] ?? null]))), sets: Object.fromEntries(SETS.map((k) => [k, [...ed[k]]])),
    pics: ed.pics.map((p) => ({ ...p })), modelFile: ed.modelFile });
  const stateKey = () => JSON.stringify(layoutBody()) + "|" + ed.pics.map((p) => p.url || "").join("|") + "|" + (ed.modelFile ? ed.modelFile.size : "");
  function restore(x) {
    Object.assign(ed, clone(x.plain)); for (const k of SETS) ed[k] = new Set(x.sets[k]);
    ed.pics = x.pics.map((p) => ({ ...p })); ed.modelFile = x.modelFile;
    ed.pics.forEach((p) => { if (p.url && !p.el) loadImg(ed, p); });
  }
  function undoStart() { past.length = future.length = 0; now_ = { key: stateKey(), snap: snapshot() }; undoButtons(); }
  function undoButtons() { q("peUndo").disabled = !past.length; q("peRedo").disabled = !future.length; dispatchEvent(new Event("mira:plan")); }
  function commit() {
    if (!ed || !now_) return;
    const key = stateKey(); if (key === now_.key) return;
    past.push(now_); if (past.length > 100) past.shift();
    future.length = 0; now_ = { key, snap: snapshot() }; undoButtons();
  }
  function step(from, to) {
    commit(); if (!from.length) return;
    to.push(now_); now_ = from.pop(); restore(now_.snap);
    sel = null; placing = null; drawing = false;
    if (modelInfo && ed.model && ed.frame) ed.newFloors = floorsFromModel(modelInfo.info, true);
    if (srcFor && !pointOf(srcFor)) pickDev(null, false);
    say(""); recalcAuto(); renderFloors(); resize(); updatePanel(); undoButtons();
  }
  const undo = () => step(past, future), redo = () => { commit(); step(future, past); };
  // a phone shows the tools as a row of icons with their word under (app.css)
  for (const [id, d] of Object.entries({
    peUndo: '<path d="M8.5 5 4 9.5 8.5 14"/><path d="M4.5 9.5H14a5 5 0 0 1 0 10h-3"/>', peRedo: '<path d="M15.5 5 20 9.5 15.5 14"/><path d="M19.5 9.5H10a5 5 0 0 0 0 10h3"/>',
    peRuler: '<path d="M3 8.5h18v7H3zM7 8.5v3M11 8.5v4M15 8.5v3M19 8.5v3"/>', peDispBtn: '<path d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
    peFloorMore: '<path d="m12 3.5 9 4.8-9 4.8-9-4.8z"/><path d="m3.6 12.4 8.4 4.4 8.4-4.4M3.6 16.3l8.4 4.4 8.4-4.4"/>', peImportMore: '<path d="M12 4v10.5M7.5 10.5 12 15l4.5-4.5M4.5 15.5V20h15v-4.5"/>',
  })) q(id).querySelector(".ico").innerHTML = SVG(d);
  // a phone's list is under the plan: a pick there brings the plan back
  const planInView = () => { const s = cv.parentElement; if (s.getBoundingClientRect().top < q("peCanvas").closest(".st-body").getBoundingClientRect().top) s.scrollIntoView({ block: "start", behavior: "smooth" }); };
  q("peUndo").onclick = undo; q("peRedo").onclick = redo;
  // a change is finished when the pointer lifts, a field is left or a button was pressed
  const later = () => setTimeout(commit, 0);
  for (const ev of ["change", "click", "pointerup", "keyup"]) dlg.addEventListener(ev, (e) => { if (ev !== "keyup" || /^(Delete|Backspace|Enter)$/.test(e.key) && !/^INPUT$/.test(e.target.tagName)) later(); });
  document.addEventListener("keydown", (e) => {
    if (!on() || !ed || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "z" || /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName) && document.activeElement.type !== "radio" && document.activeElement.type !== "checkbox") return;
    e.preventDefault(); if (e.shiftKey) redo(); else undo();
  });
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
    const pad = r.width < 520 ? 10 : 16, [pw, ph] = ed.size;
    cv.parentElement.style.setProperty("--ar", String(pw / ph));   // on a phone the stage is as tall as the plan (app.css)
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
    const fit = q("peZoomFit"); if (fit) fit.hidden = zoom.z === 1;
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

  function hit(px, py) {                     // in the rooms mode: also the selected room's corners
    const rooms = mode === "rooms";
    if (!rooms) for (const p of points()) {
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
    if (e.shiftKey && mode !== "rooms") setMode("rooms");           // Shift + drag draws or moves a room from either mode
    const h = hit(m.x, m.y), pt = inv(m.x, m.y);
    if (placing) { placeAt(pt); return; }                         // "click on the plan to place it"
    if (!q("peRulerBox").hidden) rulerBox(false);
    if (show.ruler && ed.ruler && !drawing && !e.shiftKey) {      // the ruler: its ends, its line, its length
      const rh = rulerHit(m);
      if (rh === "label") { rulerBox(true); return; }
      if (rh) { cv.setPointerCapture(e.pointerId); drag = { type: "ruler", part: rh, start: pt, a0: { ...ed.ruler.a }, b0: { ...ed.ruler.b } }; return; }
    }
    cv.setPointerCapture(e.pointerId);
    if (drawing || (e.shiftKey && !h)) { drag = { type: "new", start: clampPt(pt), cur: clampPt(pt) }; sel = null; }
    else if (h && h.type === "point") drag = { type: "point", p: h.p, x0: m.x, y0: m.y };
    else if (h && h.type === "resize") drag = { type: "resize", i: h.i, corner: h.corner, r0: { ...ed.rooms[h.i] } };
    else if (h && h.type === "room" && (e.shiftKey || h.i === sel)) { sel = h.i; drag = { type: "move", i: h.i, start: pt, r0: { ...ed.rooms[h.i] } }; updatePanel(); }
    else drag = { type: "pan", x0: m.x, y0: m.y, zx: zoom.x, zy: zoom.y, click: h && h.type === "room" ? h.i : -1 };   // a drag moves the view; a click picks a room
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
      if (placing || drawing || e.shiftKey) { cv.style.cursor = "crosshair"; return; }
      const rh = show.ruler && ed.ruler ? rulerHit(m) : null;
      if (rh) { cv.style.cursor = rh === "label" ? "pointer" : rh === "line" ? "move" : "grab"; return; }
      const h = hit(m.x, m.y);
      cv.style.cursor = h && h.type === "point" ? "grab" : h && h.type === "resize" ? (h.corner === "nw" || h.corner === "se" ? "nwse-resize" : "nesw-resize")
        : h && h.type === "room" && mode === "rooms" ? (h.i === sel ? "move" : "pointer") : zoom.z > 1 ? "grab" : "default";
      const hv = h && h.type === "point" ? h.p.key : null;
      if (hv !== hover) { hover = hv; draw(); }
      return;
    }
    const [pw, ph] = ed.size;
    if (drag.type === "point") {
      if (!drag.moved && Math.hypot(m.x - drag.x0, m.y - drag.y0) < 4) return;    // a click opens it; it doesn't nudge it
      drag.moved = true;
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
        if (mode === "rooms") { sel = drag.click >= 0 ? drag.click : null; updatePanel(); } else if (srcFor) pickDev(null);
      }
      drag = null; cv.style.cursor = space ? "grab" : ""; draw(); return;
    }
    if (drag && drag.type === "new") {
      const a = drag.start, b = drag.cur, w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
      drawing = false; say("");
      if (w > 2 && h > 2) addRoom({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w, h }); else { pendingName = null; updatePanel(); }
    }
    if (drag && drag.type === "ruler") { drag = null; draw(); return; }
    const pt = drag && drag.type === "point" ? drag.p : null;
    drag = null; draw();
    if (pt) pickDev(pt.kind + ":" + pt.key);                        // its options, with where it now is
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
    q("peFacing").value = v ? v[0] : 0; q("peMirror").checked = !!(v && v[1]);
    q("peFacingVal").textContent = v ? `${Math.round(v[0])}°` : "";
    q("peRadarSet").hidden = !v; q("peRadarOn").hidden = !!v;
    q("peRadarScale").textContent = planUpm() ? "" : "Set the plan's scale first (above the plan), so MIRA can turn the radar's distances into places on it.";
  }
  function setFacing(deg, mirror) {
    if (!selRadar) return;
    const v = ed.radars[selRadar.key] || [0, 0];
    ed.radars[selRadar.key] = [((deg % 360) + 360) % 360, mirror == null ? v[1] : (mirror ? 1 : 0)];
    updateRadar(); draw();
  }
  q("peRadarOn").onclick = () => {                                // starts facing the router: a sensible guess
    const at = selRadar && radarPos(selRadar.name), u = ed.udr || ed.auto.udr;
    if (selRadar) setFacing(at && u ? Math.atan2(u[0] - at.x, -(u[1] - at.y)) * 180 / Math.PI : 0);
  };
  q("peFacing").addEventListener("input", (e) => setFacing(+e.target.value));
  q("peMirror").addEventListener("change", (e) => setFacing(+q("peFacing").value, e.target.checked));
  q("peRadarOff").onclick = () => { if (selRadar) { delete ed.radars[selRadar.key]; updateRadar(); draw(); } };

  function nextName() {
    const used = new Set(ed.rooms.map((r) => r.name)), FL = planNow();
    const z = Object.keys(st.zones).find((n) => !FL.drawn(n));
    if (z) return z;
    let i = 1; while (used.has("Room " + i)) i++;
    return "Room " + i;
  }
  function addRoom(r) {
    ed.rooms.push({ name: pendingName || nextName(), ...r, floor: ed.floor }); pendingName = null;
    sel = ed.rooms.length - 1;
    updatePanel();
    nameIn.focus(); nameIn.select();
  }

  /* ---------- side panel: the devices or the rooms, and the options of the one picked ---------- */
  function setMode(m) {
    mode = m; sel = null; drawing = false; placing = null; pickDev(null, false); say("");
    q("peMode").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
    updatePanel();
  }
  q("peMode").querySelectorAll("button").forEach((b) => { b.onclick = () => setMode(b.dataset.mode); });
  function updatePanel() {
    const r = mode === "rooms" && sel != null ? ed.rooms[sel] : null, dev = mode === "devices" && srcFor && pointOf(srcFor);
    q("peDevHome").hidden = mode !== "devices" || !!dev; q("peDevBox").hidden = !dev;
    q("peRoomHome").hidden = mode !== "rooms" || !!r; q("peRoomBox").hidden = !r;
    q("peAddRoom").setAttribute("aria-pressed", String(drawing));
    if (r) {
      if (document.activeElement !== nameIn || nameIn.value.trim() !== r.name.trim()) nameIn.value = r.name;
      const upm = planUpm(), zone = watchedHere().get(r.name), n = Object.values(st.anchors).filter((a) => a.zone === zone).length;
      q("peRoomNote").textContent = [upm ? `${(r.w / upm).toFixed(1)} × ${(r.h / upm).toFixed(1)} m.` : "", zone ? `${n} Wi-Fi device${n === 1 ? "" : "s"}.` : "No device watches it yet: the plan only shows its name.",
        "Drag it to move it, or a corner to resize it."].filter(Boolean).join(" ");
    }
    renderRooms(); fillDev(); renderDevs(); paintOffer(); draw();
  }
  // the rooms of the floor shown that devices watch, the watched ones not drawn anywhere, then those that are only a name
  function renderRooms() {
    const FL = planNow(), watched = watchedHere(), abc = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
    const here = ed.rooms.map((r, i) => ({ r, i })).filter((x) => onFloor(x.r)).sort((a, b) => abc(a.r.name, b.r.name)), missing = Object.keys(st.zones).filter((z) => !FL.drawn(z)).sort(abc);
    const points = allPoints(), many = (z) => points.filter((p) => p.zone === z).length;
    const row = (attr, name, right) => `<button type="button" class="row1" ${attr}><span class="nm">${esc(name || "(no name)")}</span><span class="mut">${right}</span></button>`;
    const count = (z) => { const n = many(z); return `${n}${devIcon("wifi", n === 1 ? "device" : "devices")}`; };
    const group = (title, rows) => (rows.length ? `<h4 class="grp">${title}</h4>` + rows.join("") : "");
    const drawn = (on) => here.filter(({ r }) => watched.has(r.name) === on);
    q("peZones").innerHTML = group("Watched", drawn(true).map(({ r, i }) => row(`data-room="${i}"`, r.name, count(watched.get(r.name)))))
      + group("Watched, not on the plan yet", missing.map((z) => row(`data-draw="${esc(z)}"`, z, count(z) + devIcon("draw"))))
      + group("No device yet", drawn(false).map(({ r, i }) => row(`data-room="${i}"`, r.name, "")));
  }
  q("peZones").addEventListener("click", (e) => {
    const b = e.target.closest("[data-room]"), d = e.target.closest("[data-draw]");
    if (b) { sel = +b.dataset.room; updatePanel(); } else if (d) startDrawing(d.dataset.draw);
    if (b || d) planInView();
  });
  q("peRoomBack").onclick = () => { sel = null; updatePanel(); };
  function startDrawing(name = null) {
    drawing = true; pendingName = name; sel = null; updatePanel();
    say(`Drag on the plan to draw ${name || "the room"}. Esc to cancel.`);
  }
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
  const nameOf = (p) => p.label.split(" · ")[0];
  // what it is, for its icon: a Wi-Fi device that is also a sensor shows as that sensor
  const typeOf = (p) => { if (p.kind === "aps") return "ap"; const n = Object.values(st.csi || {}).find((x) => x.key === p.key || x.mac === p.key); return !n ? "wifi" : DEV_ICON[n.type] ? n.type : n.kind === "csi" ? "csi" : "presence"; };
  function renderDevs() {
    const all = allPoints(), many = ed.floors.length > 1, find = (q("peDevFind").value || "").trim().toLowerCase();
    const list = all.filter((p) => !find || [nameOf(p), p.zone || "", KIND_LABEL[p.kind]].join(" ").toLowerCase().includes(find))
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: "base", numeric: true }));
    const line = (p) => {
      const id = p.kind + ":" + p.key, shown = !ed.hidden.has(id);
      return `<button type="button" class="row1 ${shown ? "" : "off"}" data-pick="${esc(id)}"><span class="nm">${devIcon(typeOf(p))}<span>${esc(nameOf(p))}</span></span>
        <span class="mut">${many && shown ? esc(floorName(ptFloor(p))) : ""}${shown ? "" : devIcon("hidden")}${devIcon(posSource(p.kind, p.key))}</span></button>`;
    };
    q("peDevsAll").textContent = all.some((p) => ed.hidden.has(p.kind + ":" + p.key)) ? "Show all" : "Hide all";
    q("peDevsAll").disabled = q("peReset").disabled = !all.length;
    // by room, as everywhere else; the access points last
    const groups = [...new Set(list.map((p) => p.zone || ""))].sort(byName);
    q("peDevs").innerHTML = groups.map((z) => `<h4 class="grp">${esc(z || "Access points")}</h4>` + list.filter((p) => (p.zone || "") === z).map(line).join("")).join("") || `<p class="mut">${all.length ? "No device matches." : "No devices yet."}</p>`;
  }
  /* Where a device's position comes from: moved by hand (or a pin kept from before, which the
   * model doesn't have), the 3D model, or MIRA's own placement in its room. */
  function posSource(kind, key) {
    const id = kind + ":" + key;
    if (ed.byHand.has(id)) return "hand";
    if (ed.autoIds.has(id)) return "auto";                           // the model has one, but MIRA's was chosen
    if (ed.modelIds.has(id) && modelDiff(id) !== "place") return "model";
    return ed[kind] && ed[kind][key] ? "hand" : "auto";
  }
  q("peDevFind").addEventListener("input", () => renderDevs());
  q("peDevs").addEventListener("click", (e) => { const b = e.target.closest("[data-pick]"); if (b) { pickDev(b.dataset.pick); planInView(); } });
  q("peDevBack").onclick = () => pickDev(null);
  /* Open one device's options (null: back to the list) and ring it on the plan. */
  function pickDev(id, paint = true) {
    const p = id && pointOf(id);
    srcFor = p ? id : null; picked = p ? p.key : null; selRadar = p ? radarAt(p) : null;
    if (p && paint) {
      ed.hidden.delete(id);
      const sp = T(p.x, p.y);                                    // zoomed in: bring it into view
      if (zoom.z > 1 && (sp.x < 40 || sp.y < 40 || sp.x > view.W - 40 || sp.y > view.H - 40)) setZoom(zoom.z, zoom.x + view.W / 2 - sp.x, zoom.y + view.H / 2 - sp.y);
    }
    if (paint) updatePanel();
  }
  function fillDev() {
    const p = srcFor && pointOf(srcFor); if (!p) return;
    const src = posSource(p.kind, p.key), inModel = ed.modelIds.has(srcFor);
    q("peSrcName").textContent = nameOf(p); q("peSrcSub").textContent = [KIND_LABEL[p.kind], p.zone].filter(Boolean).join(", ");
    q("peSrc").querySelectorAll("input").forEach((i) => { i.checked = i.value === src; if (i.value === "model") i.disabled = !inModel; });
    q("peSrcModelNote").textContent = !ed.model ? "no 3D model imported" : inModel ? "" : "the model has no position for it";
    q("peDevShow").checked = !ed.hidden.has(srcFor);
    q("peDevFloorRow").hidden = ed.floors.length < 2;
    q("peDevFloor").innerHTML = ed.floors.map((_, i) => `<option value="${i}"${i === ptFloor(p) ? " selected" : ""}>${esc(floorName(i))}</option>`).join("");
    fillHand(srcFor); updateRadar();
  }
  q("peDevShow").onchange = (e) => { if (e.target.checked) ed.hidden.delete(srcFor); else ed.hidden.add(srcFor); renderDevs(); draw(); };
  q("peDevFloor").onchange = (e) => {                              // put the device on that floor, where it stands
    const p = pointOf(srcFor), f = +e.target.value; if (!p) return;
    if (!ed[p.kind][p.key]) { const c = clampPt(p); ed[p.kind][p.key] = [c.x, c.y]; }
    ed.byHand.add(srcFor); ed.autoIds.delete(srcFor);
    putOnFloor(p.kind, p.key, f, p.zone);
    if (f !== ed.floor) setFloor(f); else { recalcAuto(); updatePanel(); }
  };
  /* Display menu */
  for (const [k, id] of [["rooms", "peRoomsChk"], ["names", "peNamesChk"], ["away", "peAwayChk"]]) {
    q(id).checked = show[k];
    q(id).addEventListener("change", (e) => { e.stopPropagation(); show[k] = e.target.checked; try { localStorage.setItem("mira.pe." + k, show[k] ? "1" : "0"); } catch (err) { /* private mode */ } draw(); });
  }
  const dispMenu = (open) => { q("peDispMenu").hidden = !open; q("peDispBtn").setAttribute("aria-expanded", String(open)); fitPop(q("peDispMenu")); };
  q("peDispBtn").addEventListener("click", () => dispMenu(q("peDispMenu").hidden));
  document.addEventListener("pointerdown", (e) => { if (!q("peDispMenu").hidden && !e.target.closest("#peDispMenu, #peDispBtn")) dispMenu(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !q("peDispMenu").hidden) { e.stopPropagation(); dispMenu(false); q("peDispBtn").focus(); } }, true);
  /* Where a device's position comes from, chosen in its options:
   * MIRA's own placement in its room, the 3D model's, or set by hand (dragged, typed or a
   * click on the plan). */
  const splitId = (id) => { const [kind, ...rest] = id.split(":"); return [kind, rest.join(":")]; };
  const pointOf = (id) => { const [kind, key] = splitId(id); return allPoints().find((p) => p.kind === kind && p.key === key); };
  const DEF_Z = (id) => { const [kind, key] = splitId(id); return kind === "aps" ? (((st.radios || {})[key] || {}).kind === "gateway" ? 0 : 2.5) : kind === "csi" ? 0.2 : 0.8; };
  async function setSource(id, src) {
    if (!ed) return;
    const [kind, key] = splitId(id), p = pointOf(id), name = p ? nameOf(p) : key;
    if (src === "hand") {                                       // pinned where it stands now, on its floor
      if (p && !ed[kind][key]) { const c = clampPt(p); ed[kind][key] = [c.x, c.y]; }
      if (p && ed.floors.length) { const f = ptFloor(p); if (kind === "aps") { if (f) ed.apFloors[key] = f; else delete ed.apFloors[key]; } else ed.devFloors[key] = f; }
      ed.byHand.add(id); ed.autoIds.delete(id);
      recalcAuto(); updatePanel(); commit(); say("");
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
    recalcAuto(); updatePanel(); commit(); say(`${what}.`);
  }
  q("peSrc").addEventListener("change", (e) => { if (srcFor) setSource(srcFor, e.target.value); });
  // X and Y in metres from the plan's top-left corner when the plan has a scale, else in plan units
  function fillHand(id) {
    if (srcFor !== id) return;
    const p = pointOf(id); if (!p) return;
    const upm = planUpm(), f = upm ? 1 / upm : 1, d = upm ? 2 : 1;
    for (const [inp, v] of [["peX", p.x], ["peY", p.y]]) if (document.activeElement !== q(inp)) q(inp).value = (v * f).toFixed(d);
    q("peHandBox").querySelectorAll(".u").forEach((u) => { u.textContent = upm ? "m" : ""; });
    const z = q("peZ"); z.placeholder = String(DEF_Z(id));
    if (document.activeElement !== z) z.value = ed.heights[id] != null ? ed.heights[id] : "";
    const src = posSource(p.kind, p.key), fromModel = src === "model";
    q("peHandBox").hidden = src === "auto";
    ["peX", "peY", "peZ"].forEach((k) => { q(k).readOnly = fromModel; });
    q("pePlaceClick").hidden = fromModel;
    q("peXyzNote").textContent = fromModel
      ? "Height is above its floor."
      : (upm ? "From the plan's top left corner. " : "In plan units (the plan is " + Math.round(ed.size[0]) + " wide): set the scale to use metres. ")
        + "Height is above its floor; leave it empty for the usual one.";
  }
  function typedXY() {
    if (!srcFor) return;
    const [kind, key] = splitId(srcFor), upm = planUpm(), f = upm || 1;
    const x = parseFloat(q("peX").value), y = parseFloat(q("peY").value);
    if (!isFinite(x) || !isFinite(y)) return;
    const c = clampPt({ x: x * f, y: y * f });
    ed[kind][key] = [c.x, c.y]; ed.byHand.add(srcFor); ed.autoIds.delete(srcFor);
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
  // a click on the plan puts it there (on the floor shown)
  let placing = null;
  q("pePlaceClick").onclick = () => {
    placing = srcFor;
    const p = pointOf(placing);
    cv.style.cursor = "crosshair";
    say(`Click on the plan where ${p ? nameOf(p) : "it"} is${ed.floors.length ? ` (on ${floorName(ed.floor)})` : ""}. Esc to cancel.`);
  };
  function placeAt(pt) {
    const id = placing, [kind, key] = splitId(id), c = clampPt(pt);
    placing = null; cv.style.cursor = "";
    ed[kind][key] = [c.x, c.y]; ed.byHand.add(id); ed.autoIds.delete(id);
    const p = pointOf(id);
    if (ed.floors.length) putOnFloor(kind, key, ed.floor, p && p.zone);
    recalcAuto(); updatePanel(); say("");
  }
  // one button: Show all while something is hidden, else Hide all
  q("peDevsAll").addEventListener("click", () => {
    const ids = allPoints().map((p) => p.kind + ":" + p.key);
    if (ids.some((id) => ed.hidden.has(id))) ed.hidden.clear(); else ids.forEach((id) => ed.hidden.add(id));
    renderDevs(); draw();
  });
  const zoomFit = () => { setZoom(1, 0, 0); draw(); };
  q("peZoomFit").addEventListener("click", zoomFit);
  document.addEventListener("keydown", (e) => {
    if (!on() || !view || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    if (e.key === "+" || e.key === "=") zoomAt(view.W / 2, view.H / 2, 1.5);
    else if (e.key === "-") zoomAt(view.W / 2, view.H / 2, 1 / 1.5);
    else if (e.key === "0") zoomFit();
  });
  nameIn.addEventListener("input", () => { if (sel != null && ed.rooms[sel]) { ed.rooms[sel].name = nameIn.value; updatePanel(); } });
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
    ed.floor = i; sel = null;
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

  q("peAddRoom").onclick = () => { if (drawing) { drawing = false; pendingName = null; say(""); updatePanel(); } else startDrawing(); };
  /* Reset positions: every pin, floor choice and "placed by hand" mark goes; devices the 3D
   * model places go there, the others where MIRA places them. Kept
   * once saved. */
  q("peReset").onclick = async () => {
    if (!(await askMira("Reset every device position? Devices go where the 3D model puts them; the others are placed automatically. Positions you set by hand are lost when you save.", { ok: "Reset", danger: true }))) return;
    ed.udr = null; ed.aps = {}; ed.anchors = {}; ed.csi = {}; ed.byHand.clear(); ed.autoIds.clear(); ed.heights = {}; ed.devFloors = {}; ed.apFloors = {};
    let note = "Devices are placed automatically.";
    if (ed.model && ed.frame) {
      say("Placing devices from the 3D model…");
      try { const got = await placeFromModel(await loadedModelInfo()); note = got.none ? `Devices are placed automatically (${got.none}).` : `${placedNote(got).trim()} The others are placed automatically.`; }
      catch (err) { console.warn(err); note = "Couldn't read the 3D model: devices are placed automatically."; }
    }
    recalcAuto(); updatePanel(); commit(); say(note + " Save to keep, or Undo.");
  };

  /* ---------- image ---------- */
  const picked1 = (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ""; return f; };
  q("peFile").addEventListener("change", (e) => { const f = picked1(e); if (f) loadPicture(f); });
  q("peGlb").addEventListener("change", (e) => { const f = picked1(e); if (f) loadModel(f); });
  const loadPicture = async (f) => { await readPicture(f); commit(); }, loadModel = async (f) => { await readModel(f); commit(); };
  async function readPicture(f) {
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
        : "Picture loaded. In Rooms, draw each room on it, then Save.");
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
  async function readModel(f) {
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
      ed.anchors = {}; ed.csi = {}; ed.aps = {}; ed.byHand = new Set(); ed.modelIds = new Set(); ed.autoIds = new Set(); ed.heights = {}; ed.modelAt = {}; ed.newFloors = false;   // a new model: its positions are the reference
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
  async function placeFromModel(info, only = null, dry = false) {     // only: "kind:key" of the one device to place; dry: just say what would move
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
    // where the model has it: {x, y, f, h}, h in metres above that floor (the middle of the object,
    // where the 3D view centres the device; the router stands on its height: its bottom)
    const noteAt = (kind, key, e, zone) => {
      const c = clampPt({ x: (e.x - fr[0]) * k, y: (e.z - fr[1]) * k }), f = floorAt(e, [c.x, c.y], zone);
      const gw = kind === "aps" && ((st.radios || {})[key] || {}).kind === "gateway", ey = gw ? e.y : e.cy;
      const h = ey == null ? null : Math.round(Math.min(50, Math.max(0, (ey - (ed.floors.length ? ed.floors[f].y : fr[3])) / unit)) * 100) / 100;
      (ed.modelAt ||= {})[kind + ":" + key] = { x: c.x, y: c.y, f, h };
    };
    const placed = [], moved = [], kept = [], before = dry ? snapshot() : null;
    const put = (kind, key, list, name, floors, zone, names) => {
      const id = (list || []).find((x) => ents[x]) || byName(names); if (!id) return;
      if (only && only !== kind + ":" + key) return;
      ed.modelIds.add(kind + ":" + key);                                         // the model has a position for it
      noteAt(kind, key, ents[id], zone);
      if (ed.autoIds.has(kind + ":" + key)) return;                              // left where MIRA places it, by choice
      if (ed.byHand.has(kind + ":" + key)) { kept.push(name); return; }          // placed by hand: the person's choice wins
      const id2 = kind + ":" + key, at = ed.modelAt[id2], f = at.f, was = ed[kind][key], p = [at.x, at.y];
      const wasF = floors[key], wasH = ed.heights[id2];
      ed[kind][key] = p;
      if (ed.floors.length >= 2) { if (f || kind !== "aps") floors[key] = f; else delete floors[key]; }
      if (at.h != null) ed.heights[id2] = at.h;
      placed.push(name);
      if (!was || Math.hypot(was[0] - p[0], was[1] - p[1]) > 0.05 || wasF !== floors[key]
          || Math.abs((wasH ?? -1) - (ed.heights[id2] ?? -1)) > 0.02) moved.push(name);
    };
    const nm = g.names || {};
    for (const [mac, a] of Object.entries(st.anchors)) put("anchors", mac, (g.anchors || {})[mac], a.name || mac, ed.devFloors, a.zone, (nm.anchors || {})[mac] || [a.name]);
    for (const [name, n] of Object.entries(st.csi || {})) if (!n.on_device) put("csi", name, (g.sensors || {})[name], name, ed.devFloors, n.zone, (nm.sensors || {})[name] || [name]);
    for (const [mac, list] of Object.entries(g.aps || {})) if ((st.radios || {})[mac]) put("aps", mac, list, st.radios[mac].name || mac, ed.apFloors, "", []);
    if (dry) { const ids = ed.modelIds; restore(before); ed.modelIds = ids; now_ = now_ && { ...now_, snap: snapshot() }; }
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
  const removeModel = () => { ed.model = null; ed.modelFile = null; ed.frame = null; ed.modelIds = new Set(); ed.modelAt = {}; ed.newFloors = false; updatePanel(); commit(); say("3D model removed. The 3D view will use plain rooms. Save to keep."); };
  const removePicture = () => { Object.assign(pic(), { url: null, el: null, file: null }); updatePanel(); commit(); say("Picture removed. Rooms are kept. Save to keep."); };
  const loadSample = async () => {
    try {
      const lay = await (await fetch("api/layout/default", { cache: "no-store" })).json();
      const auto = ed.auto; ed = fromLayout(lay); ed.auto = auto; ed.hidden = new Set(); sel = null; renderFloors();
      ed.auto = autoPositions({ state: st, layout: lay });
      resize(); updatePanel(); commit(); say("Sample plan loaded. Save to keep it.");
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
    say("Saving…");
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
      undoStart(); say("");
      if (typeof tick === "function") tick();
      return true;
    } catch (err) { say("Couldn't save: " + err.message, true); return false; }
  }
  addEventListener("mira:theme", () => { if (on() && ed) draw(); });
  if (setDlg) setDlg.addEventListener("close", () => { clearInterval(poll); ed = null; });
  window.MIRA_PLAN = {
    show: () => { if (!ed) open(); else requestAnimationFrame(resize); },   // the tab is shown
    dirty: () => !!(ed && (ed.pics.some((p) => p.file) || ed.modelFile || JSON.stringify(layoutBody()) !== base)),
    save,
    discard: () => { clearInterval(poll); ed = null; },          // the next show() reads the saved plan again
  };

  /* ---------- ruler: the plan's scale from a known distance ----------
   * A line on the plan (5 m long by the scale MIRA has, or a guess without one): drag its
   * ends or the line itself, click its length to say how long it really is. That sets the
   * plan's width in metres (meters_wide), which turns radar distances into places. */
  show.ruler = false;                                           // shown with "Set scale"
  const rulerUpm = () => planUpm() || ed.size[0] / 20;          // no scale yet: guess a 20 m wide plan
  function rulerDefault() {
    const len = 5 * rulerUpm() * view.sc * zoom.z;              // 5 m on screen
    const right = view.W - 20, y = view.H - 78;                 // above the Fit button
    const b = inv(right, y), a = inv(Math.max(20, right - len), y);
    ed.ruler = { a, b };
  }
  function setRuler(onOff) {
    show.ruler = onOff;
    q("peRuler").setAttribute("aria-pressed", String(onOff));
    if (onOff && !ed.ruler) rulerDefault();
    if (!onOff) rulerBox(false);
    draw();
    say(onOff ? "Put the line on something you know (a wall, a door), then click its length to type the real one." : "");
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
    for (const [w, col] of [[6, hexA(C.card, 0.8)], [2.5, C.fg]]) {
      ctx.strokeStyle = col; ctx.lineWidth = w; ctx.beginPath();
      ctx.moveTo(A.x, A.y); ctx.lineTo(B.x, B.y);
      for (const P of [A, B]) { ctx.moveTo(P.x - nx, P.y - ny); ctx.lineTo(P.x + nx, P.y + ny); }
      ctx.stroke();
    }
    for (const P of [A, B]) { ctx.beginPath(); ctx.arc(P.x, P.y, 5, 0, Math.PI * 2); ctx.fillStyle = C.fg; ctx.fill(); ctx.strokeStyle = C.card; ctx.lineWidth = 1.5; ctx.stroke(); }
    ctx.lineCap = "butt";
    const upm = planUpm(), m = rulerLen() / (upm || rulerUpm());
    const txt = upm ? `${m < 10 ? m.toFixed(2) : m.toFixed(1)} m` : `≈ ${m.toFixed(1)} m, click to set`;
    ctx.font = `600 13px ${FONT}`; ctx.textAlign = "center";
    const tw = ctx.measureText(txt).width, mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2 - 18;
    rulerLabel = { x: mx - tw / 2 - 8, y: my - 11, w: tw + 16, h: 22 };
    ctx.fillStyle = C.fg; ctx.beginPath(); ctx.roundRect(rulerLabel.x, rulerLabel.y, rulerLabel.w, rulerLabel.h, 4); ctx.fill();
    ctx.fillStyle = C.card; ctx.fillText(txt, mx, my + 4);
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
    setRuler(false); commit(); updatePanel(); say(`Scale set: the plan is ${ed.metersWide.toFixed(1)} m wide. Save to keep.`);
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
    q("peAssets").textContent = [(hasPic() ? "Picture" : "No picture") + (ed.floors.length ? ` (${floorName(ed.floor)})` : ""), ed.model ? "3D model" : "no 3D model"].join(" · ");
    q("peImportMenu").querySelector('[data-act="nopic"]').disabled = !hasPic();
    q("peImportMenu").querySelector('[data-act="nomodel"]').disabled = !ed.model;
  }, (a) => ({ pic: () => q("peFile").click(), glb: () => q("peGlb").click(), sample: loadSample, nopic: removePicture, nomodel: removeModel })[a]());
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
  // Esc closes what is open here first (not the Settings window)
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !on()) return;
    const openOne = ["peImportMenu", "peFloorMenu", "peRulerBox"].find((id) => !q(id).hidden);
    if (!openOne && !placing && !drawing && !srcFor && sel == null) return;
    e.preventDefault(); e.stopPropagation();
    if (placing || drawing) { placing = null; drawing = false; pendingName = null; drag = null; cv.style.cursor = ""; say(""); updatePanel(); return; }
    if (openOne === "peImportMenu") closeImport(); else if (openOne === "peFloorMenu") closeFloor();
    else if (openOne) rulerBox(false); else if (srcFor) pickDev(null); else { sel = null; updatePanel(); }
  }, true);
  document.addEventListener("pointerdown", (e) => {
    if (!q("peRulerBox").hidden && !e.target.closest("#peRulerBox") && e.target !== cv) rulerBox(false);
  });

  /* ---------- drawing ---------- */
  function halo(text, x, y, color, card) {                       // text readable over a picture, and not cut by the edge its marker is near
    if (ctx.textAlign === "center" && x > 0 && x < view.W) { const h = ctx.measureText(text).width / 2 + 4; x = Math.max(h, Math.min(view.W - h, x)); }
    ctx.lineWidth = 4; ctx.lineJoin = "round"; ctx.strokeStyle = card; ctx.strokeText(text, x, y); ctx.fillStyle = color; ctx.fillText(text, x, y);
  }
  /* A room's name inside its room: on several lines, then smaller, then cut. */
  function fitName(name, w, h) {
    const wide = (t) => ctx.measureText(t).width;
    for (const px of [14, 12, 11]) {
      ctx.font = `600 ${px}px ${FONT}`;
      const lines = [];
      for (const word of name.split(" ")) { const l = lines.length - 1; if (l >= 0 && wide(lines[l] + " " + word) <= w) lines[l] += " " + word; else lines.push(word); }
      if (lines.every((t) => wide(t) <= w) && (lines.length === 1 || lines.length * (px + 3) <= h)) return { lines, px };
    }
    let t = name; while (t.length > 1 && wide(t + "…") > w) t = t.slice(0, -1);
    return { lines: [t === name ? t : t.trimEnd() + "…"], px: 11 };
  }
  function draw() {
    if (!ed || !view) return;
    const C = { fg: cssv("--fg"), mut: cssv("--mut"), line: cssv("--line"), accent: cssv("--accent"), bg: cssv("--card"), card: cssv("--card"), spark: cssv("--spark") };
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

    const watched = watchedHere();
    ed.rooms.forEach((r, i) => {
      if (!onFloor(r)) return;
      const a = T(r.x, r.y), b = T(r.x + r.w, r.y + r.h), w = b.x - a.x, h = b.y - a.y;
      const zone = watched.has(r.name), on = i === sel, rm = mode === "rooms", col = rm ? (zone ? C.fg : C.mut) : C.mut;
      ctx.beginPath();
      let lx = a.x, ly = a.y;
      if (r.pts) {
        const P = polyPts(r).map((p) => T(p.x, p.y));
        P.forEach((p, k) => (k ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); ctx.closePath();
        const lp = window.PresenceLabelPoint(polyPts(r), r), sp = T(lp.x, lp.y);
        lx = sp.x; ly = sp.y;
      } else ctx.rect(a.x, a.y, w, h);
      ctx.fillStyle = hexA(col, on ? 0.2 : rm ? 0.07 : 0.03); ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = on ? 2.5 : rm ? 1.6 : 1; ctx.setLineDash(zone ? [] : [5, 4]); ctx.stroke(); ctx.setLineDash([]);
      if (on && r.pts) { ctx.strokeStyle = hexA(col, 0.5); ctx.lineWidth = 1; ctx.setLineDash([2, 3]); ctx.strokeRect(a.x, a.y, w, h); ctx.setLineDash([]); }
      if (show.rooms || on) {
        const { lines, px } = fitName(r.name || "(no name)", w - 14, h - 8), lh = px + 3;
        ctx.textAlign = r.pts ? "center" : "left";
        lines.forEach((t, k) => halo(t, r.pts ? lx : lx + 9, r.pts ? ly + 5 + (k - (lines.length - 1) / 2) * lh : ly + 19 + k * lh, zone ? C.fg : C.mut, C.card));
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
      ctx.fillStyle = hexA(C.spark, on ? 0.28 : 0.14); ctx.fill();
      ctx.strokeStyle = hexA(C.spark, on ? 1 : 0.6); ctx.lineWidth = 1.5; ctx.setLineDash(upm ? [] : [4, 4]); ctx.stroke(); ctx.setLineDash([]);
      if (!upm) continue;
      for (const t of n.targets || []) {
        const p = window.RadarToPlan(at, { facing: v[0], mirror: !!v[1] }, upm, t), sp = T(p.x, p.y);
        ctx.beginPath(); ctx.arc(sp.x, sp.y, 7, 0, Math.PI * 2); ctx.fillStyle = cssv("--score"); ctx.fill();
        ctx.strokeStyle = C.card; ctx.lineWidth = 2; ctx.stroke();
      }
    }

    const pts = points();
    const taken = pts.map((p) => { const q = T(p.x, p.y); return { x: q.x - 11, y: q.y - 11, w: 22, h: 22 }; });
    const freeY = (x, w, below, above, h = 15) => {
      for (const y of [below, above, below + 16, above - 16, below + 32]) {
        const r = { x: x - w / 2 - 4, y, w: w + 8, h };
        if (!taken.some((t) => r.x < t.x + t.w && r.x + r.w > t.x && r.y < t.y + t.h && r.y + r.h > t.y)) { taken.push(r); return y; }
      }
      return below;
    };
    const compact = view.W < 520;                               // phones: device names only on hover / drag
    for (const p of pts) {
      const s = T(p.x, p.y), big = p.kind === "aps", hv = hover === p.key || picked === p.key || (drag && drag.p && drag.p.key === p.key);
      ctx.globalAlpha = p.away && !hv ? 0.35 : mode === "rooms" ? 0.45 : 1;
      if (picked === p.key) { ctx.beginPath(); ctx.arc(s.x, s.y, 17, 0, Math.PI * 2); ctx.strokeStyle = C.accent; ctx.lineWidth = 3; ctx.stroke(); }
      ctx.beginPath();
      if (big) ctx.arc(s.x, s.y, 10, 0, Math.PI * 2); else if (p.kind === "csi") { for (let k = 0; k < 6; k++) { const ang = Math.PI / 6 + k * Math.PI / 3; ctx.lineTo(s.x + 8 * Math.cos(ang), s.y + 8 * Math.sin(ang)); } ctx.closePath(); }
      else ctx.arc(s.x, s.y, 7, 0, Math.PI * 2);
      // dashed: placed by MIRA, not pinned anywhere
      ctx.fillStyle = C.card; ctx.fill();
      ctx.strokeStyle = big ? C.fg : C.spark; ctx.lineWidth = 2.2; ctx.setLineDash(p.pinned || big ? [] : [3, 2.5]); ctx.stroke(); ctx.setLineDash([]);
      if (big) { ctx.beginPath(); ctx.arc(s.x, s.y, 3.5, 0, Math.PI * 2); ctx.fillStyle = C.fg; ctx.fill(); }
      ctx.font = `${hv ? 600 : 400} 13px ${FONT}`; ctx.textAlign = "center";
      if (!hv && (mode === "rooms" || compact || p.away || !show.names)) continue;   // labels: off, other floors or phones, unless pointed at / picked
      if (big) { apTag(ctx, p.label, s.x, freeY(s.x, apTagWidth(ctx, p.label), s.y + 13, s.y - 13 - AP_TAG_H, AP_TAG_H)); continue; }
      const lw = ctx.measureText(p.label).width, ly = freeY(s.x, lw, s.y + 12, s.y - 28);
      halo(p.label, s.x, ly + 12, C.fg, C.card);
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
    let last = 300;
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
      const move = (ev) => { if (ev.pointerId !== e.pointerId) return; want = start + ev.clientX - x0; moved = moved || Math.abs(want - start) > 2; if (moved && !frame) frame = requestAnimationFrame(() => { frame = 0; apply(false); }); };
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
      const cur = body.classList.contains("no-side") ? 0 : side.offsetWidth, next = cur + (e.key === "ArrowRight" ? 30 : -30);
      set(next < MIN ? (e.key === "ArrowRight" ? MIN : 0) : Math.min(max(), next));
    });
  })();
})();
