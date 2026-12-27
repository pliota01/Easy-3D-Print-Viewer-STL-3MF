import type { LengthUnit } from '../protocol';

export const MM_PER: Record<LengthUnit, number> = { mm: 1, cm: 10, m: 1000, in: 25.4 };

/** g/cm³, typical datasheet values. */
export const MATERIALS: Record<string, number> = { PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PC: 1.2, Nylon: 1.14, Resin: 1.15 };

export function number(value: number, decimals: number): string {
  const text = value.toLocaleString('en-US', { maximumFractionDigits: decimals });
  return text === '-0' ? '0' : text;
}

/** Enough digits to be useful for both a 0.2 mm feature and a 400 mm part. */
function decimalsFor(value: number, base: number): number {
  const v = Math.abs(value);
  return v > 0 && v < 1 ? Math.min(6, base + 1 - Math.floor(Math.log10(v))) : base;
}

export function length(mm: number, unit: 'mm' | 'in', withUnit = true): string {
  const v = unit === 'in' ? mm / 25.4 : mm;
  const text = number(v, unit === 'in' ? decimalsFor(v, 3) : decimalsFor(v, 2));
  return withUnit ? `${text} ${unit}` : text;
}

export function volume(mm3: number, unit: 'mm' | 'in'): string {
  if (unit === 'in') return `${number(mm3 / 16387.064, decimalsFor(mm3 / 16387.064, 2))} in³`;
  const cm3 = mm3 / 1000;
  return cm3 < 0.1 ? `${number(mm3, decimalsFor(mm3, 1))} mm³` : `${number(cm3, 2)} cm³`;
}

export function area(mm2: number, unit: 'mm' | 'in'): string {
  if (unit === 'in') return `${number(mm2 / 645.16, decimalsFor(mm2 / 645.16, 2))} in²`;
  const cm2 = mm2 / 100;
  return cm2 < 0.1 ? `${number(mm2, decimalsFor(mm2, 1))} mm²` : `${number(cm2, 1)} cm²`;
}

export function weight(grams: number): string {
  if (grams > 0 && grams < 0.01) return '< 0.01 g';
  return grams >= 1000 ? `${number(grams / 1000, 2)} kg` : `${number(grams, grams < 10 ? decimalsFor(grams, 1) : 0)} g`;
}

export function fileSize(bytes: number): string {
  return bytes >= 1e6 ? `${number(bytes / 1e6, 1)} MB` : `${number(Math.max(1, bytes / 1e3), 0)} KB`;
}
