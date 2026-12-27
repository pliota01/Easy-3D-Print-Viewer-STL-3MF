import { Box3, OrthographicCamera, PerspectiveCamera, Quaternion, Vector3 } from 'three';
import type { CameraState } from '../protocol';

const FOV = 32;
const TAN = Math.tan((FOV * Math.PI) / 360);
const Z = new Vector3(0, 0, 1);
const X = new Vector3(1, 0, 0);

export const VIEWS = {
  home: [35, 62],
  front: [0, 90],
  back: [180, 90],
  left: [-90, 90],
  right: [90, 90],
  top: [0, 0],
  bottom: [0, 180],
} as const;
export type ViewName = keyof typeof VIEWS;

/** Takes over the pointer to move something instead of the camera. */
export interface Drag {
  move(x: number, y: number, event: PointerEvent): void;
  end(): void;
  cancel(): void;
}

/** `hit` returns the surface point under a client position, or null. */
export interface RigHooks {
  hit(x: number, y: number): Vector3 | null;
  changed(byUser: boolean): void;
  click(x: number, y: number, event: PointerEvent): void;
  doubleClick(x: number, y: number): void;
  hover(x: number, y: number): void;
  /** Asked when a plain drag may start. Returning null turns the camera. */
  grab?(x: number, y: number): Drag | null;
}

/**
 * A turntable camera described by a target point, two angles and the height of the visible
 * area at the target. Both projections derive from the same state, so switching is seamless.
 */
export class CameraRig {
  readonly perspective = new PerspectiveCamera(FOV);
  readonly orthographic = new OrthographicCamera();
  usePerspective = true;

  readonly target = new Vector3();
  azimuth = 0;
  polar = Math.PI / 2;
  height = 100;

  private readonly bounds = new Box3(new Vector3(-50, -50, 0), new Vector3(50, 50, 100));
  private radius = 100;
  private aspect = 1;
  /** Shares of the view hidden by the panel on the left and the toolbar at the bottom. */
  private covered = { left: 0, bottom: 0 };
  /** What the view was last fitted to, until the user zooms or moves it. */
  private fitted: Box3 | null = null;
  private animation = 0;
  private wheelPick = { x: 0, y: 0, time: 0 };

  constructor(
    private readonly element: HTMLElement,
    private readonly hooks: RigHooks,
  ) {
    this.listen();
  }

  get camera(): PerspectiveCamera | OrthographicCamera {
    return this.usePerspective ? this.perspective : this.orthographic;
  }

  get state(): CameraState {
    return { target: this.target.toArray(), azimuth: this.azimuth, polar: this.polar, height: this.height };
  }

  set state(s: CameraState) {
    this.fitted = null;
    cancelAnimationFrame(this.animation);
    this.target.fromArray(s.target);
    this.azimuth = s.azimuth;
    this.polar = s.polar;
    this.height = s.height;
    this.hooks.changed(false);
  }

  setBounds(box: Box3): void {
    this.bounds.copy(box);
    this.radius = Math.max(box.getSize(new Vector3()).length() / 2, 1e-6);
  }

  /** Follows a resized editor or panel. A view that was fitted stays fitted. */
  setLayout(aspect: number, covered: { left: number; bottom: number }): void {
    if (aspect === this.aspect && covered.left === this.covered.left && covered.bottom === this.covered.bottom) return;
    this.aspect = aspect;
    this.covered = covered;
    if (this.fitted) this.fit(this.fitted, true);
  }

  private rotation(azimuth = this.azimuth, polar = this.polar): Quaternion {
    return new Quaternion().setFromAxisAngle(Z, azimuth).multiply(new Quaternion().setFromAxisAngle(X, polar));
  }

  get distance(): number {
    return this.height / (2 * TAN);
  }

  /** Writes the state into the three.js cameras. Called before each frame. */
  update(): void {
    const q = this.rotation();
    const back = new Vector3(0, 0, 1).applyQuaternion(q);
    const center = this.bounds.getCenter(new Vector3());
    // The grid reaches a few radii past the model.
    const reach = this.radius * 8;

    const p = this.perspective;
    p.quaternion.copy(q);
    p.position.copy(this.target).addScaledVector(back, this.distance);
    const depth = p.position.clone().sub(center).dot(back);
    p.far = Math.max(depth + reach, this.distance * 2);
    p.near = Math.max(Math.min(depth - this.radius * 1.05, this.distance * 0.5), p.far / 20000);
    p.aspect = this.aspect;
    p.updateProjectionMatrix();
    p.updateMatrixWorld();

    const o = this.orthographic;
    o.quaternion.copy(q);
    o.position.copy(this.target).addScaledVector(back, reach + this.target.distanceTo(center));
    o.near = 0;
    o.far = 2 * (reach + this.target.distanceTo(center));
    o.top = this.height / 2;
    o.bottom = -o.top;
    o.right = o.top * this.aspect;
    o.left = -o.right;
    o.updateProjectionMatrix();
    o.updateMatrixWorld();
  }

  // ------------------------------------------------------------ moving

  private animateTo(goal: { target: Vector3; azimuth: number; polar: number; height: number }, instant = false): void {
    cancelAnimationFrame(this.animation);
    const turn = Math.PI * 2;
    let da = (goal.azimuth - this.azimuth) % turn;
    if (da > Math.PI) da -= turn;
    if (da < -Math.PI) da += turn;
    const from = { target: this.target.clone(), azimuth: this.azimuth, polar: this.polar, height: this.height };
    const apply = (t: number) => {
      const k = 1 - (1 - t) ** 3;
      this.target.lerpVectors(from.target, goal.target, k);
      this.azimuth = from.azimuth + da * k;
      this.polar = from.polar + (goal.polar - from.polar) * k;
      this.height = from.height * (goal.height / from.height) ** k;
      this.hooks.changed(!instant);
    };
    const still = document.body.classList.contains('vscode-reduce-motion') || matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (instant || still) {
      apply(1);
      return;
    }
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - start) / 280));
      apply(t);
      if (t < 1) this.animation = requestAnimationFrame(step);
    };
    this.animation = requestAnimationFrame(step);
  }

  /** The smallest view height that shows the whole box from the given direction. */
  private fitHeight(box: Box3, azimuth: number, polar: number): number {
    const free = 1 - this.covered.bottom;
    const aspect = (this.aspect * (1 - this.covered.left)) / free;
    const inverse = this.rotation(azimuth, polar).invert();
    const center = box.getCenter(new Vector3());
    let distance = 0;
    let ortho = 0;
    for (let i = 0; i < 8; i++) {
      const c = new Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(center).applyQuaternion(inverse);
      const half = Math.max(Math.abs(c.y), Math.abs(c.x) / aspect);
      ortho = Math.max(ortho, half * 2);
      distance = Math.max(distance, c.z + half / TAN);
    }
    return Math.max(((this.usePerspective ? distance * 2 * TAN : ortho) * 1.14) / free, 1e-6);
  }

  private fitTo(box: Box3, azimuth: number, polar: number, instant: boolean): void {
    this.fitted = box.clone();
    const height = this.fitHeight(box, azimuth, polar);
    // Aim beside the box, so that it lands in the middle of the uncovered area.
    const aside = new Vector3((-this.covered.left / 2) * height * this.aspect, (-this.covered.bottom / 2) * height, 0).applyQuaternion(this.rotation(azimuth, polar));
    this.animateTo({ target: box.getCenter(new Vector3()).add(aside), azimuth, polar, height }, instant);
  }

  fit(box = this.bounds, instant = false): void {
    this.fitTo(box, this.azimuth, this.polar, instant);
  }

  view(name: ViewName, instant = false): void {
    const [a, p] = VIEWS[name].map((d) => (d * Math.PI) / 180);
    this.fitTo(this.bounds, a, p, instant);
  }

  centerOn(point: Vector3): void {
    this.fitted = null;
    this.animateTo({ target: point, azimuth: this.azimuth, polar: this.polar, height: this.height });
  }

  /** Moves the target plane to a surface point without changing the picture. */
  private focusDepth(point: Vector3): void {
    const back = new Vector3(0, 0, 1).applyQuaternion(this.rotation());
    const shift = point.clone().sub(this.target).dot(back);
    if (this.usePerspective) {
      const distance = this.distance - shift;
      if (distance <= this.radius * 1e-4) return;
      this.height = distance * 2 * TAN;
    }
    this.target.addScaledVector(back, shift);
  }

  /** Turns around the given point, or around the middle of the model. */
  orbit(da: number, dp: number, pivot = this.bounds.getCenter(new Vector3())): void {
    cancelAnimationFrame(this.animation);
    const before = this.rotation();
    this.azimuth += da;
    this.polar = Math.min(Math.PI, Math.max(0, this.polar + dp));
    const turn = this.rotation().multiply(before.invert());
    this.target.sub(pivot).applyQuaternion(turn).add(pivot);
    this.hooks.changed(true);
  }

  private pan(dx: number, dy: number): void {
    this.fitted = null;
    cancelAnimationFrame(this.animation);
    const scale = this.height / this.element.clientHeight;
    this.target.add(new Vector3(-dx * scale, dy * scale, 0).applyQuaternion(this.rotation()));
    this.hooks.changed(true);
  }

  zoom(factor: number, clientX?: number, clientY?: number): void {
    this.fitted = null;
    cancelAnimationFrame(this.animation);
    const next = Math.min(this.radius * 60, Math.max(this.radius * 1e-3, this.height * factor));
    const f = next / this.height;
    if (clientX !== undefined && clientY !== undefined) {
      const r = this.element.getBoundingClientRect();
      const x = ((clientX - r.left) / r.width - 0.5) * this.height * this.aspect;
      const y = (0.5 - (clientY - r.top) / r.height) * this.height;
      this.target.add(new Vector3(x * (1 - f), y * (1 - f), 0).applyQuaternion(this.rotation()));
    }
    this.height = next;
    this.hooks.changed(true);
  }

  // ------------------------------------------------------------ input

  private listen(): void {
    const el = this.element;
    const pointers = new Map<number, { x: number; y: number }>();
    let mode: 'orbit' | 'pan' = 'orbit';
    let drag: Drag | null = null;
    let pivot: Vector3 | undefined;
    let start = { x: 0, y: 0 };
    let moved = false;
    let lastClick = { x: 0, y: 0, time: -1e9 };

    el.addEventListener('pointerdown', (e) => {
      if (e.button > 2) return;
      el.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size > 1) {
        if (moved) drag?.cancel();
        drag = null;
        moved = true;
        return;
      }
      if (e.button === 1) e.preventDefault(); // no autoscroll
      moved = false;
      start = { x: e.clientX, y: e.clientY };
      mode = e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey ? 'pan' : 'orbit';
      pivot = undefined;
      drag = mode === 'orbit' ? (this.hooks.grab?.(e.clientX, e.clientY) ?? null) : null;
    });

    el.addEventListener('pointermove', (e) => {
      const last = pointers.get(e.pointerId);
      if (!last) {
        if (pointers.size === 0) this.hooks.hover(e.clientX, e.clientY);
        return;
      }
      const dx = e.clientX - last.x;
      const dy = e.clientY - last.y;
      if (pointers.size === 2) {
        const other = [...pointers].find(([id]) => id !== e.pointerId)![1];
        const before = Math.hypot(last.x - other.x, last.y - other.y);
        const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
        if (before > 0 && after > 0) this.zoom(before / after, (e.clientX + other.x) / 2, (e.clientY + other.y) / 2);
        this.pan(dx / 2, dy / 2);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        return;
      }
      if (!moved) {
        if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 4) return;
        moved = true;
        if (!drag) el.classList.add(mode === 'pan' ? 'panning' : 'orbiting');
        const hit = drag ? null : this.hooks.hit(start.x, start.y);
        if (mode === 'pan' && hit) this.focusDepth(hit);
        // Close up, turn around what is under the pointer; otherwise around the model.
        if (mode === 'orbit' && hit && this.height < this.radius) pivot = hit;
      }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (drag) drag.move(e.clientX, e.clientY, e);
      else if (mode === 'pan') this.pan(dx, dy);
      else {
        const speed = Math.PI / Math.max(300, Math.min(el.clientWidth, el.clientHeight));
        this.orbit(-dx * speed, -dy * speed, pivot);
      }
    });

    const release = (e: PointerEvent, cancelled: boolean) => {
      if (!pointers.delete(e.pointerId)) return;
      el.classList.remove('panning', 'orbiting');
      if (drag && moved) cancelled ? drag.cancel() : drag.end();
      drag = null;
      if (moved || cancelled || e.button !== 0) return;
      const again = e.timeStamp - lastClick.time < 350 && Math.hypot(e.clientX - lastClick.x, e.clientY - lastClick.y) < 6;
      lastClick = { x: e.clientX, y: e.clientY, time: again ? -1e9 : e.timeStamp };
      if (again) this.hooks.doubleClick(e.clientX, e.clientY);
      else this.hooks.click(e.clientX, e.clientY, e);
    };
    el.addEventListener('pointerup', (e) => release(e, false));
    el.addEventListener('pointercancel', (e) => release(e, true));
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const pixels = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
        // A pinch on a trackpad arrives as ctrl + wheel with small steps.
        const step = Math.max(-240, Math.min(240, pixels)) * (e.ctrlKey ? 0.01 : 0.0016);
        const w = this.wheelPick;
        if (e.timeStamp - w.time > 250 || Math.hypot(e.clientX - w.x, e.clientY - w.y) > 8) {
          const hit = this.hooks.hit(e.clientX, e.clientY);
          if (hit) this.focusDepth(hit);
          w.x = e.clientX;
          w.y = e.clientY;
        }
        w.time = e.timeStamp;
        this.zoom(Math.exp(step), e.clientX, e.clientY);
      },
      { passive: false },
    );
  }
}
