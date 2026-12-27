import { Vector3 } from 'three';
import { h } from './dom';
import type { Hit, Stage } from './stage';
import { length } from './units';

const NS = 'http://www.w3.org/2000/svg';
const AXIS = ['x', 'y', 'z'] as const;

export interface Snap {
  point: Vector3;
  kind: 'corner' | 'edge' | 'face';
}

/** Lines and labels drawn over the canvas: the size box and the ruler. */
export class Overlay {
  readonly element: HTMLElement;
  private readonly svg = document.createElementNS(NS, 'svg');
  private readonly labels = h('div', { class: 'labels' });

  showSize = false;
  yUp = false;
  unitToMm = 1;
  displayUnit: 'mm' | 'in' = 'mm';

  /** Draws whatever else belongs on top. Called at the end of each drawing. */
  extra: () => void = () => {};

  measuring = false;
  private first: Vector3 | null = null;
  private hover: Snap | null = null;
  private measurements: [Vector3, Vector3][] = [];

  constructor(private readonly stage: Stage) {
    this.element = h('div', { class: 'overlay' }, this.labels);
    this.element.prepend(this.svg);
  }

  /** Corners win over edges, edges over the plain surface, by distance on screen. */
  snap(hit: Hit, clientX: number, clientY: number): Snap {
    if (!hit.corners) return { point: hit.point, kind: 'face' };
    const rect = this.stage.canvas.getBoundingClientRect();
    const mouse = { x: clientX - rect.left, y: clientY - rect.top };
    let best: Snap = { point: hit.point, kind: 'face' };
    let reach = 7;
    for (let i = 0; i < 3; i++) {
      const a = hit.corners[i];
      const b = hit.corners[(i + 1) % 3];
      const along = b.clone().sub(a);
      const t = Math.min(1, Math.max(0, hit.point.clone().sub(a).dot(along) / (along.lengthSq() || 1)));
      const near = a.clone().addScaledVector(along, t);
      const s = this.stage.project(near);
      const d = s ? Math.hypot(s.x - mouse.x, s.y - mouse.y) : Infinity;
      if (d < reach) {
        reach = d;
        best = { point: near, kind: 'edge' };
      }
    }
    reach = 12;
    for (const c of hit.corners) {
      const s = this.stage.project(c);
      const d = s ? Math.hypot(s.x - mouse.x, s.y - mouse.y) : Infinity;
      if (d < reach) {
        reach = d;
        best = { point: c, kind: 'corner' };
      }
    }
    return best;
  }

  setHover(snap: Snap | null): void {
    this.hover = snap;
    this.draw();
  }

  /** Returns true when this point completed a measurement. */
  addPoint(point: Vector3): boolean {
    if (!this.first) {
      this.first = point;
      this.draw();
      return false;
    }
    this.measurements.push([this.first, point]);
    this.first = null;
    this.draw();
    return true;
  }

  /** Steps back: first the open point, then all measurements. Returns false when there was nothing left. */
  cancel(): boolean {
    if (this.first) this.first = null;
    else if (this.measurements.length) this.measurements = [];
    else return false;
    this.draw();
    return true;
  }

  clear(): void {
    this.first = this.hover = null;
    this.measurements = [];
    this.draw();
  }

  private format(v: number): string {
    return length(v * this.unitToMm, this.displayUnit);
  }

  draw(): void {
    this.svg.replaceChildren();
    this.labels.replaceChildren();
    if (!this.stage.parts.length) return;
    if (this.showSize && !this.stage.bounds.isEmpty()) this.drawSize();
    for (const [a, b] of this.measurements) this.drawMeasurement(a, b, true);
    if (this.first) {
      if (this.hover) this.drawMeasurement(this.first, this.hover.point, false);
      else this.dot(this.first, 'corner');
    }
    if (this.measuring && this.hover) this.dot(this.hover.point, this.hover.kind);
    this.extra();
  }

  /** A closed outline. */
  outline(points: Vector3[], cls: string): void {
    const at = points.map((p) => this.stage.project(p));
    if (at.some((p) => !p)) return;
    const polygon = document.createElementNS(NS, 'polygon');
    polygon.setAttribute('points', at.map((p) => `${p!.x},${p!.y}`).join(' '));
    polygon.setAttribute('class', cls);
    this.svg.append(polygon);
  }

  private line(a: Vector3, b: Vector3, cls: string): void {
    const p = this.stage.project(a);
    const q = this.stage.project(b);
    if (!p || !q) return;
    const line = document.createElementNS(NS, 'line');
    for (const [k, v] of Object.entries({ x1: p.x, y1: p.y, x2: q.x, y2: q.y, class: cls })) line.setAttribute(k, String(v));
    this.svg.append(line);
  }

  private dot(at: Vector3, kind: Snap['kind']): void {
    const p = this.stage.project(at);
    if (!p) return;
    const c = document.createElementNS(NS, 'circle');
    for (const [k, v] of Object.entries({ cx: p.x, cy: p.y, r: kind === 'corner' ? 5 : 3.5, class: `dot ${kind}` })) c.setAttribute(k, String(v));
    this.svg.append(c);
  }

  label(at: Vector3, cls: string, ...content: (Node | string)[]): void {
    const p = this.stage.project(at);
    if (!p) return;
    const el = h('div', { class: `label ${cls}` }, ...content);
    el.style.left = `${p.x}px`;
    el.style.top = `${p.y}px`;
    this.labels.append(el);
  }

  private drawMeasurement(a: Vector3, b: Vector3, done: boolean): void {
    this.line(a, b, 'ruler back');
    this.line(a, b, done ? 'ruler' : 'ruler open');
    this.dot(a, 'corner');
    this.dot(b, 'corner');
    const fa = this.stage.toFile(a);
    const d = this.stage.toFile(b).sub(fa);
    const parts = AXIS.map((axis) => h('span', { class: `axis-${axis}` }, `${axis.toUpperCase()} ${length(Math.abs(d[axis]) * this.unitToMm, this.displayUnit, false)}`));
    this.label(a.clone().add(b).multiplyScalar(0.5), 'measure', h('b', {}, this.format(d.length())), h('small', {}, ...parts));
  }

  /** Puts each label on the box edge nearest the viewer, where it does not cross the model. */
  private drawSize(): void {
    const { min, max } = this.stage.bounds;
    const size = max.clone().sub(min);
    const camera = this.stage.rig.camera;
    const eye = new Vector3(0, 0, 1).applyQuaternion(camera.quaternion);
    const nearX = eye.x >= 0 ? max.x : min.x;
    const nearY = eye.y >= 0 ? max.y : min.y;
    const farX = eye.x >= 0 ? min.x : max.x;
    const z = eye.z >= -0.2 ? min.z : max.z;
    const other = z === min.z ? max.z : min.z;
    // Of the two silhouette edges, take the one further right on screen, away from the panel.
    const right = new Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
    const farY = eye.y >= 0 ? min.y : max.y;
    const sideA = right.x * nearX + right.y * farY;
    const sideB = right.x * farX + right.y * nearY;
    const [zx, zy] = sideA > sideB ? [nearX, farY] : [farX, nearY];

    const edges: [Vector3, Vector3, number][] = [
      [new Vector3(min.x, nearY, z), new Vector3(max.x, nearY, z), 0],
      [new Vector3(nearX, min.y, z), new Vector3(nearX, max.y, z), 1],
      [new Vector3(zx, zy, z), new Vector3(zx, zy, other), 2],
    ];
    const toFileAxis = this.yUp ? [0, 2, 1] : [0, 1, 2];
    for (const [a, b, world] of edges) {
      const sa = this.stage.project(a);
      const sb = this.stage.project(b);
      if (!sa || !sb) continue;
      const axis = AXIS[toFileAxis[world]];
      this.line(a, b, `size axis-${axis}`);
      if (Math.hypot(sa.x - sb.x, sa.y - sb.y) < 14) continue; // seen end-on
      this.label(a.clone().add(b).multiplyScalar(0.5), `size axis-${axis}`, this.format(size.getComponent(world)));
    }
  }
}
