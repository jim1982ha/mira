/* GLB helpers shared by the 3D view and the floor-plan editor.
 * - loadGLB: load a (Draco-compressed) GLB, hide helper objects and duplicate
 *   state variants (e.g. cover.x__open / __half / __closed: only one is shown)
 * - analyze: footprint, rooms and UDR position (reads the `vk_rooms_json`
 *   room data some Home Assistant 3D exporters store in the model)
 * - topDown: render a top-down picture of the model, used as the 2D plan
 * Model coordinates: Y up, floor plan on X (right) / Z (down). */
import * as THREE from "./vendor/three.module.min.js";
import { GLTFLoader } from "./vendor/GLTFLoader.js";
import { DRACOLoader } from "./vendor/DRACOLoader.js";
import { KTX2Loader } from "./vendor/KTX2Loader.js";

let _loader = null;
function loader() {
  if (_loader) return _loader;
  const draco = new DRACOLoader();
  draco.setDecoderPath(new URL("./vendor/draco/", import.meta.url).href);
  draco.setDecoderConfig({ type: "wasm" });
  _loader = new GLTFLoader();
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

/** Load from a URL or an ArrayBuffer. Resolves to a THREE.Group. */
export function loadGLB(src) {
  return new Promise((ok, bad) => {
    const done = (g) => { g.scene.updateMatrixWorld(true); ok(tidy(g.scene)); };
    if (src instanceof ArrayBuffer) loader().parse(src, "", done, bad);
    else loader().load(src, done, undefined, bad);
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
  if (data && Array.isArray(data.rooms)) {
    for (const r of data.rooms) {
      if (!r || !r.name || !Array.isArray(r.points) || r.points.length < 3) continue;
      out.rooms.push({ name: String(r.name), pts: r.points.map((p) => W(+p.x, +p.y)) });
    }
  }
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

/** Top-down picture of the model (walls cut at ~80% height so rooms show). */
export function topDown(root, box, maxPx = 2048) {
  const w = box.maxX - box.minX, d = box.maxZ - box.minZ;
  const k = maxPx / Math.max(w, d), pw = Math.round(w * k), ph = Math.round(d * k);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1); renderer.setSize(pw, ph, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.localClippingEnabled = true;
  const cut = box.minY + (box.maxY - box.minY) * 0.8;
  renderer.clippingPlanes = [new THREE.Plane(new THREE.Vector3(0, -1, 0), cut)];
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
