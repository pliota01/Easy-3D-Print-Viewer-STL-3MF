import { GeometryAnalysis } from './types';

/** Above this the analysis would take too long and too much memory to be worth it. */
export const MAX_ANALYSED_TRIANGLES = 6_000_000;
const SHARP_COS = Math.cos((28 * Math.PI) / 180);

/** Welds identical corners, then looks at how triangles meet along each edge. */
export function analyse(p: Float32Array): GeometryAnalysis {
  const triangles = p.length / 9;
  const corners = triangles * 3;
  const { ids, count: vertexCount } = weld(p);

  // Shells: union-find over welded vertices.
  const parent = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) parent[i] = i;
  const find = (a: number): number => {
    while (parent[a] !== a) a = parent[a] = parent[parent[a]];
    return a;
  };

  const normals = new Float32Array(triangles * 3);
  const degenerate = new Uint8Array(triangles);
  for (let t = 0; t < triangles; t++) {
    const a = ids[t * 3], b = ids[t * 3 + 1], c = ids[t * 3 + 2];
    const i = t * 9;
    const ax = p[i + 3] - p[i], ay = p[i + 4] - p[i + 1], az = p[i + 5] - p[i + 2];
    const bx = p[i + 6] - p[i], by = p[i + 7] - p[i + 1], bz = p[i + 8] - p[i + 2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 0) {
      normals[t * 3] = nx / len;
      normals[t * 3 + 1] = ny / len;
      normals[t * 3 + 2] = nz / len;
    }
    // Only a repeated corner removes a triangle from the surface. Slivers still connect their neighbours.
    if (a === b || b === c || a === c) degenerate[t] = 1;
    else {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
      const rc = find(c);
      const r = find(a);
      if (rc !== r) parent[rc] = r;
    }
  }

  // Edge table: open addressing keyed by the (low, high) vertex pair.
  const size = 1 << Math.ceil(Math.log2(Math.max(16, corners * 1.5)));
  const mask = size - 1;
  const slotCorner = new Uint32Array(size); // first corner index + 1
  const forward = new Uint8Array(size);
  const backward = new Uint8Array(size);
  const sharp = new Uint8Array(size);
  const next = (corner: number) => (corner % 3 === 2 ? corner - 2 : corner + 1);

  for (let c = 0; c < corners; c++) {
    const t = (c / 3) | 0;
    if (degenerate[t]) continue;
    const a = ids[c];
    const b = ids[next(c)];
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    let h = (Math.imul(lo, 0x9e3779b1) ^ Math.imul(hi, 0x85ebca6b)) >>> 0;
    h = (h ^ (h >>> 15)) & mask;
    for (;;) {
      const first = slotCorner[h];
      if (first === 0) {
        slotCorner[h] = c + 1;
        break;
      }
      const fa = ids[first - 1];
      const fb = ids[next(first - 1)];
      if ((fa === lo && fb === hi) || (fa === hi && fb === lo)) {
        const o = (((first - 1) / 3) | 0) * 3;
        const n = t * 3;
        const dot = normals[o] * normals[n] + normals[o + 1] * normals[n + 1] + normals[o + 2] * normals[n + 2];
        if (dot < SHARP_COS) sharp[h] = 1;
        break;
      }
      h = (h + 1) & mask;
    }
    if (a < b) {
      if (forward[h] < 255) forward[h]++;
    } else if (backward[h] < 255) backward[h]++;
  }

  let openEdges = 0;
  let nonManifoldEdges = 0;
  let sharpCount = 0;
  for (let h = 0; h < size; h++) {
    if (!slotCorner[h]) continue;
    const f = forward[h], b = backward[h];
    if (f + b === 1) openEdges++;
    // Solids that touch along an edge give 2+2, which slicers accept. Unequal counts are a real defect.
    else if (f !== b) nonManifoldEdges++;
    if (sharp[h] || f !== b) sharpCount++;
  }

  const sharpEdges = new Float32Array(sharpCount * 6);
  const badEdges = new Float32Array((openEdges + nonManifoldEdges) * 6);
  let s = 0;
  let d = 0;
  for (let h = 0; h < size; h++) {
    if (!slotCorner[h]) continue;
    const c = slotCorner[h] - 1;
    const e = next(c);
    const bad = forward[h] !== backward[h];
    if (sharp[h] || bad) {
      for (let k = 0; k < 3; k++) sharpEdges[s++] = p[c * 3 + k];
      for (let k = 0; k < 3; k++) sharpEdges[s++] = p[e * 3 + k];
    }
    if (bad) {
      for (let k = 0; k < 3; k++) badEdges[d++] = p[c * 3 + k];
      for (let k = 0; k < 3; k++) badEdges[d++] = p[e * 3 + k];
    }
  }

  const roots = new Set<number>();
  for (let t = 0; t < triangles; t++) if (!degenerate[t]) roots.add(find(ids[t * 3]));
  return { sharpEdges, badEdges, openEdges, nonManifoldEdges, shells: roots.size };
}

function weld(p: Float32Array): { ids: Uint32Array; count: number } {
  const corners = p.length / 3;
  const ids = new Uint32Array(corners);
  const size = 1 << Math.ceil(Math.log2(Math.max(16, corners * 1.5)));
  const mask = size - 1;
  const slots = new Uint32Array(size); // corner index + 1 of the first occurrence
  // Hash on the bits. Adding 0 turns -0 into 0 so the two compare and hash the same.
  const f = new Float32Array(3);
  const u = new Uint32Array(f.buffer);
  let count = 0;
  for (let c = 0; c < corners; c++) {
    const i = c * 3;
    f[0] = p[i] + 0;
    f[1] = p[i + 1] + 0;
    f[2] = p[i + 2] + 0;
    let h = Math.imul(u[0], 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 16) ^ u[1], 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13) ^ u[2], 0xc2b2ae35);
    h = (h ^ (h >>> 16)) & mask;
    for (;;) {
      const s = slots[h];
      if (s === 0) {
        slots[h] = c + 1;
        ids[c] = count++;
        break;
      }
      const j = (s - 1) * 3;
      if (p[j] === f[0] && p[j + 1] === f[1] && p[j + 2] === f[2]) {
        ids[c] = ids[s - 1];
        break;
      }
      h = (h + 1) & mask;
    }
  }
  return { ids, count };
}
