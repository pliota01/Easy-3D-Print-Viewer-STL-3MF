import { PartStats } from './types';

/** Exact world-space bounds, area and signed volume of a triangle soup under a transform. */
export function partStats(p: Float32Array, m: number[]): PartStats {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  let volume = 0;
  let area = 0;
  const t = new Float64Array(9);
  // Measure relative to the first vertex so far-from-origin models keep their precision.
  let ox = 0, oy = 0, oz = 0;
  for (let i = 0; i < p.length; i += 9) {
    for (let k = 0; k < 9; k += 3) {
      const x = p[i + k], y = p[i + k + 1], z = p[i + k + 2];
      const X = m[0] * x + m[4] * y + m[8] * z + m[12];
      const Y = m[1] * x + m[5] * y + m[9] * z + m[13];
      const Z = m[2] * x + m[6] * y + m[10] * z + m[14];
      if (X < x0) x0 = X;
      if (X > x1) x1 = X;
      if (Y < y0) y0 = Y;
      if (Y > y1) y1 = Y;
      if (Z < z0) z0 = Z;
      if (Z > z1) z1 = Z;
      if (i === 0 && k === 0) [ox, oy, oz] = [X, Y, Z];
      t[k] = X - ox;
      t[k + 1] = Y - oy;
      t[k + 2] = Z - oz;
    }
    const ax = t[3] - t[0], ay = t[4] - t[1], az = t[5] - t[2];
    const bx = t[6] - t[0], by = t[7] - t[1], bz = t[8] - t[2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    area += Math.sqrt(nx * nx + ny * ny + nz * nz) / 2;
    volume += (t[0] * nx + t[1] * ny + t[2] * nz) / 6;
  }
  const det =
    m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
  if (det < 0) volume = -volume; // a mirrored part is still a solid part
  return { min: [x0, y0, z0], max: [x1, y1, z1], triangles: p.length / 9, volume, area };
}
