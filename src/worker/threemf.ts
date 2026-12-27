import { unzipSync } from 'fflate';
import { IDENTITY, multiply, parseTransform, type Placement } from '../package/placement';
import { FloatBuffer, IntBuffer, rejectPlaceholders } from './bytes';
import { decodePaint } from './paint';
import { assignPlates } from './plates';
import { partStats } from './stats';
import { BedData, GeometryData, GeometryGroup, ModelData, ModelError, PartKind, ProgressFn, TextureData, Wrap } from './types';
import { XmlReader } from './xml';

const UNITS: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };
/** Used when a slicer refers to a filament number but the file has no color for it. */
const FILAMENTS = ['#4a9eda', '#f0913a', '#5bb974', '#d9596c', '#a98be0', '#e3c34a', '#4fc1b8', '#c98a63'];
const MAX_PARTS = 20_000;

type Outline = [number, number][];
type RGB = [number, number, number];

type Property =
  | { kind: 'colors'; colors: (RGB | undefined)[] }
  | { kind: 'texture'; texture: number; uvs: [number, number][] }
  | { kind: 'composite'; base: number; indices: number[]; mixes: number[][] }
  | { kind: 'multi'; pids: number[]; blends: string[]; rows: number[][] };

interface Resolved {
  color?: RGB;
  texture?: number;
  uv?: [number, number];
}

interface Component {
  path: string;
  id: number;
  matrix: number[];
}

interface Mesh {
  vertices: FloatBuffer;
  triangles: IntBuffer;
  /** pid, p1, p2, p3 per triangle; allocated once a triangle uses them. */
  properties?: Int32Array;
  paint: Map<number, string>;
  beams: number[]; // v1, v2, r1, r2 ...
}

interface Obj {
  id: number;
  name: string;
  type: string;
  pid: number;
  pindex: number;
  mesh?: Mesh;
  components: Component[];
}

interface ModelPart {
  path: string;
  unit: string;
  objects: Map<number, Obj>;
  properties: Map<number, Property>;
  metadata: Map<string, string>;
  build: { path: string; id: number; matrix: number[]; printable: boolean }[];
}

interface VolumeConfig {
  name?: string;
  kind: PartKind;
  extruder: number;
  first?: number;
  last?: number;
}
interface ObjectConfig {
  name?: string;
  extruder: number;
  parts: Map<number, VolumeConfig>; // Bambu / Orca: by component object id
  ranges: VolumeConfig[]; // Prusa: by triangle range
}

/** File access that forgives case, slashes and escaping, all of which exporters get wrong. */
class Archive {
  private readonly entries = new Map<string, { name: string; size: number }>();

  constructor(private readonly bytes: Uint8Array) {
    try {
      unzipSync(bytes, {
        filter: (f) => {
          this.entries.set(key(f.name), { name: f.name, size: f.originalSize });
          // Names without the UTF-8 flag come back as Latin-1.
          if (/[\x80-\xff]/.test(f.name)) {
            const fixed = new TextDecoder().decode(Uint8Array.from(f.name, (c) => c.charCodeAt(0)));
            if (!this.entries.has(key(fixed))) this.entries.set(key(fixed), { name: f.name, size: f.originalSize });
          }
          return false;
        },
      });
    } catch {
      throw new ModelError('This 3MF file is damaged', 'A 3MF file is a ZIP archive, and this one cannot be opened. It may not have finished downloading or saving.');
    }
  }

  has(path: string): boolean {
    return this.entries.has(key(path));
  }

  get names(): string[] {
    return [...this.entries.keys()];
  }

  read(path: string): Uint8Array | undefined {
    const entry = this.entries.get(key(path));
    if (!entry) return undefined;
    if (entry.size > 2_000_000_000) throw new ModelError('This 3MF file is too large to show', `"${entry.name}" unpacks to ${(entry.size / 1e9).toFixed(1)} GB.`);
    try {
      return unzipSync(this.bytes, { filter: (f) => f.name === entry.name })[entry.name];
    } catch {
      throw new ModelError('This 3MF file is damaged', `"${entry.name}" inside the archive cannot be unpacked.`);
    }
  }

  /** The name exactly as the archive spells it. */
  nameOf(path: string): string {
    return this.entries.get(key(path))?.name ?? path;
  }

  readText(path: string): string | undefined {
    const data = this.read(path);
    return data && new TextDecoder().decode(data);
  }
}

function key(path: string): string {
  let p = path.replace(/\\/g, '/').replace(/^\/+/, '');
  try {
    p = decodeURIComponent(p);
  } catch {
    // a literal % in the name
  }
  return p.toLowerCase();
}

export function parse3mf(bytes: Uint8Array, progress: ProgressFn): ModelData {
  rejectPlaceholders(bytes);
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new ModelError('This is not a 3MF file', 'A 3MF file is a ZIP archive, and this file is something else.');
  progress('Unpacking', 0);
  return new Loader(new Archive(bytes), progress).load();
}

class Loader {
  private readonly models = new Map<string, ModelPart>();
  private readonly notices = new Set<string>();
  private readonly textures: TextureData[] = [];
  private readonly textureIndex = new Map<string, number>();
  private readonly geometries: GeometryData[] = [];
  private readonly geometryCache = new Map<string, number>();
  private filaments: string[] = [];
  private config = new Map<number, ObjectConfig>();
  private readonly plates: { id: number; name: string; members: [number, number][] }[] = [];
  /** The printer's plate and the areas on it that must stay free, in millimetres. */
  private plateShape: Outline = [];
  private blocked: Outline = [];

  constructor(
    private readonly zip: Archive,
    private readonly progress: ProgressFn,
  ) {}

  load(): ModelData {
    const rootPath = this.findRoot();
    const root = this.model(rootPath);
    const settings = this.readSlicerFiles();
    const unitToMm = UNITS[root.unit] ?? 1;

    const objects: ModelData['objects'] = [];
    const parts: ModelData['parts'] = [];
    let build = root.build;
    const placement: Placement | undefined = build.length ? { entry: this.zip.nameOf(rootPath), items: build.map((b) => ({ objectId: b.id, matrix: b.matrix })) } : undefined;
    if (build.length === 0) {
      const used = new Set<number>();
      for (const o of root.objects.values()) for (const c of o.components) if (key(c.path) === key(rootPath)) used.add(c.id);
      build = [...root.objects.keys()].filter((id) => !used.has(id)).map((id) => ({ path: rootPath, id, matrix: IDENTITY, printable: true }));
      if (build.some((b) => root.objects.get(b.id)?.mesh?.triangles.length)) this.notices.add('Nothing in this file is placed for printing, so all of its objects are shown.');
    }

    const instances = new Map<number, number>();
    build.forEach((item, i) => {
      this.progress('Building the scene', i / build.length);
      const object = this.lookup(item.path, item.id);
      if (!object) return;
      const config = this.config.get(item.id);
      const instance = instances.get(item.id) ?? 0;
      instances.set(item.id, instance + 1);
      const name = config?.name || object.name || `Object ${objects.length + 1}`;
      const plate = this.plates.find((p) => p.members.some(([o, n]) => o === item.id && n === instance));
      const before = parts.length;
      this.flatten(item.path, object, item.matrix, IDENTITY, config, objects.length, parts, 0);
      if (parts.length === before) return;
      const added = parts.slice(before);
      if (added.length === 1) added[0].name = name;
      objects.push({ name: instance ? `${name} (${instance + 1})` : name, item: placement ? i : undefined, plate: plate?.id, printable: item.printable });
    });

    if (parts.length === 0) this.failEmpty();
    const beds = this.beds(unitToMm);
    if (beds.length) assignPlates(objects, parts, beds);

    return {
      geometries: this.geometries,
      parts,
      objects,
      plates: this.plates.map(({ id, name }) => ({ id, name })),
      beds,
      placement,
      sliced: this.zip.names.some((n) => /^metadata\/plate_\d+\.gcode$/.test(n)),
      textures: this.textures,
      unitToMm,
      info: this.info(root, settings),
      notices: [...this.notices],
    };
  }

  // ---------------------------------------------------------------- package

  private findRoot(): string {
    const rels = this.zip.read('_rels/.rels');
    if (rels) {
      const xml = new XmlReader(rels);
      for (let e = xml.next(); e !== 'end'; e = xml.next()) {
        if (e === 'open' && xml.is('Relationship') && /3dmodel$/i.test(xml.attr('Type') ?? '')) {
          const target = xml.attr('Target') ?? '';
          if (this.zip.has(target)) return target;
        }
      }
    }
    const model = this.zip.has('3D/3dmodel.model') ? '3D/3dmodel.model' : this.zip.names.find((n) => n.endsWith('.model'));
    if (model) return model;
    if (this.zip.names.some((n) => n.startsWith('secure/'))) throw new ModelError('This 3MF file is encrypted', 'Its contents can only be opened with the key of the person or printer it was made for.');
    return this.failEmpty();
  }

  private failEmpty(): never {
    const preview = this.zip.names.find((n) => /^metadata\/plate_1\.png$/.test(n)) ?? this.zip.names.find((n) => /^metadata\/(thumbnail|plate_\d+)\.png$/.test(n));
    const bytes = preview && this.zip.read(preview);
    const thumbnail = bytes ? { mime: 'image/png', bytes } : undefined;
    if (this.zip.names.some((n) => n.endsWith('.gcode'))) {
      throw new ModelError('This file holds sliced G-code, not a 3D model', 'It was exported for the printer. Open the original project to see the model.', thumbnail);
    }
    if (!this.zip.names.some((n) => n.endsWith('.model'))) throw new ModelError('There is no 3D model in this file', 'It is a ZIP archive, but not a 3MF package.');
    throw new ModelError('There are no objects in this 3MF file', 'The file is valid, but contains no geometry.', thumbnail);
  }

  private model(path: string): ModelPart {
    const k = key(path);
    let part = this.models.get(k);
    if (!part) {
      const data = this.zip.read(path);
      if (!data) {
        this.notices.add(`A part of the model is missing from the file: ${path}`);
        part = { path, unit: 'millimeter', objects: new Map(), properties: new Map(), metadata: new Map(), build: [] };
      } else part = this.parseModel(path, data);
      this.models.set(k, part);
    }
    return part;
  }

  private lookup(path: string, id: number): Obj | undefined {
    const object = this.model(path).objects.get(id);
    if (!object) this.notices.add(`The file refers to an object that does not exist (id ${id}).`);
    return object;
  }

  // ---------------------------------------------------------------- model XML

  private parseModel(path: string, data: Uint8Array): ModelPart {
    const xml = new XmlReader(data);
    const part: ModelPart = { path, unit: 'millimeter', objects: new Map(), properties: new Map(), metadata: new Map(), build: [] };
    const texturesById = new Map<number, number>();
    let object: Obj | undefined;
    let mesh: Mesh | undefined;
    let property: Property | undefined;
    let beamRadius = 1;
    let meta: { name: string; start: number } | undefined;
    let sawModel = false;
    let nextReport = 0;

    for (let e = xml.next(); e !== 'end'; e = xml.next()) {
      if (e === 'close') {
        if (meta && xml.is('metadata')) {
          part.metadata.set(meta.name, xml.text(meta.start, xml.tagStart).trim());
          meta = undefined;
        } else if (xml.is('object')) object = mesh = undefined;
        continue;
      }
      // The two elements that make up almost the whole file come first.
      if (mesh && xml.is('vertex')) {
        mesh.vertices.push3(xml.num('x', 0), xml.num('y', 0), xml.num('z', 0));
        continue;
      }
      if (mesh && xml.is('triangle')) {
        this.triangle(xml, mesh);
        if (xml.pos > nextReport) {
          this.progress('Reading the mesh', xml.pos / xml.b.length);
          nextReport = xml.pos + 8_000_000;
        }
        continue;
      }

      switch (xml.name) {
        case 'model':
          sawModel = true;
          part.unit = xml.attr('unit') ?? 'millimeter';
          this.checkExtensions(xml.rawTag(), xml.attr('requiredextensions') ?? '');
          break;
        case 'metadata':
          if (!object && !xml.selfClosing) meta = { name: xml.attr('name') ?? '', start: xml.tagEnd };
          break;
        case 'object':
          object = {
            id: xml.num('id', -1),
            name: xml.attr('name') ?? '',
            type: xml.attr('type') ?? 'model',
            pid: xml.num('pid', -1),
            pindex: xml.num('pindex', 0),
            components: [],
          };
          part.objects.set(object.id, object);
          if (xml.selfClosing) object = undefined;
          break;
        case 'mesh':
          if (object) object.mesh = mesh = { vertices: new FloatBuffer(3072), triangles: new IntBuffer(3072), paint: new Map(), beams: [] };
          break;
        case 'component':
          object?.components.push({ path: xml.attr('path') ?? path, id: xml.num('objectid', -1), matrix: parseTransform(xml.attr('transform')) });
          break;
        case 'item':
          part.build.push({
            path: xml.attr('path') ?? path,
            id: xml.num('objectid', -1),
            matrix: parseTransform(xml.attr('transform')),
            printable: xml.attr('printable') !== '0',
          });
          break;

        case 'basematerials':
        case 'colorgroup':
          part.properties.set(xml.num('id', -1), (property = { kind: 'colors', colors: [] }));
          break;
        case 'base':
          if (property?.kind === 'colors') property.colors.push(hexToRgb(xml.attr('displaycolor')));
          break;
        case 'color':
          if (property?.kind === 'colors') property.colors.push(hexToRgb(xml.attr('color')));
          break;
        case 'texture2d':
          texturesById.set(xml.num('id', -1), this.texture(xml));
          break;
        case 'texture2dgroup':
          part.properties.set(xml.num('id', -1), (property = { kind: 'texture', texture: texturesById.get(xml.num('texid', -1)) ?? -1, uvs: [] }));
          break;
        case 'tex2coord':
          if (property?.kind === 'texture') property.uvs.push([xml.num('u', 0), xml.num('v', 0)]);
          break;
        case 'compositematerials':
          part.properties.set(xml.num('id', -1), (property = { kind: 'composite', base: xml.num('matid', -1), indices: numbers(xml.attr('matindices')), mixes: [] }));
          break;
        case 'composite':
          if (property?.kind === 'composite') property.mixes.push(numbers(xml.attr('values')));
          break;
        case 'multiproperties':
          part.properties.set(xml.num('id', -1), (property = { kind: 'multi', pids: numbers(xml.attr('pids')), blends: (xml.attr('blendmethods') ?? '').split(/\s+/), rows: [] }));
          break;
        case 'multi':
          if (property?.kind === 'multi') property.rows.push(numbers(xml.attr('pindices')));
          break;

        case 'beamlattice':
          beamRadius = xml.num('radius', 1);
          this.notices.add('Beam lattices are drawn as simple rods, so their volume is approximate.');
          break;
        case 'beam':
          if (mesh) {
            const r1 = xml.num('r1', beamRadius);
            mesh.beams.push(xml.num('v1', 0), xml.num('v2', 0), r1, xml.num('r2', r1));
          }
          break;
      }
    }
    if (!sawModel) throw new ModelError('This 3MF file is damaged', `"${path}" inside the archive is not a 3MF model.`);
    return part;
  }

  private triangle(xml: XmlReader, mesh: Mesh): void {
    const index = mesh.triangles.length / 3;
    mesh.triangles.push3(xml.num('v1', 0), xml.num('v2', 0), xml.num('v3', 0));
    const p1 = xml.num('p1', -1);
    const pid = xml.num('pid', -1);
    if (p1 >= 0 || pid >= 0) {
      if (!mesh.properties) mesh.properties = new Int32Array(4096).fill(-1);
      if ((index + 1) * 4 > mesh.properties.length) {
        const next = new Int32Array(Math.max(mesh.properties.length * 2, (index + 1) * 8)).fill(-1);
        next.set(mesh.properties);
        mesh.properties = next;
      }
      mesh.properties.set([pid, p1, xml.num('p2', p1), xml.num('p3', p1)], index * 4);
    }
    const paint = xml.attr('paint_color') ?? xml.attr('mmu_segmentation');
    if (paint) mesh.paint.set(index, paint);
  }

  private checkExtensions(tag: string, required: string): void {
    const known = /core|material|production|slice|beamlattice|trianglesets/;
    for (const prefix of required.split(/\s+/).filter(Boolean)) {
      const uri = new RegExp(`xmlns:${prefix.replace(/\W/g, '')}\\s*=\\s*["']([^"']*)`).exec(tag)?.[1] ?? prefix;
      if (!known.test(uri)) this.notices.add(`This file uses a 3MF extension that is not supported (${uri}). Something may be missing from the view.`);
    }
  }

  private texture(xml: XmlReader): number {
    const path = xml.attr('path') ?? '';
    const wrapU = (xml.attr('tilestyleu') ?? 'wrap') as Wrap;
    const wrapV = (xml.attr('tilestylev') ?? 'wrap') as Wrap;
    const nearest = xml.attr('filter') === 'nearest';
    const id = [key(path), wrapU, wrapV, nearest].join('|');
    let index = this.textureIndex.get(id);
    if (index === undefined) {
      const bytes = this.zip.read(path);
      if (!bytes) {
        this.notices.add(`A texture is missing from the file: ${path}`);
        index = -1;
      } else index = this.textures.push({ bytes, mime: xml.attr('contenttype') ?? 'image/png', wrapU, wrapV, nearest }) - 1;
      this.textureIndex.set(id, index);
    }
    return index;
  }

  // ---------------------------------------------------------------- slicer files

  private readSlicerFiles(): [string, string][] {
    const info: [string, string][] = [];
    const add = (label: string, value: unknown) => {
      const text = Array.isArray(value) ? [...new Set(value.filter(Boolean))].join(', ') : value;
      if (typeof text === 'string' && text.trim()) info.push([label, text.trim()]);
    };

    const project = this.zip.readText('Metadata/project_settings.config');
    if (project) {
      try {
        const json = JSON.parse(project) as Record<string, unknown>;
        if (Array.isArray(json.filament_colour)) this.filaments = json.filament_colour.map(String);
        this.plateShape = outline(json.printable_area);
        this.blocked = outline(json.bed_exclude_area);
        add('Printer', json.printer_model);
        add('Filament', json.filament_type);
        if (json.layer_height) add('Layer height', `${json.layer_height} mm`);
      } catch {
        // Settings are a bonus; the model does not depend on them.
      }
    }
    const prusa = this.zip.readText('Metadata/Slic3r_PE.config');
    if (prusa) {
      const values = new Map<string, string>();
      for (const m of prusa.matchAll(/^; (\w+) = (.*)$/gm)) values.set(m[1], m[2].trim());
      const list = (k: string) => (values.get(k) ?? '').split(';').map((s) => s.replace(/"/g, '').trim());
      const extruder = list('extruder_colour');
      const filament = list('filament_colour');
      this.filaments = Array.from({ length: Math.max(extruder.length, filament.length) }, (_, i) => extruder[i] || filament[i] || '');
      this.plateShape = outline(values.get('bed_shape')?.split(','));
      add('Printer', values.get('printer_model'));
      add('Filament', list('filament_type'));
      if (values.get('layer_height')) add('Layer height', `${values.get('layer_height')} mm`);
    }

    this.readObjectConfig('Metadata/model_settings.config');
    this.readObjectConfig('Metadata/Slic3r_PE_model.config');
    return info;
  }

  /** Slicers lay plates out in rows, a fifth of a plate apart, with as many columns as rows or one more. */
  private beds(unitToMm: number): BedData[] {
    if (this.plateShape.length < 3) return [];
    const xs = this.plateShape.map((p) => p[0]);
    const ys = this.plateShape.map((p) => p[1]);
    const strideX = (Math.max(...xs) - Math.min(...xs)) * 1.2;
    const strideY = (Math.max(...ys) - Math.min(...ys)) * 1.2;
    const count = Math.max(1, this.plates.length);
    const columns = Math.ceil(Math.sqrt(count));
    return Array.from({ length: count }, (_, i) => {
      const x = (i % columns) * strideX;
      const y = 0 - Math.floor(i / columns) * strideY;
      const place = (outline: Outline) => outline.map(([a, b]): [number, number] => [(a + x) / unitToMm, (b + y) / unitToMm]);
      return { plate: this.plates[i]?.id ?? 1, origin: [x / unitToMm, y / unitToMm], outline: place(this.plateShape), blocked: this.blocked.length > 2 ? place(this.blocked) : undefined };
    });
  }

  private readObjectConfig(path: string): void {
    const data = this.zip.read(path);
    if (!data) return;
    const xml = new XmlReader(data);
    let object: ObjectConfig | undefined;
    let volume: VolumeConfig | undefined;
    let plate: (typeof this.plates)[number] | undefined;
    let member: [number, number] | undefined;
    for (let e = xml.next(); e !== 'end'; e = xml.next()) {
      if (e === 'close') {
        if (xml.is('object')) object = undefined;
        else if (xml.is('part') || xml.is('volume')) volume = undefined;
        else if (xml.is('plate')) plate = undefined;
        else if (xml.is('model_instance')) {
          if (member && plate) plate.members.push(member);
          member = undefined;
        }
        continue;
      }
      switch (xml.name) {
        case 'object':
          this.config.set(xml.num('id', -1), (object = { extruder: 0, parts: new Map(), ranges: [] }));
          break;
        case 'part':
          volume = { kind: volumeKind(xml.attr('subtype')), extruder: 0 };
          object?.parts.set(xml.num('id', -1), volume);
          break;
        case 'volume':
          volume = { kind: 'model', extruder: 0, first: xml.num('firstid', 0), last: xml.num('lastid', -1) };
          object?.ranges.push(volume);
          break;
        case 'plate':
          this.plates.push((plate = { id: this.plates.length + 1, name: '', members: [] }));
          break;
        case 'model_instance':
          member = [-1, 0];
          break;
        case 'metadata': {
          const k = xml.attr('key');
          const value = xml.attr('value') ?? '';
          if (member) {
            if (k === 'object_id') member[0] = Number(value);
            else if (k === 'instance_id') member[1] = Number(value);
          } else if (plate) {
            if (k === 'plater_id') plate.id = Number(value) || plate.id;
            else if (k === 'plater_name') plate.name = value;
          } else {
            const target = volume ?? object;
            if (!target) break;
            if (k === 'name') target.name = value;
            else if (k === 'extruder') target.extruder = Number(value) || 0;
            else if (k === 'volume_type' && volume) volume.kind = volumeKind(value);
            else if (k === 'modifier' && volume && value === '1') volume.kind = 'modifier';
          }
          break;
        }
      }
    }
  }

  private filamentColor(extruder: number): string {
    const own = this.filaments[extruder - 1];
    return (own && hexToRgb(own) && own.slice(0, 7)) || FILAMENTS[(extruder - 1) % FILAMENTS.length];
  }

  private info(root: ModelPart, settings: [string, string][]): [string, string][] {
    const info: [string, string][] = [];
    const add = (label: string, ...names: string[]) => {
      for (const name of names) {
        const value = root.metadata.get(name);
        const text = value?.replace(/<[^>]*>|&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
        if (text) {
          info.push([label, text.length > 300 ? `${text.slice(0, 300)}…` : text]);
          return;
        }
      }
    };
    add('Title', 'Title');
    add('Designer', 'Designer');
    add('Description', 'Description');
    add('License', 'LicenseTerms', 'License', 'Copyright');
    add('Made with', 'Application');
    return [...info, ...settings];
  }

  // ---------------------------------------------------------------- scene

  /** `local` places a part within its object, `item` places the object on the plate. */
  private flatten(path: string, object: Obj, item: number[], local: number[], config: ObjectConfig | undefined, index: number, out: ModelData['parts'], depth: number, volume?: VolumeConfig): void {
    if (depth > 32) {
      this.notices.add('Some objects contain themselves and were skipped.');
      return;
    }
    if (out.length > MAX_PARTS) {
      this.notices.add(`Only the first ${MAX_PARTS.toLocaleString('en-US')} parts are shown.`);
      return;
    }
    if (object.mesh && (object.mesh.triangles.length || object.mesh.beams.length)) {
      const matrix = multiply(item, local);
      const ranges: (VolumeConfig | undefined)[] = !volume && config && config.ranges.length > 0 ? config.ranges : [volume];
      for (const range of ranges) {
        const geometry = this.geometry(path, object, range?.first, range?.last);
        if (geometry < 0) continue;
        const extruder = range?.extruder || config?.extruder || 0;
        const own = object.pid >= 0 ? this.resolve(this.model(path), object.pid, object.pindex).color : undefined;
        const kind = object.type.includes('support') ? 'support' : (range?.kind ?? 'model');
        out.push({
          name: range?.name || object.name || `Part ${out.length + 1}`,
          geometry,
          matrix,
          local,
          kind,
          color: own ? rgbToHex(own) : extruder > 0 && kind === 'model' ? this.filamentColor(extruder) : undefined,
          object: index,
          stats: partStats(this.geometries[geometry].original ?? this.geometries[geometry].positions, matrix),
        });
      }
    }
    for (const c of object.components) {
      const child = this.lookup(c.path, c.id);
      if (child) this.flatten(c.path, child, item, multiply(local, c.matrix), config, index, out, depth + 1, volume ?? config?.parts.get(c.id));
    }
  }

  /** Builds the drawable triangles for an object, or for a range of its triangles. Shared between copies. */
  private geometry(path: string, object: Obj, first = 0, last = Infinity): number {
    const cacheKey = `${key(path)}|${object.id}|${first}|${last}`;
    const cached = this.geometryCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const model = this.model(path);
    const mesh = object.mesh!;
    const v = mesh.vertices.data;
    const vertexCount = mesh.vertices.length / 3;
    const t = mesh.triangles.data;
    const count = mesh.triangles.length / 3;
    const end = Math.min(count, last + 1);

    const positions = new FloatBuffer(Math.max(9, (end - first) * 9));
    const original = mesh.paint.size > 0 ? new FloatBuffer((end - first) * 9) : undefined;
    const colored = mesh.paint.size > 0 || !!mesh.properties;
    const colors: number[] = [];
    const uvs: number[] = [];
    const textureOf: number[] = [];
    let anyTexture = false;
    let bad = 0;

    const corner = (i: number): [number, number, number] => [v[i * 3], v[i * 3 + 1], v[i * 3 + 2]];
    for (let i = first; i < end; i++) {
      const a = t[i * 3], b = t[i * 3 + 1], c = t[i * 3 + 2];
      if (a >= vertexCount || b >= vertexCount || c >= vertexCount) {
        bad++;
        continue;
      }
      if (!colored) {
        positions.push3(v[a * 3], v[a * 3 + 1], v[a * 3 + 2]);
        positions.push3(v[b * 3], v[b * 3 + 1], v[b * 3 + 2]);
        positions.push3(v[c * 3], v[c * 3 + 1], v[c * 3 + 2]);
        continue;
      }
      if (original) for (const vertex of [a, b, c]) original.push3(...corner(vertex));
      const paint = mesh.paint.get(i);
      if (paint) {
        const ok = decodePaint(paint, corner(a), corner(b), corner(c), (p, q, r, filament) => {
          positions.push3(...(p as [number, number, number]));
          positions.push3(...(q as [number, number, number]));
          positions.push3(...(r as [number, number, number]));
          const rgb = filament > 0 ? hexToRgb(this.filamentColor(filament)) : undefined;
          for (let k = 0; k < 3; k++) {
            if (rgb) colors.push(rgb[0], rgb[1], rgb[2], 255);
            else colors.push(0, 0, 0, 0);
            uvs.push(0, 0);
          }
          textureOf.push(-1);
        });
        if (ok) continue;
        this.notices.add('Some painted colors could not be read.');
      }
      const props = mesh.properties;
      const inRange = props && i * 4 + 3 < props.length;
      const pid = inRange && props[i * 4] >= 0 ? props[i * 4] : object.pid;
      const p1 = inRange ? props[i * 4 + 1] : -1;
      let texture = -1;
      [a, b, c].forEach((vertex, k) => {
        positions.push3(v[vertex * 3], v[vertex * 3 + 1], v[vertex * 3 + 2]);
        const r: Resolved = pid >= 0 ? this.resolve(model, pid, p1 >= 0 ? props![i * 4 + 1 + k] : object.pindex) : {};
        const rgb = r.color ?? (r.texture !== undefined ? ([255, 255, 255] as RGB) : undefined);
        if (rgb) colors.push(rgb[0], rgb[1], rgb[2], 255);
        else colors.push(0, 0, 0, 0);
        uvs.push(...(r.uv ?? [0, 0]));
        if (r.texture !== undefined && r.texture >= 0) {
          texture = r.texture;
          anyTexture = true;
        }
      });
      textureOf.push(texture);
    }
    if (last === Infinity && mesh.beams.length) {
      const before = positions.length;
      for (let i = 0; i < mesh.beams.length; i += 4) {
        const [a, b, r1, r2] = mesh.beams.slice(i, i + 4);
        if (a < vertexCount && b < vertexCount) rod(corner(a), corner(b), r1, r2, positions);
      }
      for (let i = before; colored && i < positions.length; i += 9) {
        colors.push(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        uvs.push(0, 0, 0, 0, 0, 0);
        textureOf.push(-1);
      }
    }
    if (bad) this.notices.add('Some triangles refer to missing vertices and were skipped.');

    let index = -1;
    if (positions.length) {
      const geometry: GeometryData = { positions: positions.toArray() };
      if (colored) geometry.colors = Uint8Array.from(colors);
      const final = anyTexture ? groupByTexture(geometry, uvs, textureOf) : geometry;
      final.original = original?.toArray();
      index = this.geometries.push(final) - 1;
    }
    this.geometryCache.set(cacheKey, index);
    return index;
  }

  private resolve(model: ModelPart, pid: number, index: number, depth = 0): Resolved {
    const p = model.properties.get(pid);
    if (!p || depth > 4) return {};
    switch (p.kind) {
      case 'colors':
        return { color: p.colors[index] };
      case 'texture':
        return { texture: p.texture, uv: p.uvs[index] };
      case 'composite': {
        const mix = p.mixes[index];
        if (!mix) return {};
        const total = mix.reduce((a, b) => a + b, 0) || 1;
        const color: RGB = [0, 0, 0];
        p.indices.forEach((base, i) => {
          const c = this.resolve(model, p.base, base, depth + 1).color ?? [200, 200, 200];
          for (let k = 0; k < 3; k++) color[k] += (c[k] * (mix[i] ?? 0)) / total;
        });
        return { color };
      }
      case 'multi': {
        const row = p.rows[index] ?? [];
        const result: Resolved = {};
        p.pids.forEach((sub, layer) => {
          const r = this.resolve(model, sub, row[layer] ?? 0, depth + 1);
          if (r.texture !== undefined && r.texture >= 0) {
            // An opaque texture layer hides what is below it unless the file asks to multiply.
            if (p.blends[layer - 1] !== 'multiply') result.color = undefined;
            result.texture = r.texture;
            result.uv = r.uv;
          } else if (r.color) {
            const under = result.color;
            if (under && p.blends[layer - 1] === 'multiply') result.color = under.map((c, k) => (c * r.color![k]) / 255) as RGB;
            else result.color = r.color;
          }
        });
        return result;
      }
    }
  }
}

// -------------------------------------------------------------------- helpers

function volumeKind(type: string | undefined): PartKind {
  const t = (type ?? '').toLowerCase();
  if (t.includes('modifier')) return 'modifier';
  if (t.includes('negative')) return 'negative';
  if (t.includes('support')) return 'support';
  return 'model';
}

function numbers(s: string | undefined): number[] {
  return (s ?? '').split(/\s+/).filter(Boolean).map(Number);
}

/** Slicers write points as "10x20". */
function outline(points: unknown): Outline {
  if (!Array.isArray(points)) return [];
  const list = points.map((p) => String(p).split('x').map(Number) as [number, number]);
  return list.every((p) => p.length === 2 && p.every(Number.isFinite)) ? list : [];
}

function hexToRgb(s: string | undefined): RGB | undefined {
  const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})/i.exec(s ?? '');
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : undefined;
}

function rgbToHex(c: RGB): string {
  return `#${c.map((x) => Math.round(x).toString(16).padStart(2, '0')).join('')}`;
}

/** Reorders triangles so that each texture can be drawn as one consecutive run. */
function groupByTexture(g: GeometryData, uvs: number[], textureOf: number[]): GeometryData {
  const order = textureOf.map((_, i) => i).sort((a, b) => textureOf[a] - textureOf[b] || a - b);
  const positions = new Float32Array(g.positions.length);
  const colors = new Uint8Array(order.length * 12);
  const uv = new Float32Array(order.length * 6);
  const groups: GeometryGroup[] = [];
  order.forEach((from, to) => {
    positions.set(g.positions.subarray(from * 9, from * 9 + 9), to * 9);
    colors.set(g.colors!.subarray(from * 12, from * 12 + 12), to * 12);
    for (let k = 0; k < 6; k++) uv[to * 6 + k] = uvs[from * 6 + k];
    const last = groups[groups.length - 1];
    if (last && last.texture === textureOf[from]) last.count += 3;
    else groups.push({ start: to * 3, count: 3, texture: textureOf[from] });
  });
  return { positions, colors, uvs: uv, groups };
}

/** A closed eight-sided tapered rod. */
function rod(a: [number, number, number], b: [number, number, number], r1: number, r2: number, out: FloatBuffer): void {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const len = Math.hypot(d[0], d[1], d[2]);
  if (!len) return;
  for (let k = 0; k < 3; k++) d[k] /= len;
  const h = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = [h[1] * d[2] - h[2] * d[1], h[2] * d[0] - h[0] * d[2], h[0] * d[1] - h[1] * d[0]];
  const ul = Math.hypot(u[0], u[1], u[2]);
  for (let k = 0; k < 3; k++) u[k] /= ul;
  const w = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]];
  const ring = (c: number[], r: number, i: number): [number, number, number] => {
    const s = Math.sin(((i % 8) * Math.PI) / 4) * r;
    const q = Math.cos(((i % 8) * Math.PI) / 4) * r;
    return [c[0] + u[0] * q + w[0] * s, c[1] + u[1] * q + w[1] * s, c[2] + u[2] * q + w[2] * s];
  };
  for (let i = 0; i < 8; i++) {
    const a0 = ring(a, r1, i), a1 = ring(a, r1, i + 1), b0 = ring(b, r2, i), b1 = ring(b, r2, i + 1);
    for (const p of [a0, a1, b1, a0, b1, b0, a, a1, a0, b, b0, b1]) out.push3(p[0], p[1], p[2]);
  }
}
