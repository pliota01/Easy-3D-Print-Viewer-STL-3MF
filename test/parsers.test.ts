import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { toBinaryStl } from '../src/webview/export';
import { analyse } from '../src/worker/analysis';
import { parseNumber } from '../src/worker/bytes';
import { decodePaint } from '../src/worker/paint';
import { parseStl } from '../src/worker/stl';
import { parse3mf } from '../src/worker/threemf';
import { ModelError } from '../src/worker/types';

const quiet = () => {};
const V = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
const T = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];

function binaryBox(size = 10, header = 'solid but really binary', attribute = 0, triangles = T): Uint8Array {
  const b = new Uint8Array(84 + triangles.length * 50);
  const view = new DataView(b.buffer);
  b.set(strToU8(header));
  view.setUint32(80, triangles.length, true);
  triangles.forEach((t, i) => {
    t.forEach((v, k) => V[v].forEach((c, a) => view.setFloat32(84 + i * 50 + 12 + k * 12 + a * 4, c * size, true)));
    view.setUint16(84 + i * 50 + 48, attribute, true);
  });
  return b;
}
const asciiBox = (name = 'box', eol = '\n', size = 10) =>
  [`solid ${name}`, ...T.flatMap((t) => ['facet normal 0 0 0', 'outer loop', ...t.map((v) => `vertex ${V[v].map((c) => (c * size).toExponential(3)).join(' ')}`), 'endloop', 'endfacet']), `endsolid ${name}`, ''].join(eol);

const mesh = (size = 10, extra: Record<number, string> = {}) =>
  `<mesh><vertices>${V.map((v) => `<vertex x="${v[0] * size}" y="${v[1] * size}" z="${v[2] * size}"/>`).join('')}</vertices><triangles>${T.map((t, i) => `<triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}" ${extra[i] ?? ''}/>`).join('')}</triangles></mesh>`;
const model = (resources: string, build: string, attributes = '') =>
  `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" ${attributes}><!-- <object id="99"> --><resources>${resources}</resources><build>${build}</build></model>`;
const pack = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
const one = (xml: string, more: Record<string, string> = {}) => parse3mf(pack({ '3D/3dmodel.model': xml, ...more }), quiet);
const near = (a: number, b: number, e = 1e-4) => assert.ok(Math.abs(a - b) < e, `${a} is not close to ${b}`);

test('numbers in every notation exporters use', () => {
  for (const s of ['0', '-0', '1', '+1.5', '-12.25', '1e3', '1.5E-3', '.5', '5.', '3.40282347e+38', '0.000000000000000001', '123456789.123456789', '-2.98023224e-08']) {
    const b = strToU8(s);
    assert.equal(Math.fround(parseNumber(b, 0, b.length)), Math.fround(Number(s)), s);
  }
  for (const s of ['', 'nan', '1e', '1x', '-', '.']) assert.ok(Number.isNaN(parseNumber(strToU8(s), 0, s.length)), s);
});

test('binary STL whose header starts with "solid"', () => {
  const m = parseStl(binaryBox(), quiet);
  assert.equal(m.parts[0].stats.triangles, 12);
  near(m.parts[0].stats.volume, 1000);
  near(m.parts[0].stats.area, 600);
  assert.deepEqual(m.parts[0].stats.max, [10, 10, 10]);
});

test('text STL with any line ending, case and several solids', () => {
  for (const eol of ['\n', '\r\n', '\r']) near(parseStl(strToU8(asciiBox('a', eol)), quiet).parts[0].stats.volume, 1000);
  near(parseStl(strToU8(asciiBox().toUpperCase()), quiet).parts[0].stats.volume, 1000);
  const two = parseStl(strToU8(asciiBox('Körper A') + asciiBox('B', '\n', 5)), quiet);
  assert.deepEqual(two.parts.map((p) => p.name), ['Körper A', 'B']);
});

test('damaged STL files still show what they contain, and say so', () => {
  const cut = parseStl(binaryBox().slice(0, 84 + 50 * 7 + 20), quiet);
  assert.equal(cut.parts[0].stats.triangles, 7);
  assert.match(cut.notices[0], /7 of 12/);
  const bad = parseStl(strToU8(asciiBox().replace('1.000e+1', 'nan')), quiet);
  assert.ok(bad.parts[0].stats.triangles < 12 && bad.notices.length > 0);
});

test('files that are not models explain themselves', () => {
  assert.throws(() => parseStl(new Uint8Array(0), quiet), (e) => e instanceof ModelError && /empty/.test(e.message));
  assert.throws(() => parseStl(strToU8('version https://git-lfs.github.com/spec/v1\noid x'), quiet), /Git LFS/);
  assert.throws(() => parseStl(strToU8('hello'), quiet), ModelError);
  assert.throws(() => parse3mf(strToU8('hello'), quiet), /not a 3MF/);
  assert.throws(() => parse3mf(pack({ 'Metadata/plate_1.gcode': 'G1' }), quiet), /G-code/);
});

test('STL colors: Magics and VisCAM, but not leftover junk', () => {
  const red5 = 31; // 5 bits
  const viscam = parseStl(binaryBox(1, 'x', 0x8000 | (red5 << 10)), quiet);
  assert.deepEqual([...viscam.geometries[0].colors!.slice(0, 4)], [255, 0, 0, 255]);
  const magics = binaryBox(1, 'COLOR=', red5);
  assert.deepEqual([...parseStl(magics, quiet).geometries[0].colors!.slice(0, 4)], [255, 0, 0, 255]);
  assert.equal(parseStl(binaryBox(1, 'x', 7), quiet).geometries[0].colors, undefined);
});

test('mesh check finds holes, flipped triangles and separate shells', () => {
  const box = parseStl(binaryBox(), quiet).geometries[0].positions;
  const good = analyse(box);
  assert.deepEqual([good.openEdges, good.nonManifoldEdges, good.shells, good.sharpEdges.length / 6], [0, 0, 1, 12]);
  const hole = analyse(box.slice(9));
  assert.equal(hole.openEdges, 3);
  assert.equal(hole.badEdges.length, 18);
  const flipped = analyse(parseStl(binaryBox(10, '', 0, [[0, 1, 2], ...T.slice(1)]), quiet).geometries[0].positions);
  assert.equal(flipped.nonManifoldEdges, 3);
  const moved = box.map((v, i) => (i % 3 === 0 ? v + 50 : v));
  assert.equal(analyse(new Float32Array([...box, ...moved])).shells, 2);
});

test('3MF units, transforms, copies and nested components', () => {
  const xml = model(
    `<object id="1" name="A &amp; B">${mesh()}</object><object id="2"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></components></object>`,
    '<item objectid="2" transform="0 1 0 -1 0 0 0 0 1 100 0 0"/><item objectid="1" printable="0"/><item objectid="1" transform="-1 0 0 0 1 0 0 0 1 0 0 0"/>',
  ).replace('unit="millimeter"', 'unit="inch"');
  const m = one(xml);
  assert.equal(m.unitToMm, 25.4);
  assert.equal(m.geometries.length, 1);
  assert.deepEqual(m.parts[0].stats.min, [90, 5, 0]); // moved by 5 in X, then turned a quarter
  assert.equal(m.objects[1].printable, false);
  assert.equal(m.objects[2].name, 'A & B (2)');
  near(m.parts[2].stats.volume, 1000); // mirrored, still solid
});

test('3MF with meshes in separate files, as Bambu Studio and OrcaSlicer write them', () => {
  const config = `<config><object id="8"><metadata key="name" value="Lamp"/><metadata key="extruder" value="1"/>
    <part id="1" subtype="normal_part"><metadata key="name" value="Shade"/><metadata key="extruder" value="2"/></part>
    <part id="2" subtype="modifier_part"><metadata key="name" value="Infill"/></part></object>
    <plate><metadata key="plater_id" value="3"/><metadata key="plater_name" value="Top"/><model_instance><metadata key="object_id" value="8"/><metadata key="instance_id" value="0"/></model_instance></plate></config>`;
  const m = one(model('<object id="8"><components><component p:path="/3D/Objects/a b.model" objectid="1"/><component p:path="/3D/Objects/a b.model" objectid="2"/></components></object>', '<item objectid="8"/>', 'requiredextensions="p"'), {
    '3D/Objects/a b.model': model(`<object id="1">${mesh()}</object><object id="2">${mesh(4)}</object>`, ''),
    'Metadata/model_settings.config': config,
    'Metadata/project_settings.config': JSON.stringify({ filament_colour: ['#112233', '#ABCDEF'], printer_model: 'X1' }),
  });
  assert.deepEqual(m.parts.map((p) => [p.name, p.kind, p.color]), [['Shade', 'model', '#ABCDEF'], ['Infill', 'modifier', undefined]]);
  assert.deepEqual([m.objects[0].name, m.objects[0].plate, m.plates], ['Lamp', 3, [{ id: 3, name: 'Top' }]]);
  assert.deepEqual(m.info, [['Printer', 'X1']]);
  assert.deepEqual(m.notices, []);
});

test('3MF volumes stored as triangle ranges, as PrusaSlicer writes them', () => {
  const m = one(model(`<object id="1">${mesh()}</object>`, '<item objectid="1"/>'), {
    'Metadata/Slic3r_PE_model.config': '<config><object id="1"><volume firstid="0" lastid="3"><metadata type="volume" key="name" value="Lids"/></volume><volume firstid="4" lastid="11"><metadata type="volume" key="volume_type" value="NegativeVolume"/></volume></object></config>',
  });
  assert.deepEqual(m.parts.map((p) => [p.stats.triangles, p.kind]), [[4, 'model'], [8, 'negative']]);
});

test('3MF colors per triangle and per corner', () => {
  const m = one(model(`<m:colorgroup id="5"><m:color color="#FF0000"/><m:color color="#00FF0080"/></m:colorgroup><object id="1" pid="5" pindex="0">${mesh(10, { 0: 'pid="5" p1="0" p2="1" p3="1"' })}</object>`, '<item objectid="1"/>'));
  const c = m.geometries[0].colors!;
  assert.deepEqual([...c.slice(0, 12)], [255, 0, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255]);
  assert.equal(m.parts[0].color, '#ff0000');
});

test('painted triangles split without changing the measured mesh', () => {
  // Root split in four; read from the end: children 3, 2, 1, 0 are unpainted, 1, 2, and 3 (extended).
  const seen: number[] = [];
  let area = 0;
  assert.ok(
    decodePaint('0C8403', [0, 0, 0], [4, 0, 0], [0, 4, 0], (a, b, c, f) => {
      seen.push(f);
      area += Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
    }),
  );
  assert.deepEqual(seen, [0, 1, 2, 3]);
  near(area, 8);
  assert.equal(decodePaint('3', [0, 0, 0], [1, 0, 0], [0, 1, 0], () => {}), false); // cut short
  const m = one(model(`<object id="1">${mesh(10, { 0: 'paint_color="0C8403"' })}</object>`, '<item objectid="1"/>'));
  assert.equal(m.parts[0].stats.triangles, 12);
  assert.equal(m.geometries[0].positions.length / 9, 15);
  assert.equal(analyse(m.geometries[0].original!).openEdges, 0);
});

test('odd 3MF files: loops, missing parts, unknown extensions, UTF-16', () => {
  const loop = one(model(`<object id="1">${mesh()}</object><object id="2"><components><component objectid="2"/><component objectid="1"/><component objectid="77"/></components></object>`, '<item objectid="2"/>'));
  assert.ok(loop.parts.length > 0 && loop.notices.length >= 2);
  const unknown = one(model(`<object id="1">${mesh()}</object>`, '<item objectid="1"/>', 'requiredextensions="q" xmlns:q="http://example.com/q"'));
  assert.match(unknown.notices[0], /example\.com/);
  const text = model(`<object id="1">${mesh()}</object>`, '<item objectid="1"/>');
  const utf16 = new Uint8Array([0xff, 0xfe, ...new Uint8Array(new Uint16Array([...text].map((c) => c.charCodeAt(0))).buffer)]);
  assert.equal(parse3mf(zipSync({ '3D/3dmodel.model': utf16 }), quiet).parts.length, 1);
});

test('exporting to STL keeps size, position and orientation', () => {
  const m = one(model(`<object id="1">${mesh(1)}</object>`, '<item objectid="1" transform="-1 0 0 0 1 0 0 0 1 3 0 0"/>').replace('millimeter', 'centimeter'));
  const back = parseStl(toBinaryStl(m, [0]), quiet).parts[0].stats;
  assert.deepEqual([back.min, back.max], [[20, 0, 0], [30, 10, 10]]);
  near(back.volume, 1000, 0.01);
});
