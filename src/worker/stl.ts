import { asciiSlice, FloatBuffer, parseNumber, rejectPlaceholders } from './bytes';
import { partStats } from './stats';
import { GeometryData, ModelData, ModelError, ProgressFn } from './types';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

interface Solid {
  name: string;
  geometry: GeometryData;
}

export function parseStl(bytes: Uint8Array, progress: ProgressFn): ModelData {
  rejectPlaceholders(bytes);
  const notices: string[] = [];
  const info: [string, string][] = [];
  const solids = isBinary(bytes) ? parseBinary(bytes, notices, info, progress) : parseAscii(bytes, notices, info, progress);
  const total = solids.reduce((n, s) => n + s.geometry.positions.length, 0);
  if (total === 0) throw new ModelError('There are no triangles in this file', 'It looks like an STL file, but it contains no geometry.');

  return {
    geometries: solids.map((s) => s.geometry),
    objects: solids.map((s, i) => ({ name: s.name || `Solid ${i + 1}`, printable: true })),
    parts: solids.map((s, i) => ({
      name: s.name || `Solid ${i + 1}`,
      geometry: i,
      matrix: IDENTITY,
      kind: 'model' as const,
      object: i,
      stats: partStats(s.geometry.positions, IDENTITY),
    })),
    plates: [],
    textures: [],
    info,
    notices,
  };
}

/**
 * Many binary files start with the word "solid", so the header alone proves nothing.
 * The declared triangle count against the file size does; only then look at the text.
 */
function isBinary(b: Uint8Array): boolean {
  if (b.length >= 84) {
    const count = new DataView(b.buffer, b.byteOffset).getUint32(80, true);
    if (84 + count * 50 === b.length) return true;
  }
  let start = 0;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) start = 3;
  while (start < b.length && b[start] <= 32) start++;
  if (asciiSlice(b, start, start + 5).toLowerCase() === 'solid') {
    const head = asciiSlice(b, start, start + 4096).toLowerCase();
    if (/\b(facet|endsolid)\b/.test(head)) return false;
  }
  if (b.length < 84) throw new ModelError('This is not a valid STL file', 'It is too short to be a binary STL and does not read as a text STL.');
  return true;
}

function parseBinary(b: Uint8Array, notices: string[], info: [string, string][], progress: ProgressFn): Solid[] {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const declared = view.getUint32(80, true);
  const available = Math.floor((b.length - 84) / 50);
  let count = Math.min(declared, available);
  if (declared === 0 && available > 0) count = available;
  if (declared > available) {
    // A wildly wrong count together with too little data means this was never an STL.
    if (available === 0 || (declared > available * 1000 && declared > 5_000_000)) {
      throw new ModelError('This is not a valid STL file', 'The contents do not match the binary or the text STL format.');
    }
    notices.push(`The file is cut short: ${available.toLocaleString('en-US')} of ${declared.toLocaleString('en-US')} triangles are present.`);
  }

  const header = asciiSlice(b, 0, 80);
  const magics = header.indexOf('COLOR=');
  const materialize = (r: number, g: number, bl: number) => [Math.round((r * 255) / 31), Math.round((g * 255) / 31), Math.round((bl * 255) / 31)];

  // VisCAM/SolidView mark a colored facet with bit 15; other tools leave zeros or junk here.
  let hasColor = magics >= 0;
  if (!hasColor) {
    let marked = 0;
    let junk = false;
    for (let i = 0, o = 84 + 48; i < count; i++, o += 50) {
      const attr = b[o] | (b[o + 1] << 8);
      if (attr & 0x8000) marked++;
      else if (attr) {
        junk = true;
        break;
      }
    }
    hasColor = marked > 0 && !junk;
  }

  const positions = new Float32Array(count * 9);
  const colors = hasColor ? new Uint8Array(count * 12) : undefined;
  let kept = 0;
  for (let i = 0, o = 84; i < count; i++, o += 50) {
    const at = kept * 9;
    let finite = true;
    for (let k = 0; k < 9; k++) {
      const v = view.getFloat32(o + 12 + k * 4, true);
      if (!Number.isFinite(v)) finite = false;
      positions[at + k] = v;
    }
    if (!finite) continue;
    if (colors) {
      const attr = b[o + 48] | (b[o + 49] << 8);
      let rgb: number[] | undefined;
      if (magics >= 0) {
        rgb = attr & 0x8000 ? [b[magics + 6], b[magics + 7], b[magics + 8]] : materialize(attr & 31, (attr >> 5) & 31, (attr >> 10) & 31);
      } else if (attr & 0x8000) {
        rgb = materialize((attr >> 10) & 31, (attr >> 5) & 31, attr & 31);
      }
      if (rgb) for (let v = 0; v < 3; v++) colors.set([rgb[0], rgb[1], rgb[2], 255], kept * 12 + v * 4);
    }
    kept++;
    if ((i & 0x3ffff) === 0) progress('Reading triangles', i / count);
  }
  if (kept < count) notices.push(`${(count - kept).toLocaleString('en-US')} triangles with invalid coordinates were skipped.`);

  info.push(['Format', 'Binary STL']);
  const text = header.replace(/COLOR=.*/s, '').replace(/[^\x20-\x7e]/g, ' ').trim().replace(/\s+/g, ' ');
  if (text) info.push(['Header', text]);
  return [
    {
      name: '',
      geometry: {
        positions: kept < count ? positions.slice(0, kept * 9) : positions,
        colors: colors && kept < count ? colors.slice(0, kept * 12) : colors,
      },
    },
  ];
}

/** Tolerant of any line ending, upper case, extra text and several solids in one file. */
function parseAscii(b: Uint8Array, notices: string[], info: [string, string][], progress: ProgressFn): Solid[] {
  const n = b.length;
  const solids: { name: string; tris: FloatBuffer }[] = [];
  let current: { name: string; tris: FloatBuffer } | undefined;
  const corner = new Float64Array(9);
  let corners = 0;
  let skipped = 0;
  let i = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  let nextReport = 0;

  const token = (): [number, number] => {
    while (i < n && b[i] <= 32) i++;
    const s = i;
    while (i < n && b[i] > 32) i++;
    return [s, i];
  };
  const is = (s: number, e: number, word: string): boolean => {
    if (e - s !== word.length) return false;
    for (let k = 0; k < word.length; k++) if ((b[s + k] | 32) !== word.charCodeAt(k)) return false;
    return true;
  };

  while (i < n) {
    const [s, e] = token();
    if (s === e) break;
    if (is(s, e, 'vertex')) {
      let ok = true;
      const at = corners * 3;
      for (let k = 0; k < 3; k++) {
        const [vs, ve] = token();
        const v = parseNumber(b, vs, ve);
        if (!Number.isFinite(v)) ok = false;
        if (at < 9) corner[at + k] = v;
      }
      if (!ok) corners = 99; // poison this facet only
      else if (corners < 3) corners++;
    } else if (is(s, e, 'facet') || is(s, e, 'loop')) {
      corners = 0;
    } else if (is(s, e, 'endloop')) {
      if (!current) solids.push((current = { name: '', tris: new FloatBuffer(1 << 16) }));
      if (corners === 3) for (let k = 0; k < 9; k += 3) current.tris.push3(corner[k], corner[k + 1], corner[k + 2]);
      else skipped++;
      corners = 0;
      if (i > nextReport) {
        progress('Reading triangles', i / n);
        nextReport = i + 4_000_000;
      }
    } else if (is(s, e, 'solid') || is(s, e, 'endsolid')) {
      const start = i;
      while (i < n && b[i] !== 10 && b[i] !== 13) i++;
      if (is(s, e, 'solid')) {
        const name = new TextDecoder().decode(b.subarray(start, i)).trim();
        solids.push((current = { name, tris: new FloatBuffer(1 << 12) }));
      } else current = undefined;
    }
  }

  if (skipped) notices.push(`${skipped.toLocaleString('en-US')} damaged triangles were skipped.`);
  if (asciiSlice(b, Math.max(0, n - 4096), n).toLowerCase().lastIndexOf('endsolid') < 0) notices.push('The file has no "endsolid" at the end, so it may be cut short.');
  info.push(['Format', 'Text (ASCII) STL']);
  const filled = solids.filter((s) => s.tris.length > 0);
  if (filled.length === 1 && filled[0].name) info.push(['Name', filled[0].name]);
  return filled.map((s) => ({ name: s.name, geometry: { positions: s.tris.toArray() } }));
}
