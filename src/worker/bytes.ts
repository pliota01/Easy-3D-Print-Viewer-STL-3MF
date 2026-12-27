import { ModelError } from './types';

const POW10 = Array.from({ length: 309 }, (_, i) => Number(`1e${i}`));

/** Parses the decimal number in bytes[start, end). Returns NaN if it is not a number. */
export function parseNumber(b: Uint8Array, start: number, end: number): number {
  let i = start;
  while (i < end && b[i] <= 32) i++;
  while (end > i && b[end - 1] <= 32) end--;
  if (i >= end) return NaN;
  let negative = false;
  if (b[i] === 45 || b[i] === 43) negative = b[i++] === 45;
  let mantissa = 0;
  let digits = 0; // significant digits consumed
  let exponent = 0;
  let any = false;
  let c = b[i];
  for (; i < end && (c = b[i]) >= 48 && c <= 57; i++) {
    any = true;
    if (digits < 17) {
      mantissa = mantissa * 10 + (c - 48);
      if (mantissa > 0) digits++;
    } else exponent++;
  }
  if (i < end && b[i] === 46) {
    i++;
    for (; i < end && (c = b[i]) >= 48 && c <= 57; i++) {
      any = true;
      if (digits < 17) {
        mantissa = mantissa * 10 + (c - 48);
        if (mantissa > 0) digits++;
        exponent--;
      }
    }
  }
  if (!any) return NaN;
  if (i < end && (b[i] | 32) === 101) {
    i++;
    let expNegative = false;
    if (b[i] === 45 || b[i] === 43) expNegative = b[i++] === 45;
    if (i >= end) return NaN;
    let e = 0;
    for (; i < end && (c = b[i]) >= 48 && c <= 57; i++) e = Math.min(e * 10 + (c - 48), 9999);
    exponent += expNegative ? -e : e;
  }
  if (i !== end) return NaN;
  let value = mantissa;
  if (exponent > 0) value = exponent > 308 ? (mantissa ? Infinity : 0) : value * POW10[exponent];
  else if (exponent < 0) value = exponent < -308 ? 0 : value / POW10[-exponent];
  return negative ? -value : value;
}

/** Growable Float32Array. */
export class FloatBuffer {
  data: Float32Array;
  length = 0;
  constructor(capacity = 1024) {
    this.data = new Float32Array(capacity);
  }
  push3(x: number, y: number, z: number): void {
    if (this.length + 3 > this.data.length) {
      const next = new Float32Array(Math.max(16, this.data.length * 2));
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = x;
    this.data[this.length++] = y;
    this.data[this.length++] = z;
  }
  toArray(): Float32Array {
    return this.data.slice(0, this.length);
  }
}

/** Growable Uint32Array. */
export class IntBuffer {
  data: Uint32Array;
  length = 0;
  constructor(capacity = 1024) {
    this.data = new Uint32Array(capacity);
  }
  push3(x: number, y: number, z: number): void {
    if (this.length + 3 > this.data.length) {
      const next = new Uint32Array(Math.max(16, this.data.length * 2));
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = x;
    this.data[this.length++] = y;
    this.data[this.length++] = z;
  }
}

const latin = new TextDecoder('latin1');
export function asciiSlice(b: Uint8Array, start: number, end: number): string {
  return latin.decode(b.subarray(start, end));
}

/** Catches the two "not actually a model" cases people hit most, for any format. */
export function rejectPlaceholders(b: Uint8Array): void {
  if (b.length === 0) throw new ModelError('This file is empty', 'It has 0 bytes. If it is still being exported, it will load by itself when it is ready.');
  if (b.length < 1024 && asciiSlice(b, 0, 40).startsWith('version https://git-lfs')) {
    throw new ModelError('This is a Git LFS placeholder, not the model', 'Run "git lfs pull" in the repository to download the real file. It will load by itself afterwards.');
  }
}
