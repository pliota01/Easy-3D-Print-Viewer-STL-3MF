import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { moveItems, multiply, PlacementChanged, IDENTITY, type Matrix } from '../src/package/placement';
import { boundsOf, contains, convexHull, footprint, overlap, pack, shifted, type Point, type Polygon } from '../src/webview/packing';
import { parse3mf } from '../src/worker/threemf';

const mesh = '<mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/><triangle v1="1" v2="2" v3="3"/><triangle v1="2" v2="0" v3="3"/></triangles></mesh>';
const model = (build: string, prefix = '') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<${prefix}model unit="millimeter"><!-- <build><item objectid="9"/></build> --><resources><object id="1" name="A">${mesh}</object><object id="2" name="B">${mesh}</object></resources>${build}</${prefix}model>`;
const ITEMS = `<build data="1>0">\n  <item objectid="1" transform='1 0 0 0 1 0 0 0 1 5 6 0.1' printable="1"/>\n  <item objectid="2" p:UUID="x"/>\n  <item\tobjectid="1" transform="0 1 0 -1 0 0 0 0 1 50 60 0" ></item>\n</build>`;
const others = { '[Content_Types].xml': strToU8('<Types/>'), 'Metadata/ünïcode.config': strToU8('settings '.repeat(500)), 'Metadata/plate_1.png': new Uint8Array(3000).map((_, i) => (i * 7919) % 251) };
const archive = (xml: string | Uint8Array) => zipSync({ '[Content_Types].xml': others['[Content_Types].xml'], '3D/3dmodel.model': typeof xml === 'string' ? strToU8(xml) : xml, 'Metadata/ünïcode.config': others['Metadata/ünïcode.config'], 'Metadata/plate_1.png': [others['Metadata/plate_1.png'], { level: 0 }] });
const read = (b: Uint8Array) => parse3mf(b, () => {});
const at = (x: number, y: number, z = 0): Matrix => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

test('moving objects changes their transforms and nothing else', async () => {
  const xml = model(ITEMS);
  const bytes = archive(xml);
  const before = read(bytes);
  assert.deepEqual(before.objects.map((o) => o.item), [0, 1, 2]);
  const turned = multiply([Math.cos(1), Math.sin(1), 0, 0, -Math.sin(1), Math.cos(1), 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], at(20, 30, 0.25));
  const out = await moveItems(bytes, before.placement!, new Map([[1, at(40.5, 7)], [2, turned]]));

  const files = unzipSync(out);
  assert.deepEqual(Object.keys(files), Object.keys(unzipSync(bytes)));
  for (const [name, data] of Object.entries(others)) assert.deepEqual(files[name], data);
  const text = strFromU8(files['3D/3dmodel.model']);
  assert.equal(text.replace(' transform="1 0 0 0 1 0 0 0 1 40.5 7 0"', '').replace(/transform="0\.54[^"]*"/, 'transform="0 1 0 -1 0 0 0 0 1 50 60 0"'), xml);
  const after = read(out);
  after.placement!.items[2].matrix.forEach((v, i) => assert.ok(Math.abs(v - turned[i]) < 1e-9));
  assert.deepEqual(after.parts[0].stats, before.parts[0].stats);
  assert.deepEqual(after.parts[1].stats.min, [40.5, 7, 0]);
  // Saving again on top of a save works, and moving back restores the text exactly.
  const back = await moveItems(out, after.placement!, new Map([[1, IDENTITY], [2, before.placement!.items[2].matrix]]));
  assert.equal(strFromU8(unzipSync(back)['3D/3dmodel.model']).replace(' transform="1 0 0 0 1 0 0 0 1 0 0 0"', ''), xml);
});

test('a file that was changed by another program is not overwritten', async () => {
  const { placement } = read(archive(model(ITEMS)));
  const move = new Map([[0, at(1, 1)]]);
  for (const build of [ITEMS.replace('5 6 0.1', '5 7 0.1'), ITEMS.replace('objectid="2"', 'objectid="1"'), '<build><item objectid="1"/></build>', '']) {
    await assert.rejects(moveItems(archive(model(build)), placement!, move), PlacementChanged);
  }
  await assert.rejects(moveItems(zipSync({ 'other.txt': strToU8('x') }), placement!, move), PlacementChanged);
  const whole = archive(model(ITEMS));
  await assert.rejects(moveItems(whole.subarray(0, whole.length - 30), placement!, move));
  await assert.rejects(moveItems(whole, placement!, new Map([[0, at(NaN, 1)]])));
});

test('prefixed names, UTF-16 and archives inside a larger buffer', async () => {
  const prefixed = archive(model(ITEMS.replace(/(<\/?)(build|item)/g, '$1m:$2'), 'm:'));
  const roomy = new Uint8Array(prefixed.length + 20);
  roomy.set(prefixed, 10);
  const inner = Buffer.from(roomy.buffer, 10, prefixed.length);
  const copy = Uint8Array.from(inner);
  const moved = await moveItems(inner, read(prefixed).placement!, new Map([[0, at(9, 9)]]));
  assert.deepEqual(read(moved).parts[0].stats.min, [9, 9, 0]);
  assert.deepEqual(Uint8Array.from(inner), copy, 'the source must stay as it was');

  const text = `\uFEFF${model(ITEMS).replace('UTF-8', 'UTF-16')}`;
  const wide = archive(new Uint8Array(Uint16Array.from(text, (c) => c.charCodeAt(0)).buffer));
  const out = await moveItems(wide, read(wide).placement!, new Map([[0, at(9, 9)]]));
  assert.match(strFromU8(unzipSync(out)['3D/3dmodel.model']), /^<\?xml version="1.0" encoding="UTF-8"\?>\n<model/);
  assert.deepEqual(read(out).parts[0].stats.min, [9, 9, 0]);
});

test('plates from slicer settings, and which object stands on which', () => {
  const config = `<config>${[1, 2, 3].map((n) => `<plate><metadata key="plater_id" value="${n}"/></plate>`).join('')}</config>`;
  const build = '<build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 130 20 0"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 20 -100 0"/><item objectid="1" transform="1 0 0 0 1 0 0 0 1 -50 20 0"/></build>';
  const m = read(zipSync({ '3D/3dmodel.model': strToU8(model(build)), 'Metadata/model_settings.config': strToU8(config), 'Metadata/project_settings.config': strToU8('{"printable_area":["0x0","100x0","100x100","0x100"],"bed_exclude_area":["0x0","18x0","18x28","0x28"]}') }));
  assert.deepEqual(m.beds!.map((b) => b.origin.map(Math.round)), [[0, 0], [120, 0], [0, -120]]);
  assert.deepEqual(m.objects.map((o) => o.plate), [2, 3, undefined]);
  assert.equal(m.beds![1].blocked!.length, 4);
});

const box = (w: number, h: number): Polygon => [[0, 0], [w, 0], [w, h], [0, h]];
const disc = (r: number, n = 90): Polygon => Array.from({ length: n }, (_, i): Point => [r * Math.cos((i * 2 * Math.PI) / n), r * Math.sin((i * 2 * Math.PI) / n)]);
const distance = (a: Polygon, b: Polygon) => {
  const to = (p: Point, s: Point, e: Point) => {
    const d = [e[0] - s[0], e[1] - s[1]];
    const t = Math.min(1, Math.max(0, ((p[0] - s[0]) * d[0] + (p[1] - s[1]) * d[1]) / (d[0] ** 2 + d[1] ** 2)));
    return Math.hypot(p[0] - s[0] - d[0] * t, p[1] - s[1] - d[1] * t);
  };
  const one = (p: Polygon, q: Polygon) => Math.min(...p.flatMap((c) => q.map((s, i) => to(c, s, q[(i + 1) % q.length]))));
  return Math.min(one(a, b), one(b, a));
};

test('footprints and overlaps', () => {
  const points: Polygon = [];
  for (let i = 0; i < 60_000; i++) points.push([Math.cos(i) * (i % 100), Math.sin(i) * (i % 100)]);
  const outline = footprint((visit) => points.forEach(([x, y]) => visit(x, y)));
  assert.deepEqual(outline, convexHull(points));
  assert.ok(overlap(box(10, 10), shifted(box(10, 10), 9, 9)));
  assert.ok(!overlap(box(10, 10), shifted(box(10, 10), 10, 0)), 'touching is fine');
  assert.ok(overlap(box(100, 100), shifted(box(5, 5), 50, 50)), 'one inside the other');
  assert.ok(contains(box(100, 100), box(100, 100)) && !contains(box(100, 100), shifted(box(5, 5), 96, 0)));
});

test('arranging keeps everything on the plate and apart', () => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const bed = box(256, 256);
  const blocked = box(18, 28);
  for (const [name, plate] of [['square', bed], ['round', shifted(disc(140), 128, 128)]] as const) {
    const items = Array.from({ length: 25 }, (_, i) => shifted(i % 3 ? box(8 + random() * 40, 8 + random() * 30) : disc(4 + random() * 14), random() * 300, random() * 300));
    const moves = pack(items, { bed: plate, center: [128, 128], obstacles: [blocked], gap: 5, margin: 2 });
    const placed = items.map((p, i) => (assert.ok(moves[i], `${name}: item ${i} has a place`), shifted(p, ...moves[i]!)));
    placed.forEach((p, i) => {
      assert.ok(contains(plate, p), `${name}: item ${i} is on the plate`);
      for (const q of [blocked, ...placed.slice(0, i)]) assert.ok(!overlap(p, q) && distance(p, q) > 4.99, `${name}: item ${i} is ${distance(p, q)} from another`);
    });
  }
});

test('arranging says what does not fit, and fills the plate well', () => {
  const nine = pack(Array.from({ length: 10 }, () => box(80, 80)), { bed: box(256, 256), center: [128, 128], gap: 5, margin: 2 });
  assert.ok(nine.filter(Boolean).length >= 7, `${nine.filter(Boolean).length} of at most 9`);
  assert.deepEqual(pack([box(300, 10)], { bed: box(256, 256), center: [128, 128], gap: 5, margin: 2 }), [null]);
  assert.deepEqual(pack([box(256, 256)], { bed: box(256, 256), center: [128, 128], gap: 5, margin: 0 }), [[0, 0]]);
  const free = pack([box(10, 10), box(10, 10)], { center: [0, 0], gap: 5, margin: 2 });
  const b = boundsOf([...shifted(box(10, 10), ...free[0]!), ...shifted(box(10, 10), ...free[1]!)]);
  assert.ok(b.x1 - b.x0 < 27 && b.y1 - b.y0 < 27);
  const start = performance.now();
  assert.ok(pack(Array.from({ length: 300 }, (_, i) => disc(4 + (i % 7) / 10)), { bed: box(350, 350), center: [175, 175], gap: 5, margin: 2 }).every(Boolean));
  assert.ok(performance.now() - start < 8000, `${performance.now() - start} ms`);
  console.log('300 discs', (performance.now() - start) | 0, 'ms;', nine.filter(Boolean).length, 'of 9 boxes');
});
