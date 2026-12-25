/* The virtual visit: walking through the 3D home, with the controls of VESTA's walking mode
 * (its CameraController, walkerSpawn and keyLook, brought to three.js; same gestures, same speeds).
 *
 *   mouse / one finger    drag              look around
 *                         double-click/tap  walk to that spot
 *   two fingers           drag, pinch       walk, sidestep
 *   wheel / trackpad      vertical          walk; horizontal: sidestep; with Shift: look
 *   keys                  up down, W S      walk
 *                         left right, A D   turn
 *                         Q E               sidestep
 *                         Shift + up down   look up, down
 *   joystick (app.js)     move(x, y)        walk, sidestep
 *
 * Everything here is in metres, in the model's own space (y up): which floor MIRA shows, and at
 * what scale it is drawn, changes nothing for the visitor. live3d.js places the camera.
 */
import * as THREE from "./vendor/three.module.min.js";

export const EYE = 1.6;                                          // the eyes above the floor
const SPEED = 0.018, GLIDE = 0.6;                                // m per 1/60 s of push; what is left of it at the next picture
const LOOK = 0.004, WHEEL_LOOK = 0.0022, WHEEL = 0.0009, SWIPE = 0.0016, PINCH = 0.005;   // per pixel
const ASIDE = [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.4, -1.4];   // radians
const TURN = 0.03, TILT_MAX = 1.4;                               // radians per 1/60 s; about 80 degrees up or down
const STEP_CLEAR = 0.55, BODY_TOP = 1.55, BODY_R = 0.3;          // the body: clear of the steps, under the lintels
const STEP_UP = 0.35;                                            // m: a stair or a doorstep is climbed, a sofa is walked by
const DOWN_MOST = 0.25;                                          // m per 1/60 s: stairs are followed, not jumped

/* What stops a visitor at once: walls and barriers (furniture: clearMap). By name, or tall and either thin (a wall)
 * or long (a whole storey's walls in one piece). A railing is low: its name or material says it. */
const BARRIER = /wall|partition|cloison|railing|balustrade|banister|newel|column|pillar|fence|window|glass|slid|baie|vitr/i;
const FREE = /ground|floor|room_|terrain|grass|lawn|water|pool|sky|ceiling|plafond|toit|ramp|slope|stair|escalier|treppe|step|door|porte|curtain|rideau/i;

/* The model's triangles, by square metre of plan, so a step only looks at what is around it. Built
 * a little per frame (a home has a million of them): a generator, which returns the questions. */
export function* walkIndex(root, holder, perMeter) {
  const toM = new THREE.Matrix4().makeScale(1 / perMeter, 1 / perMeter, 1 / perMeter).multiply(holder.matrixWorld.clone().invert());
  const parts = [], all = new THREE.Box3(), box = new THREE.Box3(), size = new THREE.Vector3();
  root.traverseVisible((o) => {
    const g = o.geometry; if (!o.isMesh || o.isInstancedMesh || !g.attributes.position) return;
    if (!g.boundingBox) g.computeBoundingBox();
    const m = toM.clone().multiply(o.matrixWorld);
    box.copy(g.boundingBox).applyMatrix4(m).getSize(size); if (!isFinite(size.x + size.y + size.z)) return;
    all.union(box);
    const mat = [].concat(o.material)[0] || {}, name = [o.name, o.userData.glbName, o.parent && o.parent.name].join(" ");
    const long = Math.max(size.x, size.z), thin = Math.min(size.x, size.z);
    parts.push({ m: m.elements, pos: g.attributes.position, ix: g.index, n: Math.floor((g.index || g.attributes.position).count / 3),
      solid: !FREE.test(name) && (BARRIER.test(name) || (size.y > 1.2 && (thin < 0.5 || long > 3)) || (BARRIER.test(mat.name || "") && long > 3)) });
  });
  if (!parts.length) all.set(new THREE.Vector3(), new THREE.Vector3(1, 1, 1));
  const x0 = all.min.x, z0 = all.min.z, cell = Math.max(1, (all.max.x - x0) / 300, (all.max.z - z0) / 300);
  const nx = Math.floor((all.max.x - x0) / cell) + 1, nz = Math.floor((all.max.z - z0) / cell) + 1;
  const head = new Int32Array(nx * nz).fill(-1);                 // each square: a chain of (part, triangle)
  let room = 1 << 18, used = 0, next = new Int32Array(room), tri = new Uint32Array(room), of = new Uint16Array(room);
  const more = (a) => { const b = new a.constructor(room); b.set(a); return b; };
  const T = new Float64Array(9);
  const read = (P, t) => {                                       // triangle t of a part, into T
    const e = P.m, p = P.pos;
    for (let k = 0; k < 3; k++) {
      const i = P.ix ? P.ix.getX(t * 3 + k) : t * 3 + k, x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      T[k * 3] = e[0] * x + e[4] * y + e[8] * z + e[12]; T[k * 3 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13]; T[k * 3 + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    }
  };
  for (let q = 0; q < Math.min(parts.length, 65535); q++) for (let P = parts[q], t = 0; t < P.n; t++) {
    if (!(t & 1023)) yield;
    read(P, t);
    const i0 = Math.max(0, Math.floor((Math.min(T[0], T[3], T[6]) - x0) / cell)), i1 = Math.min(nx - 1, Math.floor((Math.max(T[0], T[3], T[6]) - x0) / cell));
    const j0 = Math.max(0, Math.floor((Math.min(T[2], T[5], T[8]) - z0) / cell)), j1 = Math.min(nz - 1, Math.floor((Math.max(T[2], T[5], T[8]) - z0) / cell));
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      if (used === room) { room *= 2; next = more(next); tri = more(tri); of = more(of); }
      const c = i * nz + j; next[used] = head[c]; tri[used] = t; of[used] = q; head[c] = used++;
    }
  }
  const chain = (x, z) => { const i = Math.floor((x - x0) / cell), j = Math.floor((z - z0) / cell); return i < 0 || j < 0 || i >= nx || j >= nz ? -1 : head[i * nz + j]; };
  /* every height of the model at (x, z), one by one */
  const column = (x, z, see) => {
    for (let c = chain(x, z); c >= 0; c = next[c]) {
      read(parts[of[c]], tri[c]);
      const ax = T[3] - T[0], az = T[5] - T[2], bx = T[6] - T[0], bz = T[8] - T[2], area = ax * bz - az * bx; if (Math.abs(area) < 1e-9) continue;
      const px = x - T[0], pz = z - T[2], u = (px * bz - pz * bx) / area, v = (ax * pz - az * px) / area;
      if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) see(T[1] + (T[4] - T[1]) * u + (T[7] - T[1]) * v);
    }
  };
  const S = new THREE.Triangle(), at = new THREE.Vector3(), near = new THREE.Vector3();
  return {
    /** The highest surface at (x, z) not above `top` nor below `low`, or null. */
    below(x, z, top, low = -Infinity) { let y = null; column(x, z, (h) => { if (h <= top && h >= low && (y == null || h > y)) y = h; }); return y; },
    /** Is there anything between two heights at (x, z)? */
    filled(x, z, from, to) { let hit = false; column(x, z, (h) => { if (h > from && h < to) hit = true; }); return hit; },
    /** The surfaces at (x, z) between two heights. */
    heights(x, z, from, to) { const hs = []; column(x, z, (h) => { if (h > from && h < to) hs.push(h); }); return hs; },
    /** How far along a ray the first surface is (walls only, or anything), or null within `len`. */
    ray(o, d, len, solid = false) {
      let best = len, hit = false, i = Math.floor((o.x - x0) / cell), j = Math.floor((o.z - z0) / cell);
      const si = d.x > 0 ? 1 : -1, sj = d.z > 0 ? 1 : -1, di = Math.abs(cell / d.x), dj = Math.abs(cell / d.z);
      let ti = d.x ? (x0 + (i + (si > 0 ? 1 : 0)) * cell - o.x) / d.x : Infinity, tj = d.z ? (z0 + (j + (sj > 0 ? 1 : 0)) * cell - o.z) / d.z : Infinity;
      for (let k = 0, from = 0; k < 800 && from <= best; k++) {
        if (i >= 0 && j >= 0 && i < nx && j < nz) for (let c = head[i * nz + j]; c >= 0; c = next[c]) {
          const P = parts[of[c]]; if (solid && !P.solid) continue;
          read(P, tri[c]);
          const ax = T[3] - T[0], ay = T[4] - T[1], az = T[5] - T[2], bx = T[6] - T[0], by = T[7] - T[1], bz = T[8] - T[2];
          const px = d.y * bz - d.z * by, py = d.z * bx - d.x * bz, pz = d.x * by - d.y * bx, det = ax * px + ay * py + az * pz; if (Math.abs(det) < 1e-10) continue;
          const sx = o.x - T[0], sy = o.y - T[1], sz = o.z - T[2], u = (sx * px + sy * py + sz * pz) / det; if (u < 0 || u > 1) continue;
          const qx = sy * az - sz * ay, qy = sz * ax - sx * az, qz = sx * ay - sy * ax, v = (d.x * qx + d.y * qy + d.z * qz) / det; if (v < 0 || u + v > 1) continue;
          const t = (bx * qx + by * qy + bz * qz) / det; if (t > 0.02 && t < best) { best = t; hit = true; }
        }
        if (ti < tj) { from = ti; ti += di; i += si; } else { from = tj; tj += dj; j += sj; }
      }
      return hit ? best : null;
    },
    /** A body standing at p (its feet), moved clear of the walls around it, sideways only. False: no room for it there. */
    clear(p) {
      let deep = 0;
      for (let round = 0; round < 5; round++) {
        deep = 0;
        for (const h of [STEP_CLEAR + BODY_R, (STEP_CLEAR + BODY_TOP) / 2, BODY_TOP - BODY_R]) {
          const seen = new Set();
          for (const [ex, ez] of [[-BODY_R, -BODY_R], [BODY_R, -BODY_R], [-BODY_R, BODY_R], [BODY_R, BODY_R]]) {
            const first = chain(p.x + ex, p.z + ez); if (first < 0 || seen.has(first)) continue;
            seen.add(first);
            for (let c = first; c >= 0; c = next[c]) {
              const P = parts[of[c]]; if (!P.solid) continue;
              read(P, tri[c]);
              const y = p.y + h;
              if (Math.min(T[1], T[4], T[7]) > y + BODY_R || Math.max(T[1], T[4], T[7]) < y - BODY_R) continue;
              if (Math.min(T[0], T[3], T[6]) > p.x + BODY_R || Math.max(T[0], T[3], T[6]) < p.x - BODY_R || Math.min(T[2], T[5], T[8]) > p.z + BODY_R || Math.max(T[2], T[5], T[8]) < p.z - BODY_R) continue;
              S.a.fromArray(T, 0); S.b.fromArray(T, 3); S.c.fromArray(T, 6);
              S.closestPointToPoint(at.set(p.x, y, p.z), near);
              const dx = p.x - near.x, dy = y - near.y, dz = p.z - near.z, flat = Math.hypot(dx, dz), want = Math.sqrt(Math.max(0, BODY_R * BODY_R - dy * dy));
              if (flat >= want - 1e-4 || flat < 1e-6) continue;   // clear of it, or right over it: a slab, not a wall
              p.x += (dx / flat) * (want - flat); p.z += (dz / flat) * (want - flat); deep = Math.max(deep, want - flat);
            }
          }
        }
        if (deep < 0.002) return true;
      }
      return deep < 0.03;
    },
  };
}

/* What stands on a storey, for whoever walks there: the visitor and the rooms' figures alike. Squares of
 * 10 cm, and for each the heights that hold something, one bit per 10 cm from 90 cm under the storey's
 * floor `y0`. What one walks through or upon (FREE: doors, curtains, steps) is apart: it stops no
 * visitor, but a figure is not drawn in it. A generator, like walkIndex; in the same metres. */
const LOW = -0.9, BIT = 0.1, BITS = 31, SIDE = 0.2;              // SIDE: how close the visitor's middle gets to furniture
const bits = (from, to) => { let m = 0; for (let h = Math.max(0, Math.ceil((from - LOW) / BIT - 1e-6)); h < BITS && LOW + h * BIT <= to + 1e-6; h++) m |= 1 << h; return m; };
export function* clearMap(root, holder, perMeter, y0) {
  const toM = new THREE.Matrix4().makeScale(1 / perMeter, 1 / perMeter, 1 / perMeter).multiply(holder.matrixWorld.clone().invert());
  const parts = [], all = new THREE.Box3(), box = new THREE.Box3(), y1 = y0 + LOW, y2 = y1 + BITS * BIT;
  root.traverseVisible((o) => {
    const g = o.geometry; if (!o.isMesh || o.isInstancedMesh || !g.attributes.position) return;
    if (!g.boundingBox) g.computeBoundingBox();
    const m = toM.clone().multiply(o.matrixWorld); box.copy(g.boundingBox).applyMatrix4(m);
    if (!isFinite(box.min.x + box.max.x + box.min.y + box.max.y + box.min.z + box.max.z) || box.max.y < y1 || box.min.y > y2) return;
    all.union(box); parts.push({ e: m.elements, pos: g.attributes.position, ix: g.index, free: FREE.test([o.name, o.userData.glbName].join(" ")) });
  });
  if (!parts.length) all.set(new THREE.Vector3(), new THREE.Vector3(1, 1, 1));
  const x0 = all.min.x, z0 = all.min.z, w = all.max.x - x0, d = all.max.z - z0, cell = Math.max(0.1, Math.sqrt((w * d) / 1e6));
  const nx = Math.floor(w / cell) + 1, nz = Math.floor(d / cell) + 1, hard = new Int32Array(nx * nz), soft = new Int32Array(nx * nz), flat = new Int32Array(nx * nz);
  const T = new Float64Array(9); let work = 0;
  for (const { e, pos, ix, free } of parts) for (let t = 0, n = Math.floor((ix || pos).count / 3); t < n; t++) {
    if (++work > 1000) { work = 0; yield; }
    for (let k = 0; k < 3; k++) {
      const i = ix ? ix.getX(t * 3 + k) : t * 3 + k, x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      T[k * 3] = e[0] * x + e[4] * y + e[8] * z + e[12]; T[k * 3 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13]; T[k * 3 + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    }
    if (Math.max(T[1], T[4], T[7]) < y1 || Math.min(T[1], T[4], T[7]) > y2) continue;
    const ax = T[3] - T[0], ay = T[4] - T[1], az = T[5] - T[2], bx = T[6] - T[0], by = T[7] - T[1], bz = T[8] - T[2];
    const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx, level = Math.abs(cy) > 0.9 * Math.hypot(cx, cy, cz);
    const long = Math.sqrt(Math.max(ax * ax + ay * ay + az * az, bx * bx + by * by + bz * bz, (bx - ax) ** 2 + (by - ay) ** 2 + (bz - az) ** 2));
    const N = Math.min(2000, Math.max(1, Math.ceil(long / (0.7 * Math.min(cell, BIT)))));   // points all over it, closer than the squares
    const into = free ? soft : hard;
    for (let i = 0; i <= N; i++) {
      if ((work += (N - i) / 20) > 1000) { work = 0; yield; }
      for (let j = 0; j <= N - i; j++) {
        const u = i / N, v = j / N, h = Math.floor((T[1] + ay * u + by * v - y1) / BIT + 0.5); if (h < 0 || h >= BITS) continue;
        const c = Math.floor((T[0] + ax * u + bx * v - x0) / cell) * nz + Math.floor((T[2] + az * u + bz * v - z0) / cell);
        into[c] |= 1 << h; if (level) flat[c] |= 1 << h;
      }
    }
  }
  const reach = Math.ceil(SIDE / cell);
  return {
    /** How much stands in the way of a body at (x, z), its feet at `y`: 0 for none. */
    inWay(x, z, y) {
      const body = bits(y - y0 + 0.42, y - y0 + 1.5), p = Math.floor((x - x0) / cell), q = Math.floor((z - z0) / cell); let n = 0;
      for (let a = -reach; a <= reach; a++) for (let b = -reach; b <= reach; b++) {
        if (Math.hypot(x0 + (p + a + 0.5) * cell - x, z0 + (q + b + 0.5) * cell - z) <= SIDE && p + a >= 0 && q + b >= 0 && p + a < nx && q + b < nz && hard[(p + a) * nz + q + b] & body) n++;
      }
      return n;
    },
    /** A room (its box and outline): `ground`, its own floor's height over the storey's, and `way(a, b)`, where its figure
     * walks instead of a-b: the clear straight stretch nearest to it, or `still` where there is most space. */
    room(edge, inside) {
      const p0 = Math.max(0, Math.floor((edge[0] - x0) / cell)), q0 = Math.max(0, Math.floor((edge[1] - z0) / cell));
      const P = Math.min(nx, Math.ceil((edge[2] - x0) / cell)) - p0, Q = Math.min(nz, Math.ceil((edge[3] - z0) / cell)) - q0;
      if (P < 1 || Q < 1) return { ground: 0, way: () => null };
      const X = (p) => x0 + (p0 + p + 0.5) * cell, Z = (q) => z0 + (q0 + q + 0.5) * cell, on = (p, q) => (p0 + p) * nz + q0 + q;
      // its floor: the highest level that much of the room has (a table is smaller)
      const home = new Uint8Array(P * Q), has = new Array(BITS).fill(0); let squares = 0, floor = Math.round(-LOW / BIT);
      for (let p = 0; p < P; p++) for (let q = 0; q < Q; q++) if (inside(X(p), Z(q))) { home[p * Q + q] = 1; squares++; for (let h = 0; h < 15; h++) if ((flat[on(p, q)] >> h) & 1) has[h]++; }
      for (let h = 0; h < 15; h++) if (has[h] > 0.35 * squares) floor = h;
      const up = LOW + floor * BIT, body = bits(up + 0.2, up + 1.6), under = bits(up - 0.2, up + 0.1);   // rugs and sills are stepped on; a square without a floor is a hole
      const air = new Float32Array(P * Q), get = (p, q) => (p < 0 || q < 0 || p >= P || q >= Q ? 0 : air[p * Q + q]);   // metres to what is nearest
      for (let p = 0; p < P; p++) for (let q = 0; q < Q; q++) { const c = on(p, q); air[p * Q + q] = home[p * Q + q] && !((hard[c] | soft[c]) & body) && ((hard[c] | soft[c]) & under || !has[floor]) ? 1e6 : 0; }
      const far = 1.414 * cell, less = (p, q, s) => { const c = p * Q + q; if (air[c]) air[c] = Math.min(air[c], get(p - s, q) + cell, get(p, q - s) + cell, get(p - s, q - s) + far, get(p - s, q + s) + far); };
      for (let p = 0; p < P; p++) for (let q = 0; q < Q; q++) less(p, q, 1);
      for (let p = P - 1; p >= 0; p--) for (let q = Q - 1; q >= 0; q--) less(p, q, -1);
      const at = (p, q) => new THREE.Vector3(X(0) + p * cell, y0, Z(0) + q * cell), hop = Math.max(2, Math.round(Math.sqrt(P * Q) / 60));
      return { ground: Math.max(0, up), way(a, b) {
        const mx = ((a.x + b.x) / 2 - X(0)) / cell, mz = ((a.z + b.z) / 2 - Z(0)) / cell, ux = b.x - a.x, uz = b.z - a.z, ul = Math.hypot(ux, uz) || 1;
        for (const need of [0.4, 0.3]) {                         // with air around the arms, else just past
          let best = null, top = -Infinity;
          for (let p = 0; p < P; p += hop) for (let q = 0; q < Q; q += hop) {
            const off = Math.hypot(p - mx, q - mz) * cell; if (get(p, q) < need || 2.6 - off <= top) continue;   // too far to beat the best
            for (let k = 0; k < 12; k++) {
              const dx = Math.cos((k * Math.PI) / 12), dz = Math.sin((k * Math.PI) / 12);
              const run = (s) => { let l = 0; while (l * cell < 1.2 && get(Math.round(p + s * dx * (l + 0.5)), Math.round(q + s * dz * (l + 0.5))) >= need) l += 0.5; return l; };
              const f = run(1), g = run(-1), long = (f + g) * cell, mark = long - off + (0.15 * Math.abs(dx * ux + dz * uz)) / ul;
              if (long < 0.8 || mark <= top) continue;           // long, near, and along the signal if it can
              top = mark; best = { a: at(p - g * dx, q - g * dz), b: at(p + f * dx, q + f * dz), still: false };
            }
          }
          if (best) return best;
        }
        let spot = null, top = -Infinity;                        // no room to walk
        for (let p = 0; p < P; p++) for (let q = 0; q < Q; q++) { const s = get(p, q), mark = Math.min(s, 0.4) - Math.hypot(p - mx, q - mz) * cell * 0.1; if (s && mark > top) { top = mark; spot = at(p, q); } }
        return spot && { a: spot, b: spot.clone(), still: true };
      } };
    },
  };
}

const FEET = [[0, 0], [BODY_R, 0], [-BODY_R, 0], [0, BODY_R], [0, -BODY_R]];
const standable = (index, x, z, y) => FEET.every(([a, b]) => !index.filled(x + a, z + b, y + 0.05, y + EYE));
/* A staircase: one lands before its first step, facing up. The first step: a surface a step above the
 * floor, with the second one behind it. null: none here (upstairs, they go down). */
function stairFoot(index, room, y) {
  const step = (x, z, n) => index.heights(x, z, y + 0.1 + 0.16 * (n - 1), y + 0.05 + 0.2 * n).length > 0;
  let best = null;
  for (let x = room.box[0]; x <= room.box[2]; x += 0.2) for (let z = room.box[1]; z <= room.box[3]; z += 0.2) {
    if (!room.inside(x, z) || !step(x, z, 1)) continue;
    for (let i = 0; i < 16; i++) {
      const a = (i * Math.PI) / 8, dx = Math.sin(a), dz = -Math.cos(a); let n = 1;
      while (n < 6 && [0.22, 0.27, 0.32].some((w) => step(x + dx * w * n, z + dz * w * n, n + 1))) n++;
      if (n < 4 || (best && n <= best.n)) continue;
      const at = { x: x - dx * 0.8, z: z - dz * 0.8 };
      if (standable(index, at.x, at.z, y) && index.ray(new THREE.Vector3(at.x, y + 1, at.z), new THREE.Vector3(dx, 0, dz), 0.8, true) == null) best = { ...at, y, yaw: a, n };
    }
  }
  return best;
}
/* Where one lands in a room: on its own floor, clear of the furniture, near its middle, looking the
 * most open way. `room`: { inside(x, z), at: {x, z}, y (the storey's floor),
 * stairs, box: [x0, z0, x1, z1] }. */
export function landing(index, room) {
  const { at, inside } = room, spots = [at];
  for (const r of [0.6, 1.2, 1.8, 2.6]) for (let i = 0; i < 8; i++) { const a = (i * Math.PI) / 4; spots.push({ x: at.x + Math.cos(a) * r, z: at.z + Math.sin(a) * r }); }
  // the room's floor: what most spots stand on (a mat or a path on it counts, a table or a beam doesn't)
  const ys = [];
  for (const s of spots) if (inside(s.x, s.z)) { const h = index.heights(s.x, s.z, room.y - 0.6, room.y + 0.9); if (h.length) { const low = Math.min(...h); ys.push(Math.max(...h.filter((v) => v <= low + 0.2))); } }
  ys.sort((a, b) => a - b);
  const y = ys.length ? ys[ys.length >> 1] : room.y;
  const free = (s) => inside(s.x, s.z) && standable(index, s.x, s.z, y);
  if (room.stairs) { const foot = stairFoot(index, room, y); if (foot) return foot; }
  let s = spots.find(free);
  for (let r = 3.2; !s && r <= 8; r += 0.6) for (let i = 0; i < 16 && !s; i++) { const a = (i * Math.PI) / 8, t = { x: at.x + Math.cos(a) * r, z: at.z + Math.sin(a) * r }; if (free(t)) s = t; }
  s = s || at;
  const eye = new THREE.Vector3(s.x, y + EYE - 0.1, s.z);
  let yaw = 0, far = -1;
  for (let i = 0; i < 16; i++) {
    const a = (i * Math.PI) / 8, d = index.ray(eye, new THREE.Vector3(Math.sin(a), 0, -Math.cos(a)), 8, true) ?? 8;
    if (d > far + 0.01) { far = d; yaw = a; }
  }
  return { x: s.x, y, z: s.z, yaw };
}

/* The visitor. `ways`: { ready(), index(), clear() -> the storey's clearMap or null, rayAt(clientX, clientY) -> {o, d}, home(x, z): in a room of the plan }. */
export function createWalk(dom, ways) {
  const me = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };               // the feet; yaw 0 looks to the plan's top, turning right
  const push = { x: 0, z: 0 }, stick = { x: 0, y: 0 }, keys = new Set(), pts = new Map();
  let on = false, shift = false, pinch = 0, goal = null, stuck = 0, trip = null, last = 0, lastTap = { t: 0, x: 0, y: 0 }, moving = 0;
  const tilt = (by) => { me.pitch = Math.min(TILT_MAX, Math.max(-TILT_MAX, me.pitch + by)); };
  const shove = (forward, side) => {
    const s = Math.sin(me.yaw), c = Math.cos(me.yaw);
    push.x += s * forward + c * side; push.z += -c * forward + s * side; moving = performance.now();
  };
  const nudge = (forward, side) => { goal = null; shove(forward, side); };
  const live = () => on && ways.ready();

  dom.addEventListener("pointerdown", (e) => {
    if (!live() || (e.button > 0 && e.pointerType === "mouse")) return;
    if (e.pointerType === "mouse") pts.clear();
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY }); pinch = 0;
    try { dom.setPointerCapture(e.pointerId); } catch (err) { /* followed anyway */ }
    const now = performance.now();
    if (pts.size === 1 && now - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24) { lastTap.t = 0; walkTo(e.clientX, e.clientY); }
    else lastTap = { t: pts.size === 1 ? now : 0, x: e.clientX, y: e.clientY };
  });
  dom.addEventListener("pointermove", (e) => {
    const p = pts.get(e.pointerId); if (!p || !live()) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY;
    if (Math.hypot(p.x - p.x0, p.y - p.y0) > 6) lastTap.t = 0;
    if (pts.size < 2) { me.yaw += dx * LOOK; tilt(dy * LOOK); return; }
    const [a, b] = [...pts.values()], far = Math.hypot(b.x - a.x, b.y - a.y);
    if (pinch) nudge((far - pinch) * PINCH, 0);                   // fingers apart: forward
    pinch = far;
    const k = SWIPE * SPEED * 60 * 0.5; nudge(-dy * k, dx * k);   // both up: forward (each finger tells its half)
  });
  const up = (e) => { pts.delete(e.pointerId); pinch = 0; };
  for (const k of ["pointerup", "pointercancel", "lostpointercapture"]) dom.addEventListener(k, up);
  dom.addEventListener("wheel", (e) => {
    if (!live()) return;
    e.preventDefault();
    const mul = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 300 : 1, dx = e.deltaX * mul, dy = e.deltaY * mul;
    if (e.shiftKey) { me.yaw += dx * WHEEL_LOOK; tilt(dy * WHEEL_LOOK); return; }
    const k = WHEEL * SPEED * 60; nudge(-dy * k, dx * k);
  }, { passive: false });
  const KEYS = { ArrowUp: "fwd", KeyW: "fwd", ArrowDown: "back", KeyS: "back", ArrowLeft: "turnL", KeyA: "turnL", ArrowRight: "turnR", KeyD: "turnR", KeyQ: "left", KeyE: "right" };
  addEventListener("keydown", (e) => {
    const a = KEYS[e.code]; if (!a || !live() || e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]")) return;
    const el = document.activeElement; if (el && (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable || el.getAttribute("role") === "slider" || el.getAttribute("role") === "separator")) return;
    e.preventDefault(); shift = e.shiftKey; keys.add(a);
  });
  addEventListener("keyup", (e) => { shift = e.shiftKey; if (KEYS[e.code]) keys.delete(KEYS[e.code]); });
  addEventListener("blur", () => { keys.clear(); stick.x = stick.y = 0; });

  /* the spot of the home under the pointer: walk there, round nothing, stopped by the walls */
  function walkTo(cx, cy) {
    const { o, d } = ways.rayAt(cx, cy), t = ways.index().ray(o, d, 60); if (t == null) return;
    const x = o.x + d.x * t, z = o.z + d.z * t;
    if (ways.home(x, z)) { goal = { x, z }; stuck = 0; }
  }
  const slide = (dx, dz) => {                                     // in short steps: never through a thin wall
    const n = Math.max(1, Math.ceil(Math.hypot(dx, dz) / 0.1)), map = ways.clear();
    for (let i = 0; i < n; i++) {
      const was = { x: me.x, z: me.z }, least = map ? map.inWay(was.x, was.z, me.y) : 0;
      // straight on, else gliding along what stands there, turning no more than it takes
      const ok = ASIDE.some((a) => {
        const c = Math.cos(a), s = Math.sin(a), k = c / n; me.x = was.x + (dx * c - dz * s) * k; me.z = was.z + (dx * s + dz * c) * k;
        if (!ways.index().clear(me)) return false;
        const left = map ? map.inWay(me.x, me.z, me.y) : 0; return !left || left < least;   // caught in something: any way out
      });
      if (!ok) { me.x = was.x; me.z = was.z; return; }
    }
  };
  /* On what is under the feet: a step is climbed, a sofa or a table is not; down, however far. */
  const follow = (frames) => {
    const ix = ways.index(); let y = ix.below(me.x, me.z, me.y + STEP_UP);
    if (y == null || y < me.y - 0.3) for (const [a, b] of [[0.12, 0], [-0.12, 0], [0, 0.12], [0, -0.12]]) { const h = ix.below(me.x + a, me.z + b, me.y + STEP_UP); if (h != null && (y == null || h > y)) y = h; }   // a seam between two slabs
    if (y == null) return;
    const by = (y - me.y) * (1 - Math.pow(0.5, frames)), most = DOWN_MOST * frames;
    me.y += Math.min(most, Math.max(-most, by));
  };
  return {
    me,
    get on() { return on; },
    /** Walking or looking about, by hand: the rest of the page waits. */
    get busy() { return on && (pts.size > 0 || keys.size > 0 || !!stick.x || !!stick.y || !!goal || !!trip || performance.now() - moving < 200); },
    set(v) { on = v; keys.clear(); pts.clear(); push.x = push.z = stick.x = stick.y = 0; goal = trip = null; last = 0; },
    /** The joystick: x to the right, y forward, -1 to 1. */
    move(x, y) { stick.x = x; stick.y = y; },
    /** Stand there (a landing), at once or gliding over; looking ahead, level. */
    stand(to, glide = false) {
      goal = null; push.x = push.z = 0; me.pitch = 0;
      if (glide) { trip = { from: { ...me }, to, t0: performance.now() }; me.yaw = to.yaw; return; }
      trip = null; Object.assign(me, { x: to.x, y: to.y, z: to.z, yaw: to.yaw });
    },
    /** Look at a point. */
    face(p) { me.yaw = Math.atan2(p.x - me.x, me.z - p.z); me.pitch = 0; tilt(Math.atan2(me.y + EYE - p.y, Math.hypot(p.x - me.x, p.z - me.z) || 1)); },
    step(now) {
      const frames = last ? Math.min(3, (now - last) / 16.667) : 1; last = now;
      if (!live()) return;
      if (trip) {
        const k = Math.min(1, (now - trip.t0) / 500), e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
        for (const c of ["x", "y", "z"]) me[c] = trip.from[c] + (trip.to[c] - trip.from[c]) * e;
        if (k >= 1) trip = null;
        return;
      }
      const held = (k) => (keys.has(k) ? 1 : 0), ahead = held("fwd") - held("back");
      me.yaw += (held("turnR") - held("turnL")) * TURN * frames;
      if (shift) tilt(-ahead * TURN * frames);
      const cap = (v) => Math.max(-1, Math.min(1, v)), sx = cap(stick.x + (shift ? 0 : held("right") - held("left"))), sy = cap(stick.y + (shift ? 0 : ahead)), v = SPEED * frames;
      if (sx || sy) { goal = null; shove(sy * v, sx * v); }
      else if (goal) {
        const dx = goal.x - me.x, dz = goal.z - me.z, d = Math.hypot(dx, dz);
        if (d < 0.3 || stuck > 12) goal = null; else { push.x += (dx / d) * v * 1.6; push.z += (dz / d) * v * 1.6; }
      }
      if (Math.abs(push.x) + Math.abs(push.z) > 1e-5) {
        const x = me.x, z = me.z; slide(push.x, push.z);
        stuck = goal && Math.hypot(me.x - x, me.z - z) < 0.004 ? stuck + 1 : 0;
        push.x *= GLIDE; push.z *= GLIDE;
      }
      follow(frames);
    },
  };
}
