import { Vector3 } from 'three';
import { IDENTITY, multiply, sameMatrix, type Matrix } from '../package/placement';
import type { ToHost } from '../protocol';
import { assignPlates, bedAt } from '../worker/plates';
import { partStats } from '../worker/stats';
import type { BedData, ModelData } from '../worker/types';
import type { Drag } from './camera';
import { h, icons } from './dom';
import type { Overlay } from './overlay';
import { boundsOf, contains, footprint, overlap, pack, shifted, type Point, type Polygon } from './packing';
import type { Hit, Stage } from './stage';
import { number } from './units';

const GAP = 5; // mm between arranged objects
const MARGIN = 2; // mm to the edge of the plate
const SNAP = 0.1; // mm

export interface MoverHost {
  stage: Stage;
  overlay: Overlay;
  bar: HTMLElement;
  selection(): number[];
  select(parts: number[]): void;
  displayUnit(): 'mm' | 'in';
  /** Objects have new positions. */
  changed(): void;
  toast(text: string): void;
  send(message: ToHost): void;
  /** Leaves this mode. */
  close(): void;
}

interface Box {
  min: Vector3;
  max: Vector3;
}

const moveBy = (x: number, y: number, z = 0): Matrix => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

function turnAround(axis: 0 | 1 | 2, radians: number, center: Vector3): Matrix {
  // Quarter turns come out exact, so that a square stays square however often it is turned.
  const clean = (v: number) => (Math.abs(v - Math.round(v)) < 1e-12 ? Math.round(v) : v);
  const c = clean(Math.cos(radians));
  const s = clean(Math.sin(radians));
  const m = [...IDENTITY];
  const a = (axis + 1) % 3;
  const b = (axis + 2) % 3;
  m[a * 4 + a] = m[b * 4 + b] = c;
  m[a * 4 + b] = s;
  m[b * 4 + a] = -s;
  return multiply(multiply(moveBy(center.x, center.y, center.z), m), moveBy(-center.x, -center.y, -center.z));
}

/** Moving, turning and arranging whole objects. Positions are in file units, with Z up. */
export class Mover {
  active = false;
  private dirty = false;
  private model: ModelData | null = null;
  /** The current position of each item in the file. */
  private layout: Matrix[] = [];
  /** The positions for which part bounds and outlines are up to date, by object. */
  private settled: Matrix[] = [];
  private outlines = new Map<number, Polygon>();
  private touched = new Set<number>();
  private troubled = new Set<number>();
  private gesture: { label: string; before: Map<number, Matrix> } | null = null;
  private turning: { center: Vector3; angle: number } | null = null;
  private nudgeTimer = 0;
  private axis: 0 | 1 | 2 = 2;
  private degrees = 90;
  private shown = '';
  private fields: { input: HTMLInputElement; value: () => number }[] = [];
  private readonly handle = h('button', { class: 'turn-handle', hidden: true, html: icons.turnLeft, 'aria-label': 'Drag to turn', title: 'Drag to turn. Hold Shift for any angle.' });

  constructor(private readonly host: MoverHost) {
    host.overlay.element.append(this.handle);
    host.overlay.extra = () => this.draw();
    this.listenToHandle();
  }

  get possible(): boolean {
    return !!this.model?.placement;
  }

  private get mm(): number {
    return this.model?.unitToMm ?? 1;
  }

  // ------------------------------------------------------------ data

  load(model: ModelData): void {
    this.model = model;
    this.gesture = this.turning = null;
    this.layout = model.placement?.items.map((i) => i.matrix) ?? [];
    this.settled = model.objects.map((o) => (o.item === undefined ? IDENTITY : this.layout[o.item]));
    this.outlines.clear();
    this.touched.clear();
    this.dirty = false;
    if (model.placement) this.host.send({ type: 'placement', placement: model.placement });
    if (this.active) this.setActive(this.possible);
  }

  /** Takes over positions from the extension host: undo, redo, or another view of this file. */
  apply(matrices: Matrix[], dirty: boolean): void {
    if (!this.model || matrices.length !== this.layout.length) return;
    this.cancel();
    this.dirty = dirty;
    let any = false;
    this.model.objects.forEach((o, i) => {
      if (o.item === undefined || sameMatrix(this.layout[o.item], matrices[o.item])) return;
      any = true;
      this.place(i, matrices[o.item]);
      this.touched.add(i);
    });
    if (any) this.moved();
    this.render();
  }

  saved(): void {
    this.dirty = false;
    this.render();
  }

  private partsOf(object: number): number[] {
    return this.model!.parts.flatMap((p, i) => (p.object === object ? [i] : []));
  }

  /** The parts that count as the object: not its modifiers and supports, unless it has nothing else. */
  private solidParts(object: number): number[] {
    const parts = this.partsOf(object);
    const solid = parts.filter((i) => this.model!.parts[i].kind === 'model');
    return solid.length ? solid : parts;
  }

  private hidden(object: number): boolean {
    return this.partsOf(object).every((i) => this.host.stage.parts[i].hidden);
  }

  /** The selected objects that can be moved. */
  private chosen(): number[] {
    const { model } = this;
    if (!model) return [];
    return [...new Set(this.host.selection().map((i) => model.parts[i].object))].filter((o) => model.objects[o].item !== undefined);
  }

  private boundsOf(objects: number[]): Box {
    const min = new Vector3(Infinity, Infinity, Infinity);
    const max = new Vector3(-Infinity, -Infinity, -Infinity);
    for (const o of objects) {
      for (const i of this.solidParts(o)) {
        const { stats } = this.model!.parts[i];
        min.min(new Vector3(...stats.min));
        max.max(new Vector3(...stats.max));
      }
    }
    return { min, max };
  }

  private centerOf(objects: number[]): Vector3 {
    const { min, max } = this.boundsOf(objects);
    return min.add(max).multiplyScalar(0.5);
  }

  /** The object seen from above. */
  private outlineOf(object: number): Polygon {
    let outline = this.outlines.get(object);
    if (!outline) {
      outline = footprint((visit) => {
        for (const i of this.solidParts(object)) {
          const { geometry, matrix: m } = this.model!.parts[i];
          const p = this.model!.geometries[geometry].original ?? this.model!.geometries[geometry].positions;
          for (let k = 0; k < p.length; k += 3) visit(m[0] * p[k] + m[4] * p[k + 1] + m[8] * p[k + 2] + m[12], m[1] * p[k] + m[5] * p[k + 1] + m[9] * p[k + 2] + m[13]);
        }
      });
      this.outlines.set(object, outline);
    }
    return outline;
  }

  /** Puts an object somewhere. While `live`, its bounds are left for later. */
  private place(object: number, matrix: Matrix, live = false): void {
    const model = this.model!;
    this.layout[model.objects[object].item!] = matrix;
    const parts = this.partsOf(object);
    for (const i of parts) {
      const part = model.parts[i];
      part.matrix = multiply(matrix, part.local ?? IDENTITY);
      this.host.stage.setPartMatrix(i, part.matrix);
    }
    if (live) return;
    const was = this.settled[object];
    this.settled[object] = matrix;
    if (matrix.every((v, i) => i > 11 || v === was[i])) {
      // Only shifted, so there is no need to look at every triangle again.
      const by = [12, 13, 14].map((i) => matrix[i] - was[i]);
      for (const i of parts) {
        const { min, max } = model.parts[i].stats;
        for (let k = 0; k < 3; k++) {
          min[k] += by[k];
          max[k] += by[k];
        }
      }
      const outline = this.outlines.get(object);
      if (outline) this.outlines.set(object, shifted(outline, by[0], by[1]));
      return;
    }
    this.outlines.delete(object);
    for (const i of parts) {
      const part = model.parts[i];
      const { min, max } = partStats(model.geometries[part.geometry].original ?? model.geometries[part.geometry].positions, part.matrix);
      Object.assign(part.stats, { min, max });
    }
  }

  private moved(): void {
    const { objects, parts, beds } = this.model!;
    if (beds?.length) assignPlates(objects, parts, beds);
    this.host.stage.partsMoved();
    this.host.changed();
  }

  // ------------------------------------------------------------ one step that can be undone

  private begin(label: string, objects: number[]): void {
    this.flush();
    if (this.gesture) this.finish();
    this.gesture = { label, before: new Map(objects.map((o) => [o, this.layout[this.model!.objects[o].item!]])) };
  }

  /** Moves everything in the gesture from where it was when the gesture began. */
  private shift(by: Matrix, live = false): void {
    for (const [o, before] of this.gesture!.before) this.place(o, multiply(by, before), live);
    if (live) this.host.stage.partsMoving();
    else this.host.stage.partsMoved();
  }

  /** Reports the step. Returns false when nothing really moved. */
  private finish(): boolean {
    const { gesture } = this;
    if (!gesture) return false;
    this.gesture = this.turning = null;
    const moves = [...gesture.before].flatMap(([o, before]) => {
      const item = this.model!.objects[o].item!;
      if (sameMatrix(before, this.layout[item])) return [];
      this.touched.add(o);
      return [{ item, before, after: this.layout[item] }];
    });
    if (moves.length) {
      this.dirty = true;
      this.host.send({ type: 'edit', label: gesture.label, moves });
    }
    this.moved();
    this.render();
    return moves.length > 0;
  }

  /** Puts everything back that is still being dragged. */
  cancel(): boolean {
    clearTimeout(this.nudgeTimer);
    this.nudgeTimer = 0;
    const { gesture } = this;
    if (!gesture) return false;
    this.gesture = this.turning = null;
    for (const [o, before] of gesture.before) this.place(o, before);
    this.moved();
    this.render();
    return true;
  }

  /** Ends a series of arrow key presses, which count as one step. */
  flush(): void {
    if (!this.nudgeTimer) return;
    clearTimeout(this.nudgeTimer);
    this.nudgeTimer = 0;
    this.finish();
  }

  // ------------------------------------------------------------ pointer

  grab(x: number, y: number): Drag | null {
    if (!this.active || !this.model) return null;
    const { stage } = this.host;
    const hit = stage.pick(x, y);
    if (!hit) return null;
    const grabbed = this.model.parts[hit.part].object;
    if (this.model.objects[grabbed].item === undefined) return null;
    let center: Vector3 | null = null;
    let mine: Mover['gesture'] = null;
    let lastDrawn = 0;
    return {
      move: (px, py, event) => {
        if (!center) {
          if (!this.chosen().includes(grabbed)) this.host.select(this.partsOf(grabbed));
          center = this.centerOf([grabbed]);
          this.begin('Move', this.chosen());
          mine = this.gesture;
          stage.canvas.classList.add('dragging');
        } else if (this.gesture !== mine) return; // ended with Esc or by another action
        const at = stage.slide(px, py, hit.point);
        if (!at) return;
        let dx = at.x - hit.point.x;
        let dy = at.y - hit.point.y;
        if (event.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
        // Whole tenths of a millimetre, and never off to the horizon.
        const step = SNAP / this.mm;
        const area = this.reach();
        const settle = (from: number, by: number, low: number, high: number) => (by ? Math.round(Math.min(high, Math.max(low, from + by)) / step) * step - from : 0);
        this.shift(moveBy(settle(center.x, dx, area.x0, area.x1), settle(center.y, dy, area.y0, area.y1)));
        if (event.timeStamp - lastDrawn > 60) {
          lastDrawn = event.timeStamp;
          this.render();
        }
      },
      end: () => {
        stage.canvas.classList.remove('dragging');
        if (mine && this.gesture === mine) this.finish();
      },
      cancel: () => {
        stage.canvas.classList.remove('dragging');
        if (mine && this.gesture === mine) this.cancel();
      },
    };
  }

  /** How far away objects may be dragged: a few plates in each direction. */
  private reach() {
    const beds = this.model!.beds ?? [];
    const b = boundsOf(beds.length ? beds.flatMap((x) => x.outline) : [[-500 / this.mm, -500 / this.mm], [500 / this.mm, 500 / this.mm]]);
    const extra = Math.max(b.x1 - b.x0, b.y1 - b.y0);
    return { x0: b.x0 - extra, y0: b.y0 - extra, x1: b.x1 + extra, y1: b.y1 + extra };
  }

  click(hit: Hit | null, add: boolean): void {
    if (!hit) {
      if (!add) this.host.select([]);
      return;
    }
    const parts = this.partsOf(this.model!.parts[hit.part].object);
    const selection = this.host.selection();
    if (!add) this.host.select(parts);
    else this.host.select(selection.includes(parts[0]) ? selection.filter((i) => !parts.includes(i)) : [...selection, ...parts]);
  }

  private listenToHandle(): void {
    const { handle } = this;
    const { stage } = this.host;
    let start = 0;
    const angleAt = (e: PointerEvent) => {
      const { center } = this.turning!;
      const at = stage.slide(e.clientX, e.clientY, center);
      return at ? Math.atan2(at.y - center.y, at.x - center.x) : start;
    };
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.chosen().length) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      this.begin('Turn', this.chosen());
      const { min } = this.boundsOf(this.chosen());
      this.turning = { center: this.centerOf(this.chosen()).setZ(min.z), angle: 0 };
      start = angleAt(e);
    });
    handle.addEventListener('pointermove', (e) => {
      if (!this.turning || !this.gesture) return;
      let degrees = ((angleAt(e) - start) * 180) / Math.PI;
      if (degrees > 180) degrees -= 360;
      if (degrees <= -180) degrees += 360;
      degrees = e.shiftKey ? Math.round(degrees * 10) / 10 : Math.round(degrees / 5) * 5;
      this.turning.angle = (degrees * Math.PI) / 180;
      this.shift(turnAround(2, this.turning.angle, this.turning.center), true);
    });
    const release = (cancelled: boolean) => {
      if (!this.gesture || !this.turning) return;
      if (cancelled) {
        this.cancel();
        return;
      }
      this.shift(turnAround(2, this.turning.angle, this.turning.center));
      this.finish();
    };
    handle.addEventListener('pointerup', () => release(false));
    handle.addEventListener('pointercancel', () => release(true));
  }

  /** Outlines on the plate, and the ring for turning. */
  private draw(): void {
    const { stage, overlay } = this.host;
    this.handle.hidden = true;
    if (!this.active || !this.model) return;
    const beds = this.model.beds ?? [];
    if (beds.length > 1) for (const b of beds) overlay.label(new Vector3(...b.outline[0], 0), 'plate', `Plate ${b.plate}`);

    const chosen = this.chosen();
    const turn = this.turning && turnAround(2, this.turning.angle, this.turning.center);
    for (const o of new Set([...chosen, ...this.troubled])) {
      if (this.hidden(o)) continue;
      const points = this.outlineOf(o).map(([x, y]) => (turn && chosen.includes(o) ? new Vector3(turn[0] * x + turn[4] * y + turn[12], turn[1] * x + turn[5] * y + turn[13], 0) : new Vector3(x, y, 0)));
      overlay.outline(points, `footprint${this.troubled.has(o) && !this.gesture ? ' bad' : ''}`);
    }
    const eye = new Vector3(0, 0, 1).applyQuaternion(stage.rig.camera.quaternion);
    if (!chosen.length || Math.abs(eye.z) < 0.12 || (this.gesture && !this.turning)) return;
    const { min, max } = this.boundsOf(chosen);
    const center = this.turning?.center ?? new Vector3((min.x + max.x) / 2, (min.y + max.y) / 2, min.z);
    const radius = Math.hypot(max.x - min.x, max.y - min.y) / 2 + stage.rig.height * 0.02;
    const on = (angle: number) => new Vector3(center.x + Math.cos(angle) * radius, center.y + Math.sin(angle) * radius, center.z);
    overlay.outline(Array.from({ length: 64 }, (_, i) => on((i * Math.PI) / 32)), 'ring');
    // The handle starts on the side facing the viewer, a little to the right.
    const base = Math.atan2(eye.y, eye.x) + 0.6;
    const angle = (this.turning ? this.turning.angle + (this.handleAngle ?? base) : (this.handleAngle = base)) as number;
    const at = stage.project(on(angle));
    if (at) {
      this.handle.hidden = false;
      this.handle.style.left = `${at.x}px`;
      this.handle.style.top = `${at.y}px`;
    }
    if (this.turning) overlay.label(center.clone().setZ(max.z), 'measure', h('b', {}, `${number((this.turning.angle * 180) / Math.PI, 1)}°`));
  }
  private handleAngle?: number;

  // ------------------------------------------------------------ actions

  /** Turns the selection in place. What stood on the plate still stands on it afterwards. */
  turn(axis: 0 | 1 | 2, degrees: number): void {
    const chosen = this.chosen();
    if (!chosen.length || !Number.isFinite(degrees)) return;
    this.begin('Turn', chosen);
    const floor = this.boundsOf(chosen).min.z;
    const turn = turnAround(axis, (degrees * Math.PI) / 180, this.centerOf(chosen));
    this.shift(turn);
    const rise = floor - this.boundsOf(chosen).min.z;
    if (Math.abs(rise) > 1e-9) this.shift(multiply(moveBy(0, 0, rise), turn));
    this.finish();
  }

  private moveSelection(x: number, y: number, z: number): void {
    const chosen = this.chosen();
    if (!chosen.length || ![x, y, z].every(Number.isFinite)) return;
    this.begin('Move', chosen);
    this.shift(moveBy(x, y, z));
    this.finish();
  }

  /** Arrow keys move along the axis that points that way on screen. */
  private nudge(direction: 0 | 1 | 2 | 3, far: boolean): void {
    const chosen = this.chosen();
    if (!this.nudgeTimer) this.begin('Move', chosen);
    const quarter = Math.round(this.host.stage.rig.azimuth / (Math.PI / 2)) + direction;
    const step = (far ? 10 : 1) / this.mm;
    const by = moveBy(Math.round(Math.cos((quarter * Math.PI) / 2)) * step, Math.round(Math.sin((quarter * Math.PI) / 2)) * step);
    for (const o of this.gesture!.before.keys()) this.place(o, multiply(by, this.layout[this.model!.objects[o].item!]));
    this.host.stage.partsMoved();
    this.render();
    clearTimeout(this.nudgeTimer);
    this.nudgeTimer = window.setTimeout(() => this.flush(), 600);
  }

  /** Lowers or raises the selection, or everything visible, until it stands on the plate. */
  drop(): void {
    const objects = this.chosen().length ? this.chosen() : this.movable();
    this.begin('Drop to Plate', objects);
    for (const o of objects) this.place(o, multiply(moveBy(0, 0, -this.boundsOf([o]).min.z), this.gesture!.before.get(o)!));
    if (!this.finish()) this.host.toast('Already on the plate');
  }

  private movable(): number[] {
    return this.model!.objects.flatMap((o, i) => (o.item !== undefined && !this.hidden(i) ? [i] : []));
  }

  /** Spreads the visible objects out, plate by plate, without turning them. */
  arrange(): void {
    const model = this.model!;
    this.flush();
    const objects = this.movable();
    if (!objects.length) return;
    const hidden = model.objects.map((_, i) => i).filter((i) => !objects.includes(i));
    const on = (o: number): BedData | undefined => {
      const { x, y } = this.centerOf([o]);
      return bedAt(model.beds ?? [], x, y);
    };
    const gap = GAP / this.mm;
    const margin = MARGIN / this.mm;
    this.begin('Arrange', objects);
    const step = SNAP / this.mm;
    const move = (o: number, by: Point) => {
      // Round positions are nicer to read, and the gap has room for it.
      const { x, y } = this.centerOf([o]);
      const [dx, dy] = [x, y].map((from, i) => Math.round((from + by[i]) / step) * step - from);
      this.place(o, multiply(moveBy(dx, dy), this.gesture!.before.get(o)!));
    };

    const left: number[] = [];
    if (model.beds?.length) {
      const home = new Map(objects.map((o) => [o, on(o)]));
      let strays = objects.filter((o) => !home.get(o));
      for (const bed of model.beds) {
        const mine = objects.filter((o) => home.get(o) === bed);
        const obstacles = hidden.filter((o) => on(o) === bed).map((o) => this.outlineOf(o));
        if (bed.blocked) obstacles.push(bed.blocked);
        const b = boundsOf(bed.outline);
        // A plate where something is hidden is not a place to put things without being asked.
        const guests = mine.length || !hidden.length ? strays : [];
        if (!mine.length && !guests.length) continue;
        const options = { bed: bed.outline, center: [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2] as Point, gap, margin };
        const places = pack(mine.map((o) => this.outlineOf(o)), { ...options, obstacles });
        mine.forEach((o, i) => {
          const at = places[i];
          if (!at) return left.push(o);
          obstacles.push(shifted(this.outlineOf(o), at[0], at[1]));
          move(o, at);
        });
        const extra = pack(guests.map((o) => this.outlineOf(o)), { ...options, obstacles });
        strays = strays.filter((o) => {
          const at = extra[guests.indexOf(o)];
          if (at) move(o, at);
          return !at;
        });
      }
      left.push(...strays);
      // What does not fit waits to the left of the first plate.
      const field = boundsOf(model.beds.flatMap((b) => b.outline));
      let y = field.y1;
      for (const o of left) {
        const b = boundsOf(this.outlineOf(o));
        move(o, [field.x0 - gap * 4 - b.x1, y - b.y1]);
        y -= b.y1 - b.y0 + gap;
      }
    } else {
      const center = this.centerOf(objects);
      const places = pack(objects.map((o) => this.outlineOf(o)), { center: [center.x, center.y], obstacles: hidden.map((o) => this.outlineOf(o)), gap, margin });
      objects.forEach((o, i) => places[i] && move(o, places[i]));
    }
    const any = this.finish();
    this.host.stage.rig.fit();
    if (left.length) this.host.toast(left.length === 1 ? `${model.objects[left[0]].name} does not fit and was put next to the plate` : `${left.length} objects do not fit and were put next to the plate`);
    else if (!any) this.host.toast('Already arranged');
  }

  // ------------------------------------------------------------ mode

  setActive(on: boolean): void {
    if (!on) {
      this.flush();
      this.cancel();
    }
    const was = this.active;
    this.active = on && this.possible;
    const { stage, select, selection } = this.host;
    stage.setBeds(this.active ? (this.model!.beds ?? []) : null);
    if (this.active && !was) {
      const objects = new Set(selection().map((i) => this.model!.parts[i].object));
      select([...objects].flatMap((o) => this.partsOf(o)));
    }
    this.shown = '';
    this.render();
  }

  /** Returns true when there was something to step back from. */
  escape(): boolean {
    if (this.cancel()) return true;
    if (!this.host.selection().length) return false;
    this.host.select([]);
    return true;
  }

  key(e: KeyboardEvent): boolean {
    if (!this.active) return false;
    const chosen = this.chosen();
    const direction = ['ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown'].indexOf(e.key);
    if (direction >= 0 && chosen.length) this.nudge(direction as 0 | 1 | 2 | 3, e.shiftKey);
    else if (e.key.toLowerCase() === 'r' && chosen.length) this.turn(2, e.shiftKey ? -90 : 90);
    else if (e.key.toLowerCase() === 'a') this.arrange();
    else return false;
    return true;
  }

  // ------------------------------------------------------------ the bar

  /** What a slicer would complain about, for the objects that were moved. */
  private findTrouble(): string[] {
    const model = this.model!;
    this.troubled.clear();
    const visible = model.objects.map((_, i) => i).filter((i) => !this.hidden(i));
    const touched = visible.filter((o) => this.touched.has(o));
    const out: string[] = [];
    const report = (objects: Iterable<number>, one: string, many: string) => {
      const list = [...new Set(objects)];
      for (const o of list) this.troubled.add(o);
      if (list.length) out.push(list.length === 1 ? `${model.objects[list[0]].name} ${one}` : `${list.length} objects ${many}`);
    };
    const { beds } = model;
    if (beds?.length) report(touched.filter((o) => !beds.some((b) => contains(b.outline, this.outlineOf(o)) && !(b.blocked && overlap(b.blocked, this.outlineOf(o))))), 'is outside the printable area', 'are outside the printable area');
    report(touched.filter((o) => this.boundsOf([o]).min.z * this.mm < -0.02), 'is partly below the plate', 'are partly below the plate');

    const boxes = new Map(visible.map((o) => [o, this.boundsOf([o])]));
    const collide = new Set<number>();
    for (const a of touched) {
      const p = boxes.get(a)!;
      for (const b of visible) {
        const q = boxes.get(b)!;
        if (a === b || p.min.x >= q.max.x || q.min.x >= p.max.x || p.min.y >= q.max.y || q.min.y >= p.max.y || p.min.z >= q.max.z - 1e-6 || q.min.z >= p.max.z - 1e-6) continue;
        if (overlap(this.outlineOf(a), this.outlineOf(b), 1e-4)) collide.add(a).add(b);
      }
    }
    if (collide.size === 2) {
      const [a, b] = [...collide];
      for (const o of collide) this.troubled.add(o);
      out.push(`${model.objects[a].name} and ${model.objects[b].name} may overlap`);
    } else report(collide, 'may overlap', 'may overlap');
    if (model.sliced && this.touched.size) out.push('The stored G-code still has the old positions. Slice the project again.');
    return out;
  }

  render(): void {
    const { bar } = this.host;
    if (!this.active || !this.model) return;
    const chosen = this.chosen();
    const inch = this.host.displayUnit() === 'in';
    const state = `${chosen.length ? 1 : 0}|${this.axis}|${inch}`;
    if (state !== this.shown) {
      this.shown = state;
      this.build(chosen.length > 0, inch);
    }
    for (const { input, value } of this.fields) {
      if (input !== document.activeElement || input.dataset.sent) input.value = number(value(), inch ? 3 : 2).replace(/,/g, '');
      delete input.dataset.sent;
    }
    const save = bar.querySelector<HTMLButtonElement>('.save');
    if (save) save.disabled = !this.dirty;
    if (!this.gesture) {
      const list = bar.querySelector('.troubles')!;
      list.replaceChildren(...this.findTrouble().map((t) => h('div', { class: 'trouble' }, h('span', { html: icons.warn }), h('span', { class: 'ellipsis', title: t }, t))));
    }
  }

  private build(some: boolean, inch: boolean): void {
    const { bar } = this.host;
    const unit = inch ? 25.4 : 1;
    const scale = this.mm / unit; // file units to what is shown
    this.fields = [];
    // Positions count from the front left corner of the plate the selection stands on.
    const origin = (): [number, number] => {
      const { x, y } = this.centerOf(this.chosen());
      return bedAt(this.model!.beds ?? [], x, y)?.origin ?? [0, 0];
    };
    const field = (label: string, cls: string, title: string, value: () => number, set: (by: number) => void) => {
      const input = h('input', {
        type: 'number',
        step: inch ? 0.05 : 1,
        'aria-label': title,
        onchange: () => {
          const next = Number(input.value);
          input.dataset.sent = '1';
          if (input.value.trim() && Number.isFinite(next)) set((next - value()) / scale);
          this.render();
        },
        onkeydown: (e: KeyboardEvent) => {
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          input.dataset.sent = '1';
          this.render();
          this.host.stage.canvas.focus();
        },
      });
      this.fields.push({ input, value });
      return h('label', { title }, h('span', { class: cls }, label), input);
    };
    const button = (icon: string, label: string, run: () => void) => h('button', { class: 'icon small', html: icon, 'aria-label': label, title: label, onclick: run });
    const chip = (label: string, title: string, run: () => void) => h('button', { class: 'chip', title, onclick: run }, label);

    const angle = h('input', { type: 'number', step: 15, value: this.degrees, class: 'angle', 'aria-label': 'Degrees', onchange: () => (this.degrees = Number(angle.value) || 0) });
    const rotate = (sign: number) => this.turn(this.axis, sign * (Number(angle.value) || 0));
    angle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') rotate(1);
      if (e.key === 'Escape') this.host.stage.canvas.focus();
      if (e.key === 'Escape') e.stopPropagation();
    });

    const first = some
      ? [
          field('X', 'axis-x', 'X of the middle of the selection, as the printer counts it', () => (this.centerOf(this.chosen()).x - origin()[0]) * scale, (by) => this.moveSelection(by, 0, 0)),
          field('Y', 'axis-y', 'Y of the middle of the selection, as the printer counts it', () => (this.centerOf(this.chosen()).y - origin()[1]) * scale, (by) => this.moveSelection(0, by, 0)),
          field('Z', 'axis-z', 'Height of the lowest point above the plate', () => this.boundsOf(this.chosen()).min.z * scale, (by) => this.moveSelection(0, 0, by)),
          h('span', { class: 'gap' }),
          h('span', {}, 'Turn'),
          ...(['X', 'Y', 'Z'] as const).map((name, i) =>
            h('button', { class: `chip axis-${name.toLowerCase()}`, 'aria-pressed': String(this.axis === i), title: i === 2 ? 'Turn on the plate' : `Tip over, around ${name}`, onclick: () => ((this.axis = i as 0 | 1 | 2), this.render()) }, name),
          ),
          h('span', { class: 'degrees' }, angle, '°'),
          button(icons.turnLeft, 'Turn counter-clockwise', () => rotate(1)),
          button(icons.turnRight, 'Turn clockwise', () => rotate(-1)),
        ]
      : [h('span', { class: 'hint' }, 'Drag an object to move it. Click to select it, Shift+click to add more.')];

    const run = (command: 'undo' | 'redo' | 'save') => () => {
      this.flush();
      this.host.send({ type: 'run', command });
    };
    bar.replaceChildren(
      h('div', { class: 'line' }, ...first),
      h(
        'div',
        { class: 'line' },
        button(icons.undo, 'Undo', run('undo')),
        button(icons.redo, 'Redo', run('redo')),
        h('span', { class: 'gap' }),
        chip('Arrange all', 'Spread all visible objects out on their plates, 5 mm apart (A)', () => this.arrange()),
        chip('Drop to plate', 'Lower or raise the selection until it stands on the plate. Without a selection, everything.', () => this.drop()),
        h('span', { class: 'space' }),
        h('button', { class: 'chip primary save', title: 'Save the new positions to the file', onclick: run('save') }, 'Save'),
        button(icons.close, 'Close (E)', () => this.host.close()),
      ),
      h('div', { class: 'troubles', role: 'status' }),
    );
    bar.hidden = false;
  }
}
