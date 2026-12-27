import {
  Box3, BufferAttribute, BufferGeometry, ClampToEdgeWrapping, Color, DirectionalLight, DoubleSide, Group, HemisphereLight, LineBasicMaterial, LineLoop, LineSegments,
  Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, MirroredRepeatWrapping, NearestFilter, Plane, PlaneGeometry, Ray, RepeatWrapping, Scene, ShaderMaterial, Shape, ShapeGeometry, SRGBColorSpace,
  Texture, Triangle, Vector2, Vector3, WebGLRenderer, WebGLRenderTarget,
} from 'three';
import type { DisplayMode } from '../protocol';
import type { BedData, GeometryAnalysis, ModelData, PartKind, TextureData } from '../worker/types';
import { CameraRig, type RigHooks } from './camera';
import { gridMaterial, partMaterial, pickMaterial, shared } from './materials';

const GHOST: Record<Exclude<PartKind, 'model'>, string> = { modifier: '#d8b13c', negative: '#d05a5a', support: '#4fae8a' };

export interface Hit {
  part: number;
  /** World space. */
  point: Vector3;
  corners: [Vector3, Vector3, Vector3] | null;
}

interface PartView {
  mesh: Mesh<BufferGeometry, MeshStandardMaterial[]>;
  edges?: LineSegments;
  problems?: LineSegments;
  hidden: boolean;
  pickBase: number;
}

/** Owns the WebGL scene: everything drawn on the canvas, and the questions asked of it. */
export class Stage {
  readonly renderer: WebGLRenderer;
  readonly rig: CameraRig;
  /** Called after each frame so overlays can follow. */
  onFrame: () => void = () => {};

  model: ModelData | null = null;
  parts: PartView[] = [];
  /** Bounds of the visible solid parts, in world space (always Z up). */
  readonly bounds = new Box3();

  private readonly scene = new Scene();
  /** Turns file coordinates into the Z-up world. */
  private readonly root = new Group();
  private readonly headlight = new Group();
  private readonly grid = new Mesh(new PlaneGeometry(1, 1), gridMaterial());
  private readonly edgeMaterial = new LineBasicMaterial({ transparent: true, opacity: 0.75 });
  private readonly problemMaterial = new LineBasicMaterial({ color: '#ff3b30', depthTest: false, transparent: true });
  private readonly bedLine = new LineBasicMaterial({ transparent: true, opacity: 0.55 });
  private readonly bedFill = new MeshBasicMaterial({ transparent: true, opacity: 0.06, depthWrite: false, side: DoubleSide });
  private readonly bedBlocked = new MeshBasicMaterial({ color: '#d05a5a', transparent: true, opacity: 0.25, depthWrite: false, side: DoubleSide });
  /** The printer's plates, while objects are being moved. */
  private readonly beds = new Group();
  private readonly bedBounds = new Box3();
  private moving = false;
  private readonly cutPlane = new Plane(new Vector3(0, 0, -1), 0);
  private cutting = false;
  private readonly picker: ShaderMaterial;
  private readonly pickTarget = new WebGLRenderTarget(1, 1);
  private readonly pickPixel = new Uint8Array(4);
  private frame = 0;
  private textures: (Texture | undefined)[] = [];
  private edgeGeometries: (BufferGeometry | undefined)[] = [];
  private problemGeometries: (BufferGeometry | undefined)[] = [];
  private geometries: BufferGeometry[] = [];

  private mode: DisplayMode = 'shaded';
  private color = '#8fa9c4';
  private fileColors = true;
  private selected: number[] = [];
  private showProblems = false;
  private showGrid = true;
  gridStep = 10;

  constructor(
    readonly canvas: HTMLCanvasElement,
    hooks: Omit<RigHooks, 'hit'>,
  ) {
    this.renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.localClippingEnabled = true;
    this.renderer.setClearColor(0, 0);
    this.picker = pickMaterial([]);
    this.rig = new CameraRig(canvas, { ...hooks, hit: (x, y) => this.pick(x, y)?.point ?? null });

    const key = new DirectionalLight('#fff', 2.1);
    key.position.set(-0.55, 0.85, 1);
    const fill = new DirectionalLight('#dfe8ff', 0.75);
    fill.position.set(0.9, -0.15, 0.7);
    this.headlight.add(key, key.target, fill, fill.target);
    const sky = new HemisphereLight('#ffffff', '#8a8f99', 0.95);
    sky.position.set(0, 0, 1);
    this.grid.renderOrder = -1;
    this.scene.add(this.root, this.headlight, sky, this.grid, this.beds);

    new ResizeObserver(() => this.resize()).observe(canvas.parentElement!);
    canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
    canvas.addEventListener('webglcontextrestored', () => this.invalidate());
    this.resize();
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.canvas.parentElement!;
    if (!w || !h) return; // the tab is hidden
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setSize(w, h, false);
    this.layout();
    this.render();
  }

  /** Pixels at the left edge that the information panel covers. */
  covered = 0;
  /** Pixels at the bottom that the toolbar and the bar above it cover. */
  coveredBottom = 56;

  layout(): void {
    const { clientWidth: w, clientHeight: h } = this.canvas.parentElement!;
    if (w && h) this.rig.setLayout(w / h, { left: this.covered < w * 0.5 ? this.covered / w : 0, bottom: Math.min(0.3, this.coveredBottom / h) });
  }

  invalidate(): void {
    if (!this.frame) this.frame = requestAnimationFrame(() => this.render());
  }

  private render(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.rig.update();
    this.headlight.quaternion.copy(this.rig.camera.quaternion);
    this.renderer.render(this.scene, this.rig.camera);
    this.onFrame();
  }

  // ------------------------------------------------------------ content

  setModel(model: ModelData): void {
    this.clear();
    this.model = model;
    this.textures = model.textures.map((t) => this.loadTexture(t));
    this.geometries = model.geometries.map((g) => {
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new BufferAttribute(g.positions, 3));
      if (g.colors) geometry.setAttribute('partColor', new BufferAttribute(g.colors, 4, true));
      if (g.uvs) geometry.setAttribute('uv', new BufferAttribute(g.uvs, 2));
      const count = g.positions.length / 3;
      const groups = g.groups ?? [{ start: 0, count, texture: -1 }];
      groups.forEach((group, i) => geometry.addGroup(group.start, group.count, i));
      geometry.computeBoundingSphere();
      return geometry;
    });

    let pickBase = 1;
    this.parts = model.parts.map((part) => {
      const data = model.geometries[part.geometry];
      const groups = data.groups ?? [{ texture: -1 }];
      const materials = groups.map((g) => partMaterial(this.textures[g.texture]));
      const mesh = new Mesh(this.geometries[part.geometry], materials);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(new Matrix4().fromArray(part.matrix));
      const base = pickBase;
      pickBase += data.positions.length / 9;
      mesh.onBeforeRender = (_r, _s, _c, _g, material) => {
        if (material === (this.picker as unknown)) {
          this.picker.uniforms.uBase.value = base;
          this.picker.uniformsNeedUpdate = true;
        }
      };
      if (part.kind === 'model') mesh.layers.enable(1); // pickable
      this.root.add(mesh);
      return { mesh, hidden: false, pickBase: base };
    });
    this.refreshVisibility();
    this.refreshStyle();
  }

  private clear(): void {
    this.root.clear();
    for (const p of this.parts) for (const m of p.mesh.material) m.dispose();
    for (const g of [...this.geometries, ...this.edgeGeometries, ...this.problemGeometries]) g?.dispose();
    for (const t of this.textures) t?.dispose();
    this.parts = [];
    this.selected = [];
    this.edgeGeometries = [];
    this.problemGeometries = [];
  }

  private loadTexture(t: TextureData): Texture {
    const wrap = { wrap: RepeatWrapping, mirror: MirroredRepeatWrapping, clamp: ClampToEdgeWrapping, none: ClampToEdgeWrapping };
    const texture = new Texture();
    texture.colorSpace = SRGBColorSpace;
    texture.wrapS = wrap[t.wrapU] ?? RepeatWrapping;
    texture.wrapT = wrap[t.wrapV] ?? RepeatWrapping;
    if (t.nearest) texture.magFilter = NearestFilter;
    texture.anisotropy = 4;
    createImageBitmap(new Blob([t.bytes as BlobPart], { type: t.mime }), { imageOrientation: 'flipY' }).then(
      (bitmap) => {
        texture.image = bitmap;
        texture.flipY = false;
        texture.needsUpdate = true;
        this.invalidate();
      },
      () => {}, // stays white
    );
    return texture;
  }

  addAnalysis(geometry: number, result: GeometryAnalysis): void {
    const lines = (data: Float32Array) => {
      if (!data.length) return undefined;
      const g = new BufferGeometry();
      g.setAttribute('position', new BufferAttribute(data, 3));
      return g;
    };
    const sharp = (this.edgeGeometries[geometry] = lines(result.sharpEdges));
    const bad = (this.problemGeometries[geometry] = lines(result.badEdges));
    this.model!.parts.forEach((part, i) => {
      if (part.geometry !== geometry) return;
      const view = this.parts[i];
      const add = (g: BufferGeometry, m: LineBasicMaterial, order: number) => {
        const object = new LineSegments(g, m);
        object.renderOrder = order;
        view.mesh.add(object);
        return object;
      };
      if (sharp) view.edges = add(sharp, this.edgeMaterial, 1);
      if (bad && part.kind === 'model') view.problems = add(bad, this.problemMaterial, 3);
    });
    this.refreshStyle();
  }

  // ------------------------------------------------------------ appearance

  setUpAxis(axis: 'z' | 'y'): void {
    this.root.rotation.x = axis === 'y' ? Math.PI / 2 : 0;
    this.root.updateMatrixWorld(true);
    this.refreshVisibility();
  }

  setStyle(style: { mode: DisplayMode; color: string; fileColors: boolean; grid: boolean }): void {
    this.mode = style.mode;
    this.color = style.color;
    this.fileColors = style.fileColors;
    this.showGrid = style.grid;
    this.refreshStyle();
  }

  setSelected(parts: number[]): void {
    this.selected = parts;
    this.refreshStyle();
  }

  setHidden(hidden: (part: number) => boolean): void {
    this.parts.forEach((p, i) => (p.hidden = hidden(i)));
    this.refreshVisibility();
  }

  setProblems(show: boolean): void {
    this.showProblems = show;
    this.refreshStyle();
  }

  setTheme(line: Color, grid: Color): void {
    shared.uLineColor.value.copy(line);
    this.edgeMaterial.color.copy(line);
    this.grid.material.uniforms.uColor.value.copy(grid);
    this.bedLine.color.copy(grid);
    this.bedFill.color.copy(grid);
    this.invalidate();
  }

  private refreshStyle(): void {
    const { mode } = this;
    shared.uLines.value = mode === 'triangles' ? 1 : mode === 'wireframe' ? 2 : 0;
    this.grid.visible = this.showGrid && this.parts.length > 0;
    const selected = new Set(this.selected);
    this.parts.forEach((view, i) => {
      const part = this.model!.parts[i];
      const ghost = part.kind !== 'model';
      const see = ghost || mode === 'xray';
      for (const m of view.mesh.material) {
        m.color.set(ghost ? GHOST[part.kind as keyof typeof GHOST] : this.fileColors && part.color ? part.color : m.map ? '#fff' : this.color);
        const fileColored = this.fileColors && !!this.model!.geometries[part.geometry].colors;
        if (fileColored !== ('PART_COLORS' in m.defines!)) {
          m.defines = fileColored ? { STANDARD: '', PART_COLORS: '' } : { STANDARD: '' };
          m.needsUpdate = true;
        }
        if (m.transparent !== see) {
          m.transparent = see;
          m.needsUpdate = true;
        }
        m.opacity = ghost ? 0.28 : see ? 0.3 : 1;
        m.depthWrite = !see;
        m.userData.uDim.value = selected.size && !selected.has(i) ? 1 : 0;
      }
      view.mesh.renderOrder = see ? 2 : 0;
      if (view.edges) view.edges.visible = mode === 'edges' || mode === 'xray' || ghost;
      if (view.problems) view.problems.visible = this.showProblems;
    });
    this.invalidate();
  }

  // ------------------------------------------------------------ moving objects

  /** Shows the plates and puts the ground at zero. Null goes back to plain viewing. */
  setBeds(beds: BedData[] | null): void {
    this.beds.traverse((o) => (o as Mesh).geometry?.dispose());
    this.beds.clear();
    this.bedBounds.makeEmpty();
    this.moving = !!beds;
    for (const bed of beds ?? []) {
      const area = (points: [number, number][], material: MeshBasicMaterial) => {
        const mesh = new Mesh(new ShapeGeometry(new Shape(points.map(([x, y]) => new Vector2(x, y)))), material);
        mesh.renderOrder = -1;
        this.beds.add(mesh);
      };
      area(bed.outline, this.bedFill);
      if (bed.blocked) area(bed.blocked, this.bedBlocked);
      const corners = bed.outline.map(([x, y]) => new Vector3(x, y, 0));
      this.beds.add(new LineLoop(new BufferGeometry().setFromPoints(corners), this.bedLine));
      for (const c of corners) this.bedBounds.expandByPoint(c);
    }
    this.refreshVisibility();
  }

  setPartMatrix(part: number, matrix: number[]): void {
    this.parts[part].mesh.matrix.fromArray(matrix);
  }

  /** Call after parts were moved and their bounds updated. */
  partsMoved(): void {
    this.refreshVisibility();
  }

  /** Redraws parts that are still on the move, without updating the bounds. */
  partsMoving(): void {
    this.root.updateMatrixWorld(true);
    this.invalidate();
  }

  /**
   * The point under the pointer at the height of `from`. Seen from the side the ground is a
   * line, so there the pointer only moves things across the view.
   */
  slide(clientX: number, clientY: number, from: Vector3): Vector3 | null {
    const rect = this.canvas.getBoundingClientRect();
    this.rig.update();
    const ray = this.ray((clientX - rect.left) / rect.width, (clientY - rect.top) / rect.height);
    const back = new Vector3(0, 0, 1).applyQuaternion(this.rig.camera.quaternion);
    const flat = Math.abs(back.z) < 0.12;
    const normal = flat ? back : new Vector3(0, 0, 1);
    const at = ray.intersectPlane(new Plane().setFromNormalAndCoplanarPoint(normal, from), new Vector3());
    if (at && flat) {
      const right = new Vector3(1, 0, 0).applyQuaternion(this.rig.camera.quaternion);
      return from.clone().addScaledVector(right, at.sub(from).dot(right));
    }
    return at;
  }

  private refreshVisibility(): void {
    this.root.updateMatrixWorld(true);
    this.bounds.makeEmpty();
    const everything = new Box3();
    this.parts.forEach((view, i) => {
      view.mesh.visible = !view.hidden;
      if (view.hidden) return;
      const box = this.partBounds(i);
      everything.union(box);
      if (this.model!.parts[i].kind === 'model') this.bounds.union(box);
    });
    if (this.bounds.isEmpty()) this.bounds.copy(everything);
    if (!this.bounds.isEmpty()) {
      this.rig.setBounds(this.moving ? this.bedBounds.clone().union(this.bounds) : this.bounds);
      this.placeGrid();
    }
    this.invalidate();
  }

  /** Bounds of one part in the Z-up world. */
  partBounds(i: number): Box3 {
    const { min, max } = this.model!.parts[i].stats;
    return new Box3(new Vector3(...min), new Vector3(...max)).applyMatrix4(this.root.matrixWorld);
  }

  private placeGrid(): void {
    const size = this.bounds.getSize(new Vector3());
    const center = this.bounds.getCenter(new Vector3());
    const span = Math.max(size.x, size.y, size.z * 0.5, 1e-6);
    this.gridStep = 10 ** Math.round(Math.log10(span / 10));
    const radius = Math.max(size.length() * 2.2, this.gridStep * 8);
    const below = size.length() * 1e-4;
    this.grid.position.set(center.x, center.y, (this.moving ? 0 : this.bounds.min.z) - below);
    this.beds.position.z = -below;
    this.grid.scale.set(1, 1, 1);
    this.grid.geometry.dispose();
    this.grid.geometry = new PlaneGeometry(radius * 2, radius * 2);
    const u = this.grid.material.uniforms;
    const big = this.gridStep * 10;
    u.uStep.value = this.gridStep;
    u.uOffset.value = [center.x % big, center.y % big];
    u.uOrigin.value = [-center.x, -center.y];
    u.uRadius.value = radius;
    // The second ground axis is Y in the file, or Z when the file is Y up.
    u.uAxisY.value.set(this.root.rotation.x ? '#4a90e2' : '#57ab5a');
  }

  // ------------------------------------------------------------ section

  /** `axis` is a world axis, `at` a world coordinate. Null removes the cut. */
  setSection(cut: { axis: 0 | 1 | 2; at: number; flip: boolean } | null): void {
    const was = this.cutting;
    this.cutting = !!cut;
    shared.uCut.value = cut ? 1 : 0;
    if (cut) {
      const sign = cut.flip ? 1 : -1;
      this.cutPlane.normal.setComponent(0, 0).setComponent(1, 0).setComponent(2, 0).setComponent(cut.axis, sign);
      this.cutPlane.constant = -sign * cut.at;
    }
    if (was !== this.cutting) {
      const planes = cut ? [this.cutPlane] : [];
      for (const p of this.parts) for (const m of p.mesh.material) m.clippingPlanes = planes;
      for (const m of [this.edgeMaterial, this.problemMaterial, this.picker]) m.clippingPlanes = planes;
    }
    this.invalidate();
  }

  // ------------------------------------------------------------ questions

  /**
   * Finds the surface under a client position by drawing triangle numbers into a single
   * pixel. Costs one draw of the model and no extra memory, however large the mesh is.
   */
  pick(clientX: number, clientY: number): Hit | null {
    if (!this.parts.length) return null;
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return null;
    this.rig.update();
    const camera = this.rig.camera;
    const ray = this.ray(x / rect.width, y / rect.height);

    camera.setViewOffset(rect.width, rect.height, x - 0.5, y - 0.5, 1, 1);
    camera.layers.set(1);
    this.scene.overrideMaterial = this.picker;
    this.renderer.setRenderTarget(this.pickTarget);
    this.renderer.clear();
    this.renderer.render(this.scene, camera);
    this.renderer.readRenderTargetPixels(this.pickTarget, 0, 0, 1, 1, this.pickPixel);
    this.renderer.setRenderTarget(null);
    this.scene.overrideMaterial = null;
    camera.layers.set(0);
    camera.clearViewOffset();

    const [r, g, b, a] = this.pickPixel;
    const id = r + g * 256 + b * 65536 + a * 16777216;
    if (!id) return null;
    let part = this.parts.findIndex((p, i) => id >= p.pickBase && (i + 1 === this.parts.length || id < this.parts[i + 1].pickBase));
    if (part < 0) part = 0;
    const view = this.parts[part];
    const positions = view.mesh.geometry.getAttribute('position').array;
    const at = (id - view.pickBase) * 9;
    const corners = [0, 3, 6].map((k) => new Vector3(positions[at + k], positions[at + k + 1], positions[at + k + 2]).applyMatrix4(view.mesh.matrixWorld)) as Hit['corners'];

    const triangle = new Triangle(...corners!);
    const plane = triangle.getPlane(new Plane());
    const inside = ray.direction.dot(plane.normal) * Math.sign(view.mesh.matrixWorld.determinant()) > 0;
    if (this.cutting && inside) {
      // The filled cut face is really the far wall seen through the cut, so answer for the cut.
      const onCut = ray.intersectPlane(this.cutPlane, new Vector3());
      if (onCut) return { part, point: onCut, corners: null };
    }
    const point = ray.intersectPlane(plane, new Vector3());
    if (!point) return { part, point: triangle.getMidpoint(new Vector3()), corners };
    return { part, point: triangle.closestPointToPoint(point, new Vector3()), corners };
  }

  private ray(u: number, v: number): Ray {
    const camera = this.rig.camera;
    const near = new Vector3(u * 2 - 1, 1 - v * 2, -1).unproject(camera);
    const far = new Vector3(u * 2 - 1, 1 - v * 2, 1).unproject(camera);
    return new Ray(near, far.sub(near).normalize());
  }

  /** World point to CSS pixels within the canvas; null when behind the camera. */
  project(p: Vector3): { x: number; y: number } | null {
    const v = p.clone().project(this.rig.camera);
    if (v.z > 1 || v.z < -1) return null;
    return { x: ((v.x + 1) / 2) * this.canvas.clientWidth, y: ((1 - v.y) / 2) * this.canvas.clientHeight };
  }

  toFile(p: Vector3): Vector3 {
    return this.root.worldToLocal(p.clone());
  }

  /** The current view as a PNG: twice the size, transparent, and without the grid. */
  async snapshot(): Promise<Blob> {
    const grid = this.grid.visible;
    const ratio = this.renderer.getPixelRatio();
    const { clientWidth: w, clientHeight: h } = this.canvas;
    const limit = this.renderer.capabilities.maxTextureSize;
    this.grid.visible = false;
    this.renderer.setPixelRatio(Math.max(1, Math.min(Math.max(ratio, 1) * 2, limit / w, limit / h, 4)));
    this.renderer.setSize(w, h, false);
    this.renderer.render(this.scene, this.rig.camera);
    const blob = new Promise<Blob>((ok, fail) => this.canvas.toBlob((b) => (b ? ok(b) : fail(new Error('The image could not be created'))), 'image/png'));
    this.grid.visible = grid;
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(w, h, false);
    this.render();
    return blob;
  }
}
