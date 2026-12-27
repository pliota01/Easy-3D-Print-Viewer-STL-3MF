import type { BedData, ObjectData, PartData } from './types';

/** Finds the plate an object stands on by the middle of its bounds, as slicers do when they load a file. */
export function assignPlates(objects: ObjectData[], parts: PartData[], beds: BedData[]): void {
  const bounds = objects.map(() => [Infinity, Infinity, -Infinity, -Infinity]);
  for (const { object, stats } of parts) {
    const b = bounds[object];
    b[0] = Math.min(b[0], stats.min[0]);
    b[1] = Math.min(b[1], stats.min[1]);
    b[2] = Math.max(b[2], stats.max[0]);
    b[3] = Math.max(b[3], stats.max[1]);
  }
  objects.forEach((o, i) => {
    const [x0, y0, x1, y1] = bounds[i];
    o.plate = beds.length > 1 || o.plate !== undefined ? bedAt(beds, (x0 + x1) / 2, (y0 + y1) / 2)?.plate : undefined;
  });
}

export function bedAt(beds: BedData[], x: number, y: number): BedData | undefined {
  return beds.find(({ outline }) => {
    const xs = outline.map((p) => p[0]);
    const ys = outline.map((p) => p[1]);
    return x >= Math.min(...xs) && x <= Math.max(...xs) && y >= Math.min(...ys) && y <= Math.max(...ys);
  });
}
