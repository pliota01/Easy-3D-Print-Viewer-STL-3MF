/** Flat geometry for placing objects on a plate. Every polygon is convex and counter-clockwise. */

export type Point = [number, number];
export type Polygon = Point[];

const cross = (o: Point, a: Point, b: Point) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
export function boundsOf(points: Polygon): Bounds {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const [x, y] of points) {
    b.x0 = Math.min(b.x0, x);
    b.y0 = Math.min(b.y0, y);
    b.x1 = Math.max(b.x1, x);
    b.y1 = Math.max(b.y1, y);
  }
  return b;
}

export const shifted = (p: Polygon, x: number, y: number): Polygon => p.map(([a, b]) => [a + x, b + y]);

export function convexHull(points: Polygon): Polygon {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const half = (list: Polygon) => {
    const out: Polygon = [];
    for (const q of list) {
      while (out.length > 1 && cross(out[out.length - 2], out[out.length - 1], q) <= 0) out.pop();
      out.push(q);
    }
    out.pop();
    return out;
  };
  return [...half(p), ...half(p.reverse())];
}

/**
 * The outline of a mesh seen from above. `each` calls back with every corner of the mesh, and is
 * run twice: points well inside are dropped first, so that millions of them need no sorting.
 */
export function footprint(each: (visit: (x: number, y: number) => void) => void): Polygon {
  const DIRECTIONS = 16;
  const dx = Array.from({ length: DIRECTIONS }, (_, i) => Math.cos((i * 2 * Math.PI) / DIRECTIONS));
  const dy = Array.from({ length: DIRECTIONS }, (_, i) => Math.sin((i * 2 * Math.PI) / DIRECTIONS));
  const far = new Array<number>(DIRECTIONS).fill(-Infinity);
  const extreme: Polygon = [];
  each((x, y) => {
    for (let i = 0; i < DIRECTIONS; i++) {
      const d = x * dx[i] + y * dy[i];
      if (d > far[i]) {
        far[i] = d;
        extreme[i] = [x, y];
      }
    }
  });
  const inner = convexHull(extreme);
  if (inner.length < 3) return inner;
  const n = inner.length;
  const nx = inner.map((p, i) => inner[(i + 1) % n][1] - p[1]);
  const ny = inner.map((p, i) => p[0] - inner[(i + 1) % n][0]);
  const nd = inner.map((p, i) => p[0] * nx[i] + p[1] * ny[i]);
  let outer: Polygon = [...inner];
  each((x, y) => {
    for (let i = 0; i < n; i++) {
      if (x * nx[i] + y * ny[i] > nd[i]) {
        outer.push([x, y]);
        if (outer.length > 50_000) outer = convexHull(outer);
        return;
      }
    }
  });
  return convexHull(outer);
}

/** True when the insides of two polygons meet. Touching does not count. */
export function overlap(a: Polygon, b: Polygon, tolerance = 1e-6): boolean {
  if (a.length < 3 || b.length < 3) return false;
  const separated = (p: Polygon, q: Polygon) =>
    p.some((s, i) => {
      const e = p[(i + 1) % p.length];
      const x = e[1] - s[1];
      const y = s[0] - e[0];
      const l = Math.hypot(x, y) || 1;
      return q.every((c) => ((c[0] - s[0]) * x + (c[1] - s[1]) * y) / l >= -tolerance);
    });
  return !separated(a, b) && !separated(b, a);
}

/** True when all of `p` lies on the plate. */
export function contains(bed: Polygon, p: Polygon, tolerance = 1e-3): boolean {
  return bed.every((s, i) => {
    const e = bed[(i + 1) % bed.length];
    const x = e[1] - s[1];
    const y = s[0] - e[0];
    const l = Math.hypot(x, y) || 1;
    return p.every((c) => ((c[0] - s[0]) * x + (c[1] - s[1]) * y) / l <= tolerance);
  });
}

/** A slightly larger polygon with few corners. */
function simplify(p: Polygon, corners = 24): Polygon {
  if (p.length <= corners) return p;
  const lines = Array.from({ length: corners }, (_, i) => {
    const x = Math.cos((i * 2 * Math.PI) / corners);
    const y = Math.sin((i * 2 * Math.PI) / corners);
    return { x, y, d: p.reduce((m, q) => Math.max(m, q[0] * x + q[1] * y), -Infinity) };
  });
  return convexHull(
    lines.map((a, i) => {
      const b = lines[(i + 1) % corners];
      const det = a.x * b.y - a.y * b.x;
      return [(a.d * b.y - b.d * a.y) / det, (a.x * b.d - b.x * a.d) / det];
    }),
  );
}

/** The sum of two convex polygons, by merging their edges in order of direction. */
function sum(a: Polygon, b: Polygon): Polygon {
  const fromLowest = (p: Polygon) => {
    let low = 0;
    p.forEach((q, i) => {
      if (q[1] < p[low][1] || (q[1] === p[low][1] && q[0] < p[low][0])) low = i;
    });
    return [...p.slice(low), ...p.slice(0, low)];
  };
  const p = fromLowest(a);
  const q = fromLowest(b);
  const out: Polygon = [];
  let i = 0;
  let j = 0;
  while (i < p.length || j < q.length) {
    const s = p[i % p.length];
    const t = q[j % q.length];
    out.push([s[0] + t[0], s[1] + t[1]]);
    const u = p[(i + 1) % p.length];
    const v = q[(j + 1) % q.length];
    const turn = (u[0] - s[0]) * (v[1] - t[1]) - (u[1] - s[1]) * (v[0] - t[0]);
    if (j >= q.length || (i < p.length && turn > 0)) i++;
    else if (i >= p.length || turn < 0) j++;
    else {
      i++;
      j++;
    }
  }
  return out;
}

/** The polygon with a border of at least `gap` around it. */
function grown(p: Polygon, gap: number): Polygon {
  const reach = gap / Math.cos(Math.PI / 8);
  return gap ? sum(p, Array.from({ length: 8 }, (_, i): Point => [reach * Math.cos((i * Math.PI) / 4), reach * Math.sin((i * Math.PI) / 4)])) : p;
}

interface Zone {
  polygon: Polygon;
  bounds: Bounds;
}

function inside({ polygon, bounds }: Zone, [x, y]: Point): boolean {
  const e = 1e-7 * Math.max(1, bounds.x1 - bounds.x0);
  if (x <= bounds.x0 + e || x >= bounds.x1 - e || y <= bounds.y0 + e || y >= bounds.y1 - e) return false;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    if (cross(a, b, [x, y]) / l <= e) return false;
  }
  return true;
}

export interface PackOptions {
  /** The plate, or nothing when it is unknown and space is unlimited. */
  bed?: Polygon;
  center: Point;
  /** Things that stay where they are. */
  obstacles?: Polygon[];
  gap: number;
  /** Distance to the edge of the plate. */
  margin: number;
}

/**
 * Finds a place for each polygon, as close to the center as possible, largest first.
 * Returns how far to move each one, or null where there is no room.
 */
export function pack(items: Polygon[], { bed, center, obstacles = [], gap, margin }: PackOptions): (Point | null)[] {
  const result: (Point | null)[] = items.map(() => null);
  const shapes = items.map((p) => {
    const b = boundsOf(p);
    const middle: Point = [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
    return { middle, area: (b.x1 - b.x0) * (b.y1 - b.y0), polygon: simplify(shifted(p, -middle[0], -middle[1])) };
  });
  const fixed = obstacles.filter((o) => o.length > 2).map((o) => grown(simplify(o), gap));
  const order = items.map((_, i) => i).filter((i) => items[i].length > 0);
  order.sort((a, b) => shapes[b].area - shapes[a].area || a - b);

  /** The last shape and how far out it ended up. Its copies cannot end up closer, so they need not try. */
  let last: { polygon: Polygon; cost: number } | null = null;
  for (const index of order) {
    const { polygon, middle } = shapes[index];
    const copy: boolean = last?.polygon.length === polygon.length && polygon.every((p, i) => Math.hypot(p[0] - last!.polygon[i][0], p[1] - last!.polygon[i][1]) < 1e-6);
    const least: number = copy ? last!.cost * (1 - 1e-6) - 1e-9 : -1;
    // Half-planes that keep the polygon on the plate.
    const walls = (bed ?? []).map((s, i) => {
      const e = bed![(i + 1) % bed!.length];
      const l = Math.hypot(e[0] - s[0], e[1] - s[1]) || 1;
      const x = (e[1] - s[1]) / l;
      const y = (s[0] - e[0]) / l;
      return { x, y, d: s[0] * x + s[1] * y - margin - Math.max(...polygon.map((p) => p[0] * x + p[1] * y)) };
    });
    const mirrored = polygon.map(([x, y]): Point => [-x, -y]);
    const zones: Zone[] = fixed.map((f) => {
      // Where the middle of this polygon may not go because of the other one.
      const zone = sum(f, mirrored);
      return { polygon: zone, bounds: boundsOf(zone) };
    });
    const allowed = (p: Point) => walls.every((w) => p[0] * w.x + p[1] * w.y <= w.d + 1e-6) && !zones.some((z) => inside(z, p));
    const cost = (p: Point) => (p[0] - center[0]) ** 2 + (p[1] - center[1]) ** 2;
    const nearest = (candidates: Polygon) => {
      const sorted = candidates.map((p) => ({ p, c: cost(p) })).filter(({ c }) => c >= least).sort((a, b) => a.c - b.c);
      return sorted.find(({ p }) => allowed(p))?.p;
    };

    const candidates: Polygon = [center];
    const edges: [Point, Point][] = zones.flatMap((z) => z.polygon.map((a, i): [Point, Point] => [a, z.polygon[(i + 1) % z.polygon.length]]));
    for (const [a, b] of edges) {
      const along = (t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      const direction = [b[0] - a[0], b[1] - a[1]];
      const t = ((center[0] - a[0]) * direction[0] + (center[1] - a[1]) * direction[1]) / (direction[0] ** 2 + direction[1] ** 2 || 1);
      candidates.push(a, along(Math.min(1, Math.max(0, t))));
      if (zones.length < 60) candidates.push(along(0.25), along(0.5), along(0.75));
      for (const w of walls) {
        const from = a[0] * w.x + a[1] * w.y - w.d;
        const to = b[0] * w.x + b[1] * w.y - w.d;
        if (from * to < 0) candidates.push(along(from / (from - to)));
      }
    }
    walls.forEach((v, i) => {
      const w = walls[(i + 1) % walls.length];
      const det = v.x * w.y - v.y * w.x;
      if (Math.abs(det) > 1e-9) candidates.push([(v.d * w.y - w.d * v.y) / det, (v.x * w.d - w.x * v.d) / det]);
    });
    // The last gaps are found where two forbidden outlines cross.
    const at = nearest(candidates) ?? (edges.length < 2500 ? nearest(crossings(edges)) : undefined);
    last = { polygon, cost: at ? cost(at) : Infinity };
    if (!at) continue;
    result[index] = [at[0] - middle[0], at[1] - middle[1]];
    fixed.push(grown(shifted(polygon, at[0], at[1]), gap));
  }
  return result;
}

function crossings(edges: [Point, Point][]): Polygon {
  const found: Polygon = [];
  edges.forEach(([a, b], i) => {
    for (let j = i + 1; j < edges.length; j++) {
      const [c, d] = edges[j];
      const s = cross(a, b, c);
      const t = cross(a, b, d);
      if (s * t >= 0 || cross(c, d, a) * cross(c, d, b) >= 0) continue;
      const k = s / (s - t);
      found.push([c[0] + (d[0] - c[0]) * k, c[1] + (d[1] - c[1]) * k]);
    }
  });
  return found;
}
