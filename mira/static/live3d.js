/* 3D live view: the same floor plan as the 2D view, as a rotatable scene.
 * Rooms are glass-walled tiles that glow orange on movement and green on
 * still presence; signal beams arc from the UDR to each device as streams of
 * light particles that swell and turn orange when disturbed; CSI nodes pulse;
 * figures walk or stand as room-status indicators (not a detected pose), except
 * where a positioning radar sees people: they stand or walk where it sees them.
 */
import * as THREE from "./vendor/three.module.min.js";
import { createNav } from "./nav3d.js";
import { CSS2DRenderer, CSS2DObject } from "./vendor/CSS2DRenderer.js";
import { loadGLB } from "./glb.js";
import { createWalk, walkIndex, clearMap, landing, EYE } from "./walk3d.js";

const host = document.getElementById("live3d");
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const { css } = window.MIRA;
const col = (v) => new THREE.Color(css(v) || "#888");

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
renderer.toneMapping = THREE.NeutralToneMapping;   // whites stay white, wood keeps its colour
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.localClippingEnabled = true;            // per material: the model's ceiling cut (CUT)
const CUT = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e9);   // the floor shown: what is above it is cut away
let cutAt = 1e9;                                                 // where that is; a visit has its ceilings back (showCut)
host.appendChild(renderer.domElement);
const labels = new CSS2DRenderer();
labels.domElement.className = "labels3d";
host.appendChild(labels.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 500);
// navigation as on the VESTA map: drag pans, Shift + drag rotates and tilts, the wheel zooms (nav3d.js)
const controls = createNav(camera, renderer.domElement, { minDist: 6, maxDist: 60, autoRotate: !!window.MIRA_TURN,
  active: () => host.offsetParent !== null && !document.hidden });

const hemi = new THREE.HemisphereLight(0xffffff, 0x223344, 1.1); scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffffff, 1.4); sun.position.set(8, 18, 10); scene.add(sun, sun.target);

/* Light for an imported model: one warm sun with soft shadows, and a small sky the surfaces
 * reflect. The home doesn't move, so the shadows are drawn once (when the model, its floor or
 * the theme changes), not at every frame; phones get a smaller shadow map. */
const SMALL = matchMedia("(pointer: coarse)").matches;
renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap; renderer.shadowMap.autoUpdate = false;
sun.shadow.mapSize.setScalar(SMALL ? 1024 : 2048); sun.shadow.radius = 3;
let sky = null;
function skyMap() {
  if (sky) return sky;
  const c = document.createElement("canvas"); c.width = 256; c.height = 128;
  const g = c.getContext("2d"), v = g.createLinearGradient(0, 0, 0, 128);
  v.addColorStop(0, "#f4f7fb"); v.addColorStop(0.48, "#e2e6ea"); v.addColorStop(0.52, "#b8b6b3"); v.addColorStop(1, "#8b8987");
  g.fillStyle = v; g.fillRect(0, 0, 256, 128);
  const w = g.createRadialGradient(70, 34, 0, 70, 34, 34); w.addColorStop(0, "rgba(255,255,255,1)"); w.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = w; g.fillRect(0, 0, 256, 128);                   // a bright side: gloss and metal have something to show
  const t = new THREE.CanvasTexture(c); t.mapping = THREE.EquirectangularReflectionMapping; t.colorSpace = THREE.SRGBColorSpace;
  const p = new THREE.PMREMGenerator(renderer); sky = p.fromEquirectangular(t).texture; p.dispose(); t.dispose();
  return sky;
}
/* As few kinds of material as possible: each kind is a shader to make, a large home had 28 of them,
 * and they took most of the time before its first picture. A part without a picture or baked
 * shade gets a plain white one, and a simple material becomes the elaborate kind at its neutral
 * values: the same look, fewer shaders. */
const white = (colorSpace, channel) => { const t = new THREE.Texture(new ImageData(new Uint8ClampedArray([255, 255, 255, 255]), 1, 1)); t.colorSpace = colorSpace; t.channel = channel; t.flipY = false; t.needsUpdate = true; return t; };
function alike(root) {
  const plain = white(THREE.SRGBColorSpace, 0), shade = white(THREE.NoColorSpace, 1), made = new Map();
  const one = (m) => {
    if (!m.isMeshStandardMaterial) return m;
    if (made.has(m)) return made.get(m);
    let p = m;
    if (!m.isMeshPhysicalMaterial) { p = new THREE.MeshPhysicalMaterial(); THREE.MeshStandardMaterial.prototype.copy.call(p, m); p.defines = { STANDARD: "", PHYSICAL: "" }; m.dispose(); }
    if (!p.map) p.map = plain;
    if (!p.aoMap) p.aoMap = shade;
    made.set(m, p); return p;
  };
  root.traverse((o) => { if (o.isMesh) o.material = Array.isArray(o.material) ? o.material.map(one) : one(o.material); });
}
/* A freshly loaded model: its materials reflect the sky, its solid parts cast shadows. */
function dress(root) {
  alike(root);
  const env = skyMap(), sharp = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  root.traverse((o) => {
    if (!o.isMesh) return;
    const mats = [].concat(o.material);
    o.receiveShadow = true; o.castShadow = !mats.every((m) => m.transparent);      // glass lets the sun through
    for (const m of mats) {
      m.clippingPlanes = [CUT]; m.clipShadows = true;
      if (m.isMeshStandardMaterial) { m.envMap = env; m.envMapIntensity = m.transparent ? 0.9 : 0.55; if (m.transparent) m.roughness = Math.min(m.roughness, 0.15); }
      if (m.map) m.map.anisotropy = sharp;
      m.needsUpdate = true;
    }
  });
}
/* The sun around the model (null: the plain rooms' light, without shadows). */
function lightModel(root) {
  sun.castShadow = !!root;
  hemi.intensity = root ? 0.55 : 1.1; hemi.groundColor.set(root ? 0x8b8a88 : 0x223344);
  sun.intensity = root ? 2.3 : 1.4; sun.color.set(root ? 0xfff9f2 : 0xffffff);
  if (!root) { sun.position.set(8, 18, 10); sun.target.position.set(0, 0, 0); return; }
  const b = new THREE.Box3().setFromObject(root), c = b.getCenter(new THREE.Vector3()), r = b.getSize(new THREE.Vector3()).length() / 2;
  sun.target.position.copy(c); sun.position.copy(c).add(new THREE.Vector3(0.55, 1.5, 0.5).normalize().multiplyScalar(r * 2));
  const k = sun.shadow.camera; k.left = k.bottom = -r; k.right = k.top = r; k.near = r * 0.5; k.far = r * 3.5; k.updateProjectionMatrix();
  sun.shadow.normalBias = (4 * r) / sun.shadow.mapSize.x;        // two shadow texels: no stripes on walls lit at an angle
  sun.shadow.bias = -0.0004;
  renderer.shadowMap.needsUpdate = true;
}

// soft round sprite for particles and glows
function dotTexture() {
  const c = document.createElement("canvas"); c.width = c.height = 64;
  const g = c.getContext("2d"), r = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  r.addColorStop(0, "rgba(255,255,255,1)"); r.addColorStop(0.35, "rgba(255,255,255,.55)"); r.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = r; g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
const DOT = dotTexture();

let world = null, data = null, key = "", framed = false, startsAt = null;   // startsAt: the view one opens on
const zoneAnim = {}, linkLook = {};
const S = 0.2; // plan unit -> world unit

// imported 3D model of the home (GLB), kept across rebuilds
const model = { url: null, root: null, holder: new THREE.Group() };
scene.add(model.holder);
/* Until the model is there (or failed to load) the view waits: the bare paths first and the walls
 * seconds later looked broken. Two frames: the first one draws it, slowly. */
function waitModel(on, shown) {
  if (on) host.classList.add("loading");
  else requestAnimationFrame(() => requestAnimationFrame(() => { host.classList.remove("loading"); if (window.MIRA.still) window.MIRA.still.leave(); if (shown) shown(); }));
}
/* The hand on the view: while it moves, drawing comes first and everything else waits. */
let handAt = -1e9;
const hand = () => performance.now() - handAt < 500;
for (const k of ["pointerdown", "pointermove", "wheel"]) host.addEventListener(k, (e) => { if (k !== "pointermove" || e.buttons || e.pointerType === "touch") handAt = performance.now(); }, { passive: true, capture: true });
addEventListener("keydown", (e) => { if (/^(Arrow|Page|[+=-]$)/.test(e.key) && host.offsetParent && !/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName)) handAt = performance.now(); });
/* Drawn at full sharpness, unless the computer can't keep up while the view is moved: then coarser
 * until the hand rests. Also measures how that went, for the log. */
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
const FULL = Math.min(devicePixelRatio || 1, 2), pace = { last: 0, slow: 0, n: 0, ms: 0, worst: 0, coarse: false };
function keepPace(now) {
  const d = now - pace.last; pace.last = now;
  if (!hand()) { pace.slow = 0; if (pace.coarse) { pace.coarse = false; renderer.setPixelRatio(FULL); } return; }
  if (d > 1000 && !pace.n) return;                              // the frames before it was touched
  pace.n++; pace.ms += d; pace.worst = Math.max(pace.worst, d);
  pace.slow = d > 30 ? pace.slow + 1 : Math.max(0, pace.slow - 1);
  if (pace.slow > 4 && !pace.coarse && FULL > 1) { pace.coarse = true; renderer.setPixelRatio(Math.max(1, FULL * 0.6)); }
}
const say = (text) => { host.dataset.wait = text; };             // app.css shows it while loading
/* How long it took, for MIRA's log, with what else explains a long wait: the page was in the
 * background meanwhile (browsers all but stop those), or the model had to be asked for again
 * (MIRA was restarting). Not for an automatic test. */
const asked = performance.now();
let away = document.hidden;
document.addEventListener("visibilitychange", () => { away = away || document.hidden; });
function weight(root) {                                         // what makes a model heavy: parts, triangles, pictures
  let parts = 0, triangles = 0;
  if (root) root.traverse((o) => {
    if (!o.isMesh) return;
    const g = o.geometry; parts++; triangles += ((g.index || g.attributes.position).count / 3) * (o.isInstancedMesh ? o.count : 1);
  });
  return { parts, triangles: Math.round(triangles), pictures: 0, pixels: 0 };   // the pictures: counted as they come (sharpen)
}
function report(f, parsed, shown, complete, heavy, hidden) {
  if (navigator.webdriver) return;
  const from = window.MIRA.opened3d ? 0 : asked, end = shown, s = (ms) => Math.max(0, ms) / 1000;   // since the page opened, or 3D was chosen
  fetch("api/loadtime", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
    total: s(end - from), wait: s(f.t0 - from), download: s(f.t1 - f.t0), unpack: s(parsed - f.t1), draw: s(end - parsed), complete: complete ? s(complete - from) : 0,
    size: f.loaded, cached: f.cached, touch: SMALL, hidden, tries: model.tries || 1, ...heavy,
    moved: s(pace.ms), fps: pace.ms ? (1000 * pace.n) / pace.ms : 0, freeze: s(pace.worst) }), keepalive: true }).catch(() => {});
}
function disposeTree(o) {
  o.traverse((c) => {
    if (c.geometry) c.geometry.dispose();
    if (c.material) [].concat(c.material).forEach((m) => { for (const v of Object.values(m)) if (v && v.isTexture && v !== sky) v.dispose(); m.dispose(); });
  });
}
/* Place the model so its plan area lines up with the floor plan; returns the
 * model-units -> world-units scale (0 when there's no model). */
function placeModel(L, cx, cz) {
  const m = L.model;
  if (!m) {
    model.holder.visible = false; cutAt = 1e9; showCut(); waitModel(false);
    if (model.root) { model.holder.remove(model.root); disposeTree(model.root); model.root = null; model.url = null; }
    lightModel(null);
    return 0;
  }
  if (model.url !== m.url) {
    model.url = m.url;
    if (model.root) { model.holder.remove(model.root); disposeTree(model.root); model.root = null; }
    const url = m.url, first = !model.loads || model.failed > 0; model.loads = 1;
    const f = window.MIRA.modelFile(url, m.size);
    let parsed = 0;
    const tell = () => { const mb = f.loaded / 1e6; say(`Loading the 3D home… ${f.size ? Math.min(99, Math.floor((100 * f.loaded) / f.size)) + "%" : mb >= 1 ? Math.round(mb) + " MB" : ""}`); };
    waitModel(true); tell();
    const ticking = setInterval(tell, 200);
    f.data.finally(() => clearInterval(ticking)).then((buf) => {
      say("Unpacking the 3D home…"); window.MIRA.modelTaken(f);
      return new Promise((ok) => setTimeout(ok, 30)).then(() => loadGLB(buf, { lazy: true, materials: earlyShaders }));     // the words show before the work starts
    }).then((root) => {
      parsed = performance.now();
      if (model.url !== url) { disposeTree(root); return; }
      model.root = root; model.holder.add(root);
      // the ceiling cut applies to the model only: MIRA's access points hang near the ceiling and
      // their glow reaches above it (a renderer-wide plane cut it off in a straight line)
      dress(root); model.holder.updateMatrixWorld(true); lightModel(root);
      model.busy = true; model.job = null;                      // frame() draws nothing meanwhile
      return firstParts(root, () => model.root === root).then((job) => {
        if (!job) return;                                       // another model took its place
        model.busy = false; model.job = job;
        waitModel(false, () => {
          const shown = performance.now(); const hidden = away; let told = !first;     // told once, with how moving around went at first
          const tell = () => { if (!told) { told = true; report(f, parsed, shown, job.complete, job.heavy, hidden); } };
          model.tries = (model.failed || 0) + 1; model.failed = 0;
          job.shown = true; setTimeout(tell, 20000); addEventListener("pagehide", tell);
          document.addEventListener("visibilitychange", tell);  // leaving for another page: what is known so far
        });
      }, (e) => { model.busy = false; throw e; });
    }).catch((e) => { console.warn("3D model failed to load", e); if (model.url !== url) return;
      if (first) model.failed = (model.failed || 0) + 1;
      waitModel(false);                                         // the rooms without their walls, and another try soon (MIRA may be restarting)
      setTimeout(() => { if (model.url === url && !model.root && data) { model.url = null; build(); } }, 10000);
    });
  }
  const [minX, minZ, W, minY] = m.frame, k = (m.planW / W) * S;
  // several floors: the floor shown sits where the plan is (y 0) and the floors above it are cut away
  const fl = L.floor.list, f = fl[L.floor.i], up = fl[L.floor.i + 1], down = fl[L.floor.i - 1];
  const base = f ? f.y : minY, storey = f ? (up ? up.y - base : base - down.y) : 0;   // the top floor: as tall as the one below
  model.holder.scale.setScalar(k);
  model.holder.position.set(-minX * k - cx * S, -base * k, -minZ * k - cz * S);
  model.holder.visible = true;
  cutAt = f ? storey * k * 0.92 : 1e9; showCut();               // ceiling and roof cut away (the model's materials only)
  if (model.root) { model.holder.updateMatrixWorld(true); lightModel(model.root); }
  return { k, perMeter: W > 200 ? 100 : 1 };
}
const N = 90; // particles per beam

function label(text, cls, sub = false) {
  const el = document.createElement("div"); el.className = cls;
  if (sub) { const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = text; el.append(nm, document.createElement("small")); }
  else el.textContent = text;
  return new CSS2DObject(el);
}
function clear() {
  if (!world) return;
  world.group.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) [].concat(o.material).forEach((m) => { if (m.map && m.map !== DOT) m.map.dispose(); m.dispose(); }); });
  world.group.traverse((o) => { if (o.isCSS2DObject) o.element.remove(); });
  scene.remove(world.group); world = null;
}

function build() {
  clear();
  const r = host.getBoundingClientRect();
  const narrow = r.width < 600;
  const L = window.PresenceLayout(data, Math.max(r.width, 1), (narrow ? r.height : Math.min(r.height, r.width * 0.62)) || 1);
  const g = new THREE.Group(); scene.add(g);
  const cx = L.pw / 2, cz = L.ph / 2;
  const P = (p, y = 0) => new THREE.Vector3((p.x - cx) * S, y, (p.y - cz) * S);
  const theme = { card: col("--card"), line: col("--line"), spark: col("--spark"), sense: col("--sense"), hot: col("--score"), stir: col("--stir"), ok: col("--ok"), fg: col("--fg"), accent: col("--accent"), bg: col("--card"), bad: col("--bad") };
  scene.fog = new THREE.Fog(theme.bg, 30, 90);

  // ground
  const ground = new THREE.Mesh(new THREE.CircleGeometry(60, 64), new THREE.MeshBasicMaterial({ color: theme.bg, toneMapped: false, colorWrite: false }));   // hides what is under it, and lets the page's own colours through (app.css --sky)
  ground.rotation.x = -Math.PI / 2; ground.position.y = -0.06; ground.userData.ground = true; g.add(ground);
  const grid = new THREE.GridHelper(80, 80, theme.line, theme.line);
  grid.position.y = -0.03;
  grid.material.transparent = true; grid.material.opacity = 0.22; g.add(grid);
  const M = placeModel(L, cx, cz);
  if (M) {
    grid.visible = false;                                      // the home's shadow on the ground, so it doesn't float
    const under = new THREE.Mesh(new THREE.CircleGeometry(60, 64), new THREE.ShadowMaterial({ opacity: 0.16 }));
    under.rotation.x = -Math.PI / 2; under.position.y = -0.05; under.receiveShadow = true; under.userData.ground = true; g.add(under);
  }
  if (L.image && !M) {                                         // floor-plan picture on the ground
    const tex = new THREE.TextureLoader().load(L.image);
    tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
    const [iw, ih] = L.imgSize;
    const pic = new THREE.Mesh(new THREE.PlaneGeometry(iw * S, ih * S), new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.95, color: theme.bg.getHSL({}).l < 0.5 ? 0x8c8c8c : 0xffffff }));
    pic.rotation.x = -Math.PI / 2; const pc = P({ x: iw / 2, y: ih / 2 }, 0.01); pic.position.copy(pc); g.add(pic);
  }

  // rooms
  const rooms = {};
  const WALL = M ? 0.25 : 1.1, gap = 0.12;
  for (const [z, rm] of Object.entries(L.rooms)) {
    const w = rm.w * S - gap, d = rm.h * S - gap, c = P({ x: rm.x + rm.w / 2, y: rm.y + rm.h / 2 });
    const onPic = L.image || M;                                // a room not on the plan too: an outline beside the home, not a slab
    const floorMat = new THREE.MeshStandardMaterial(onPic
      ? { color: theme.spark, emissive: new THREE.Color(0), roughness: 0.85, transparent: true, opacity: 0.12, depthWrite: false }
      : { color: theme.card, emissive: new THREE.Color(0), roughness: 0.85 });
    let floor;
    if (rm.pts) {                                               // polygon room: flat shape on the floor
      const shp = new THREE.Shape(rm.pts.map((p) => { const v = P(p); return new THREE.Vector2(v.x, -v.z); }));
      floor = new THREE.Mesh(new THREE.ShapeGeometry(shp), floorMat);
      floor.rotation.x = -Math.PI / 2; floor.position.y = M ? 0.06 : 0.04;
    } else {
      floor = new THREE.Mesh(new THREE.BoxGeometry(w, 0.08, d), floorMat);
      floor.position.set(c.x, M ? 0.06 : 0.04, c.z);
    }
    floor.renderOrder = 2; g.add(floor);
    const wallMat = new THREE.MeshStandardMaterial({ color: theme.spark, transparent: true, opacity: 0.08, depthWrite: false, side: THREE.DoubleSide });
    const wallGeo = new THREE.BoxGeometry(w, WALL, d);
    const walls = new THREE.Mesh(wallGeo, wallMat); walls.position.set(c.x, WALL / 2 + 0.11, c.z); g.add(walls);  // clear of the floor top (0.08): no z-fighting
    const edgeMat = new THREE.LineBasicMaterial({ color: theme.line, transparent: true, opacity: 0.9 });
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(wallGeo), edgeMat); edges.position.copy(walls.position); g.add(edges);
    if (M || rm.pts || (window.MIRA_PLAIN && L.image)) { walls.visible = false; edges.visible = !!rm.unplaced; }
    const lab = label(z + (rm.unplaced ? " (not on plan)" : ""), "l3-room", true); lab.position.set(c.x - w / 2 + 0.3, WALL + 0.35, c.z - d / 2 + 0.2); lab.center.set(0, 1); g.add(lab);
    if (rm.pts) {
      const v = P(rm.label); lab.position.set(v.x, visit.ready ? 2.1 * M.k * M.perMeter : (M ? 2.6 * M.k * M.perMeter : WALL) + 0.35, v.z); lab.center.set(0.5, 0.5);
    }
    floor.userData.zone = z;
    rooms[z] = { floor, floorMat, wallMat, edgeMat, lab, center: c, w, d, rect: rm };
  }

  // WiFi radios (UDR / gateway with WiFi, access points) with radiating rings
  const rings = [], halos = [], tops = {}, apLabs = [];
  const nR = Object.keys(L.radios).length;
  // with a 3D model, radios and devices are life-size-ish (an access point ~45 cm across, on the
  // ceiling at 2.5 m): drawn for the plain plan, they came out metres wide in a whole house
  const wpm = M ? M.perMeter * M.k : 0;                        // world units per metre
  const sz = M ? Math.min(1, Math.max(0.15, (0.45 * wpm) / 0.84)) : 1;
  // in a model everything has its real size: the router 18.4 x 11 cm, an access point 22 cm across,
  // a device 10 cm, a sensor 11 cm; the plain rooms keep the larger markers
  const rH = M ? 0.184 * wpm : 1.19 * sz, rR = M ? 0.055 * wpm : 0.32 * sz, szA = M ? (0.11 * wpm) / 0.46 : sz, szD = M ? (0.1 * wpm) / 0.42 : sz, szS = M ? (0.055 * wpm) / 0.32 : sz;
  const ceil = M ? 2.5 * wpm : 1.2;
  // heights set by hand in the editor (metres above the floor), when the plan has a scale
  const HT = (data.layout || {}).heights || {}, wpmAny = wpm || (L.upm ? L.upm * S : 0);
  const hAt = (id, def) => (HT[id] != null && wpmAny ? HT[id] * wpmAny : def);
  for (const [key, rd] of Object.entries(window.MIRA_PLAIN ? {} : L.radios)) {      // home only: none
    const u = P(rd);
    if (rd.kind === "gateway") {                               // Dream Router: white rounded tower with a blue status ring
      const gy = hAt("aps:" + key, 0);
      const rr = rR * 0.75, side = [[0, 0], [rR * 0.94, 0], [rR, rR * 0.08], [rR, rH - rr]];       // a flat foot, a rounded top
      for (let i = 1; i <= 8; i++) { const a = (i / 8) * Math.PI / 2; side.push([rR - rr + rr * Math.cos(a), rH - rr + rr * Math.sin(a)]); }
      side.push([0, rH]);
      const body = new THREE.Mesh(new THREE.LatheGeometry(side.map(([x, y]) => new THREE.Vector2(x, y)), 32), new THREE.MeshStandardMaterial({ color: 0xf2f4f7, roughness: 0.35, metalness: 0.05 }));
      body.position.set(u.x, gy, u.z); g.add(body);
      const led = new THREE.Mesh(new THREE.TorusGeometry(rR * 1.005, rR * 0.05, 8, 40), new THREE.MeshStandardMaterial({ color: theme.spark, emissive: theme.spark, emissiveIntensity: 1.2 }));
      led.rotation.x = Math.PI / 2; led.position.set(u.x, gy + rH * 0.3, u.z); g.add(led);
      tops[key] = new THREE.Vector3(u.x, gy + rH * 0.75, u.z);
    } else {                                                    // access point: white disc with a blue LED ring
      const ay = hAt("aps:" + key, ceil);
      const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.42 * szA, 0.46 * szA, 0.12 * szA, 40), new THREE.MeshStandardMaterial({ color: 0xf2f4f7, roughness: 0.35 }));
      disc.position.set(u.x, ay, u.z); g.add(disc);
      const led = new THREE.Mesh(new THREE.TorusGeometry(0.22 * szA, 0.03 * szA, 8, 40), new THREE.MeshStandardMaterial({ color: theme.spark, emissive: theme.spark, emissiveIntensity: 1.4 }));
      led.rotation.x = Math.PI / 2; led.position.set(u.x, ay - 0.07 * szA, u.z); g.add(led);
      tops[key] = new THREE.Vector3(u.x, ay - 0.05 * szA, u.z);
    }
    // the glow: drawn over the model (a camera-facing square half hidden by a floor or a wall
    // showed as a bright band with a straight edge), soft and small
    const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: DOT, color: theme.spark, transparent: true, opacity: 0.7, depthWrite: false, depthTest: !M, blending: THREE.AdditiveBlending }));
    { const hs = M ? 0.9 * wpm : 3 * sz; halo.scale.set(hs, hs, 1); } halo.position.copy(tops[key]); halo.renderOrder = 2; halo.userData.base = M ? 0.35 : 0.55; g.add(halo); halos.push(halo);
    const lab = label(rd.name || "Router", "l3-udr"); lab.element.insertAdjacentHTML("afterbegin", window.MIRA.AP_MARK); lab.position.set(u.x, tops[key].y + (M ? 0.3 * wpm : rd.kind === "gateway" ? 0.65 : 0.6), u.z); if (nR > 1) { g.add(lab); apLabs.push(lab); }   // only one: no name needed
    for (let i = 0; i < (nR > 1 ? 2 : 4); i++) {
      const m = new THREE.Mesh(new THREE.RingGeometry(0.96, 1, 96), new THREE.MeshBasicMaterial({ color: theme.spark, transparent: true, opacity: 0.4, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }));
      m.rotation.x = -Math.PI / 2; m.position.set(u.x, 0.12, u.z); g.add(m); rings.push(m);
    }
  }
  const firstTop = Object.values(tops)[0];

  // signal beams: particle streams along an arc
  const links = {}, devAt = {};                                // devAt: where each device is (focus from the side panel)
  for (const [mac, p] of Object.entries(L.anchors)) {
    const a = data.state.anchors[mac]; if (!a) continue;
    const start = tops[L.link[mac]] || firstTop;
    const dy = hAt("anchors:" + mac, M ? 0.8 * wpm : 0.22);     // a model: on furniture height
    const end = P(p, dy + (M ? 0.14 * szD : 0.13));              // the top of the device box
    const dev = new THREE.Mesh(new THREE.BoxGeometry(0.42 * szD, 0.28 * szD, 0.42 * szD), new THREE.MeshStandardMaterial({ color: theme.card, emissive: theme.spark, emissiveIntensity: 0.8 }));
    dev.position.set(end.x, dy, end.z); g.add(dev);
    const dl = label(a.name, "l3-dev"); dl.position.set(end.x, dy + (M ? 0.45 * wpm : 0.48), end.z); g.add(dl);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(N * 3), 3));
    // drawn twice: in plain view, bright and solid; behind a wall or furniture, a faint dashed
    // "x-ray" (the second copy ignores depth). Normal blending: added up, crowded packets turned white.
    const mat = new THREE.PointsMaterial({ map: DOT, size: 0.32, color: theme.spark, transparent: true, depthWrite: false });
    const ghostMat = new THREE.PointsMaterial({ map: DOT, size: 0.32, color: theme.spark, transparent: true, depthWrite: false, depthTest: false, opacity: 0.3 });
    const pts = new THREE.Points(geo, mat); pts.renderOrder = 4; g.add(pts);
    const ghostPts = new THREE.Points(geo, ghostMat); ghostPts.renderOrder = 3; g.add(ghostPts);
    const lineGeo = new THREE.BufferGeometry(); lineGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(60 * 3), 3));
    const line = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: theme.spark, transparent: true, opacity: 0.6, depthWrite: false }));
    const ghostLine = new THREE.Line(lineGeo, new THREE.LineDashedMaterial({ color: theme.spark, transparent: true, opacity: 0.3, depthTest: false, depthWrite: false, dashSize: 0.12, gapSize: 0.1 }));
    line.renderOrder = 4; ghostLine.renderOrder = 3;
    g.add(line, ghostLine);
    if (!start) { line.visible = false; pts.visible = false; ghostLine.visible = false; ghostPts.visible = false; continue; }   // no radio on this floor
    links[mac] = { start, end, geo, mat, ghostMat, lineGeo, line, ghostLine, pts, ghostPts, dev, dl, zone: a.zone, lift: M ? 0.25 * wpm : null, cross: null };
    devAt["anchors:" + mac] = end.clone();
  }

  // CSI nodes
  const csi = {};
  for (const [name, p] of Object.entries(L.csi || {})) {
    const onDev = p.onDevice && devAt["anchors:" + p.mac];          // part of a Wi-Fi device: at that device's height
    const c = P(p, 0), py = onDev ? onDev.y : hAt("csi:" + name, 0.2);
    devAt["csi:" + name] = P(p, py);
    const puck = new THREE.Mesh(new THREE.CylinderGeometry(0.32 * szS, 0.32 * szS, 0.22 * szS, 6), new THREE.MeshStandardMaterial({ color: theme.card, emissive: theme.spark, emissiveIntensity: 0.9 }));
    puck.position.set(c.x, py, c.z); g.add(puck);
    if (!p.onDevice) { const lab = label(name + ({ motion: " · motion", presence: " · presence", wifi: " · Wi-Fi" }[data.state.csi[name].type] || ""), "l3-dev l3-sen"); lab.position.set(c.x, py + 0.5, c.z); g.add(lab); }
    const waves = [];
    for (let i = 0; i < 3; i++) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.MeshBasicMaterial({ color: theme.spark, transparent: true, opacity: 0.2, depthWrite: false, wireframe: true }));
      // from the sensor itself: on the floor a dome rising from it; mounted higher (a wall or
      // ceiling camera, a radar), a dome hanging below it, over the space it watches
      const up = py > (M ? 0.5 * wpm : 0.4);
      if (up) m.rotation.x = Math.PI;
      m.position.set(c.x, up ? py : 0.1, c.z); g.add(m); waves.push(m);
    }
    csi[name] = { puck, waves, pos: c, zone: data.state.csi[name].zone };
  }

  // figures (one per room, shown when needed), and a few for people placed by a radar
  const figures = {}, people = [];
  const life = (F) => {                                          // life size in the model, its feet on the floor (the ripples stay above the room's colour)
    if (M) { F.unit = wpm; F.lift = 0.02 * wpm; F.root.scale.setScalar(wpm); for (const m of F.ripples) m.position.y = 0.1 + (0.08 - F.lift) / wpm; }
    return F;
  };
  for (const z of Object.keys(rooms)) figures[z] = life(makeFigure(g, theme));
  const radar = {};
  for (const name of Object.keys(L.fans || {})) radar[name] = { at: L.csi[name], r: window.RadarFacing(data.layout || {}, name, data.state.csi[name]) };
  if (Object.keys(radar).length) for (let i = 0; i < 6; i++) { const F = life(makeFigure(g, theme)); F.root.visible = false; people.push(F); }

  // frame the camera on the plan
  const span = Math.max(L.pw, L.ph) * S;
  // the closest view is 2 m from what one looks at, whatever the home's size: every plan is drawn
  // equally wide, so a fixed distance kept a large home much further away than a small one
  const nearest = M ? 2 * wpm : 6;
  controls.setMin(nearest); camera.near = Math.min(0.1, nearest * 0.05); camera.updateProjectionMatrix();
  if (!framed) {
    const far = span * Math.max(1, (1.05 * r.height) / r.width);   // a tall window (a phone, home only): further, so its sides fit
    controls.look(narrow ? new THREE.Vector3(0, far * 1.05, far * 0.62)   // steeper view for tall phone plans
      : new THREE.Vector3(span * 0.1, span * 0.95, span * 0.85));
    framed = true; startsAt = { at: camera.position.clone(), turn: camera.quaternion.clone() };
  }
  controls.setBounds(span * 0.75);
  world = { devAt, apLabs, sz, group: g, rooms, links, csi, figures, rings, halos, theme, span, nR, people, radar, upm: L.upm, P, L,
    metre: M ? M.perMeter * M.k : 1, hasModel: !!M, perMeter: M ? M.perMeter : 1, cx, cz };   // metre: scene units per metre (1 without a 3D model)
  visitScene();
}

/* A person as a calm sign, not a mannequin: one flowing shape (each limb ends in the round the next
 * one starts with), slender, 1.60 m so that it never looks down on the visitor, softly lit from
 * within and a little see-through. Sizes in metres, the feet at 0. */
const spun = (pts) => new THREE.LatheGeometry(new THREE.SplineCurve(pts.map(([r, y]) => new THREE.Vector2(r, y))).getPoints(36).map((p) => p.setX(Math.max(0, p.x))), 24);
function taper(len, r1, r2) {                                    // from its joint at 0 down to the next, with round ends
  const pts = [];
  for (let i = 0; i <= 8; i++) { const a = -Math.PI / 2 + (i / 8) * (Math.PI / 2); pts.push(new THREE.Vector2(Math.cos(a) * r2, -len + Math.sin(a) * r2)); }
  for (let i = 0; i <= 8; i++) { const a = (i / 8) * (Math.PI / 2); pts.push(new THREE.Vector2(Math.cos(a) * r1, Math.sin(a) * r1)); }
  return new THREE.LatheGeometry(pts, 16);
}
function makeFigure(g, theme) {
  const mat = new THREE.MeshStandardMaterial({ color: theme.fg, roughness: 0.75, transparent: true, opacity: 0 });
  const mask = new THREE.MeshBasicMaterial({ colorWrite: false, transparent: true });   // its near side first, unseen: see-through without showing its own limbs inside
  const root = new THREE.Group(); g.add(root);
  const part = (shape, to, x = 0, y = 0, z = 0) => {
    const m = new THREE.Mesh(shape, mat), under = new THREE.Mesh(shape, mask);
    m.renderOrder = 4; under.renderOrder = 3; m.add(under); m.position.set(x, y, z); to.add(m); return m;
  };
  const joint = (to, x, y) => { const p = new THREE.Group(); p.position.set(x, y, 0); to.add(p); return p; };
  const ball = new THREE.SphereGeometry(1, 24, 16);
  const torso = joint(root, 0, 0.8);
  part(spun([[0, -0.07], [0.075, -0.06], [0.125, -0.01], [0.138, 0.06], [0.118, 0.17], [0.108, 0.26], [0.128, 0.37], [0.15, 0.45], [0.135, 0.52], [0.075, 0.565], [0.045, 0.6], [0.042, 0.66]]), torso).scale.z = 0.7;
  const head = part(ball, torso, 0, 0.685, 0.01); head.scale.set(0.083, 0.115, 0.095);
  const leg = (x) => {
    const hip = joint(root, x, 0.82), knee = joint(hip, 0, -0.38);
    part(taper(0.38, 0.076, 0.054), hip); part(taper(0.37, 0.054, 0.034), knee); part(ball, knee, 0, -0.4, 0.045).scale.set(0.037, 0.03, 0.095);
    return [hip, knee];
  };
  const arm = (x) => {
    const shoulder = joint(torso, x, 0.475), elbow = joint(shoulder, 0, -0.27);
    part(taper(0.27, 0.046, 0.034), shoulder); part(taper(0.24, 0.034, 0.024), elbow); part(ball, elbow, 0, -0.275, 0.005).scale.set(0.022, 0.055, 0.032);
    return [shoulder, elbow];
  };
  const [legL, shinL] = leg(-0.072), [legR, shinR] = leg(0.072), [armL, foreL] = arm(-0.158), [armR, foreR] = arm(0.158);
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: DOT, color: theme.hot, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
  glow.scale.set(2.4, 3, 1); glow.position.y = 0.85; root.add(glow);
  const ripples = [];
  for (let i = 0; i < 3; i++) {
    const m = new THREE.Mesh(new THREE.RingGeometry(0.9, 1, 48), new THREE.MeshBasicMaterial({ color: theme.hot, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }));
    m.rotation.x = -Math.PI / 2; m.position.y = 0.1; root.add(m); ripples.push(m);
  }
  return { root, mat, legL, legR, shinL, shinR, armL, armR, foreL, foreR, glow, ripples, torso, head, lift: 0.08, unit: 1 };
}

/* ---------- animation ---------- */
const track = window.PeopleTracker(), WHITE = new THREE.Color(1, 1, 1);
const PACE = 0.75, STRIDE = 1.2;                                 // an unhurried walk: metres a second, and per two steps
/* Limbs, bob, colour and ripples of a figure. Positive x-rotation swings a limb backwards (towards -z). */
function pose(F, g, phase, presence, gc, time, T, ripple) {
  const sw = g * Math.sin(phase) * 0.38, breath = reduce ? 0 : (1 - g) * Math.sin(time / 1300);
  const knee = (ph) => g * Math.max(0, Math.cos(ph)) * 0.7;   // bend during each leg's swing
  F.legL.rotation.x = -sw; F.legR.rotation.x = sw;
  F.shinL.rotation.x = knee(phase); F.shinR.rotation.x = knee(phase + Math.PI);
  F.armL.rotation.x = sw * 0.7; F.armR.rotation.x = -sw * 0.7;
  F.armL.rotation.z = -0.09 - breath * 0.01; F.armR.rotation.z = 0.09 + breath * 0.01;
  F.foreL.rotation.x = F.foreR.rotation.x = -0.12 - g * 0.18;    // elbows a little bent, forwards
  F.root.position.y = F.lift + g * (1 - Math.cos(2 * phase)) * 0.012 * F.unit;
  F.torso.rotation.x = g * 0.04; F.torso.rotation.z = breath * 0.012;   // slight forward lean; standing, it breathes
  F.mat.opacity = presence * (visit.ready ? 0.86 : 0.95);
  F.mat.color.copy(gc).lerp(WHITE, 0.12); F.mat.emissive.copy(gc).multiplyScalar(0.38);   // coloured by state: movement / still presence, never dark on its far side
  F.glow.material.color.copy(gc); F.glow.material.opacity = (visit.ready ? 0.22 : 0.5) * presence;
  F.ripples.forEach((m, i) => {
    const p2 = ((time / 1100) + i / 3) % 1, r = 0.3 + p2 * 1.3;
    m.scale.set(r, r, r); m.material.color.copy(gc);
    m.material.opacity = reduce ? 0 : 0.5 * (1 - p2) * ripple;
  });
}
/* Turn a standing figure to face the camera (forward is +z in the figure's space). */
function faceCamera(F, dt) {
  const h = Math.atan2(camera.position.x - F.root.position.x, camera.position.z - F.root.position.z);
  let d = h - F.root.rotation.y; d = Math.atan2(Math.sin(d), Math.cos(d));
  F.root.rotation.y += d * Math.min(1, dt * 5);
}
const tmp = new THREE.Vector3();
function arcPoint(a, b, t, amp, phase, out, lift = null) {
  out.lerpVectors(a, b, t);
  const L = a.distanceTo(b);
  out.y += Math.sin(Math.PI * t) * (lift ?? 0.8 + L * 0.12);           // arc over the walls (a model: a gentle sag-free curve)
  const env = Math.sin(Math.PI * t), dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || 1;
  const o = amp * env * Math.sin(t * L * 1.6 - phase);
  out.x += (-dz / len) * o; out.z += (dx / len) * o; out.y += o * 0.5;
  return out;
}

/* Where each beam goes through the 3D model (walls, furniture), on its calm arc. A home has
 * millions of triangles, so each is looked at once, for all beams together, and only a few
 * thousandths of a second per frame, while nobody moves the view: it must never be felt.
 * A hit near either end (the device on its shelf, the access point on the ceiling) or in what
 * the ceiling cut removes does not count. */
const SEG = 32;
function* crossings(root, links, metre) {
  const inv = new THREE.Matrix4(), full = new THREE.Matrix4(), one = new THREE.Matrix4(), v = new THREE.Vector3(), box = new THREE.Box3(), nrm = new THREE.Vector3();
  const beams = links.map((Lk) => {
    const pts = [], L = Lk.start.distanceTo(Lk.end);
    for (let i = 0; i <= SEG; i++) pts.push(arcPoint(Lk.start, Lk.end, i / SEG, 0, 0, new THREE.Vector3(), Lk.lift));
    return { Lk, L, pts, box: new THREE.Box3().setFromPoints(pts), skip: Math.max(0.35 * metre, L * 0.06), found: [], loc: new Float64Array((SEG + 1) * 3) };
  });
  const meshes = []; root.traverseVisible((o) => { if (o.isMesh && o.geometry.attributes.position) meshes.push(o); });
  for (const o of meshes) {
    const g = o.geometry, pos = g.attributes.position, ix = g.index, n = Math.floor((ix ? ix.count : pos.count) / 3), side = [].concat(o.material)[0].side;
    if (!g.boundingBox) g.computeBoundingBox();
    for (let k = 0; k < (o.isInstancedMesh ? o.count : 1); k++) {
      full.copy(o.matrixWorld); if (o.isInstancedMesh) { o.getMatrixAt(k, one); full.multiply(one); }
      box.copy(g.boundingBox).applyMatrix4(full);
      const near = beams.filter((B) => B.box.intersectsBox(box)); if (!near.length) continue;
      inv.copy(full).invert();
      let ax = Infinity, ay = Infinity, az = Infinity, bx = -Infinity, by = -Infinity, bz = -Infinity;     // the beams' box, in the part's own space
      for (const B of near) B.pts.forEach((p, i) => {
        v.copy(p).applyMatrix4(inv); B.loc[i * 3] = v.x; B.loc[i * 3 + 1] = v.y; B.loc[i * 3 + 2] = v.z;
        ax = Math.min(ax, v.x); ay = Math.min(ay, v.y); az = Math.min(az, v.z); bx = Math.max(bx, v.x); by = Math.max(by, v.y); bz = Math.max(bz, v.z);
      });
      for (let t = 0; t < n; t++) {
        if (!(t & 1023)) yield;
        const a = ix ? ix.getX(t * 3) : t * 3, b = ix ? ix.getX(t * 3 + 1) : t * 3 + 1, c = ix ? ix.getX(t * 3 + 2) : t * 3 + 2;
        const x0 = pos.getX(a), x1 = pos.getX(b), x2 = pos.getX(c); if ((x0 < ax && x1 < ax && x2 < ax) || (x0 > bx && x1 > bx && x2 > bx)) continue;
        const y0 = pos.getY(a), y1 = pos.getY(b), y2 = pos.getY(c); if ((y0 < ay && y1 < ay && y2 < ay) || (y0 > by && y1 > by && y2 > by)) continue;
        const z0 = pos.getZ(a), z1 = pos.getZ(b), z2 = pos.getZ(c); if ((z0 < az && z1 < az && z2 < az) || (z0 > bz && z1 > bz && z2 > bz)) continue;
        // the triangle's plane, then each stretch of beam that changes side of it
        const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0, e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
        const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x, nn = nx * nx + ny * ny + nz * nz; if (!nn) continue;
        for (const B of near) {
          const q = B.loc; let d0 = (q[0] - x0) * nx + (q[1] - y0) * ny + (q[2] - z0) * nz;
          for (let i = 0; i < SEG; i++) {
            const m = i * 3 + 3, d1 = (q[m] - x0) * nx + (q[m + 1] - y0) * ny + (q[m + 2] - z0) * nz, was = d0; d0 = d1;
            if ((was > 0) === (d1 > 0) || (side === THREE.FrontSide && was < 0) || (side === THREE.BackSide && was > 0)) continue;
            const f = was / (was - d1), px = q[m - 3] + (q[m] - q[m - 3]) * f - x0, py = q[m - 2] + (q[m + 1] - q[m - 2]) * f - y0, pz = q[m - 1] + (q[m + 2] - q[m - 1]) * f - z0;
            const u = ((py * e2z - pz * e2y) * nx + (pz * e2x - px * e2z) * ny + (px * e2y - py * e2x) * nz) / nn;     // inside the triangle?
            const w = ((e1y * pz - e1z * py) * nx + (e1z * px - e1x * pz) * ny + (e1x * py - e1y * px) * nz) / nn;
            if (u < 0 || w < 0 || u + w > 1) continue;
            const p = B.pts[i].clone().lerp(B.pts[i + 1], f);
            if (p.y > cutAt || p.distanceTo(B.Lk.start) < B.skip || p.distanceTo(B.Lk.end) < B.skip) continue;
            B.found.push({ t: (i + f) / SEG, p, n: nrm.set(nx, ny, nz).normalize().transformDirection(full).clone() });
          }
        }
      }
    }
  }
  for (const B of beams) {
    B.found.sort((x, y) => x.t - y.t);                          // the two faces of one wall: one ring
    const keep = []; for (const h of B.found) if (!keep.length || (h.t - keep[keep.length - 1].t) * B.L >= 0.25 * metre) keep.push(h);
    B.found = keep;
  }
  return beams;
}
/* How high one stands in a staircase: the top of the model's steps, seen from above, on a grid of
 * 10 cm over the room; a few thousandths of a second per frame, as above. Gives (x, z) -> height. */
function* stepHeights(root, R, metre) {
  const cell = 0.1 * metre, x0 = R.center.x - R.w / 2, z0 = R.center.z - R.d / 2, nx = Math.ceil(R.w / cell), nz = Math.ceil(R.d / cell), H = new Float32Array(nx * nz).fill(-Infinity);
  const meshes = []; root.traverseVisible((o) => { if (o.isMesh && !o.isInstancedMesh && o.geometry.attributes.position) meshes.push(o); });
  const box = new THREE.Box3(), A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();
  for (const o of meshes) {
    const g = o.geometry, pos = g.attributes.position, ix = g.index, n = Math.floor((ix ? ix.count : pos.count) / 3);
    if (!g.boundingBox) g.computeBoundingBox();
    box.copy(g.boundingBox).applyMatrix4(o.matrixWorld);
    if (box.max.x < x0 || box.min.x > x0 + R.w || box.max.z < z0 || box.min.z > z0 + R.d) continue;
    for (let t = 0; t < n; t++) {
      if (!(t & 511)) yield;
      const at = (V, k) => V.fromBufferAttribute(pos, ix ? ix.getX(t * 3 + k) : t * 3 + k).applyMatrix4(o.matrixWorld);
      at(A, 0); at(B, 1); at(C, 2);
      const i0 = Math.max(0, Math.ceil((Math.min(A.x, B.x, C.x) - x0) / cell - 0.5)), i1 = Math.min(nx - 1, Math.floor((Math.max(A.x, B.x, C.x) - x0) / cell - 0.5));
      const j0 = Math.max(0, Math.ceil((Math.min(A.z, B.z, C.z) - z0) / cell - 0.5)), j1 = Math.min(nz - 1, Math.floor((Math.max(A.z, B.z, C.z) - z0) / cell - 0.5));
      if (i1 < i0 || j1 < j0) continue;
      const area = (B.x - A.x) * (C.z - A.z) - (B.z - A.z) * (C.x - A.x); if (!area) continue;
      const e1 = B.clone().sub(A), up = Math.abs(e1.cross(C.clone().sub(A)).normalize().y); if (up < 0.8) continue;      // flat enough to stand on
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
        const x = x0 + (i + 0.5) * cell, z = z0 + (j + 0.5) * cell;
        const u = ((x - A.x) * (C.z - A.z) - (z - A.z) * (C.x - A.x)) / area, v = ((B.x - A.x) * (z - A.z) - (B.z - A.z) * (x - A.x)) / area;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const y = A.y + (B.y - A.y) * u + (C.y - A.y) * v;
        if (y <= cutAt && y > H[i * nz + j]) H[i * nz + j] = y;
      }
    }
  }
  return (x, z) => {                                            // the middle value around: a lamp or a rail is not a step
    const i = Math.floor((x - x0) / cell), j = Math.floor((z - z0) / cell), near = [];
    for (let a = i - 2; a <= i + 2; a++) for (let b = j - 2; b <= j + 2; b++) if (a >= 0 && b >= 0 && a < nx && b < nz && H[a * nz + b] > -Infinity) near.push(H[a * nz + b]);
    return near.length ? near.sort((p, q) => p - q)[near.length >> 1] : 0;
  };
}
/* What stands on the floor shown (walk3d.js), measured once the model is there, a little per frame:
 * the figures walk round it, and so does the visitor. One map per storey, kept while the model is. */
function findClear() {
  if (!model.root || !model.holder.visible) return;
  if (!model.clear || model.clear.of !== model.root) model.clear = { of: model.root, maps: {}, work: {} };
  const { maps, work } = model.clear, i = world.L.floor.i; if (maps[i]) return;
  model.holder.updateMatrixWorld(true);
  if (!work[i]) work[i] = clearMap(model.root, model.holder, world.perMeter, storeyY(i));
  const t0 = performance.now(), most = hand() ? 2 : 5; let step;
  do step = work[i].next(); while (!step.done && performance.now() - t0 < most);
  if (step.done) { maps[i] = step.value; delete work[i]; }
}
const clearHere = () => (model.clear && model.clear.of === model.root && model.clear.maps[world.L.floor.i]) || null;
function clearRoom(z) {                                          // a room's part of it
  const map = clearHere(); if (!map || world.L.stairs(z)) return null;
  const kept = world.clear || (world.clear = {}), r = world.rooms[z].rect, a = toHome(world.P(r)).clone(), b = toHome(world.P({ x: r.x + r.w, y: r.y + r.h })).clone();
  return kept[z] || (kept[z] = map.room([a.x, a.z, b.x, b.z], (x, z2) => within(r, onPlan(x, z2))));
}
/* The staircases' heights, once the model is there; a new scene (another floor) measures again. */
function findSteps() {
  if (!world || !model.root || !model.holder.visible) return;
  if (world.stepRoot !== model.root) {
    world.stepRoot = model.root; world.stepTodo = Object.keys(world.rooms).filter((z) => world.L.stairs(z)); world.stepAt = {}; world.stepWork = null;
  }
  const t0 = performance.now();
  while (world.stepTodo.length && performance.now() - t0 < 4) {
    const z = world.stepTodo[0], work = world.stepWork || (world.stepWork = stepHeights(model.root, world.rooms[z], world.metre || 1)), step = work.next();
    if (step.done) { world.stepAt[z] = step.value; world.stepTodo.shift(); world.stepWork = null; }
  }
}
function findCrossings(still) {
  if (!world || !model.root || !model.holder.visible || model.busy) return;
  if (world.crossRoot !== model.root) {                         // a new model or a new scene: start over
    world.crossRoot = model.root; world.crossWork = crossings(model.root, Object.values(world.links), world.metre || 1);
    for (const Lk of Object.values(world.links)) {
      for (const X of Lk.cross || []) { world.group.remove(X.ring, X.glow); X.ring.geometry.dispose(); X.ring.material.dispose(); X.glow.material.dispose(); }
      Lk.cross = null;
    }
  }
  if (!world.crossWork || !still) return;
  let step; const t0 = performance.now();
  do step = world.crossWork.next(); while (!step.done && performance.now() - t0 < 4);
  if (!step.done) return;
  world.crossWork = null;
  for (const { Lk, found } of step.value) {
    Lk.cross = found.slice(0, 6).map((f) => {
      const r = world.hasModel ? 0.07 * world.metre : 0.12 * Math.max(0.35, world.sz);   // ~14 cm across in a model
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.72, 1, 40), new THREE.MeshBasicMaterial({ color: world.theme.spark, transparent: true, opacity: 0.5, depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
      ring.position.copy(f.p); ring.lookAt(f.p.clone().add(f.n)); ring.scale.setScalar(r); ring.renderOrder = 5;
      const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: DOT, color: world.theme.spark, transparent: true, opacity: 0.3, depthTest: false, depthWrite: false }));
      glow.position.copy(f.p); glow.scale.setScalar(r * 1.6); glow.renderOrder = 5;
      world.group.add(ring, glow);
      return { t: f.t, ring, glow, r };
    });
  }
}
/* A new model, in the order that feels quickest. Its pictures are the heavy part (glb.js leaves
 * them for later), so: its large parts first (walls, floors), each in its picture's average
 * colour, and the home is shown; then the smaller parts, a few per frame (frame() calls addParts);
 * then the pictures, one at a time, the largest parts' first (sharpen). */
const nextFrame = () => new Promise((ok) => { const id = setTimeout(ok, 100); requestAnimationFrame(() => { clearTimeout(id); ok(); }); });   // a hidden page draws no frames
/* Has the graphics card done what it was given? Handing it more meanwhile only makes a queue, and
 * the next picture on screen waits for all of it: the page looked stuck at 99%. */
const card = { sync: null, at: 0 };
function cardBusy() {
  const gl = renderer.getContext();
  if (!card.sync) return false;
  if (gl.getSyncParameter(card.sync, gl.SYNC_STATUS) !== gl.SIGNALED && performance.now() - card.at < 1500) return true;
  gl.deleteSync(card.sync); card.sync = null; return false;
}
function cardGiven() { const gl = renderer.getContext(); if (card.sync) gl.deleteSync(card.sync); card.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); card.at = performance.now(); gl.flush(); }
/* The shaders (how the card draws each kind of material), all asked for at once: the browser makes
 * them side by side. Met one by one while drawing, a large home's 35 stopped the page 35 times. */
async function shaders(root, going) {
  // three.js counts clipping planes as it draws, and a shader is made for a number of them: draw one part cut like the model's
  const one = new THREE.Scene(), bit = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial({ clippingPlanes: [CUT] })); bit.frustumCulled = false; one.add(bit);
  renderer.render(one, camera);
  renderer.compile(root, camera, scene);
  bit.geometry.dispose(); bit.material.dispose();
  const all = renderer.info.programs.slice(), t0 = performance.now();
  for (;;) {
    const ready = all.filter((p) => p.isReady()).length;
    if (ready === all.length || !going() || performance.now() - t0 > 20000) return;
    await nextFrame();
  }
}
/* The same while the shapes are still being unpacked: one tiny part for each kind of material. They
 * are kept until the real parts have taken the shaders over (firstParts). */
let early = null;
function earlyShaders(kinds) {
  const g = new THREE.Group(), seen = new Set();
  for (const { material: m, colours } of kinds) {
    const kind = [!!m.transparent, m.alphaTest > 0, m.side, colours, !!m.normalMap, !!m.roughnessMap, !!m.metalnessMap, !!m.emissiveMap, m.map ? m.map.channel : 0, m.aoMap ? m.aoMap.channel : 1, m.type.includes("Basic")].join();
    if (seen.has(kind)) continue;
    seen.add(kind);
    const shape = new THREE.PlaneGeometry(), one = m.clone(); shape.setAttribute("uv1", shape.attributes.uv);
    if (colours) { shape.setAttribute("color", new THREE.BufferAttribute(new Float32Array(4 * colours).fill(1), colours)); one.vertexColors = true; }
    g.add(new THREE.Mesh(shape, one));
  }
  dress(g); sun.castShadow = true;                               // as it will be with the model (lightModel)
  dropEarly(); early = g; shaders(g, () => early === g);
}
function dropEarly() { if (early) early.traverse((o) => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } }); early = null; }
renderer.debug.checkShaderErrors = false;                        // asking makes the page wait for each shader
/* The pictures' average colours, from the last time this model was shown. */
const tints = (() => { try { return JSON.parse(localStorage.getItem("mira.tints")) || {}; } catch (e) { return {}; } })();
async function firstParts(root, going) {
  const heavy = weight(root), later = root.userData.pictures || new Map();
  const whole = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3()).length(), box = new THREE.Box3(), parts = [];
  root.traverse((o) => {
    if (!o.isMesh && !o.isLine && !o.isPoints) return;
    for (let p = o; p && p !== root.parent; p = p.parent) if (!p.visible) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    parts.push({ o, culled: o.frustumCulled, size: box.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld).getSize(new THREE.Vector3()).length() });
  });
  parts.sort((a, b) => b.size - a.size);
  const known = tints.url === model.url ? tints.c : {}, pics = new Map();     // picture -> the textures that show it, largest part first
  for (const { o } of parts) for (const m of [].concat(o.material)) for (const [use, t] of Object.entries(m)) {
    if (!t || !t.isTexture || !later.has(t.source)) continue;
    let p = pics.get(t.source);
    if (!p) {
      pics.set(t.source, p = { ...later.get(t.source), source: t.source, on: new Map() });
      // meanwhile: flat for a relief, neutral for the rest; leaves and glass wait unseen, or they would be solid sheets
      const seen = use === "map" || use === "emissiveMap", c = seen ? known[p.index] || [150, 148, 144] : use === "normalMap" ? [128, 128, 255] : [255, 255, 255];
      p.seen = seen;
      t.source.data = new ImageData(new Uint8ClampedArray([...c, use === "map" && (m.transparent || m.alphaTest > 0) ? 0 : 255]), 1, 1);
    }
    if (!p.on.has(t)) p.on.set(t, new Set());
    p.on.get(t).add(m).use = use;
  }
  // each part's own switch only: `layers` hides a part without hiding the parts inside it
  for (const { o } of parts) { o.layers.disableAll(); o.frustumCulled = false; }
  const job = { root, url: model.url, parts, next: 0, n: 12, pics: [...pics.values()], heavy, tints: tints.url === model.url ? null : [] };
  root.userData.pictures = null;
  const first = Math.min(Math.ceil(parts.length * 0.5), parts.filter((p) => p.size > whole * 0.04).length) || parts.length;
  const behind = !!host.querySelector(".still"), all = behind ? parts.length + job.pics.length : first;
  const tell = () => say(`Preparing the 3D home… ${Math.min(99, Math.floor((100 * (job.next + (behind ? pics.size - job.pics.length : 0))) / all))}%`);
  // A batch that takes long is made smaller, so the page stays alive, but never below a twentieth of the home:
  // on a computer slow at every step, whatever the batch, two parts at a time took minutes.
  const least = Math.ceil(parts.length / 20);
  heavy.batches = 0; heavy.batching = 0;                         // for the log
  const more = async (upto) => {                                 // the next few parts, by themselves
    const some = parts.slice(job.next, Math.min(upto, job.next + job.n)); some.forEach(({ o }) => o.layers.enable(0));
    const t0 = performance.now(); draw(); some.forEach(({ o }) => o.layers.disableAll()); cardGiven(); openNext(job);
    do await nextFrame(); while (cardBusy() && going());
    const ms = performance.now() - t0;
    job.next += some.length; job.n = Math.max(least, Math.min(300, Math.round(job.n * Math.min(3, Math.max(0.3, 90 / Math.max(1, ms)))))); tell();
    heavy.batches++; heavy.batching += ms / 1000;
  };
  const asking = performance.now(); await shaders(root, going); heavy.shaders = (performance.now() - asking) / 1000; dropEarly(); if (!going()) return null;
  while (job.next < first) { await more(first); if (!going()) return null; }
  // the last picture of the home is still there to look at: go on behind it, for a moment or until it is touched
  const until = performance.now() + 1000;
  while (behind && !hand() && performance.now() < until && (job.next < parts.length || job.pics.length)) {
    if (job.next < parts.length) await more(parts.length); else { sharpen(job); tell(); await nextFrame(); }
    if (!going()) return null;
  }
  for (const { o, culled } of parts.slice(0, job.next)) { o.layers.enable(0); o.frustumCulled = culled; }
  job.n = 8; renderer.shadowMap.needsUpdate = true;
  return job;
}
function draw() {
  const t0 = performance.now();
  if (renderer.shadowMap.needsUpdate && CUT.constant !== cutAt) { CUT.constant = cutAt; renderer.render(scene, camera); showCut(); }   // the daylight comes in as from above, ceilings or not
  renderer.render(scene, camera); return performance.now() - t0;
}
/* This frame's few more parts (drawn once wherever they are, so turning the home finds them ready). */
function addParts(job) {
  const some = job.parts.slice(job.next, job.next + job.n); some.forEach(({ o }) => o.layers.enable(0));
  const ms = draw(); some.forEach((p) => { p.o.frustumCulled = p.culled; });
  job.next += some.length; job.n = ms > 40 ? Math.max(3, job.n >> 1) : Math.min(60, Math.ceil(job.n * 1.5));
  if (job.next >= job.parts.length) renderer.shadowMap.needsUpdate = true;       // now with everyone's shadow
}
/* Open the next pictures' files, a few ahead: that is done beside the page, and more would only fill the memory. */
const AHEAD = 6;
function openNext(job) {
  for (const p of job.pics.slice(0, AHEAD)) if (!p.opening) { p.opening = true; p.open().then((im) => { p.full = im; }, () => { p.full = null; }); }
}
/* The next pictures, to the graphics card, once it has done with those before; then their copies in
 * memory go: a large home's take hundreds of megabytes. (Card emptied: the model loads again.) */
function sharpen(job) {
  openNext(job);
  if (cardBusy()) return;
  const t0 = performance.now(); let given = 0;
  while (given < 1.5e6 && performance.now() - t0 < 8) {
    const at = job.pics.slice(0, AHEAD).findIndex((p) => p.full !== undefined); if (at < 0) break;
    const [{ source, full, on, index, seen }] = job.pics.splice(at, 1);
    if (!full) continue;                                         // a damaged picture: its part keeps the plain colour
    let show = null;
    if (full.isTexture) for (const [t, where] of on) {           // a texture of its own, in the dot's place, set as the dot was
      show = full.clone();
      for (const k of ["name", "wrapS", "wrapT", "magFilter", "minFilter", "anisotropy", "colorSpace", "channel", "rotation", "matrixAutoUpdate"]) show[k] = t[k];
      show.offset.copy(t.offset); show.repeat.copy(t.repeat); show.center.copy(t.center); show.matrix.copy(t.matrix); show.flipY = false; show.needsUpdate = true;
      renderer.initTexture(show);
      for (const m of where) m[where.use] = show;
      t.dispose();
    } else {
      for (const t of on.keys()) t.dispose();                    // its place on the card has the dot's size
      source.data = full;
      for (const t of on.keys()) { t.needsUpdate = true; renderer.initTexture(t); show = t; }
    }
    const im = full.isTexture ? full.image : full, size = im.width * im.height; given += full.isTexture ? size / 4 : size;
    job.heavy.pictures++; job.heavy.pixels += size;
    if (job.tints && seen) job.tints.push([index, show]);
    if (!full.isTexture) { source.data = { width: full.width, height: full.height }; if (full.close) full.close(); }
  }
  if (given) cardGiven();
  if (!job.pics.length && job.tints) keepTints(job);
}
/* Each picture's average colour, for the next opening: drawn on one dot each, by the card. */
function keepTints(job) {
  const n = job.tints.length, spot = new THREE.WebGLRenderTarget(Math.max(1, n), 1), one = new THREE.Scene(), eye = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ toneMapped: false })), was = renderer.autoClear, c = {}, px = new Uint8Array(4 * Math.max(1, n)), col3 = new THREE.Color();
  one.add(quad); renderer.setRenderTarget(spot); renderer.autoClear = false;
  job.tints.forEach(([, t], i) => { quad.material.map = t; if (!i) quad.material.needsUpdate = true; spot.viewport.set(i, 0, 1, 1); renderer.setRenderTarget(spot); renderer.render(one, eye); });
  renderer.readRenderTargetPixels(spot, 0, 0, n, 1, px);
  renderer.setRenderTarget(null); renderer.autoClear = was;
  job.tints.forEach(([i], k) => { col3.setRGB(px[4 * k] / 255, px[4 * k + 1] / 255, px[4 * k + 2] / 255).convertLinearToSRGB(); c[i] = [col3.r, col3.g, col3.b].map((v) => Math.round(v * 255)); });
  spot.dispose(); quad.geometry.dispose(); quad.material.dispose(); job.tints = null;
  try { localStorage.setItem("mira.tints", JSON.stringify({ url: job.url, c })); } catch (e) { /* full: no matter */ }
}
/* A picture of the home for the next opening (app.js shows it at once): from where the view
 * starts, without people, names or paths, which would be old by then. */
function keepStill() {
  if (!world || !startsAt || !window.MIRA.still || window.MIRA.still.kept()) return;
  const at = camera.position.clone(), turn = camera.quaternion.clone(), off = [];
  for (const o of world.group.children) if (o.visible && !o.userData.ground) { o.visible = false; off.push(o); }
  camera.position.copy(startsAt.at); camera.quaternion.copy(startsAt.turn); camera.updateMatrixWorld(true);
  renderer.render(scene, camera);
  window.MIRA.still.keep(renderer.domElement, host.clientWidth, host.clientHeight);
  for (const o of off) o.visible = true;
  camera.position.copy(at); camera.quaternion.copy(turn); camera.updateMatrixWorld(true);
  renderer.render(scene, camera);
}

/* ---------- the virtual visit (walk3d.js): the same home and the same live state, walked through ---------- */
/* `on`: asked for; `ready`: the visitor stands in the home (the model is there and its index made).
 * The visitor is in metres in the model's own space, so the floor MIRA shows can change under way. */
const visit = { on: false, ready: false, index: null, of: null, work: null, floor: 0, room: null };
const showCut = () => { CUT.constant = visit.ready ? 1e9 : cutAt; };
const eye3 = new THREE.Vector3(), look3 = new THREE.Vector3();
const toScene = (p, out = new THREE.Vector3()) => out.copy(p).multiplyScalar(world.metre).add(model.holder.position);
const toHome = (p, out = new THREE.Vector3()) => out.copy(p).sub(model.holder.position).divideScalar(world.metre);
const onPlan = (x, z) => ({ x: (x * world.metre + model.holder.position.x) / S + world.cx, y: (z * world.metre + model.holder.position.z) / S + world.cz });
const storeyY = (i) => { const f = world.L.floor.list[i]; return (f ? f.y : world.L.model.frame[3]) / world.perMeter; };
/* The rooms drawn on this floor, watched by MIRA (zone) or not. */
const drawn = () => [...Object.entries(world.L.rooms).filter(([, r]) => !r.unplaced).map(([z, r]) => ({ name: z, zone: z, r })),
  ...Object.entries(world.L.extra).map(([n, r]) => ({ name: n.replace(/ \(Floor \d+\)$/, ""), zone: null, r }))];
const within = (r, p) => (r.pts ? window.PresenceInPoly(p, r.pts) : p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h);
const walk = createWalk(renderer.domElement, {
  ready: () => visit.ready, index: () => visit.index, clear: () => (visit.room && world.L.stairs(visit.room) ? null : clearHere()),   // on a staircase: its walls and railings only
  home: (x, z) => drawn().some(({ r }) => within(r, onPlan(x, z))),
  rayAt(cx, cy) {
    const b = renderer.domElement.getBoundingClientRect(); ndc.set(((cx - b.left) / b.width) * 2 - 1, -((cy - b.top) / b.height) * 2 + 1);
    ray.setFromCamera(ndc, camera); return { o: toHome(ray.ray.origin), d: ray.ray.direction.clone() };
  },
});
/* Where one arrives: in the room asked for, else a living room or a hall of this floor, else its largest room. */
const ARRIVAL = /main|living|salon|s\u00e9jour|sejour|hall|entr/i;
function arrive(name) {
  const all = drawn(), size = ({ r }) => r.w * r.h;
  const room = all.find((q) => q.name === name) || all.sort((a, b) => ARRIVAL.test(b.name) - ARRIVAL.test(a.name) || !!b.zone - !!a.zone || size(b) - size(a))[0];
  if (!room) return { x: 0, y: storeyY(visit.floor), z: 0, yaw: 0 };
  const c = toHome(world.P(room.r.label || { x: room.r.x + room.r.w / 2, y: room.r.y + room.r.h / 2 }));
  const a = toHome(world.P(room.r)), b = toHome(world.P({ x: room.r.x + room.r.w, y: room.r.y + room.r.h }));
  return landing(visit.index, { stairs: world.L.stairs(room.name), box: [a.x, a.z, b.x, b.z], at: { x: c.x, z: c.z }, y: storeyY(visit.floor), inside: (x, z) => within(room.r, onPlan(x, z)) });
}
/* What differs in the scene: ceilings, a sky, no ground of the page's colour, no haze. After each build(). */
function visitScene() {
  if (visit.index && visit.of !== model.root) { visit.index = visit.of = null; visit.ready = false; }
  if (visit.on && !world.hasModel) { window.live3dVisit(false); if (window.onVisitEnd) window.onVisitEnd(); return; }
  const V = visit.ready;
  scene.background = V ? skyMap() : null; scene.backgroundIntensity = world.theme.bg.getHSL({}).l < 0.5 ? 0.4 : 1;
  if (V) { scene.fog.near = 400; scene.fog.far = 500; }
  for (const o of world.group.children) if (o.userData.ground) o.visible = !V;
  if (V && world.L.floor.i !== visit.floor) { visit.floor = world.L.floor.i; walk.stand(arrive()); }   // the floor picker
  showCut(); if (visit.shown !== V) { visit.shown = V; resize(); }
}
function visitStep(now) {
  if (!visit.ready) {                                            // its index first, a little per frame
    if (!model.root || model.busy) return;
    if (visit.of !== model.root) { visit.of = model.root; visit.index = null; model.holder.updateMatrixWorld(true); visit.work = walkIndex(model.root, model.holder, world.perMeter); }
    if (!visit.index) {
      const t0 = performance.now(); let s;
      do s = visit.work.next(); while (!s.done && performance.now() - t0 < 14);
      if (!s.done) return;
      visit.index = s.value; visit.work = null;
    }
    visit.ready = true; visit.floor = world.L.floor.i; visit.room = null;
    walk.stand(arrive(selected)); walk.set(true); build();
  }
  walk.step(now); if (walk.busy) handAt = now;                   // the visitor's hand on the view, joystick and keys too
  const me = walk.me, list = world.L.floor.list;
  // the storey the feet have reached: close to the upper floor to go up, well below this one to go down
  let i = 0; list.forEach((f, k) => { if (me.y >= storeyY(k) - (k > visit.floor ? 0.3 : 0.9)) i = k; });
  if (list.length && i !== visit.floor) { visit.floor = i; if (window.onVisitFloor) window.onVisitFloor(i); }   // builds the scene again
  toScene(eye3.set(me.x, me.y + EYE, me.z), camera.position); camera.rotation.set(-me.pitch, -me.yaw, 0, "YXZ"); camera.updateMatrixWorld();
  // off the floor: on the stairs, whatever is drawn under them
  const p = onPlan(me.x, me.z), up = Math.abs(me.y - storeyY(visit.floor)) > 0.25, climb = (q) => (up && world.L.stairs(q.name) ? 1 : 0);
  const here = drawn().filter(({ r }) => within(r, p)).sort((a, b) => climb(b) - climb(a) || a.r.w * a.r.h - b.r.w * b.r.h)[0], name = here ? here.name : "";
  if (visit.room !== name) { visit.room = name; if (window.onVisitRoom) window.onVisitRoom(name, here ? here.zone : null); }
}
/* Names during a visit: only what one could see from here, not through the walls; nor the name of one's own room. */
function visitNames() {
  const from = toHome(camera.position, look3).clone(), d = new THREE.Vector3();
  world.group.traverse((o) => {
    if (!o.isCSS2DObject) return;
    toHome(o.position, d).sub(from); const far = d.length(); d.divideScalar(far || 1);
    const own = world.rooms[visit.room] && world.rooms[visit.room].lab === o;
    o.element.classList.toggle("l3-out", own || far > 14 || visit.index.ray(from, d, Math.max(0.05, far - 0.25), true) != null);
  });
  declutter();
}
function visitRoom(z) {                                          // a room picked under the plan: go there
  if (!visit.ready || !world.L.rooms[z] || visit.room === z) return;
  const to = arrive(z); walk.stand(to, !reduce && Math.abs(to.y - walk.me.y) < 1);
}
function visitDevice(kind, key, p) {                             // a device picked in the side panel: go to its room, look at it
  if (!visit.ready) return;
  const zone = ((data.state[kind === "csi" ? "csi" : "anchors"] || {})[key] || {}).zone;
  if (world.L.rooms[zone] && visit.room !== zone) walk.stand(arrive(zone));
  walk.face(toHome(p));
}
window.live3dVisit = (on) => {
  if (visit.on === on) return;
  visit.on = on; controls.setOn(!on);
  if (!on) { walk.set(false); const was = visit.ready; visit.ready = false; visit.room = null; if (was && world) build(); }
};
window.live3dMove = (x, y) => walk.move(x, y);

const clock = window.MIRA.sceneClock();
const seenFrom = new THREE.Vector3(); let movedAt = 0;
function frame(now) {
  requestAnimationFrame(frame);
  const time = clock(now);                                      // stops while a replay is paused
  if (!world || !data || model.busy || host.offsetParent === null || document.hidden) return;
  const s = data.state, thr = s.threshold || 3, T = world.theme;
  if (visit.on) visitStep(now); else controls.update(now);

  for (const [z, zs] of Object.entries(s.zones)) {
    const A = zoneAnim[z] || (zoneAnim[z] = { walk: 0, stand: 0, drift: Math.random() * 10 });
    A.walk += ((zs.state === "movement" ? 1 : 0) - A.walk) * 0.06;
    A.stand += ((zs.state === "occupied" ? 1 : 0) - A.stand) * 0.04;
  }
  for (const [m, a] of Object.entries(s.anchors)) window.LinkEase(linkLook[m] || (linkLook[m] = {}), a, thr);

  // rings from the UDR
  world.rings.forEach((m, i) => {
    const per = world.nR > 1 ? 2 : 4, ph = ((time / 6000) + (i % per) / per) % 1, r = 0.6 + ph * world.span * (world.nR > 1 ? 0.3 : 0.7);
    m.scale.set(r, r, r); m.material.opacity = reduce ? 0 : 0.35 * (1 - ph) * window.MIRA.waveAlpha(waves);
  });
  for (const h of world.halos) h.material.opacity = h.userData.base + 0.2 * Math.sin(time / 400);

  // rooms
  for (const [z, R] of Object.entries(world.rooms)) {
    const A = zoneAnim[z] || { walk: 0, stand: 0 }, zs = s.zones[z] || {};
    const e = new THREE.Color(0).lerp(T.hot, 0.35 * A.walk * (0.8 + 0.2 * Math.sin(time / 250))).lerp(T.ok, 0.25 * A.stand);
    R.floorMat.emissive.copy(e);
    if (R.floorMat.transparent) {                               // over a model or a picture: only a room in use is tinted
      R.floorMat.color.copy(T.spark).lerp(T.ok, A.stand).lerp(T.hot, A.walk);
      R.floorMat.opacity = (window.MIRA_PLAIN ? 0 : 0.02) + 0.5 * Math.max(A.walk, A.stand * 0.9);
    }
    R.wallMat.color.copy(T.spark).lerp(T.hot, A.walk).lerp(T.ok, A.stand * (1 - A.walk));
    R.wallMat.opacity = 0.07 + 0.16 * Math.max(A.walk, A.stand * 0.7);
    R.edgeMat.color.copy(T.line).lerp(T.hot, A.walk).lerp(T.ok, A.stand * (1 - A.walk) * 0.8);
    const rs = ROOM_STATE[zs.state] || ROOM_STATE.learning, st = rs.label;
    const small = R.lab.element.lastChild, cls = rs.cls;
    if (small.textContent !== (cls ? st : "")) small.textContent = cls ? st : "";
    if (small.className !== cls) small.className = cls;
    R.lab.element.classList.toggle("sel", z === selected);
  }

  // beams
  for (const [mac, Lk] of Object.entries(world.links)) {
    const { sc = 0, hot: k = 0, stir = 0 } = linkLook[mac] || {};
    const amp = reduce ? 0 : (0.04 + k * Math.min(sc, 8) * 0.09) * world.sz, phase = time / (380 - 200 * k);
    const lost = window.DeviceLost(s.anchors[mac]), c = lost ? T.bad.clone() : T.spark.clone().lerp(T.stir, stir).lerp(T.hot, k);   // can't be heard: red, and no line to it
    const pos = Lk.geo.attributes.position.array;
    // packets one every 2.5 sizes whatever the beam's length (a fixed count made short beams solid, long ones dotted)
    const size = (0.5 + 0.3 * k) * (visit.ready ? 0.14 * world.metre : Math.max(0.5, world.sz)), n = Math.max(3, Math.min(N, Math.round(Lk.start.distanceTo(Lk.end) * 1.15 / (size * 1.6))));
    Lk.geo.setDrawRange(0, n);
    for (let i = 0; i < n; i++) {
      const t = ((i / n) + time / (3200 - 1400 * k)) % 1;
      arcPoint(Lk.start, Lk.end, t, amp, phase, tmp, Lk.lift);
      pos[i * 3] = tmp.x; pos[i * 3 + 1] = tmp.y; pos[i * 3 + 2] = tmp.z;
    }
    Lk.geo.attributes.position.needsUpdate = true;
    Lk.mat.color.copy(c); Lk.mat.size = size; Lk.mat.opacity = 1;
    const lp = Lk.lineGeo.attributes.position.array;
    for (let i = 0; i < 60; i++) { arcPoint(Lk.start, Lk.end, i / 59, amp, phase, tmp, Lk.lift); lp[i * 3] = tmp.x; lp[i * 3 + 1] = tmp.y; lp[i * 3 + 2] = tmp.z; }
    Lk.lineGeo.attributes.position.needsUpdate = true;
    Lk.ghostLine.computeLineDistances();
    Lk.line.material.color.copy(c); Lk.line.material.opacity = 0.55 + 0.4 * k;
    Lk.ghostMat.color.copy(c); Lk.ghostMat.size = size * 0.8; Lk.ghostLine.material.color.copy(c);
    Lk.ghostLine.material.dashSize = size * 0.5; Lk.ghostLine.material.gapSize = size * 0.45;
    Lk.dev.material.emissive.copy(c);
    // waves off: hide the beams; replay: faint beams, so the figures stay easy to follow
    Lk.line.visible = Lk.ghostLine.visible = waves !== "off" && !lost;
    Lk.pts.visible = Lk.ghostPts.visible = waves === "on" && !lost;
    if (waves === "dim") { Lk.line.material.opacity = 0.18; Lk.ghostLine.material.opacity = 0.1; } else Lk.ghostLine.material.opacity = 0.3;
    // where it goes through a wall or a piece of furniture: a ring on the surface that flashes
    // as each packet passes
    for (const X of Lk.cross || []) {
      let near = 1; for (let i = 0; i < n; i++) { const t = ((i / n) + time / (3200 - 1400 * k)) % 1; near = Math.min(near, Math.abs(t - X.t)); }
      const flash = Math.max(0, 1 - near * n * 1.2), on = waves === "on";
      X.ring.visible = X.glow.visible = waves !== "off" && !lost;
      X.ring.material.color.copy(c); X.glow.material.color.copy(c);
      X.ring.material.opacity = (on ? 0.35 + 0.45 * flash : 0.15);
      X.ring.scale.setScalar(X.r * (1 + 0.25 * flash));
      X.glow.material.opacity = on ? 0.15 + 0.45 * flash : 0.06;
    }
  }

  // CSI nodes
  for (const [name, C] of Object.entries(world.csi)) {
    const n = (s.csi || {})[name] || {}, k = Math.min(1, n.norm || 0);
    const c = n.online ? T.sense.clone().lerp(T.hot, k) : T.bad.clone();
    C.puck.material.emissive.copy(c);
    C.waves.forEach((w, i) => {
      const ph = ((time / (4000 - 2200 * k)) + i / 3) % 1, r = world.hasModel ? (0.1 + ph * 1.1) * world.metre : 0.3 + ph * 1.3;
      w.scale.set(r, r * 0.6, r); w.material.color.copy(c);
      w.material.opacity = n.online && !reduce ? (0.12 + 0.3 * k) * (1 - ph) * window.MIRA.waveAlpha(waves) : 0;
    });
  }

  // figures: walk back and forth along a segment at a steady pace; the stride
  // phase follows the distance covered so the feet don't slide, and the body
  // turns to face where it is going (with a short pause at each end).
  const placed = world.people.length ? track(window.RadarPeople(s, world.radar, world.upm), time / 1000, world.upm || 1) : [];
  const placedZones = new Set(placed.map((p) => p.zone));
  world.people.forEach((F, i) => {
    const p = placed[i];
    F.root.visible = !!p;
    if (!p) { F.key = null; return; }
    const target = world.P(p, 0.08);
    if (F.key !== p.key) { F.key = p.key; F.root.position.copy(target); F.phase = 0; F.gait = 0; }
    const dt = Math.min(0.05, Math.max(0, (time - (F.lastT || time)) / 1000)); F.lastT = time;
    const before = F.root.position.clone();
    F.root.position.lerp(target, reduce ? 1 : Math.min(1, dt * 3));
    const step = before.distanceTo(F.root.position);
    if (step > 1e-4 && p.moving) F.root.rotation.y = Math.atan2(F.root.position.x - before.x, F.root.position.z - before.z);
    else if (!p.moving) faceCamera(F, dt);
    F.phase = (F.phase || 0) + (step / (STRIDE * F.unit)) * Math.PI * 2;
    F.gait = (F.gait || 0) + ((p.moving && !reduce ? 1 : 0) - (F.gait || 0)) * Math.min(1, dt * 6);
    pose(F, F.gait, F.phase, 1, p.moving ? T.hot : T.ok, time, T, p.moving ? 1 : 0);
  });

  for (const [z, F] of Object.entries(world.figures)) {
    const A = zoneAnim[z] || { walk: 0, stand: 0 };
    let presence = placedZones.has(z) ? 0 : Math.max(A.walk, A.stand);
    if (visit.ready) presence *= Math.min(1, Math.max(0, Math.hypot(camera.position.x - F.root.position.x, camera.position.z - F.root.position.z) / world.metre - 0.5) / 0.9);   // fades as the visitor comes near
    F.root.visible = presence > 0.02;
    if (!F.root.visible) continue;
    const way = window.FigureWalk(world.L, z, s), key = way.key;   // where layout.js says, as in 2D
    let p0 = world.P(way.a, 0.08), p1 = world.P(way.b, 0.08), stay = false;
    const floor = world.hasModel ? clearRoom(z) : null;
    if (floor) {                                                 // in a model: round the furniture
      if (!F.way || F.way.floor !== floor || F.way.key !== key) {
        const w = floor.way(toHome(p0).clone(), toHome(p1).clone());
        F.way = { floor, key, still: !!w && w.still, a: w ? toScene(w.a).setY(0.08) : p0, b: w ? toScene(w.b).setY(0.08) : p1 };
      }
      p0 = F.way.a; p1 = F.way.b; stay = F.way.still;
    } else if (world.hasModel && !world.L.stairs(z)) { F.root.visible = false; F.key = null; continue; }   // still measuring: a moment
    const L = p0.distanceTo(p1) || 1;
    if (F.key !== key) { F.key = key; F.t = 0.5; F.dir = 1; F.pause = 0; F.phase = 0; F.gait = 0; F.root.position.copy(p0.clone().lerp(p1, 0.5)); }
    const dt = Math.min(0.05, Math.max(0, (time - (F.lastT || time)) / 1000)); F.lastT = time;
    let gaitTarget = 0;
    if (A.walk > 0.5 && !reduce && !stay) {
      if (F.pause > 0) F.pause -= dt;
      else {
        F.t += (F.dir * PACE * F.unit * dt) / L; F.phase += ((PACE * dt) / STRIDE) * Math.PI * 2; gaitTarget = 1;
        if (F.t >= 1) { F.t = 1; F.dir = -1; F.pause = 0.7; } else if (F.t <= 0) { F.t = 0; F.dir = 1; F.pause = 0.7; }
      }
    }
    F.gait += (gaitTarget - F.gait) * Math.min(1, dt * 8);
    if (F.gait < 0.05) F.phase += (Math.round(F.phase / Math.PI) * Math.PI - F.phase) * Math.min(1, dt * 6);
    const target = p0.clone().lerp(p1, F.t);
    F.root.position.x += (target.x - F.root.position.x) * Math.min(1, dt * 12);
    F.root.position.z += (target.z - F.root.position.z) * Math.min(1, dt * 12);
    const step = (world.stepAt || {})[z], ground = step ? Math.max(0, step(F.root.position.x, F.root.position.z)) : floor ? floor.ground * world.metre : 0;   // on the step under the feet; seen from upstairs, at the top (what is below that floor is not drawn)
    F.ground = F.ground == null || F.groundKey !== key + !!step ? ground : F.ground + (ground - F.ground) * Math.min(1, dt * 8); F.groundKey = key + !!step;
    // heading: towards the end it walks to (forward is +z in the figure's space)
    const to = F.dir > 0 ? p1 : p0, from = F.dir > 0 ? p0 : p1;
    const heading = A.walk > 0.5 && !stay ? Math.atan2(to.x - from.x, to.z - from.z)
      : Math.atan2(camera.position.x - F.root.position.x, camera.position.z - F.root.position.z);   // still: face the viewer
    let dh = heading - F.root.rotation.y; dh = Math.atan2(Math.sin(dh), Math.cos(dh));
    F.root.rotation.y += dh * Math.min(1, dt * (F.pause > 0 ? 5 : 8));
    pose(F, F.gait, F.phase, presence, A.walk > A.stand ? T.hot : T.ok, time, T, A.walk);
    F.root.position.y += F.ground;
  }

  const moved = camera.position.distanceToSquared(seenFrom) > 1e-9; seenFrom.copy(camera.position); if (moved) movedAt = now;
  keepPace(now);
  const job = model.job, free = !hand(), still = free && ((window.MIRA_TURN && !visit.on) || now - movedAt > 400);   // the slow turn moves it too: nobody's hand
  if (job && free && job.next < job.parts.length) addParts(job);
  else {
    if (job && free && job.pics.length) sharpen(job);
    draw();
    if (job && job.shown && job.next >= job.parts.length && !job.pics.length) { model.job = null; job.complete = performance.now(); model.keep = now; renderer.shadowMap.needsUpdate = true; }   // leaves have their shapes now
    if (model.keep && still && !visit.on && now - model.keep > 1500) { model.keep = 0; keepStill(); }
  }
  labels.render(scene, camera);
  if (now - (world.declutterAt || 0) > 150) { world.declutterAt = now; if (visit.ready) visitNames(); else declutter(); }
  if (model.root && !model.job) findClear();
  if (model.root && free) findSteps();
  if (model.root && !model.job) findCrossings(still);
}

/* Room names and access point tags never sit on top of each other: the room open in the side
 * panel first, then the rooms with someone in them, the other rooms, the access points; among
 * equals the nearest. A tag in the way moves beside the names (below, above, to a side). A name that would cover one already shown
 * waits (hidden) until the view leaves it room. */
function declutter() {
  const near = (R) => camera.position.distanceToSquared(R.lab.position);
  const items = Object.entries(world.rooms).map(([z, R]) => {
    const el = R.lab.element, small = el.lastChild;
    const busy = small && (small.classList.contains("hot") || small.classList.contains("ok"));
    return { el, rank: (z === selected ? 0 : busy ? 1 : 2), d: near(R) };
  }).concat(world.apLabs.map((lab) => ({ el: lab.element, lab, rank: 3, d: near({ lab }) }))).filter((x) => x.el.style.display !== "none" && !(visit.ready && x.el.classList.contains("l3-out"))).sort((a, b) => a.rank - b.rank || a.d - b.d);
  const taken = [];
  for (const it of items) {
    let r = it.el.getBoundingClientRect();
    const hits = (b, m = 0) => taken.some((t) => b.left < t.right + 4 + m && b.right > t.left - 4 - m && b.top < t.bottom + 2 + m && b.bottom > t.top - 2 - m);
    let clash = r.width && hits(r);
    if (it.lab && r.width) {                                    // an access point's tag: the first free place around its own
      const [ox, oy] = it.lab.userData.off || [0, 0], w = r.width + 8, at = (x, y) => ({ left: r.left - ox + x, right: r.right - ox + x, top: r.top - oy + y, bottom: r.bottom - oy + y });
      const spots = [[0, 0], [0, 22], [0, -22], [0, 44], [0, -44], [w, 0], [-w, 0]];
      const to = spots.find(([x, y]) => !hits(at(x, y), x === ox && y === oy ? 0 : 3));     // a little more room to move than to stay: no flicker
      clash = !to;
      if (to) { r = at(...to); if (to[0] !== ox || to[1] !== oy) { it.lab.userData.off = to; it.el.style.translate = `${to[0]}px ${to[1]}px`; } }
    }
    it.el.classList.toggle("l3-hide", !!clash);
    if (!clash && r.width) taken.push(r);
  }
}

function resize() {
  const r = host.getBoundingClientRect();
  if (!r.width || !r.height) return;
  renderer.setSize(r.width, r.height, false);
  renderer.domElement.style.width = r.width + "px"; renderer.domElement.style.height = r.height + "px";
  labels.setSize(r.width, r.height);
  camera.aspect = r.width / r.height;
  camera.fov = visit.ready ? 51.6 : r.width < 600 ? 55 : 42;       // a visit: VESTA's 0.9 rad
  // the glass covers the picture's edges (sheet.js): the middle of the view is the middle of what is left, and what fitted still fits
  const V = window.MIRA.cover, dx = V.right - V.left, dy = V.bottom - V.top;
  if (!visit.ready && (dx || dy)) camera.setViewOffset(r.width, r.height, dx / 2, dy / 2, r.width, r.height); else camera.clearViewOffset();
  if (!visit.ready && r.width >= 600) camera.fov = 2 * Math.atan(Math.tan(camera.fov * Math.PI / 360) * r.height / Math.max(120, r.height - V.top - V.bottom)) * 180 / Math.PI;
  camera.updateProjectionMatrix();
}

window.live3dUpdate = (d) => {
  data = d;
  const k = Object.keys(d.state.zones || {}).join("|") + "#" + Object.keys(d.state.anchors || {}).join("|") + "#" + Object.keys(d.state.csi || {}).join("|") + "#" + JSON.stringify(d.layout || {}) + "#" + (window.MIRA_FLOOR || 0) + "#" + !!window.MIRA_PLAIN;
  if (k !== key || !world) { key = k; resize(); build(); }
};
window.live3dRetheme = () => { if (data) build(); };
/* The browser took the graphics memory back (sleep, a long time in the background, a driver reset):
 * three.js reloads the pictures and shapes, but what was drawn once on the graphics card (the
 * reflected sky, the shadows) comes back black and left the home dark. Draw them again. */
renderer.domElement.addEventListener("webglcontextrestored", () => {
  sky = null;
  if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
  if (model.root) { model.holder.remove(model.root); disposeTree(model.root); model.root = null; }
  model.url = null; model.job = null; model.busy = false;        // its pictures are gone from memory: load it again (from the browser's copy)
  if (data) build();
});
/* Tap / click on a room's floor opens it; a drag (orbit) doesn't. */
let selected = null, waves = "on";
window.live3dSelect = (z) => { selected = z || null; if (z) visitRoom(z); };
window.live3dFocus = (kind, key) => {                             // a device picked in the side panel: glide to it
  const p = world && world.devAt[(kind === "csi" ? "csi:" : "anchors:") + key];
  if (p && visit.on) visitDevice(kind, key, p);
  else if (p) controls.glide(p, world.hasModel ? 4 * world.metre : Math.max(6, world.span * 0.35));
};
window.live3dCamera = () => ({ target: controls.target.toArray(), position: camera.position.toArray(), visit: visit.ready ? { ...walk.me, room: visit.room } : null });   // read-only: tests, support
window.live3dTurn = (on) => controls.setTurn(on);
window.live3dWaves = (m) => { waves = m; };
window.live3dNames = (on) => { labels.domElement.classList.toggle("no-names", !on); };
window.live3dNames(!!window.MIRA_NAMES);
window.live3dRooms = (on) => { labels.domElement.classList.toggle("no-rooms", !on); };
window.live3dRooms(!!window.MIRA_ROOMS);
let downAt = null;
renderer.domElement.addEventListener("pointerdown", (e) => { downAt = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener("pointerup", (e) => {
  if (!downAt || !world || visit.on || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 6) return;
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  const hit = ray.intersectObjects(Object.values(world.rooms).map((R) => R.floor))[0];
  if (hit && window.onRoomPick) window.onRoomPick(hit.object.userData.zone);
});
new ResizeObserver(resize).observe(host); addEventListener("mira:cover", resize);
resize();
requestAnimationFrame(frame);
if (window.__lastPresence) window.live3dUpdate(window.__lastPresence);
