type Child = Node | string | null | undefined | false;

/** Creates an element: h('button', { class: 'x', onclick: fn }, 'text'). */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'html') el.innerHTML = v as string;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

const svg = (body: string) => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const CUBE = '<path d="M8 1.8 13.5 5v6L8 14.2 2.5 11V5z"/><path d="M2.5 5 8 8.2 13.5 5M8 8.2v6"/>';

export const icons = {
  fit: svg('<path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5"/><rect x="5.2" y="5.2" width="5.6" height="5.6" rx=".6"/>'),
  views: svg(CUBE),
  display: svg('<circle cx="8" cy="8" r="5.8"/><path d="M8 2.2a5.8 5.8 0 0 1 0 11.6z" fill="currentColor" stroke="none"/>'),
  dimensions: svg('<path d="M2 4.5v7M14 4.5v7M2.4 8h11.2M4.4 6 2.4 8l2 2M11.6 6l2 2-2 2"/>'),
  grid: svg('<path d="M2.5 2.5h11v11h-11zM2.5 6.2h11M2.5 9.8h11M6.2 2.5v11M9.8 2.5v11"/>'),
  section: svg('<path d="M8 1.8 13.5 5v6L8 14.2z" fill="currentColor" fill-opacity=".45"/><path d="M8 1.8 2.5 5v6L8 14.2" stroke-dasharray="1.6 1.8"/><path d="M8 .8v14.4"/>'),
  measure: svg('<path d="m1.8 10.8 9-9 3.4 3.4-9 9zM4.2 8.4l1.5 1.5M6.4 6.2 8.6 8.4M8.6 4l1.5 1.5"/>'),
  camera: svg('<path d="M2 5h2.6l1-1.7h4.8l1 1.7H14v8H2z"/><circle cx="8" cy="8.8" r="2.3"/>'),
  more: svg('<g fill="currentColor" stroke="none"><circle cx="3" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="13" cy="8" r="1.2"/></g>'),
  help: svg('<circle cx="8" cy="8" r="6"/><path d="M6.2 6.3a1.8 1.8 0 1 1 2.6 1.6c-.5.3-.8.6-.8 1.2M8 11.4v.1"/>'),
  eye: svg('<path d="M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="1.9"/>'),
  eyeOff: svg('<path d="M3 3l10 10M6.3 4.1A6 6 0 0 1 8 3.8C12 3.8 14.5 8 14.5 8a12 12 0 0 1-1.9 2.3M4 5.2A12 12 0 0 0 1.500 8S4 12.200 8 12.200a6 6 0 0 0 2.400-.5"/>'),
  move: svg('<path d="M8 1.500v13M1.500 8h13M6 3.500l2-2 2 2M6 12.500l2 2 2-2M3.500 6l-2 2 2 2M12.500 6l2 2-2 2"/>'),
  undo: svg('<path d="M5.500 3 2.500 6l3 3M2.500 6h7a3.700 3.700 0 0 1 0 7.400H6"/>'),
  redo: svg('<path d="m10.500 3 3 3-3 3M13.500 6h-7a3.700 3.700 0 0 0 0 7.400H10"/>'),
  turnLeft: svg('<path d="M3 8a5 5 0 1 0 1.700-3.700M4.700 1.300v3.200h3.200"/>'),
  turnRight: svg('<path d="M13 8a5 5 0 1 1-1.700-3.700M11.300 1.300v3.200H8.100"/>'),
  close: svg('<path d="m4 4 8 8M12 4l-8 8"/>'),
  info: svg('<circle cx="8" cy="8" r="6"/><path d="M8 7.300v3.700M8 4.900v.1"/>'),
  ok: svg('<path d="m3.500 8.500 3 3 6-7"/>'),
  warn: svg('<path d="M8 2.200 14.500 13.500h-13zM8 6.500v3.300M8 11.600v.1"/>'),
  flip: svg('<path d="M3 5.500h9.500M10 3l2.500 2.500L10 8M13 10.500H3.500M6 8l-2.500 2.500L6 13"/>'),
  collapse: svg('<path d="m10 4-4 4 4 4"/>'),
};
