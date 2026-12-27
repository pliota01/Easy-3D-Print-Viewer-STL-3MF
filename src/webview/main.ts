import { Color, Vector3 } from 'three';
import workerSource from 'virtual:worker';
import type { CameraState, DisplayMode, LengthUnit, PageConfig, Preferences, ToHost, ToPage, ViewerCommand } from '../protocol';
import type { GeometryAnalysis, ModelData, WorkerResponse } from '../worker/types';
import { VIEWS, type ViewName } from './camera';
import { h, icons } from './dom';
import { Mover } from './mover';
import { toBinaryStl } from './export';
import { Overlay } from './overlay';
import { Stage } from './stage';
import './style.css';
import * as units from './units';
import { ViewCube } from './viewcube';

const vscode = acquireVsCodeApi();
const send = (message: ToHost) => vscode.postMessage(message);
const app = document.getElementById('app')!;
const config = JSON.parse(app.dataset.config!) as PageConfig;
const prefs: Preferences = config.preferences;

/** What belongs to this one tab. Survives reloading the window. */
interface TabState {
  camera?: CameraState;
  upAxis: 'z' | 'y';
  fileUnit: LengthUnit;
}
const tab: TabState = { upAxis: config.upAxis, fileUnit: config.fileUnit, ...(vscode.getState() as Partial<TabState> | undefined) };

let model: ModelData | null = null;
let analysis: (GeometryAnalysis | null | undefined)[] = [];
let analysisDone = false;
let selection: number[] = [];
const hiddenParts = new Set<number>();
let hiddenPlate = 0; // 0 shows all plates, otherwise only this plate
let showProblems = false;
/** A narrow editor starts with the panel folded away, whatever the preference says. */
let wide = innerWidth >= 560;
let openedWhileNarrow = false;
const panelVisible = () => (wide ? prefs.panel : openedWhileNarrow);
const openObjects = new Set<number>();

// ==================================================================== page

const canvas = h('canvas', { tabindex: '0', 'aria-label': `3D view of ${config.fileName}` });
const panel = h('aside', { class: 'panel', 'aria-label': 'Model information' });
const panelButton = h('button', { class: 'panel-open icon', html: icons.info, 'aria-label': 'Show information', 'data-tip': 'Information', 'data-key': 'I', onclick: () => setPanel(true) });
const toolbar = h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'View tools' });
const bar = h('div', { class: 'bar', hidden: true });
const message = h('div', { class: 'message', role: 'status' });
const toastBox = h('div', { class: 'toast', role: 'status' });
const gridNote = h('div', { class: 'grid-note' });
app.append(h('div', { class: 'viewport' }, canvas));

let stage: Stage;
try {
  stage = new Stage(canvas, { changed: onCameraChanged, click: onClick, doubleClick: onDoubleClick, hover: onHover, grab: (x, y) => mover?.grab(x, y) ?? null });
} catch (e) {
  app.append(message);
  showMessage('3D graphics are not available', 'VS Code could not start WebGL. Check that hardware acceleration is not disabled in VS Code or in your graphics driver.', []);
  throw e;
}
const overlay = new Overlay(stage);
const cube = new ViewCube(
  (v) => stage.rig.view(v),
  (dx, dy) => stage.rig.orbit(-dx * 0.012, -dy * 0.012),
);
/** Only for formats that say where their objects stand. */
const mover: Mover | null =
  config.format === '3mf' && config.canEdit
    ? new Mover({ stage, overlay, bar, send, toast, selection: () => selection, select, displayUnit: () => prefs.displayUnit, changed: onMoved, close: () => setMoving(false) })
    : null;
app.append(overlay.element, panel, panelButton, cube.element, gridNote, bar, toolbar, message, toastBox);

stage.onFrame = () => {
  cube.update(stage.rig.camera.quaternion, tab.upAxis === 'y');
  overlay.draw();
};

// ==================================================================== loading

let worker: Worker | null = null;
const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
let loadingTimer = 0;

function load(bytes: Uint8Array, reload: boolean): void {
  worker?.terminate();
  worker = new Worker(workerUrl);
  let received = false;
  worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
    switch (data.type) {
      case 'progress':
        if (!model) showProgress(data.label, data.fraction);
        break;
      case 'model':
        received = true;
        showModel(data.model, reload);
        break;
      case 'analysis':
        analysis[data.geometry] = data.result;
        if (data.result) stage.addAnalysis(data.geometry, data.result);
        break;
      case 'done':
        analysisDone = true;
        worker?.terminate();
        worker = null;
        renderPanel();
        break;
      case 'error':
        fail(data.message, data.hint, data.thumbnail);
        break;
    }
  };
  worker.onerror = (e) => {
    if (!received) fail('This model could not be read', e.message || 'The reader stopped unexpectedly, most likely because it ran out of memory.');
  };
  worker.postMessage({ format: config.format, bytes }, [bytes.buffer]);
}

function fail(title: string, hint: string, thumbnail?: { mime: string; bytes: Uint8Array }): void {
  if (model) {
    // A half-written file during an export: keep what is on screen.
    toast(`${title}. Still showing the previous version.`);
    return;
  }
  const actions: HTMLElement[] = [h('button', { class: 'primary', onclick: () => (showProgress('Reading', 0), send({ type: 'retry' })) }, 'Try again')];
  if (config.canOpenExternally) actions.push(h('button', { onclick: () => send({ type: 'openExternally' }) }, 'Open in another app'));
  showMessage(title, hint, actions, thumbnail);
  send({ type: 'status', text: '', tooltip: '' });
}

function showProgress(label: string, fraction: number): void {
  const draw = () => message.replaceChildren(h('p', {}, `${label}…`), h('progress', fraction > 0 ? { max: 1, value: fraction } : {}));
  if (message.querySelector('progress')) draw();
  else if (!loadingTimer) loadingTimer = window.setTimeout(draw, 150); // small files never flash a progress bar
}

function hideMessage(): void {
  clearTimeout(loadingTimer);
  loadingTimer = 0;
  message.replaceChildren();
}

function showMessage(title: string, hint: string, actions: HTMLElement[], thumbnail?: { mime: string; bytes: Uint8Array }): void {
  hideMessage();
  const image = thumbnail && h('img', { alt: 'Preview stored in the file', src: URL.createObjectURL(new Blob([thumbnail.bytes as BlobPart], { type: thumbnail.mime })) });
  message.replaceChildren(h('div', { class: 'card' }, image, h('h2', {}, title), h('p', {}, hint), h('div', { class: 'actions' }, ...actions)));
}

function showModel(next: ModelData, reload: boolean): void {
  const firstTime = !model;
  model = next;
  analysis = [];
  analysisDone = false;
  selection = [];
  hiddenParts.clear();
  hiddenPlate = 0;
  hideMessage();
  overlay.clear();
  stage.setModel(next);
  stage.setUpAxis(tab.upAxis);
  applyPreferences();
  if (section) updateSection();
  if (firstTime) {
    if (tab.camera) stage.rig.state = tab.camera;
    else stage.rig.view('home', true);
  }
  app.classList.add('loaded');
  mover?.load(next);
  applyPreferences();
  renderPanel();
  if (firstTime) send({ type: 'camera', camera: stage.rig.state, first: true });
  if (reload && !firstTime) toast('Reloaded');
}

// ==================================================================== state

const unitToMm = () => model?.unitToMm ?? units.MM_PER[tab.fileUnit];
const len = (v: number, withUnit = true) => units.length(v * unitToMm(), prefs.displayUnit, withUnit);

function applyPreferences(): void {
  stage.rig.usePerspective = prefs.perspective;
  stage.setStyle(prefs);
  overlay.showSize = prefs.dimensions;
  overlay.yUp = tab.upAxis === 'y';
  overlay.unitToMm = unitToMm();
  overlay.displayUnit = prefs.displayUnit;
  app.classList.toggle('panel-hidden', !panelVisible());
  gridNote.textContent = prefs.grid && model ? `Grid ${len(stage.gridStep)}` : '';
  for (const [button, on] of toggles) button.setAttribute('aria-pressed', String(on()));
  mover?.render();
  updateCovered();
  stage.invalidate();
}

/** Tells the camera how much of the view the panel hides, so that fitting avoids it. */
function updateCovered(): void {
  stage.covered = panel.offsetWidth ? panel.offsetLeft + panel.offsetWidth : 0;
  stage.coveredBottom = mover?.active ? 68 + bar.offsetHeight : 56;
  stage.layout();
}

function setPreference<K extends keyof Preferences>(key: K, value: Preferences[K]): void {
  prefs[key] = value;
  send({ type: 'preferences', preferences: prefs });
  applyPreferences();
}

function setPanel(open: boolean): void {
  if (wide) setPreference('panel', open);
  else {
    openedWhileNarrow = open;
    applyPreferences();
  }
}
window.addEventListener('resize', () => {
  if (wide === innerWidth >= 560) return;
  wide = !wide;
  openedWhileNarrow = false;
  applyPreferences();
});

function setUpAxis(axis: 'z' | 'y'): void {
  if (axis === 'y' && mover?.active) setMoving(false);
  tab.upAxis = axis;
  overlay.clear();
  stage.setUpAxis(axis);
  if (section) updateSection();
  applyPreferences();
  stage.rig.fit(undefined, true);
  saveTab();
  toast(axis === 'y' ? 'Y axis points up' : 'Z axis points up');
}

let saveTimer = 0;
function saveTab(): void {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => vscode.setState(tab), 200);
}

function onCameraChanged(byUser: boolean): void {
  if (!stage) return; // the first resize, from inside the constructor
  stage.invalidate();
  if (!model) return;
  tab.camera = stage.rig.state;
  saveTab();
  if (byUser) send({ type: 'camera', camera: stage.rig.state, first: false });
}

function updateVisibility(): void {
  stage.setHidden((i) => {
    const plate = model!.objects[model!.parts[i].object].plate;
    return hiddenParts.has(i) || (hiddenPlate > 0 && plate !== hiddenPlate);
  });
  if (section) updateSection();
  applyPreferences();
  renderPanel();
}

// ==================================================================== pointer

function onClick(x: number, y: number, event: PointerEvent): void {
  canvas.focus({ preventScroll: true });
  const hit = stage.pick(x, y);
  if (overlay.measuring) {
    if (hit) overlay.addPoint(overlay.snap(hit, x, y).point);
    return;
  }
  if (mover?.active) {
    mover.click(hit, event.shiftKey || event.ctrlKey || event.metaKey);
    return;
  }
  if (!model || model.parts.length < 2) return;
  if (!hit) {
    select([]);
    return;
  }
  // First click takes the whole object, a second one the part inside it.
  const siblings = partsOf(model.parts[hit.part].object);
  const already = selection.some((i) => siblings.includes(i));
  select(already ? [hit.part] : siblings);
}

function onDoubleClick(x: number, y: number): void {
  if (overlay.measuring) return;
  const hit = stage.pick(x, y);
  if (hit) stage.rig.centerOn(hit.point);
  else stage.rig.fit();
}

let hoverFrame = 0;
function onHover(x: number, y: number): void {
  if (!overlay.measuring || hoverFrame) return;
  hoverFrame = requestAnimationFrame(() => {
    hoverFrame = 0;
    const hit = stage.pick(x, y);
    overlay.setHover(hit && overlay.snap(hit, x, y));
  });
}

function partsOf(object: number): number[] {
  return model!.parts.flatMap((p, i) => (p.object === object ? [i] : []));
}

function select(parts: number[]): void {
  // Only whole objects have a place of their own.
  if (mover?.active) parts = [...new Set(parts.map((i) => model!.parts[i].object))].flatMap(partsOf);
  mover?.flush();
  selection = parts;
  if (parts.length) openObjects.add(model!.parts[parts[0]].object);
  stage.setSelected(parts);
  renderPanel();
  panel.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
  mover?.render();
}

function onMoved(): void {
  if (section) updateSection();
  renderPanel();
}

// ==================================================================== panel

function renderPanel(): void {
  if (!model) return;
  const visible = model.parts.map((_, i) => i).filter((i) => !stage.parts[i].hidden);
  const solid = visible.filter((i) => model!.parts[i].kind === 'model');
  const chosen = selection.length ? selection : solid.length ? solid : visible;
  const scroll = panel.querySelector('.tree')?.scrollTop ?? 0;

  const sum = (f: (i: number) => number) => chosen.reduce((n, i) => n + f(i), 0);
  const min = [0, 1, 2].map((k) => chosen.reduce((m, i) => Math.min(m, model!.parts[i].stats.min[k]), Infinity));
  const max = [0, 1, 2].map((k) => chosen.reduce((m, i) => Math.max(m, model!.parts[i].stats.max[k]), -Infinity));
  const size = chosen.length ? max.map((v, k) => v - min[k]) : [0, 0, 0];
  const mm = unitToMm();
  const volume = sum((i) => Math.abs(model!.parts[i].stats.volume)) * mm ** 3;
  const area = sum((i) => model!.parts[i].stats.area) * mm ** 2;
  const triangles = sum((i) => model!.parts[i].stats.triangles);
  const sizeText = size.map((v) => len(v, false)).join(' × ');

  const title = selection.length
    ? h(
        'div',
        { class: 'heading' },
        h('span', { class: 'ellipsis', title: selectionName() }, selectionName()),
        h('button', { class: 'icon small', html: icons.close, 'aria-label': 'Clear selection', title: 'Clear selection (Esc)', onclick: () => select([]) }),
      )
    : h('div', { class: 'heading' }, h('span', {}, 'Size'), h('button', { class: 'icon small', html: icons.collapse, 'aria-label': 'Hide information', title: 'Hide (I)', onclick: () => setPanel(false) }));

  const unitButton = h(
    'button',
    { class: 'chip', title: 'Switch between millimetres and inches', onclick: () => (setPreference('displayUnit', prefs.displayUnit === 'mm' ? 'in' : 'mm'), renderPanel()) },
    prefs.displayUnit,
  );
  const sizeButton = h('button', { class: 'size', title: 'Copy the size', onclick: () => copyText(`${sizeText} ${prefs.displayUnit}`, 'Size copied') }, sizeText);

  const row = (label: string, ...value: (Node | string)[]) => h('div', { class: 'stat' }, h('span', {}, label), h('span', { class: 'value' }, ...value));
  const rows: (HTMLElement | null)[] = [row('Volume', units.volume(volume, prefs.displayUnit)), row('Surface', units.area(area, prefs.displayUnit))];

  const material = h('select', { title: 'Weight when printed solid, without infill savings', 'aria-label': 'Material', onchange: (e: Event) => (setPreference('material', (e.target as HTMLSelectElement).value), renderPanel()) });
  for (const name of Object.keys(units.MATERIALS)) material.append(h('option', { selected: name === prefs.material }, name));
  rows.push(row('Solid weight', units.weight((volume / 1000) * (units.MATERIALS[prefs.material] ?? 1.24)), material));
  rows.push(row('Triangles', triangles.toLocaleString('en-US')));

  if (model.unitToMm === undefined) {
    const unit = h('select', { title: 'STL files do not say which unit they use', 'aria-label': 'Unit used in the file', onchange: (e: Event) => setFileUnit((e.target as HTMLSelectElement).value as LengthUnit) });
    for (const u of ['mm', 'cm', 'm', 'in']) unit.append(h('option', { selected: u === tab.fileUnit }, u));
    rows.push(row('File unit', unit));
  }

  const parts: (HTMLElement | null)[] = [title, h('div', { class: 'size-row' }, sizeButton, unitButton), ...rows, health(chosen)];
  for (const n of model.notices) parts.push(h('div', { class: 'notice' }, h('span', { html: icons.warn }), h('span', {}, n)));
  if (model.parts.length > 1) parts.push(tree());
  if (model.info.length) {
    const details = h('details', { open: detailsOpen }, h('summary', {}, 'About this file'), ...model.info.map(([k, v]) => h('div', { class: 'about' }, h('span', {}, k), h('span', {}, v))));
    details.addEventListener('toggle', () => (detailsOpen = details.open));
    parts.push(details);
  }
  panel.replaceChildren(...parts.filter((p): p is HTMLElement => !!p));
  const treeEl = panel.querySelector('.tree');
  if (treeEl) treeEl.scrollTop = scroll;

  const all = stage.bounds.getSize(new Vector3());
  const fileOrder = tab.upAxis === 'y' ? [all.x, all.z, all.y] : [all.x, all.y, all.z];
  send({
    type: 'status',
    text: `${fileOrder.map((v) => len(v, false)).join(' × ')} ${prefs.displayUnit}`,
    tooltip: `Size X × Y × Z\n${triangles.toLocaleString('en-US')} triangles${selection.length ? ' selected' : ''}`,
  });
}
let detailsOpen = false;

function setFileUnit(unit: LengthUnit): void {
  tab.fileUnit = unit;
  saveTab();
  applyPreferences();
  renderPanel();
}

function selectionName(): string {
  const first = model!.parts[selection[0]];
  const objects = new Set(selection.map((i) => model!.parts[i].object));
  if (objects.size > 1) return `${objects.size} objects`;
  return selection.length === 1 ? first.name : model!.objects[first.object].name;
}

/** Says in one line whether the mesh would print cleanly. */
function health(chosen: number[]): HTMLElement | null {
  if (!chosen.length) return null;
  const line = (cls: string, icon: string, text: string, tip: string, extra?: HTMLElement) =>
    h('div', { class: `health ${cls}`, title: tip }, h('span', { html: icon }), h('span', {}, text), extra);
  const geometries = [...new Set(chosen.map((i) => model!.parts[i].geometry))];
  if (!analysisDone) return line('', icons.info, 'Checking the mesh…', '');
  if (geometries.some((g) => analysis[g] === null)) return line('', icons.info, 'Mesh too large to check', 'Checking is skipped for meshes with more than 6 million triangles.');
  const open = geometries.reduce((n, g) => n + (analysis[g]?.openEdges ?? 0), 0);
  const tangled = geometries.reduce((n, g) => n + (analysis[g]?.nonManifoldEdges ?? 0), 0);
  if (open || tangled) {
    const text = [open && `${open.toLocaleString('en-US')} open edge${open === 1 ? '' : 's'}`, tangled && `${tangled.toLocaleString('en-US')} bad edge${tangled === 1 ? '' : 's'}`].filter(Boolean).join(', ');
    const button = h('button', { class: 'chip', 'aria-pressed': String(showProblems), onclick: () => ((showProblems = !showProblems), stage.setProblems(showProblems), renderPanel()) }, showProblems ? 'Hide' : 'Show');
    return line('bad', icons.warn, text, 'The surface has holes or triangles that do not fit together. A slicer may need to repair it before printing.', button);
  }
  if (chosen.some((i) => model!.parts[i].stats.volume < 0)) return line('bad', icons.warn, 'Inside out', 'The surface is closed but its triangles face inwards. Most slicers fix this on import.');
  return line('good', icons.ok, 'Watertight', 'The surface is closed, so it should slice without repair.');
}

function tree(): HTMLElement {
  const m = model!;
  const box = h('div', { class: 'tree', role: 'tree', 'aria-label': 'Objects' });
  const eye = (parts: number[], name: string) => {
    const off = parts.every((i) => hiddenParts.has(i));
    return h('button', {
      class: `icon small eye${off ? ' off' : ''}`,
      html: off ? icons.eyeOff : icons.eye,
      'aria-label': `${off ? 'Show' : 'Hide'} ${name}`,
      title: `${off ? 'Show' : 'Hide'} (Alt+click: show only this)`,
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        if (e.altKey) {
          const only = m.parts.every((_, i) => hiddenParts.has(i) !== parts.includes(i));
          hiddenParts.clear();
          if (!only) m.parts.forEach((_, i) => parts.includes(i) || hiddenParts.add(i));
        } else for (const i of parts) off ? hiddenParts.delete(i) : hiddenParts.add(i);
        updateVisibility();
      },
    });
  };
  const same = (parts: number[]) => parts.length === selection.length && parts.every((i) => selection.includes(i));
  const chosen = new Set(selection);
  const lit = (parts: number[]) => same(parts) || (!!mover?.active && parts.every((i) => chosen.has(i)));
  const pick = (parts: number[], e: MouseEvent | KeyboardEvent) => {
    if (mover?.active && (e.shiftKey || e.ctrlKey || e.metaKey)) select(lit(parts) ? selection.filter((i) => !parts.includes(i)) : [...selection, ...parts]);
    else select(same(parts) ? [] : parts);
  };
  const row = (parts: number[], name: string, cls: string, note: string, before?: HTMLElement) => {
    const colors = [...new Set(parts.map((i) => (prefs.fileColors && m.parts[i].color) || prefs.color))].slice(0, 4);
    return h(
      'div',
      {
        class: `row ${cls}${lit(parts) ? ' selected' : ''}${parts.every((i) => stage.parts[i].hidden) ? ' dim' : ''}`,
        role: 'treeitem',
        tabindex: '0',
        'aria-selected': String(lit(parts)),
        title: name,
        onclick: (e: MouseEvent) => pick(parts, e),
        ondblclick: () => {
          const box = stage.partBounds(parts[0]);
          for (const i of parts) box.union(stage.partBounds(i));
          select(parts);
          stage.rig.fit(box);
        },
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === 'Enter' && e.target === e.currentTarget) pick(parts, e);
        },
      },
      before,
      h('span', { class: 'swatches' }, ...colors.map((c) => Object.assign(h('i'), { style: `background:${c}` }))),
      h('span', { class: 'ellipsis' }, name),
      note ? h('small', {}, note) : null,
      eye(parts, name),
    );
  };

  m.objects.forEach((o, index) => {
    if (hiddenPlate && o.plate !== hiddenPlate) return;
    const parts = partsOf(index);
    const note = o.printable ? '' : 'not printed';
    if (parts.length === 1) {
      box.append(row(parts, o.name, '', m.parts[parts[0]].kind === 'model' ? note : m.parts[parts[0]].kind));
      return;
    }
    const open = openObjects.has(index);
    const twist = h('button', {
      class: `twist${open ? ' open' : ''}`,
      'aria-label': open ? 'Collapse' : 'Expand',
      onclick: (e: Event) => {
        e.stopPropagation();
        open ? openObjects.delete(index) : openObjects.add(index);
        renderPanel();
      },
    });
    box.append(row(parts, o.name, '', note || `${parts.length} parts`, twist));
    if (open) for (const i of parts) box.append(row([i], m.parts[i].name, 'child', m.parts[i].kind === 'model' ? '' : m.parts[i].kind));
  });

  const head = h('div', { class: 'heading' }, h('span', {}, m.objects.length === 1 ? 'Parts' : `Objects (${m.objects.length})`));
  const used = m.plates.filter((p) => m.objects.some((o) => o.plate === p.id));
  if (used.length > 1 || hiddenPlate) {
    const plates = h('select', { 'aria-label': 'Plate', onchange: (e: Event) => setPlate(Number((e.target as HTMLSelectElement).value)) }, h('option', { value: '0' }, 'All plates'));
    for (const p of used) plates.append(h('option', { value: p.id, selected: p.id === hiddenPlate }, p.name ? `${p.id}: ${p.name}` : `Plate ${p.id}`));
    head.append(plates);
  } else if (hiddenParts.size) {
    head.append(h('button', { class: 'chip', onclick: () => (hiddenParts.clear(), updateVisibility()) }, 'Show all'));
  }
  return h('div', { class: 'tree-box' }, head, box);
}

function setPlate(plate: number): void {
  hiddenPlate = plate;
  selection = [];
  stage.setSelected([]);
  updateVisibility();
  stage.rig.fit();
}

// ==================================================================== toolbar

const toggles: [HTMLElement, () => boolean][] = [];

function tool(icon: string, label: string, key: string, onclick: (e: Event) => void, on?: () => boolean): HTMLButtonElement {
  const button = h('button', { class: 'icon', html: icon, 'aria-label': label, 'data-tip': label, 'data-key': key, onclick });
  if (on) toggles.push([button, on]);
  return button;
}

let openMenu: { menu: HTMLElement; button: HTMLElement } | null = null;
function closeMenu(): void {
  openMenu?.menu.remove();
  openMenu?.button.setAttribute('aria-expanded', 'false');
  openMenu = null;
}
function menuTool(icon: string, label: string, build: () => HTMLElement[]): HTMLElement {
  const wrap = h('div', { class: 'menu-anchor' });
  const button = tool(icon, label, '', () => {
    const mine = openMenu?.button === button;
    closeMenu();
    if (mine) return;
    const menu = h('div', { class: 'menu', role: 'menu' }, ...build());
    wrap.append(menu);
    // Keep the menu inside a narrow editor.
    const r = menu.getBoundingClientRect();
    const shift = Math.max(6 - r.left, Math.min(0, innerWidth - 6 - r.right));
    menu.style.marginLeft = `${shift}px`;
    button.setAttribute('aria-expanded', 'true');
    openMenu = { menu, button };
    menu.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  });
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  wrap.append(button);
  return wrap;
}
window.addEventListener('pointerdown', (e) => {
  if (openMenu && !openMenu.menu.parentElement!.contains(e.target as Node)) closeMenu();
});
window.addEventListener('blur', closeMenu);

const item = (label: string, key: string, run: () => void, checked?: boolean, radio = false) =>
  h(
    'button',
    {
      class: 'item',
      role: checked === undefined ? 'menuitem' : radio ? 'menuitemradio' : 'menuitemcheckbox',
      'aria-checked': checked === undefined ? undefined : String(checked),
      onclick: () => {
        closeMenu();
        run();
      },
    },
    h('span', { class: 'check', html: checked ? icons.ok : '' }),
    h('span', {}, label),
    key ? h('kbd', {}, key) : null,
  );
const separator = () => h('hr');

const MODES: [DisplayMode, string][] = [
  ['shaded', 'Shaded'],
  ['edges', 'Shaded with edges'],
  ['triangles', 'Shaded with triangles'],
  ['wireframe', 'Wireframe'],
  ['xray', 'X-ray'],
];
const COLORS = ['#8fa9c4', '#d9dce1', '#6b7078', '#e2884a', '#e3c34a', '#6fb37a', '#4fb3bf', '#c76f8e'];
const VIEW_KEYS: [ViewName, string, string][] = [['home', 'Angled', '0'], ['front', 'Front', '1'], ['back', 'Back', '2'], ['left', 'Left', '3'], ['right', 'Right', '4'], ['top', 'Top', '5'], ['bottom', 'Bottom', '6']];

function colorRow(): HTMLElement {
  const pick = (color: string) => {
    setPreference('color', color);
    if (hasFileColors()) setPreference('fileColors', false);
    renderPanel();
  };
  const custom = h('input', { type: 'color', value: prefs.color, title: 'Choose any color', 'aria-label': 'Custom color', oninput: (e: Event) => pick((e.target as HTMLInputElement).value) });
  const swatches = COLORS.map((c) => {
    const b = h('button', { class: `swatch${c === prefs.color && !(prefs.fileColors && hasFileColors()) ? ' on' : ''}`, 'aria-label': `Color ${c}`, onclick: () => (closeMenu(), pick(c)) });
    b.style.background = c;
    return b;
  });
  return h('div', { class: 'colors' }, ...swatches, custom);
}
const hasFileColors = () => !!model && (model.parts.some((p) => p.color) || model.geometries.some((g) => g.colors));

toolbar.append(
  tool(icons.fit, 'Fit to window', 'F', () => fitView()),
  menuTool(icons.views, 'Views', () => [
    ...VIEW_KEYS.map(([view, label, key]) => item(label, key, () => stage.rig.view(view))),
    separator(),
    item('Perspective', 'P', () => setPreference('perspective', !prefs.perspective), prefs.perspective),
    item('Y axis up', 'U', () => setUpAxis(tab.upAxis === 'y' ? 'z' : 'y'), tab.upAxis === 'y'),
  ]),
  menuTool(icons.display, 'Appearance', () => [
    ...MODES.map(([mode, label], i) => item(label, i === 0 ? 'W' : '', () => setPreference('mode', mode), prefs.mode === mode, true)),
    separator(),
    ...(hasFileColors() ? [item('Colors from the file', '', () => (setPreference('fileColors', !prefs.fileColors), renderPanel()), prefs.fileColors)] : []),
    colorRow(),
  ]),
  h('span', { class: 'gap' }),
  tool(icons.grid, 'Grid', 'G', () => setPreference('grid', !prefs.grid), () => prefs.grid),
  tool(icons.dimensions, 'Dimensions', 'D', () => setPreference('dimensions', !prefs.dimensions), () => prefs.dimensions),
  tool(icons.measure, 'Measure', 'M', () => setMeasuring(!overlay.measuring), () => overlay.measuring),
  ...(mover ? [tool(icons.move, 'Move objects', 'E', () => setMoving(!mover.active), () => mover.active)] : []),
  tool(icons.section, 'Cut open', 'C', () => setSection(!section), () => !!section),
  h('span', { class: 'gap' }),
  menuTool(icons.camera, 'Picture', () => [item('Copy picture', '', copyImage), item('Save picture…', '', saveImage)]),
  menuTool(icons.more, 'More', () => [
    ...(config.format === '3mf' ? [item('Export as STL…', '', exportStl)] : []),
    ...(mover ? [item('Save as…', '', () => send({ type: 'run', command: 'saveAs' }))] : []),
    ...(config.canOpenExternally ? [item('Open in another app', '', () => send({ type: 'openExternally' }))] : []),
    item('Information panel', 'I', () => setPanel(!panelVisible()), panelVisible()),
    item('Keyboard and mouse help', '?', showHelp),
  ]),
);

// ==================================================================== tools

function fitView(): void {
  if (selection.length) {
    const box = stage.partBounds(selection[0]);
    for (const i of selection) box.union(stage.partBounds(i));
    stage.rig.fit(box);
  } else stage.rig.fit();
}

/** The bar above the toolbar belongs to one tool at a time. */
function setMoving(on: boolean): void {
  if (!mover || !model) return;
  if (on && !mover.possible) {
    toast('This file does not say where its objects stand, so they cannot be moved.');
    return;
  }
  if (on) {
    if (overlay.measuring) setMeasuring(false);
    if (section) setSection(false);
    if (tab.upAxis === 'y') setUpAxis('z');
  }
  mover.setActive(on);
  app.classList.toggle('moving', on);
  if (!on) renderBar();
  applyPreferences();
  stage.rig.fit();
  canvas.focus({ preventScroll: true });
}

function setMeasuring(on: boolean): void {
  if (on && mover?.active) setMoving(false);
  if (on) setSection(section, false);
  overlay.measuring = on;
  if (!on) overlay.clear();
  app.classList.toggle('measuring', on);
  applyPreferences();
  renderBar();
}

let section: { axis: 0 | 1 | 2; at: number; flip: boolean } | null = null;
function setSection(on: unknown, bars = true): void {
  if (on && mover?.active) setMoving(false);
  if (on && !section) section = { axis: 1, at: 0.5, flip: true };
  else if (!on) section = null;
  if (bars && on && overlay.measuring) setMeasuring(false);
  updateSection();
  applyPreferences();
  renderBar();
}

/** File axes to world axes, with the direction flipped where Y up turns one around. */
function worldAxis(file: 0 | 1 | 2): { axis: 0 | 1 | 2; reversed: boolean } {
  if (tab.upAxis === 'z' || file === 0) return { axis: file, reversed: false };
  return file === 1 ? { axis: 2, reversed: false } : { axis: 1, reversed: true };
}

function sectionPosition(): number {
  const { axis, reversed } = worldAxis(section!.axis);
  const lo = stage.bounds.min.getComponent(axis);
  const hi = stage.bounds.max.getComponent(axis);
  // A hair of margin so both slider ends clear the surface.
  const pad = (hi - lo) * 0.0005;
  const t = reversed ? 1 - section!.at : section!.at;
  return lo - pad + (hi - lo + pad * 2) * t;
}

function updateSection(): void {
  if (!section) {
    stage.setSection(null);
    return;
  }
  const { axis, reversed } = worldAxis(section.axis);
  stage.setSection({ axis, at: sectionPosition(), flip: section.flip !== reversed });
  const value = bar.querySelector('output');
  if (value) value.textContent = len(sectionPosition() * (reversed ? -1 : 1));
}

function renderBar(): void {
  if (mover?.active) return;
  if (section && !overlay.measuring) {
    const s = section;
    const axes = (['X', 'Y', 'Z'] as const).map((name, i) =>
      h('button', { class: `chip axis-${name.toLowerCase()}`, 'aria-pressed': String(s.axis === i), title: `Cut along ${name}`, onclick: () => ((s.axis = i as 0 | 1 | 2), updateSection(), renderBar()) }, name),
    );
    const slider = h('input', { type: 'range', min: 0, max: 1, step: 0.001, value: s.at, 'aria-label': 'Position of the cut', oninput: (e: Event) => ((s.at = Number((e.target as HTMLInputElement).value)), updateSection()) });
    bar.replaceChildren(
      ...axes,
      slider,
      h('output', {}, ''),
      h('button', { class: 'icon small', html: icons.flip, 'aria-label': 'Show the other half', title: 'Show the other half', onclick: () => ((s.flip = !s.flip), updateSection()) }),
      h('button', { class: 'icon small', html: icons.close, 'aria-label': 'Close', title: 'Close (C)', onclick: () => setSection(false) }),
    );
    updateSection();
    bar.hidden = false;
  } else if (overlay.measuring) {
    bar.replaceChildren(
      h('span', {}, 'Click two points. Corners and edges snap.'),
      h('button', { class: 'chip', onclick: () => overlay.clear() }, 'Clear'),
      h('button', { class: 'icon small', html: icons.close, 'aria-label': 'Close', title: 'Close (M)', onclick: () => setMeasuring(false) }),
    );
    bar.hidden = false;
  } else bar.hidden = true;
}

async function saveImage(): Promise<void> {
  if (!model) return;
  const blob = await stage.snapshot();
  send({ type: 'save', kind: 'png', bytes: new Uint8Array(await blob.arrayBuffer()) });
}

async function copyImage(): Promise<void> {
  if (!model) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': stage.snapshot() })]);
    toast('Picture copied');
  } catch {
    toast('The picture could not be copied. Use "Save picture" instead.');
  }
}

async function copyText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast(text);
  }
}

function exportStl(): void {
  if (!model) return;
  const parts = model.parts.map((_, i) => i).filter((i) => !stage.parts[i].hidden && model!.parts[i].kind === 'model');
  if (parts.length) send({ type: 'save', kind: 'stl', bytes: toBinaryStl(model, parts) });
  else toast('Everything is hidden, so there is nothing to export.');
}

function showHelp(): void {
  const rows: [string, string][] = [
    ['Drag', 'Turn the model'],
    ['Right-drag or Shift+drag', 'Move it'],
    ['Scroll or pinch', 'Zoom to the pointer'],
    ['Double-click', 'Center on that point'],
    ['Arrow keys, + and −', 'Turn and zoom'],
    ['F', 'Fit to window'],
    ['0 – 6', 'Angled, front, back, left, right, top, bottom'],
    ['W', 'Next appearance'],
    ['G  D  I', 'Grid, dimensions, information'],
    ['M', 'Measure'],
    ['C', 'Cut open'],
    ['P  U', 'Perspective, Y axis up'],
    ['H', 'Hide the selection, or show everything again'],
    ['Esc', 'Step back'],
  ];
  const moving: [string, string][] = [
    ['E', 'Start or stop moving objects'],
    ['Drag an object', 'Move it. Shift keeps it straight'],
    ['Shift+click', 'Select more objects'],
    ['Arrow keys', 'Move by 1 mm, with Shift by 10 mm'],
    ['R', 'Turn by 90°, with Shift the other way'],
    ['A', 'Arrange all'],
  ];
  const table = (list: [string, string][]) => h('dl', {}, ...list.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
  const dialog = h('dialog', { class: 'help', 'aria-label': 'Keyboard and mouse help' }, h('h2', {}, 'Keyboard and mouse'), table(rows), mover && h('h2', {}, 'Moving objects'), mover && table(moving), h('button', { class: 'primary', onclick: () => dialog.close() }, 'Close'));
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', (e) => e.target === dialog && dialog.close());
  app.append(dialog);
  dialog.showModal();
}

let toastTimer = 0;
function toast(text: string): void {
  toastBox.textContent = text;
  toastBox.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastBox.classList.remove('on'), 2600);
}

// ==================================================================== keyboard

window.addEventListener('keydown', (e) => {
  // Undo or save may follow, and should include what the arrow keys just did.
  if (e.key === 'Control' || e.key === 'Meta') mover?.flush();
  if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
  const target = e.target as HTMLElement;
  const typing = target.matches('input, select, textarea');
  if (e.key === 'Escape') {
    if (openMenu) closeMenu();
    else if (overlay.measuring) overlay.cancel() || setMeasuring(false);
    else if (mover?.active) mover.escape() || setMoving(false);
    else if (selection.length) select([]);
    else if (section) setSection(false);
    return;
  }
  if (openMenu && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    const items = [...openMenu.menu.querySelectorAll<HTMLElement>('button, input')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    e.preventDefault();
    return;
  }
  if (typing || !model) return;
  if (mover?.key(e)) {
    e.preventDefault();
    return;
  }
  const rig = stage.rig;
  const step = Math.PI / 12;
  const view = VIEW_KEYS.find(([, , key]) => key === e.key);
  if (view && view[0] in VIEWS) rig.view(view[0]);
  else
    switch (e.key.length === 1 ? e.key.toLowerCase() : e.key) {
      case 'f': fitView(); break;
      case 'w': {
        const at = MODES.findIndex(([m]) => m === prefs.mode);
        const [mode, label] = MODES[(at + (e.shiftKey ? MODES.length - 1 : 1)) % MODES.length];
        setPreference('mode', mode);
        toast(label);
        break;
      }
      case 'g': setPreference('grid', !prefs.grid); break;
      case 'd': setPreference('dimensions', !prefs.dimensions); break;
      case 'i': setPanel(!panelVisible()); break;
      case 'p': setPreference('perspective', !prefs.perspective); toast(prefs.perspective ? 'Perspective' : 'No perspective'); break;
      case 'u': setUpAxis(tab.upAxis === 'y' ? 'z' : 'y'); break;
      case 'm': setMeasuring(!overlay.measuring); break;
      case 'c': setSection(!section); break;
      case 'e': setMoving(!mover?.active); break;
      case 'h':
        if (selection.length) for (const i of selection) hiddenParts.add(i);
        else hiddenParts.clear();
        selection = [];
        stage.setSelected([]);
        updateVisibility();
        break;
      case '?': showHelp(); break;
      case '+': case '=': rig.zoom(0.8); break;
      case '-': rig.zoom(1.25); break;
      case 'ArrowLeft': rig.orbit(-step, 0); break;
      case 'ArrowRight': rig.orbit(step, 0); break;
      case 'ArrowUp': rig.orbit(0, -step); break;
      case 'ArrowDown': rig.orbit(0, step); break;
      default: return;
    }
  e.preventDefault();
});

// ==================================================================== theme and host

function applyTheme(): void {
  const style = getComputedStyle(document.body);
  const foreground = style.getPropertyValue('--vscode-editor-foreground').trim() || '#ccc';
  const light = document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
  stage.setTheme(new Color(light ? '#1c2430' : '#0b0f14'), new Color().setStyle(foreground));
}
new MutationObserver(applyTheme).observe(document.body, { attributes: true, attributeFilter: ['class'] });
new MutationObserver(applyTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

const commands: Record<ViewerCommand, () => void> = {
  fit: fitView,
  saveImage: () => void saveImage(),
  copyImage: () => void copyImage(),
  exportStl,
  measure: () => setMeasuring(!overlay.measuring),
  section: () => setSection(!section),
  togglePanel: () => setPanel(!panelVisible()),
  move: () => setMoving(!mover?.active),
  arrange: () => {
    if (!mover?.active) setMoving(true);
    if (mover?.active) mover.arrange();
  },
};

window.addEventListener('message', ({ data }: MessageEvent<ToPage>) => {
  switch (data.type) {
    case 'reading':
      if (!model) showProgress(`Reading ${units.fileSize(data.size)}`, 0);
      break;
    case 'load':
      load(data.bytes, data.reload);
      break;
    case 'failed':
      fail(data.message, data.hint);
      break;
    case 'deleted':
      if (model) toast('The file was deleted. Still showing its last version.');
      break;
    case 'layout':
      mover?.apply(data.matrices, data.dirty);
      break;
    case 'saved':
      mover?.saved();
      toast('Saved');
      break;
    case 'conflict':
      toast('Another program changed this file. Your moves are kept until you save or revert.');
      break;
    case 'camera':
      if (!model) break;
      // Two versions opened side by side both take the wider of their first views.
      if (data.first && data.camera.height <= stage.rig.height) send({ type: 'camera', camera: stage.rig.state, first: false });
      else stage.rig.state = data.camera;
      break;
    case 'command':
      commands[data.command]?.();
      break;
  }
});

applyTheme();
applyPreferences();
send({ type: 'ready' });
