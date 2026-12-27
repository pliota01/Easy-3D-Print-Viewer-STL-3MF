import { asciiSlice, parseNumber } from './bytes';

const utf8 = new TextDecoder();
const MAX_ATTRS = 64;

/**
 * A small forward-only XML reader that works on raw bytes. 3MF meshes are routinely
 * hundreds of megabytes of XML, which rules out DOMParser and JavaScript strings.
 * Element and attribute names are matched without their namespace prefix.
 */
export class XmlReader {
  readonly b: Uint8Array;
  pos = 0;
  /** Set by next(): 'open' | 'close' | 'end' */
  selfClosing = false;
  /** Where the current tag starts and ends, for reading text content around it. */
  tagStart = 0;
  tagEnd = 0;
  private nameStart = 0;
  private nameEnd = 0;
  private attrCount = 0;
  private readonly attrs = new Int32Array(MAX_ATTRS * 4);

  /** True when the text was UTF-16, so that positions in `b` are not positions in the source. */
  readonly converted: boolean;

  constructor(bytes: Uint8Array) {
    this.b = toUtf8(bytes);
    this.converted = this.b !== bytes;
  }

  next(): 'open' | 'close' | 'end' {
    const b = this.b;
    const n = b.length;
    let i = this.pos;
    for (;;) {
      i = b.indexOf(60, i); // <
      if (i < 0 || i + 1 >= n) {
        this.pos = n;
        return 'end';
      }
      const c = b[i + 1];
      if (c === 63) i = this.skipTo('?>', i + 2);
      else if (c === 33) {
        if (b[i + 2] === 45) i = this.skipTo('-->', i + 4);
        else if (b[i + 2] === 91) i = this.skipTo(']]>', i + 3);
        else i = this.skipTo('>', i + 2);
      } else break;
    }
    this.tagStart = i++;
    const closing = b[i] === 47;
    if (closing) i++;
    this.nameStart = i;
    let c = 0;
    while (i < n && (c = b[i]) > 32 && c !== 62 && c !== 47) {
      if (c === 58) this.nameStart = i + 1; // drop the prefix
      i++;
    }
    this.nameEnd = i;
    this.attrCount = 0;
    this.selfClosing = false;
    if (closing) {
      i = b.indexOf(62, i);
      this.pos = this.tagEnd = i < 0 ? n : i + 1;
      return 'close';
    }
    while (i < n) {
      c = b[i];
      if (c <= 32) {
        i++;
      } else if (c === 62) {
        i++;
        break;
      } else if (c === 47) {
        this.selfClosing = true;
        i++;
      } else {
        let s = i;
        while (i < n && (c = b[i]) !== 61 && c > 32 && c !== 62) {
          if (c === 58) s = i + 1;
          i++;
        }
        const e = i;
        while (i < n && b[i] <= 32) i++;
        if (b[i] !== 61) continue;
        i++;
        while (i < n && b[i] <= 32) i++;
        const quote = b[i];
        if (quote !== 34 && quote !== 39) continue;
        const vs = ++i;
        while (i < n && b[i] !== quote) i++;
        if (this.attrCount < MAX_ATTRS) {
          const at = this.attrCount++ * 4;
          this.attrs[at] = s;
          this.attrs[at + 1] = e;
          this.attrs[at + 2] = vs;
          this.attrs[at + 3] = i;
        }
        i++;
      }
    }
    this.pos = this.tagEnd = i;
    return 'open';
  }

  private skipTo(end: string, from: number): number {
    const b = this.b;
    const first = end.charCodeAt(0);
    let i = from;
    for (;;) {
      i = b.indexOf(first, i);
      if (i < 0) return b.length;
      let k = 1;
      while (k < end.length && b[i + k] === end.charCodeAt(k)) k++;
      if (k === end.length) return i + k;
      i++;
    }
  }

  is(name: string): boolean {
    return this.matches(this.nameStart, this.nameEnd, name);
  }

  get name(): string {
    return asciiSlice(this.b, this.nameStart, this.nameEnd);
  }

  private matches(s: number, e: number, name: string): boolean {
    if (e - s !== name.length) return false;
    for (let k = 0; k < name.length; k++) if (this.b[s + k] !== name.charCodeAt(k)) return false;
    return true;
  }

  private find(name: string): number {
    for (let a = 0; a < this.attrCount; a++) if (this.matches(this.attrs[a * 4], this.attrs[a * 4 + 1], name)) return a * 4;
    return -1;
  }

  attr(name: string): string | undefined {
    const a = this.find(name);
    return a < 0 ? undefined : decodeText(this.b.subarray(this.attrs[a + 2], this.attrs[a + 3]));
  }

  /** Where the attribute's raw value starts and ends. */
  attrRange(name: string): [number, number] | undefined {
    const a = this.find(name);
    return a < 0 ? undefined : [this.attrs[a + 2], this.attrs[a + 3]];
  }

  /** Where the current element's name ends. */
  get nameStop(): number {
    return this.nameEnd;
  }

  /** The attribute as a number, or the fallback when it is missing or malformed. */
  num(name: string, fallback: number): number {
    const a = this.find(name);
    if (a < 0) return fallback;
    const v = parseNumber(this.b, this.attrs[a + 2], this.attrs[a + 3]);
    return Number.isNaN(v) ? fallback : v;
  }

  /** The raw current tag, e.g. to look at namespace declarations. */
  rawTag(): string {
    return asciiSlice(this.b, this.tagStart, this.tagEnd);
  }

  text(start: number, end: number): string {
    return decodeText(this.b.subarray(start, end));
  }
}

function toUtf8(b: Uint8Array): Uint8Array {
  if (b[0] === 0xff && b[1] === 0xfe) return new TextEncoder().encode(new TextDecoder('utf-16le').decode(b));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextEncoder().encode(new TextDecoder('utf-16be').decode(b));
  return b;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeText(b: Uint8Array): string {
  const s = utf8.decode(b);
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, e: string) => {
    if (e[0] !== '#') return ENTITIES[e] ?? all;
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}
