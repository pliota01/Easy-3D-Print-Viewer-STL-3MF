import type { ModelData } from '../worker/types';

/** Writes the chosen parts as one binary STL in millimetres, exactly where they stand in the file. */
export function toBinaryStl(model: ModelData, include: number[]): Uint8Array {
  const scale = model.unitToMm ?? 1;
  const meshes = include.map((i) => {
    const part = model.parts[i];
    const g = model.geometries[part.geometry];
    return { m: part.matrix, p: g.original ?? g.positions };
  });
  const count = meshes.reduce((n, x) => n + x.p.length / 9, 0);
  const bytes = new Uint8Array(84 + count * 50);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('Binary STL exported from 3MF, millimetres'));
  view.setUint32(80, count, true);
  let o = 84;
  const t = new Float64Array(9);
  for (const { m, p } of meshes) {
    const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
    const order = det < 0 ? [0, 6, 3] : [0, 3, 6]; // keep mirrored parts facing outwards
    for (let i = 0; i < p.length; i += 9) {
      order.forEach((from, k) => {
        const x = p[i + from], y = p[i + from + 1], z = p[i + from + 2];
        for (let r = 0; r < 3; r++) t[k * 3 + r] = (m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r]) * scale;
      });
      const ax = t[3] - t[0], ay = t[4] - t[1], az = t[5] - t[2];
      const bx = t[6] - t[0], by = t[7] - t[1], bz = t[8] - t[2];
      const n = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
      const len = Math.hypot(n[0], n[1], n[2]) || 1;
      for (let r = 0; r < 3; r++) view.setFloat32(o + r * 4, n[r] / len, true);
      for (let k = 0; k < 9; k++) view.setFloat32(o + 12 + k * 4, t[k], true);
      o += 50;
    }
  }
  return bytes;
}
