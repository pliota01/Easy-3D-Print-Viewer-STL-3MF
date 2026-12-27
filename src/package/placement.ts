import { XmlReader } from '../worker/xml';
import { readDirectory, replaceEntry, unpack, type ZipDirectory } from './zip';

/** Column-major 4x4. */
export type Matrix = number[];

/** Where the objects of a 3MF file stand: the <item> elements of its <build> section. */
export interface Placement {
  /** Name of the ZIP entry that holds the build section. */
  entry: string;
  items: PlacedItem[];
}
export interface PlacedItem {
  objectId: number;
  matrix: Matrix;
}

/** The file on disk no longer has the objects that were moved. */
export class PlacementChanged extends Error {}

export const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** The twelve numbers 3MF stores. Written for row vectors, which is column-major order for column vectors. */
const STORED = [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14];

export function parseTransform(text: string | undefined): Matrix {
  const m = (text ?? '').split(/\s+/).filter(Boolean).map(Number);
  if (m.length !== 12 || m.some((x) => !Number.isFinite(x))) return IDENTITY;
  return [m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, m[9], m[10], m[11], 1];
}

function formatTransform(m: Matrix): string {
  return STORED.map((i) => {
    // Turning leaves dust such as 6e-17 where a zero belongs.
    const v = Math.abs(m[i]) < 1e-12 ? 0 : Number(m[i].toPrecision(12));
    return String(v);
  }).join(' ');
}

export function multiply(a: Matrix, b: Matrix): Matrix {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return out;
}

export function sameMatrix(a: Matrix, b: Matrix): boolean {
  return a.every((v, i) => Math.abs(v - b[i]) <= 1e-9 * Math.max(1, Math.abs(v)));
}

export function samePlacement(a: Placement, b: Placement): boolean {
  return a.entry === b.entry && a.items.length === b.items.length && a.items.every((x, i) => x.objectId === b.items[i].objectId && sameMatrix(x.matrix, b.items[i].matrix));
}

interface FoundItem extends PlacedItem {
  /** Bytes of the transform's value, or the place where the attribute can be added. */
  from: number;
  to: number;
  present: boolean;
}

/** Reads the build section only, which stands at the end of what may be hundreds of megabytes. */
function findItems(data: Uint8Array): { xml: XmlReader; items: FoundItem[] } {
  const xml = new XmlReader(data);
  const read = (from: number): FoundItem[] | null => {
    const items: FoundItem[] = [];
    let inside = false;
    xml.pos = from;
    for (let e = xml.next(); e !== 'end'; e = xml.next()) {
      if (xml.is('build')) {
        if (e === 'close') return items;
        if (xml.selfClosing) return items;
        inside = true;
      } else if (inside && e === 'open' && xml.is('item')) {
        const value = xml.attrRange('transform');
        items.push({ objectId: xml.num('objectid', -1), matrix: parseTransform(xml.attr('transform')), from: value?.[0] ?? xml.nameStop, to: value?.[1] ?? xml.nameStop, present: !!value });
      }
    }
    return null;
  };
  const b = xml.b;
  for (let at = b.lastIndexOf(60); at >= 0; at = at ? b.lastIndexOf(60, at - 1) : -1) {
    let name = at + 1;
    for (let i = name; i < b.length && b[i] > 32 && b[i] !== 62 && b[i] !== 47; i++) if (b[i] === 58) name = i + 1;
    if (b[name] === 98 && b[name + 1] === 117 && b[name + 2] === 105 && b[name + 3] === 108 && b[name + 4] === 100 && !/[\w.-]/.test(String.fromCharCode(b[name + 5]))) {
      const items = read(at);
      if (items) return { xml, items };
    }
  }
  return { xml, items: read(0) ?? [] };
}

/** Finds the entry by name. As in other readers, the last one counts if a name occurs twice. */
function entryOf(directory: ZipDirectory, name: string) {
  const entry = directory.entries.filter((e) => e.name === name).pop();
  if (!entry) throw new PlacementChanged();
  return entry;
}

/**
 * Returns the archive with new positions for some items. Only the transform values change.
 * Throws PlacementChanged if the items in the archive are not the ones described by `placement`.
 */
export async function moveItems(archive: Uint8Array, placement: Placement, moves: ReadonlyMap<number, Matrix>): Promise<Uint8Array> {
  const zip = new Uint8Array(archive.buffer, archive.byteOffset, archive.byteLength);
  const directory = readDirectory(zip);
  const entry = entryOf(directory, placement.entry);
  const { xml, items } = findItems(await unpack(zip, entry));
  if (!samePlacement(placement, { entry: placement.entry, items })) throw new PlacementChanged();

  const encoder = new TextEncoder();
  const pieces: Uint8Array[] = [];
  let at = 0;
  if (xml.converted) {
    // Text that was UTF-16 is written as UTF-8, and has to say so.
    const head = xml.text(0, Math.min(200, xml.b.length));
    const declaration = /^\uFEFF?<\?xml[^>]*\?>/.exec(head)?.[0];
    if (declaration) {
      pieces.push(encoder.encode('<?xml version="1.0" encoding="UTF-8"?>'));
      at = encoder.encode(declaration).length;
    }
  }
  items.forEach((item, i) => {
    const matrix = moves.get(i);
    if (!matrix) return;
    if (!matrix.every(Number.isFinite)) throw new Error('A position is not a number.');
    const value = formatTransform(matrix);
    pieces.push(xml.b.subarray(at, item.from), encoder.encode(item.present ? value : ` transform="${value}"`));
    at = item.to;
  });
  pieces.push(xml.b.subarray(at));
  const result = await replaceEntry(zip, directory, entry, pieces);

  // Read the new archive back before anything is written to disk: people's projects are at stake.
  const check = readDirectory(result);
  const written = findItems(await unpack(result, entryOf(check, placement.entry))).items;
  const expected = items.map((item, i) => ({ objectId: item.objectId, matrix: moves.get(i) ?? item.matrix }));
  const close = (a: Matrix, b: Matrix) => a.every((v, i) => Math.abs(v - b[i]) <= 1e-6 * Math.max(1, Math.abs(v)));
  if (check.entries.length !== directory.entries.length || written.length !== expected.length || !written.every((w, i) => w.objectId === expected[i].objectId && close(w.matrix, expected[i].matrix))) {
    throw new Error('The new file did not pass its check, so nothing was written.');
  }
  return result;
}
