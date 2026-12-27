import type { ModelFormat } from '../protocol';
import type { Placement } from '../package/placement';

/** Data passed from the parsing worker to the viewer. Everything here is structured-clone friendly. */

export interface TextureData {
  mime: string;
  bytes: Uint8Array;
  wrapU: Wrap;
  wrapV: Wrap;
  nearest: boolean;
}
export type Wrap = 'wrap' | 'mirror' | 'clamp' | 'none';

export interface GeometryGroup {
  start: number; // first vertex
  count: number; // vertex count
  texture: number; // index into ModelData.textures, or -1
}

export interface GeometryData {
  /** Non-indexed: 9 floats per triangle. */
  positions: Float32Array;
  /** sRGB, 4 bytes per vertex. Alpha 0 means "no own color, use the part color". */
  colors?: Uint8Array;
  uvs?: Float32Array;
  groups?: GeometryGroup[];
  /** The mesh before painted triangles were subdivided. Used for statistics, analysis and export. */
  original?: Float32Array;
}

export type PartKind = 'model' | 'modifier' | 'negative' | 'support';

export interface PartStats {
  min: [number, number, number];
  max: [number, number, number];
  triangles: number;
  /** Signed volume and area in file units. */
  volume: number;
  area: number;
}

export interface PartData {
  name: string;
  geometry: number;
  /** Column-major 4x4, file units. */
  matrix: number[];
  /** The same without the object's own position: its place within the object. Only where objects can be moved. */
  local?: number[];
  kind: PartKind;
  /** sRGB hex, or undefined to use the user's model color. */
  color?: string;
  /** Index into ModelData.objects. */
  object: number;
  stats: PartStats;
}

export interface ObjectData {
  name: string;
  /** Index into Placement.items, for objects that can be moved. */
  item?: number;
  /** Plate number, when the slicer stored one. */
  plate?: number;
  printable: boolean;
}

export interface PlateData {
  id: number;
  name: string;
}

/** A printer's plate, in file units. */
export interface BedData {
  plate: number;
  /** Where the printer's zero point is. */
  origin: [number, number];
  /** Corners, counter-clockwise. */
  outline: [number, number][];
  /** An area the printer needs for itself. */
  blocked?: [number, number][];
}

export interface ModelData {
  geometries: GeometryData[];
  parts: PartData[];
  objects: ObjectData[];
  plates: PlateData[];
  /** Known when a slicer stored the printer. */
  beds?: BedData[];
  /** Where the objects stand, in the form needed to write it back. */
  placement?: Placement;
  /** The file also holds G-code, which does not follow when objects are moved. */
  sliced?: boolean;
  textures: TextureData[];
  /** Millimetres per file unit. Undefined when the format does not say (STL). */
  unitToMm?: number;
  /** Label / value pairs shown in the info panel. */
  info: [string, string][];
  /** Things the user should know about, e.g. a truncated file. */
  notices: string[];
}

export interface GeometryAnalysis {
  /** Line segments (6 floats each) along sharp edges and borders. */
  sharpEdges: Float32Array;
  /** Line segments along open or non-manifold edges. */
  badEdges: Float32Array;
  openEdges: number;
  nonManifoldEdges: number;
  shells: number;
}

export type ProgressFn = (label: string, fraction: number) => void;

/** An error whose message is written for the person looking at the viewer. */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly hint = '',
    readonly thumbnail?: { mime: string; bytes: Uint8Array },
  ) {
    super(message);
  }
}

export type WorkerRequest = { format: ModelFormat; bytes: Uint8Array };
export type WorkerResponse =
  | { type: 'progress'; label: string; fraction: number }
  | { type: 'model'; model: ModelData }
  | { type: 'analysis'; geometry: number; result: GeometryAnalysis | null }
  | { type: 'done' }
  | { type: 'error'; message: string; hint: string; thumbnail?: { mime: string; bytes: Uint8Array } };
