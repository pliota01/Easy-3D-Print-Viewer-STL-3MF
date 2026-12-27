/** Messages between the extension host and the viewer page. */

import type { Matrix, Placement } from './package/placement';

export type DisplayMode = 'shaded' | 'edges' | 'triangles' | 'wireframe' | 'xray';
export type ModelFormat = 'stl' | '3mf';
export type LengthUnit = 'mm' | 'cm' | 'm' | 'in';

/** What the user last chose. Remembered for every file, so nothing has to be configured. */
export interface Preferences {
  mode: DisplayMode;
  grid: boolean;
  dimensions: boolean;
  perspective: boolean;
  color: string;
  fileColors: boolean;
  displayUnit: 'mm' | 'in';
  material: string;
  panel: boolean;
}

export const DEFAULT_PREFERENCES: Preferences = {
  mode: 'shaded',
  grid: true,
  dimensions: false,
  perspective: true,
  color: '#8fa9c4',
  fileColors: true,
  displayUnit: 'mm',
  material: 'PLA',
  panel: true,
};

export interface CameraState {
  target: [number, number, number];
  azimuth: number;
  polar: number;
  height: number;
}

export interface PageConfig {
  format: ModelFormat;
  preferences: Preferences;
  upAxis: 'z' | 'y';
  fileUnit: LengthUnit;
  fileName: string;
  /** False where there is no desktop to hand the file to, e.g. in a browser. */
  canOpenExternally: boolean;
  /** True where objects can be moved and the file saved. */
  canEdit: boolean;
}

export type ViewerCommand = 'fit' | 'saveImage' | 'copyImage' | 'exportStl' | 'measure' | 'section' | 'togglePanel' | 'move' | 'arrange';

/** One object that was moved: its index in Placement.items, and where it stood before and after. */
export interface Move {
  item: number;
  before: Matrix;
  after: Matrix;
}

export type ToPage =
  | { type: 'load'; bytes: Uint8Array; reload: boolean }
  | { type: 'reading'; size: number }
  | { type: 'failed'; message: string; hint: string }
  | { type: 'deleted' }
  /** Where every object stands now, after undo, redo or a change made in another view of the file. */
  | { type: 'layout'; matrices: Matrix[]; dirty: boolean }
  | { type: 'saved' }
  /** Another program wrote the file while there are unsaved moves. */
  | { type: 'conflict' }
  | { type: 'camera'; camera: CameraState; first: boolean }
  | { type: 'command'; command: ViewerCommand };

export type ToHost =
  | { type: 'ready' }
  | { type: 'retry' }
  | { type: 'status'; text: string; tooltip: string }
  | { type: 'preferences'; preferences: Preferences }
  /** `first` is sent once after loading, so that compared versions agree on one scale. */
  | { type: 'camera'; camera: CameraState; first: boolean }
  | { type: 'save'; kind: 'png' | 'stl'; bytes: Uint8Array }
  | { type: 'openExternally' }
  | { type: 'placement'; placement: Placement }
  | { type: 'edit'; label: string; moves: Move[] }
  | { type: 'run'; command: 'undo' | 'redo' | 'save' | 'saveAs' };
