import { Deflate, Inflate } from 'fflate';

/**
 * Swaps one file inside a ZIP archive and copies all others byte for byte. A 3MF project holds
 * settings, thumbnails and extensions this viewer knows nothing about, and they must survive.
 */

export interface ZipEntry {
  name: string;
  /** Position of the entry's record in the central directory. */
  record: number;
  recordEnd: number;
  flags: number;
  method: number;
  packed: number;
  size: number;
  /** Position of the entry's local header. */
  offset: number;
}

export interface ZipDirectory {
  entries: ZipEntry[];
  start: number;
  end: number;
  /** Position of the ZIP64 end record, or -1. */
  end64: number;
  eocd: number;
}

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const LOCATOR64 = 0x07064b50;
const MAX32 = 0xffffffff;
const CHUNK = 1 << 20;

const damaged = () => new Error('The file is not a complete ZIP archive.');
const viewOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const u64 = (v: DataView, at: number) => Number(v.getBigUint64(at, true));

/** Where the ZIP64 values of a central record are stored, for the 32-bit fields that overflowed. */
function wideFields(v: DataView, record: number): { size?: number; packed?: number; offset?: number } {
  const wide = { size: v.getUint32(record + 24, true) === MAX32, packed: v.getUint32(record + 20, true) === MAX32, offset: v.getUint32(record + 42, true) === MAX32 };
  const found: { size?: number; packed?: number; offset?: number } = {};
  let at = record + 46 + v.getUint16(record + 28, true);
  const end = at + v.getUint16(record + 30, true);
  while (at + 4 <= end) {
    const length = v.getUint16(at + 2, true);
    if (v.getUint16(at, true) === 1) {
      let field = at + 4;
      for (const k of ['size', 'packed', 'offset'] as const) {
        if (!wide[k]) continue;
        found[k] = field;
        field += 8;
      }
    }
    at += 4 + length;
  }
  return found;
}

export function readDirectory(zip: Uint8Array): ZipDirectory {
  const v = viewOf(zip);
  let eocd = zip.length - 22;
  while (eocd >= 0 && v.getUint32(eocd, true) !== EOCD) eocd--;
  if (eocd < 0) throw damaged();
  let count = v.getUint16(eocd + 10, true);
  let size = v.getUint32(eocd + 12, true);
  let start = v.getUint32(eocd + 16, true);
  let end64 = -1;
  if (eocd >= 20 && v.getUint32(eocd - 20, true) === LOCATOR64) {
    end64 = u64(v, eocd - 12);
    if (end64 + 56 > zip.length || v.getUint32(end64, true) !== EOCD64) throw damaged();
    count = u64(v, end64 + 32);
    size = u64(v, end64 + 40);
    start = u64(v, end64 + 48);
  }
  const end = start + size;
  if (end > eocd) throw damaged();

  const entries: ZipEntry[] = [];
  let at = start;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || v.getUint32(at, true) !== CENTRAL) throw damaged();
    const nameLength = v.getUint16(at + 28, true);
    const recordEnd = at + 46 + nameLength + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
    const wide = wideFields(v, at);
    const flags = v.getUint16(at + 8, true);
    const name = zip.subarray(at + 46, at + 46 + nameLength);
    entries.push({
      name: new TextDecoder(flags & 0x800 ? 'utf-8' : 'latin1').decode(name),
      record: at,
      recordEnd,
      flags,
      method: v.getUint16(at + 10, true),
      packed: wide.packed === undefined ? v.getUint32(at + 20, true) : u64(v, wide.packed),
      size: wide.size === undefined ? v.getUint32(at + 24, true) : u64(v, wide.size),
      offset: wide.offset === undefined ? v.getUint32(at + 42, true) : u64(v, wide.offset),
    });
    at = recordEnd;
  }
  for (const e of entries) if (e.offset + 30 > start || v.getUint32(e.offset, true) !== LOCAL) throw damaged();
  return { entries, start, end, end64, eocd };
}

/** Lets other work run, because the extension host is shared by all extensions. */
const breathe = () => new Promise<void>((done) => setTimeout(done));

export async function unpack(zip: Uint8Array, entry: ZipEntry): Promise<Uint8Array> {
  if (entry.flags & 1) throw new Error('The file is encrypted.');
  const v = viewOf(zip);
  const from = entry.offset + 30 + v.getUint16(entry.offset + 26, true) + v.getUint16(entry.offset + 28, true);
  const packed = zip.subarray(from, from + entry.packed);
  let out: Uint8Array;
  if (entry.method === 0) out = packed;
  else if (entry.method === 8) {
    out = new Uint8Array(entry.size);
    let at = 0;
    const inflate = new Inflate((part) => {
      if (at + part.length > out.length) throw damaged();
      out.set(part, at);
      at += part.length;
    });
    for (let i = 0; i < packed.length; i += CHUNK) {
      inflate.push(packed.subarray(i, i + CHUNK), i + CHUNK >= packed.length);
      await breathe();
    }
    if (at !== entry.size) throw damaged();
  } else throw new Error('The file is packed in a way that is not supported.');
  if (crc32([out]) !== v.getUint32(entry.record + 16, true)) throw new Error('The file is damaged: a checksum does not match.');
  return out;
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n >>> 0;
});
function crc32(pieces: Uint8Array[]): number {
  let c = MAX32;
  for (const b of pieces) for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ MAX32) >>> 0;
}

/** Drops the ZIP64 field, which the 32-bit fields written here replace. */
function withoutWide(extra: Uint8Array): Uint8Array {
  const v = viewOf(extra);
  const keep: number[] = [];
  let at = 0;
  while (at + 4 <= extra.length) {
    const end = Math.min(extra.length, at + 4 + v.getUint16(at + 2, true));
    if (v.getUint16(at, true) !== 1) keep.push(...extra.subarray(at, end));
    at = end;
  }
  return Uint8Array.from(keep);
}

/** Returns a new archive in which `entry` holds the joined pieces. */
export async function replaceEntry(zip: Uint8Array, directory: ZipDirectory, entry: ZipEntry, pieces: Uint8Array[]): Promise<Uint8Array> {
  const packed: Uint8Array[] = [];
  const deflate = new Deflate({ level: 6 }, (part) => void packed.push(part));
  for (const piece of pieces) {
    for (let i = 0; i < piece.length; i += CHUNK) {
      deflate.push(piece.subarray(i, i + CHUNK));
      await breathe();
    }
  }
  deflate.push(new Uint8Array(0), true);
  const length = (list: Uint8Array[]) => list.reduce((n, p) => n + p.length, 0);
  const crc = crc32(pieces);
  const size = length(pieces);
  const packedSize = length(packed);

  const describe = (header: Uint8Array, at: number) => {
    const v = viewOf(header);
    v.setUint16(at, entry.flags & ~8, true); // sizes are known, so no trailing descriptor
    v.setUint16(at + 2, 8, true);
    v.setUint32(at + 8, crc, true);
    v.setUint32(at + 12, packedSize, true);
    v.setUint32(at + 16, size, true);
  };

  const old = viewOf(zip);
  const nameEnd = entry.offset + 30 + old.getUint16(entry.offset + 26, true);
  const localExtra = withoutWide(zip.subarray(nameEnd, nameEnd + old.getUint16(entry.offset + 28, true)));
  const local = zip.slice(entry.offset, nameEnd);
  describe(local, 6);
  viewOf(local).setUint16(28, localExtra.length, true);

  // Everything up to the next entry belongs to this one, including a trailing descriptor.
  const next = directory.entries.reduce((n, e) => (e.offset > entry.offset ? Math.min(n, e.offset) : n), directory.start);
  const newEnd = entry.offset + local.length + localExtra.length + packedSize;
  const shift = newEnd - next;

  const records = directory.entries.map((e) => {
    const record = zip.slice(e.record, e.recordEnd);
    const v = viewOf(record);
    if (e === entry) {
      const nameLength = v.getUint16(28, true);
      const extraEnd = 46 + nameLength + v.getUint16(30, true);
      const extra = withoutWide(record.subarray(46 + nameLength, extraEnd));
      const rebuilt = join([record.subarray(0, 46 + nameLength), extra, record.subarray(extraEnd)]);
      const r = viewOf(rebuilt);
      describe(rebuilt, 8);
      r.setUint16(30, extra.length, true);
      r.setUint32(42, entry.offset, true);
      return rebuilt;
    }
    if (e.offset > entry.offset) {
      const wide = wideFields(v, 0).offset;
      if (wide === undefined) v.setUint32(42, e.offset + shift, true);
      else v.setBigUint64(wide, BigInt(e.offset + shift), true);
    }
    return record;
  });

  const start = directory.start + shift;
  const recordsLength = length(records);
  const moved = start + recordsLength - directory.end;
  const tail = zip.slice(directory.end);
  const t = viewOf(tail);
  const eocd = directory.eocd - directory.end;
  if (directory.end64 >= 0) {
    const end64 = directory.end64 - directory.end;
    t.setBigUint64(end64 + 40, BigInt(recordsLength), true);
    t.setBigUint64(end64 + 48, BigInt(start), true);
    t.setBigUint64(eocd - 12, BigInt(directory.end64 + moved), true);
  }
  if (t.getUint32(eocd + 12, true) !== MAX32) t.setUint32(eocd + 12, recordsLength, true);
  if (t.getUint32(eocd + 16, true) !== MAX32) t.setUint32(eocd + 16, start, true);

  const result = join([zip.subarray(0, entry.offset), local, localExtra, ...packed, zip.subarray(next, directory.start), ...records, tail]);
  if (result.length >= MAX32) throw new Error('The file would be larger than 4 GB.');
  return result;
}

function join(pieces: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
