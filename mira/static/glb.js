/* GLB helpers shared by the 3D view and the floor-plan editor.
 * - loadGLB: load a (Draco-compressed) GLB, hide helper objects and duplicate
 *   state variants (e.g. cover.x__open / __half / __closed: only one is shown)
 * - analyze: footprint, floors, rooms, router position and the Home Assistant entities the
 *   model places (objects named after an entity id, or the exporter's entity list),
 *   (reads the `vk_rooms_json`
 *   room data and `vk_level` tags some Home Assistant 3D exporters store in the model;
 *   other models: floors found from their large flat surfaces)
 * - topDown: render a top-down picture of the model, used as the 2D plan
 * Model coordinates: Y up, floor plan on X (right) / Z (down). */
import * as THREE from "./vendor/three.module.min.js";
import { GLTFLoader } from "./vendor/GLTFLoader.js";
import { DRACOLoader } from "./vendor/DRACOLoader.js";
import { KTX2Loader } from "./vendor/KTX2Loader.js";

const _loaders = {};
function loader(lazy) {
  if (_loaders[lazy]) return _loaders[lazy];
  const draco = new DRACOLoader();
  draco.setDecoderPath(new URL("./vendor/draco/", import.meta.url).href);
  draco.setDecoderConfig({ type: "wasm" });
  const _loader = _loaders[lazy] = new GLTFLoader();
  if (lazy) _loader.register(laterPictures);
  _loader.setDRACOLoader(draco);
  // KTX2 / Basis textures (KHR_texture_basisu, e.g. models optimised with glTF-Transform):
  // the transcoder picks a GPU format, which needs a WebGL context to look at once
  try {
    const ktx2 = new KTX2Loader().setTranscoderPath(new URL("./vendor/basis/", import.meta.url).href);
    const probe = new THREE.WebGLRenderer();
    ktx2.detectSupport(probe);
    probe.dispose(); probe.forceContextLoss();
    _loader.setKTX2Loader(ktx2);
  } catch (e) { console.warn("KTX2 textures not available", e); }
  return _loader;
}

const HELPER = /^BAKED_|RoomData$/i;   // exporter helper objects, never drawn
const STATE = /^(.+?)__([a-z]+)(\.\d+)?$/i;
const PREFER = ["open", "unlocked", "on", "half", "closed", "locked", "off"];

function tidy(root) {
  // pick one state variant per entity
  const best = {};
  root.traverse((o) => {
    const m = STATE.exec(o.name || ""); if (!m) return;
    const rank = PREFER.indexOf(m[2].toLowerCase()), r = rank < 0 ? 99 : rank;
    if (!(m[1] in best) || r < best[m[1]]) best[m[1]] = r;
  });
  root.traverse((o) => {
    if (HELPER.test(o.name || "")) o.visible = false;
    const m = STATE.exec(o.name || "");
    if (m) { const rank = PREFER.indexOf(m[2].toLowerCase()); o.visible = (rank < 0 ? 99 : rank) === best[m[1]]; }
    if (o.isMesh) { o.castShadow = false; o.receiveShadow = false; }
  });
  return root;
}

const openPicture = (blob) => createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" }).catch(() => new Promise((ok, no) => {
  const im = new Image(), url = URL.createObjectURL(blob); im.onload = () => { URL.revokeObjectURL(url); ok(im); }; im.onerror = no; im.src = url;
}));
let _early = null;                                               // loadGLB's `materials`, for the load that starts
/* Pictures left for later: opening a large home's all at once takes seconds and hundreds of
 * megabytes before anything shows. Each texture starts as one dot, and the model's
 * `userData.pictures` keeps, for its source, the picture's file as it is in the model:
 * Map(source -> {index, open}). `open()` gives an image, or for a picture made for graphics
 * cards (KTX2) a texture of its own. */
function laterPictures(parser) {
  const usual = parser.loadImageSource.bind(parser), later = parser.later = new Map(), asked = {};
  parser.loadImageSource = (i, how) => {
    const def = parser.json.images[i];
    if (def.bufferView === undefined || !/^image\/(png|jpeg|webp|ktx2)$/.test(def.mimeType || "")) return usual(i, how);
    if (asked[i]) return asked[i].then((t) => t.clone());
    return (asked[i] = parser.getDependency("bufferView", def.bufferView).then((bytes) => {
      const t = new THREE.Texture(new ImageData(1, 1)); t.needsUpdate = true; t.userData.mimeType = def.mimeType;
      const card = def.mimeType === "image/ktx2" && parser.options.ktx2Loader;
      later.set(t.source, { index: i, open: card ? () => new Promise((ok, no) => card.parse(bytes, ok, no)) : () => openPicture(new Blob([bytes], { type: def.mimeType })) });
      return t;
    }));
  };
  // the materials are known before the shapes, which take seconds to unpack: whoever asked gets them now
  const beforeRoot = async () => {
    const told = parser.later.told = _early; _early = null; if (!told) return;
    const json = parser.json, kinds = new Map(), all = await parser.getDependencies("material");
    for (const mesh of json.meshes || []) for (const p of mesh.primitives) {
      const c = p.attributes.COLOR_0, size = c === undefined ? 0 : json.accessors[c].type === "VEC4" ? 4 : 3;
      if (p.material !== undefined) kinds.set(p.material + "/" + size, { material: all[p.material], colours: size });
    }
    told([...kinds.values()]);
  };
  return { name: "MIRA_later_pictures", beforeRoot: () => { beforeRoot().catch(() => {}); return null; } };
}

/** Load from a URL or an ArrayBuffer. Resolves to a THREE.Group. `lazy`: without its pictures (laterPictures), and
 * `materials([{material, colours}])` is called as soon as they are known, before the shapes. */
export function loadGLB(src, { lazy = false, materials = null } = {}) {
  _early = lazy ? materials : null;
  return new Promise((ok, bad) => {
    const done = (g) => {
      // three.js drops dots from object names (light.desk -> lightdesk): keep the file's own name
      const nodes = (g.parser && g.parser.json && g.parser.json.nodes) || [];
      g.scene.traverse((o) => { const a = g.parser && g.parser.associations.get(o); if (a && a.nodes != null && nodes[a.nodes]) o.userData.glbName = nodes[a.nodes].name || ""; });
      if (lazy) g.scene.userData.pictures = g.parser.later;
      g.scene.updateMatrixWorld(true); ok(tidy(g.scene));
    };
    if (src instanceof ArrayBuffer) loader(lazy).parse(src, "", done, bad);
    else loader(lazy).load(src, done, undefined, bad);
  });
}

function visibleInTree(o) { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; }

export function analyze(root) {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3(), tmp = new THREE.Box3();
  root.traverse((o) => {
    if (!o.isMesh || !visibleInTree(o)) return;
    o.geometry.computeBoundingBox();
    tmp.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld);
    box.union(tmp);
  });
  const out = { box: { minX: box.min.x, maxX: box.max.x, minY: box.min.y, maxY: box.max.y, minZ: box.min.z, maxZ: box.max.z }, rooms: [], udr: null };

  // room polygons stored by some exporters (`vk_rooms_json`), in the structure's local XY plane
  let data = null, ref = null;
  root.traverse((o) => {
    const u = o.userData || {};
    if (!data && typeof u.vk_rooms_json === "string") { try { data = JSON.parse(u.vk_rooms_json); } catch (e) { /* ignore */ } }
    if (!ref && u.vk_role === "structure") ref = o;
  });
  const M = ref ? ref.matrixWorld : new THREE.Matrix4().makeRotationX(Math.PI / 2);
  const W = (x, y) => { const v = new THREE.Vector3(x, y, 0).applyMatrix4(M); return [v.x, v.z]; };
  out.floors = findFloors(root, out.box);
  if (data && Array.isArray(data.rooms)) {
    for (const r of data.rooms) {
      if (!r || !r.name || !Array.isArray(r.points) || r.points.length < 3) continue;
      const f = Math.round(+r.floor) - 1;                       // exporters number floors from 1
      out.rooms.push({ name: String(r.name), pts: r.points.map((p) => W(+p.x, +p.y)), floor: f >= 0 && f < out.floors.length ? f : 0 });
    }
  }
  out.entities = placedEntities(root, data, W);
  const ent = data && Array.isArray(data.entities) ? data.entities.find((e) => /udr|unifi|router|gateway/i.test(e.entityId || "")) : null;
  if (ent) out.udr = W(+ent.x, +ent.y);
  else {
    root.traverse((o) => {
      if (out.udr || !/udr|unifi|router/i.test(o.name || "")) return;
      const b = new THREE.Box3().setFromObject(o), c = b.getCenter(new THREE.Vector3());
      out.udr = [c.x, c.z];
    });
  }
  return out;
}

/* Entities the model places: {entity_id: {x, z, y}} in model units, y the object's lowest
 * point (null when only the exporter's list gives it). Objects are named after an entity
 * (`light.desk`, `cover.blind__open`, `camera.porch.001`): the state suffix and Blender's
 * copy number are dropped, the first object of an entity kept. */
const ENTITY = /^([a-z_]+\.[a-z0-9_]+?)(?:__[a-z]+)?(?:\.\d+)?$/;
function placedEntities(root, data, W) {
  const out = {};
  root.traverse((o) => {
    const m = ENTITY.exec(o.userData.glbName || o.name || ""); if (!m || out[m[1]]) return;
    const b = new THREE.Box3().setFromObject(o, true); if (b.isEmpty()) return;
    const c = b.getCenter(new THREE.Vector3());
    out[m[1]] = { x: c.x, z: c.z, y: b.min.y, cy: c.y };          // y: its lowest point; cy: its middle
  });
  for (const e of (data && Array.isArray(data.entities) ? data.entities : [])) {
    const m = ENTITY.exec(String(e.entityId || "")); if (!m || out[m[1]] || !isFinite(+e.x) || !isFinite(+e.y)) continue;
    const [x, z] = W(+e.x, +e.y); out[m[1]] = { x, z, y: null };
  }
  return out;
}

/* The floors of a model, lowest first: [{name, y}] with y the floor's height in model
 * units, or [] for a single floor. Exporters that tag their structure with `vk_level`
 * give the floors directly (each level's lowest point). Other models: the heights where
 * large surfaces face up, at least 2.2 m apart and with room for a storey above. */
export function findFloors(root, box) {
  const unit = box.maxX - box.minX > 200 ? 100 : 1;             // the same rule as the plan scale: > 200 wide is in cm
  const levels = {}, parts = {};
  root.traverse((o) => {
    const u = o.userData || {};
    if (u.vk_level == null || u.vk_role !== "structure" || String(u.vk_exterior) === "True") return;
    const b = new THREE.Box3().setFromObject(o);
    if (b.isEmpty()) return;
    const k = String(u.vk_level);
    levels[k] = Math.min(levels[k] ?? Infinity, b.min.y);
    (parts[k] = parts[k] || []).push(o);
  });
  const keys = Object.keys(levels).sort((a, b) => +a - +b);
  // a level's floor is where one walks: its largest upward surface in its first metre. Its
  // lowest point can be a piece hanging below the slab (a stair, a beam, a window frame), 20 cm
  // under the floor in one exported villa, which cut its storeys at the wrong height.
  let ys = keys.map((k, i) => (i ? walkOn(parts[k], levels[k], levels[k] + 1.0 * unit, unit) ?? levels[k] : levels[k]));
  if (ys.length < 2) ys = flatFloors(root, box, unit);
  return ys.length < 2 ? [] : ys.map((y, i) => ({ name: `Floor ${i + 1}`, y: Math.round(y * 1000) / 1000 }));
}
/* Upward-facing area per 10 cm of height, over the meshes under `roots` (all meshes: root). */
function upAreas(roots, unit) {
  const bin = 0.1 * unit, bins = new Map(), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  for (const root of roots) root.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes.position || !visibleInTree(o)) return;
    const pos = o.geometry.attributes.position, idx = o.geometry.index, m = o.matrixWorld;
    const tri = idx ? idx.count / 3 : pos.count / 3, step = Math.max(1, Math.floor(tri / 20000));   // big meshes: a sample is enough
    for (let t = 0; t < tri; t += step) {
      const i0 = idx ? idx.getX(3 * t) : 3 * t, i1 = idx ? idx.getX(3 * t + 1) : 3 * t + 1, i2 = idx ? idx.getX(3 * t + 2) : 3 * t + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(m); b.fromBufferAttribute(pos, i1).applyMatrix4(m); c.fromBufferAttribute(pos, i2).applyMatrix4(m);
      n.crossVectors(b.clone().sub(a), c.clone().sub(a));
      const area = n.length() / 2;
      if (!area || n.y / (2 * area) < 0.95) continue;           // faces up
      const k = Math.round((a.y + b.y + c.y) / 3 / bin);
      bins.set(k, (bins.get(k) || 0) + area * step);
    }
  });
  return { bins, bin };
}
/* The height of the largest upward surface between lo and hi, or null. */
function walkOn(objs, lo, hi, unit) {
  const { bins, bin } = upAreas(objs, unit);
  let best = null, top = 0;
  for (const [k, v] of bins) { const y = k * bin; if (y >= lo - bin && y <= hi && v > top) { top = v; best = y; } }
  return best;
}
function flatFloors(root, box, unit) {
  const { bins, bin } = upAreas([root], unit);
  const top = Math.max(...bins.values(), 0), peaks = [];
  for (const [k, v] of [...bins].sort((x, y) => x[0] - y[0])) {
    if (v < top * 0.15) continue;
    const y = k * bin;
    if (y > box.maxY - 2.2 * unit) continue;                    // a roof or a ceiling, not a floor: no storey above it
    if (peaks.length && y - peaks[peaks.length - 1].y < 2.2 * unit) { if (v > peaks[peaks.length - 1].v) peaks[peaks.length - 1] = { y, v }; continue; }
    peaks.push({ y, v });
  }
  return peaks.map((p) => p.y);
}
/* Where a floor's view is cut, in model units: [from, to]. The floor's slab is kept,
 * the floors below are dropped, and walls are cut at 60% of the storey so rooms show. */
export function floorCut(floors, i, box) {
  if (!floors || floors.length < 2) return [box.minY - 1, box.minY + (box.maxY - box.minY) * 0.8];
  const y = floors[i].y, storey = (floors[i + 1] ? floors[i + 1].y : y + (y - floors[i - 1].y)) - y;
  return [y - 0.1 * storey, y + 0.6 * storey];
}

/** Top-down picture of the model (walls cut at ~80% height so rooms show; one floor's
 *  band only when `cut` = [from, to] is given). Always framed on the whole model, so
 *  every floor's picture lines up with the plan. */
export function topDown(root, box, maxPx = 2048, cut = null) {
  const w = box.maxX - box.minX, d = box.maxZ - box.minZ;
  const k = maxPx / Math.max(w, d), pw = Math.round(w * k), ph = Math.round(d * k);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1); renderer.setSize(pw, ph, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.localClippingEnabled = true;
  const [lo, hi] = cut || [box.minY - 1, box.minY + (box.maxY - box.minY) * 0.8];
  renderer.clippingPlanes = [new THREE.Plane(new THREE.Vector3(0, -1, 0), hi), new THREE.Plane(new THREE.Vector3(0, 1, 0), -lo)];
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x666677, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.2); sun.position.set(0.3, 1, 0.5); scene.add(sun);
  const parent = root.parent; scene.add(root);
  const cam = new THREE.OrthographicCamera(box.minX, box.maxX, -box.minZ, -box.maxZ, 0.1, (box.maxY - box.minY) * 4 + 10);
  cam.up.set(0, 0, -1);
  cam.position.set(0, box.maxY + (box.maxY - box.minY) + 5, 0);
  cam.lookAt(0, box.minY, 0);
  // lookAt resets orientation around the up vector; re-centre the frustum on the plan
  cam.position.x = 0; cam.position.z = 0;
  renderer.render(scene, cam);
  scene.remove(root); if (parent) parent.add(root);
  return new Promise((ok) => renderer.domElement.toBlob((b) => { renderer.dispose(); ok({ blob: b, width: pw, height: ph }); }, "image/webp", 0.85));  // PNG where WebP encoding isn't supported
}
