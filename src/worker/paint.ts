/**
 * Slicers store multi-color painting as a string per triangle. Read from its last hex digit
 * to its first, it describes a tree: each node either splits its triangle at edge midpoints
 * into 2, 3 or 4 smaller ones, or is a leaf holding a filament number (0 = unpainted).
 */
type P = readonly [number, number, number];
const mid = (a: P, b: P): P => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

export function decodePaint(code: string, a: P, b: P, c: P, emit: (a: P, b: P, c: P, filament: number) => void): boolean {
  let at = code.length;
  const nibble = (): number => {
    if (at <= 0) throw new RangeError('paint data ended early');
    const v = parseInt(code[--at], 16);
    if (Number.isNaN(v)) throw new RangeError('paint data is not hexadecimal');
    return v;
  };
  const out: [P, P, P, number][] = [];

  const visit = (v: [P, P, P], depth: number): void => {
    if (depth > 64) throw new RangeError('paint data is nested too deeply');
    const n = nibble();
    const splits = n & 3;
    if (splits === 0) {
      let filament = n >> 2;
      if (filament === 3) {
        let digit = nibble();
        while (digit === 15) {
          filament += 15;
          digit = nibble();
        }
        filament += digit;
      }
      out.push([v[0], v[1], v[2], filament]);
      return;
    }
    // Corners are renumbered to start from the "special" side of the split.
    const s = n >> 2;
    const p = v[s % 3], q = v[(s + 1) % 3], r = v[(s + 2) % 3];
    let children: [P, P, P][];
    if (splits === 1) {
      const m = mid(q, r);
      children = [[p, q, m], [m, r, p]];
    } else if (splits === 2) {
      const m = mid(p, q);
      const k = mid(r, p);
      children = [[p, m, k], [m, q, k], [q, r, k]];
    } else {
      const m = mid(p, q);
      const k = mid(q, r);
      const l = mid(r, p);
      children = [[p, m, l], [m, q, k], [k, r, l], [m, k, l]];
    }
    for (let i = children.length - 1; i >= 0; i--) visit(children[i], depth + 1);
  };

  try {
    visit([a, b, c], 0);
  } catch {
    return false;
  }
  for (const [x, y, z, f] of out) emit(x, y, z, f);
  return true;
}
