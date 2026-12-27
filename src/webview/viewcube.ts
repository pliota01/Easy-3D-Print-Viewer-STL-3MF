import { Matrix4, Quaternion } from 'three';
import type { ViewName } from './camera';
import { h } from './dom';

/** Each face: where its "right" and "down" point in the Z-up world, then its normal. */
const FACES: [ViewName, string, number[], number[], number[]][] = [
  ['front', 'Front', [1, 0, 0], [0, 0, -1], [0, -1, 0]],
  ['back', 'Back', [-1, 0, 0], [0, 0, -1], [0, 1, 0]],
  ['right', 'Right', [0, 1, 0], [0, 0, -1], [1, 0, 0]],
  ['left', 'Left', [0, -1, 0], [0, 0, -1], [-1, 0, 0]],
  ['top', 'Top', [1, 0, 0], [0, -1, 0], [0, 0, 1]],
  ['bottom', 'Bottom', [1, 0, 0], [0, 1, 0], [0, 0, -1]],
];
const HALF = 23;

/** The orientation cube. Click a face to look at it, or drag the cube to turn the model. */
export class ViewCube {
  readonly element: HTMLElement;
  private readonly body: HTMLElement;
  private readonly axes: HTMLElement[];

  constructor(onView: (view: ViewName) => void, onDrag: (dx: number, dy: number) => void) {
    this.body = h('div', { class: 'cube-body' });
    for (const [view, label, r, d, n] of FACES) {
      const face = h('button', { class: 'cube-face', 'data-view': view, 'aria-label': `View from ${label.toLowerCase()}`, tabindex: '-1' }, label);
      face.style.transform = `matrix3d(${[...r, 0, ...d, 0, ...n, 0, ...n.map((x) => x * HALF), 1].join()})`;
      this.body.append(face);
    }
    this.axes = ['x', 'y', 'z'].map((a) => h('span', { class: `cube-axis axis-${a}` }, a.toUpperCase()));
    this.element = h('div', { class: 'cube', title: 'Click a side to look at it, or drag to turn' }, this.body, ...this.axes);

    let last: { x: number; y: number } | null = null;
    let moved = false;
    this.element.addEventListener('pointerdown', (e) => {
      last = { x: e.clientX, y: e.clientY };
      moved = false;
    });
    window.addEventListener('pointermove', (e) => {
      if (!last) return;
      if (!moved && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 4) return;
      moved = true;
      onDrag(e.clientX - last.x, e.clientY - last.y);
      last = { x: e.clientX, y: e.clientY };
    });
    window.addEventListener('pointerup', () => (last = null));
    this.element.addEventListener('click', (e) => {
      const view = (e.target as HTMLElement).dataset.view as ViewName | undefined;
      if (view && !moved) onView(view);
    });
  }

  update(camera: Quaternion, yUp: boolean): void {
    const view = new Matrix4().makeRotationFromQuaternion(camera.clone().invert());
    // CSS has Y pointing down, so mirror the vertical axis after the camera rotation.
    const css = new Matrix4().makeScale(1, -1, 1).multiply(view).elements;
    this.body.style.transform = `matrix3d(${css.map((x) => x.toFixed(5)).join()})`;
    const file = yUp ? [[1, 0, 0], [0, 0, 1], [0, -1, 0]] : [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    file.forEach((a, i) => {
      const at = [0, 1, 2].map((r) => (css[r] * a[0] + css[4 + r] * a[1] + css[8 + r] * a[2]) * (HALF + 21));
      this.axes[i].style.transform = `translate(-50%, -50%) translate(${at[0].toFixed(1)}px, ${at[1].toFixed(1)}px)`;
      // Hidden when it points straight at the viewer, over the name of the side.
      this.axes[i].style.opacity = Math.hypot(at[0], at[1]) < 16 ? '0' : at[2] < -10 ? '0.35' : '1';
      this.axes[i].style.zIndex = at[2] < 0 ? '0' : '2';
    });
  }
}
