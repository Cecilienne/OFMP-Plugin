// Road trace plugin tests: bundled worker, centerline parsing, layer mapping and limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ofmpRoot = path.resolve(repoRoot, '..', 'OFMP');
const { createPluginHost } = require(path.join(ofmpRoot, 'electron', 'plugin-host.cjs'));
const pluginDir = path.join(repoRoot, 'plugins', 'ofmp.image.trace');
const engineDir = path.join(repoRoot, 'scripts', 'build', 'image-trace-engine');

let pluginPromise = null;
function loadPlugin() {
  if (!pluginPromise) {
    pluginPromise = (async () => {
      const source = await fs.readFile(path.join(pluginDir, 'index.js'), 'utf8');
      const factory = vm.runInThisContext(
        '(function (module) {' + source + '\nreturn module.exports;})',
        { filename: 'ofmp.image.trace/index.js' },
      );
      return factory({ exports: {} });
    })();
  }
  return pluginPromise;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function makeWorker(api) {
  const context = {
    console,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int32Array,
    Float64Array,
    Math,
    Array,
    Object,
    Map,
    Set,
    Error,
    Number,
    JSON,
    isFinite,
    isInteger: Number.isInteger,
  };
  context.self = context;
  const messages = [];
  context.postMessage = (message) => messages.push(message);
  vm.createContext(context);
  vm.runInContext(api.TRACE_ENGINE.workerSource, context, { filename: 'image-trace-worker.js' });
  return { context, messages };
}

function request(worker, payload) {
  worker.messages.length = 0;
  worker.context.onmessage({ data: payload });
  return worker.messages.find((message) => message.id === payload.id && (message.type === 'success' || message.type === 'error'));
}

test('plugin artifacts are built and accepted by the plugin host', async () => {
  const [pluginEntry, pluginManifest, licenses, workerSource] = await Promise.all([
    fs.readFile(path.join(pluginDir, 'index.js'), 'utf8'),
    fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8'),
    fs.readFile(path.join(pluginDir, 'THIRD_PARTY_LICENSES.txt'), 'utf8'),
    fs.readFile(path.join(engineDir, 'worker.js'), 'utf8'),
  ]);
  assert.ok(Buffer.byteLength(pluginEntry, 'utf8') < 1024 * 1024);
  const manifest = JSON.parse(pluginManifest);
  assert.equal(manifest.id, 'ofmp.image.trace');
  assert.equal(manifest.version, '1.3.0');
  assert.match(manifest.name, /道路描摹/);
  assert.match(manifest.description, /道路中心线/);
  assert.deepEqual(manifest.styles, ['style.css']);
  assert.doesNotMatch(licenses, /vtracer|MIT License|WebAssembly binding/i);
  assert.ok(!pluginEntry.includes('wasmBase64'));
  assert.ok(!pluginEntry.includes('VT_WASM_BASE64'));
  assert.ok(!pluginEntry.includes('import.meta'));
  assert.ok(pluginEntry.includes('"workerSource"'));
  await fs.access(path.join(pluginDir, 'style.css'));

  const api = await loadPlugin();
  assert.ok(api.TRACE_ENGINE && typeof api.TRACE_ENGINE.workerSource === 'string');
  assert.equal(api.TRACE_ENGINE.workerSource, workerSource);
  assert.equal(api.TRACE_ENGINE.wasmBase64, undefined);
  const engineFiles = await fs.readdir(engineDir);
  assert.ok(!engineFiles.includes('vtracer_bg.wasm'));

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofmp-trace-host-'));
  const hostRoot = path.join(dataDir, 'root');
  try {
    await fs.mkdir(path.join(hostRoot, 'Local-plugin'), { recursive: true });
    await fs.cp(pluginDir, path.join(hostRoot, 'Local-plugin', 'ofmp.image.trace'), { recursive: true });
    const host = createPluginHost({
      root: hostRoot,
      dataDir: path.join(dataDir, 'data'),
      builtinCatalogPath: path.join(ofmpRoot, 'assets', 'plugin-store', 'catalog.json'),
    });
    const list = await host.list();
    const record = list.plugins.find((plugin) => plugin.id === 'ofmp.image.trace');
    assert.ok(record, 'plugins/ofmp.image.trace was not discovered by the plugin host');
    assert.equal(record.valid, true, record.error || 'plugin must be valid');
    const bundle = await host.getBundle('ofmp.image.trace');
    assert.equal(bundle.manifest.id, 'ofmp.image.trace');
    assert.equal(bundle.code, pluginEntry);
    assert.equal(bundle.styles.length, 1);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }

  const catalog = JSON.parse(await fs.readFile(path.join(ofmpRoot, 'assets', 'plugin-store', 'catalog.json'), 'utf8'));
  const item = catalog.plugins.find((plugin) => plugin.id === 'ofmp.image.trace');
  assert.ok(item);
  assert.equal(item.version, '1.3.0');
  assert.equal(item.download, 'plugins/ofmp.image.trace-1.3.0.zip');
  await fs.access(path.join(ofmpRoot, 'assets', 'plugin-store', item.download));
});

test('PNG signature, options and error descriptions are validated', async () => {
  const api = await loadPlugin();
  assert.equal(api.hasPngSignature(new Uint8Array(PNG)), true);
  assert.equal(api.hasPngSignature(new Uint8Array(PNG.slice(0, 7))), false);
  assert.equal(api.hasPngSignature(new Uint8Array([...PNG.slice(0, 1), 0, ...PNG.slice(2)])), false);
  assert.equal(api.hasPngSignature(null), false);
  assert.equal(api.hasPngSignature('not bytes'), false);

  assert.deepEqual(api.normalizeTraceOptions({}), { maxColors: 12, filterSpeckle: 4, simplify: 0.5, maxEdge: 1024 });
  assert.deepEqual(api.normalizeTraceOptions({ maxColors: 2, filterSpeckle: 0, simplify: 0, maxEdge: 1536 }), { maxColors: 2, filterSpeckle: 0, simplify: 0, maxEdge: 1536 });
  const codeOf = (options) => {
    try { api.normalizeTraceOptions(options); } catch (error) { return error.code; }
    return null;
  };
  assert.equal(codeOf({ maxColors: 1 }), 'invalid_max_colors');
  assert.equal(codeOf({ maxColors: 33 }), 'invalid_max_colors');
  assert.equal(codeOf({ maxColors: 2.5 }), 'invalid_max_colors');
  assert.equal(codeOf({ maxColors: '4' }), 'invalid_max_colors');
  assert.equal(codeOf({ filterSpeckle: -1 }), 'invalid_filter');
  assert.equal(codeOf({ filterSpeckle: 17 }), 'invalid_filter');
  assert.equal(codeOf({ filterSpeckle: 1.5 }), 'invalid_filter');
  assert.equal(codeOf({ simplify: -0.1 }), 'invalid_simplify');
  assert.equal(codeOf({ simplify: Number.NaN }), 'invalid_simplify');
  assert.equal(codeOf({ maxEdge: 1000 }), 'invalid_max_edge');

  assert.deepEqual(api.buildEngineOptions({ maxColors: 8, filterSpeckle: 2, simplify: 0.25, maxEdge: 512 }), { maxColors: 8, filterSpeckle: 2, simplify: 0.25 });
  assert.equal(api.format('{a} {b} {c}', { a: 1, b: 'x' }), '1 x {c}');
  assert.match(api.describeError(api.traceError('too_many_objects', null, { limit: 5 })), /5/);
  assert.match(api.describeError(api.traceError('png_only')), /PNG/);
  assert.match(api.describeError(api.traceError('category_unavailable', null, { color: '#123456', category: 'x' })), /#123456/);
  for (const [key, value] of Object.entries(api.TEXTS)) {
    assert.equal(typeof value.zh, 'string', key + ' zh');
    assert.equal(typeof value.en, 'string', key + ' en');
    assert.ok(value.zh.length > 0 && value.en.length > 0, key + ' must be translated');
  }
});

test('polyline helpers simplify centerlines and fit the viewport', async () => {
  const api = await loadPlugin();
  assert.deepEqual(api.cleanLine([{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 0 }], false), [{ x: 0, y: 0 }, { x: 1, y: 0 }]);
  assert.deepEqual(api.cleanLine([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 0 }], true), [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }]);
  assert.deepEqual(api.cleanLine([{ x: 'bad', y: 0 }, { x: 2, y: 3 }], false), [{ x: 2, y: 3 }]);
  assert.equal(api.polylineLength([{ x: 0, y: 0 }, { x: 3, y: 4 }], false), 5);
  assert.equal(api.polylineLength([{ x: 0, y: 0 }, { x: 3, y: 0 }, { x: 0, y: 4 }], true), 12);
  assert.equal(api.pointSegmentDistance(5, 5, 0, 0, 10, 0), 5);

  assert.deepEqual(api.rdpOpen([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }], 0.5), [{ x: 0, y: 0 }, { x: 3, y: 0 }]);
  assert.equal(api.rdpOpen([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }], 0.5).length, 3);
  assert.equal(api.rdpOpen([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }], 1).length, 2);
  const square = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
  const simplified = api.simplifyPolyline(square, 0.5, true);
  assert.ok(simplified.length >= 3 && simplified.length <= 5);
  const circle = (count, radius) => Array.from({ length: count }, (_, index) => {
    const angle = index / count * Math.PI * 2;
    return { x: 1000 + Math.cos(angle) * radius, y: 1000 + Math.sin(angle) * radius };
  });
  const fitted = api.fitPolylineToBudget(circle(500, 500), true, 20);
  assert.ok(fitted && fitted.length >= 3 && fitted.length <= 20);
  assert.equal(api.fitPolylineToBudget([{ x: 0, y: 0 }, { x: 1, y: 0 }], false, 1), null);
  assert.equal(api.fitPolylineToBudget([{ x: 0, y: 0 }], false, 10), null);

  assert.deepEqual(api.fitPlacement(1000, 500, { x: 100, y: 200, w: 1000, h: 500 }, { width: 9999, height: 9999 }), { x: 180, y: 240, width: 840, height: 420 });
  assert.deepEqual(api.fitPlacement(100, 100, null, { width: 500, height: 250 }), { x: 145, y: 20, width: 210, height: 210 });
  assert.deepEqual(api.fitPlacement(100, 50, null, null), { x: 0, y: 0, width: 100, height: 50 });
  assert.deepEqual(api.fitPlacement(100, 100, null, { width: 200, height: 200 }, 0), { x: 0, y: 0, width: 200, height: 200 });
  assert.throws(() => api.fitPlacement(0, 10, null, null), (error) => error.code === 'invalid_placement');
});

test('parseTraceResult validates centerlines and enforces trace limits', async () => {
  const api = await loadPlugin();
  const parsed = api.parseTraceResult({
    width: 10,
    height: 8,
    opaque: 12,
    palette: [
      {
        color: '#ff0000',
        area: 10,
        background: false,
        lines: [
          { points: [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 5, y: 0 }, { x: 10, y: 0 }], closed: false },
          { points: [{ x: 1, y: 1 }, { x: 1, y: 1 }], closed: true },
          { points: [{ x: 1, y: 1 }], closed: false },
          { points: 'bad' },
          { points: [{ x: Number.NaN, y: 0 }, { x: 2, y: 2 }, { x: 3, y: 3 }], closed: true },
        ],
      },
      { color: '#00ff00', background: true, lines: [] },
    ],
  });
  assert.equal(parsed.width, 10);
  assert.equal(parsed.height, 8);
  assert.equal(parsed.opaque, 12);
  assert.equal(parsed.palette.length, 2);
  assert.equal(parsed.palette[0].lines.length, 2);
  assert.deepEqual(parsed.palette[0].lines[0].points, [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 10, y: 0 }]);
  assert.equal(parsed.palette[0].lines[1].closed, false);
  assert.equal(parsed.palette[0].lines[1].points.length, 2);
  assert.equal(parsed.palette[0].area, 10);
  assert.equal(parsed.palette[1].area, 0);
  assert.equal(parsed.palette[1].background, true);
  assert.equal(parsed.totalLines, 2);
  assert.equal(parsed.totalPoints, 5);

  assert.throws(() => api.parseTraceResult(null), (error) => error.code === 'parse_error');
  assert.throws(() => api.parseTraceResult({ width: 0, height: 1, palette: [] }), (error) => error.code === 'parse_error');
  assert.throws(() => api.parseTraceResult({ width: 1, height: 1, palette: {} }), (error) => error.code === 'parse_error');
  assert.throws(() => api.parseTraceResult({ width: 1, height: 1, palette: [{ color: '#FF0000', lines: [] }] }), (error) => error.code === 'parse_error');
  assert.throws(() => api.parseTraceResult({ width: 1, height: 1, palette: null }), (error) => error.code === 'parse_error');
  const tooManyColors = Array.from({ length: 65 }, (_, index) => ({ color: '#' + index.toString(16).padStart(6, '0'), lines: [] }));
  assert.throws(() => api.parseTraceResult({ width: 1, height: 1, palette: tooManyColors }), (error) => error.code === 'too_complex');
  const twoPointLine = () => ({ points: [{ x: 0, y: 0 }, { x: 1, y: 0 }], closed: false });
  const tooManyLines = Array.from({ length: api.MAX_TRACE_LINES + 1 }, twoPointLine);
  assert.throws(() => api.parseTraceResult({ width: 1, height: 1, palette: [{ color: '#ff0000', lines: tooManyLines }] }), (error) => error.code === 'too_complex');
  const longLine = { points: Array.from({ length: 2000 }, (_, index) => ({ x: index, y: 0 })), closed: false };
  const tooManyPoints = Array.from({ length: 61 }, () => longLine);
  assert.throws(() => api.parseTraceResult({ width: 1, height: 1, palette: [{ color: '#ff0000', lines: tooManyPoints }] }), (error) => error.code === 'too_complex');
});

test('buildTraceFeatures maps colors to road layers and enforces batch limits', async () => {
  const api = await loadPlugin();
  const palette = [
    {
      color: '#ff0000',
      area: 3,
      background: false,
      lines: [
        { points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 20, y: 0 }], closed: false },
        { points: [{ x: 0, y: 2 }, { x: 4, y: 2 }, { x: 4, y: 6 }], closed: true },
      ],
    },
    {
      color: '#0000ff',
      area: 2,
      background: false,
      lines: [{ points: [{ x: 1, y: 1 }, { x: 9, y: 1 }], closed: false }],
    },
  ];
  const assignments = [
    { color: '#ff0000', include: true, category: 'street' },
    { color: '#0000ff', include: false, category: 'primary' },
  ];
  const placement = { x: 100, y: 200, width: 200, height: 100 };
  const batch = api.buildTraceFeatures(palette, assignments, placement, 20, 10, '描摹');
  assert.equal(batch.features.length, 2);
  assert.equal(batch.points, 7);
  assert.equal(batch.features[0].category, 'street');
  assert.equal(batch.features[0].name, '描摹 #ff0000 #1');
  assert.equal(batch.features[0].holes, undefined);
  assert.deepEqual(batch.features[0].points, [{ x: 100, y: 200 }, { x: 200, y: 200 }, { x: 300, y: 200 }]);
  assert.equal(batch.features[1].name, '描摹 #ff0000 #2');
  assert.deepEqual(batch.features[1].points, [{ x: 100, y: 220 }, { x: 140, y: 220 }, { x: 140, y: 260 }, { x: 100, y: 220 }]);

  const onlyBlue = api.buildTraceFeatures(palette, [assignments[0], { ...assignments[1], include: true }], placement, 20, 10, '');
  assert.equal(onlyBlue.features.length, 3);
  assert.equal(onlyBlue.features[2].category, 'primary');
  assert.equal(onlyBlue.features[2].name, 'Road trace #0000ff #1');
  assert.deepEqual(onlyBlue.features[2].points, [{ x: 110, y: 210 }, { x: 190, y: 210 }]);
  assert.throws(() => api.buildTraceFeatures(palette, assignments.map((item) => ({ ...item, include: false })), placement, 20, 10, ''), (error) => error.code === 'no_selection');
  assert.throws(() => api.buildTraceFeatures(palette, [{ ...assignments[0], category: '' }], placement, 20, 10, ''), (error) => error.code === 'category_unavailable' && error.color === '#ff0000');
  assert.throws(() => api.buildTraceFeatures(palette, assignments, { x: 0, y: 0, width: 0 }, 20, 10, ''), (error) => error.code === 'invalid_placement');
  assert.throws(() => api.buildTraceFeatures(palette, assignments, { x: 1e9, y: 0, width: 200 }, 20, 10, ''), (error) => error.code === 'out_of_range');
  assert.throws(() => api.buildTraceFeatures('nope', assignments, placement, 20, 10, ''), (error) => error.code === 'parse_error');
  assert.throws(() => api.buildTraceFeatures(palette, null, placement, 20, 10, ''), (error) => error.code === 'no_selection');

  const twoPointClosed = [{ color: '#00ff00', lines: [{ points: [{ x: 0, y: 0 }, { x: 5, y: 5 }], closed: true }] }];
  const openFromClosed = api.buildTraceFeatures(twoPointClosed, [{ color: '#00ff00', include: true, category: 'path' }], { x: 0, y: 0, width: 10, height: 10 }, 10, 10, 'T');
  assert.equal(openFromClosed.features[0].points.length, 2);
  const longName = api.buildTraceFeatures(palette, [assignments[0]], placement, 20, 10, 'x'.repeat(200));
  assert.equal(longName.features[0].name.length, 120);

  const line = { points: [{ x: 0, y: 0 }, { x: 1, y: 0 }], closed: false };
  const tooMany = [{ color: '#ff0000', lines: Array.from({ length: api.MAX_BATCH_OBJECTS + 1 }, () => line) }];
  assert.throws(() => api.buildTraceFeatures(tooMany, [{ color: '#ff0000', include: true, category: 'street' }], { x: 0, y: 0, width: 100, height: 100 }, 100, 100, 'T'), (error) => error.code === 'too_many_objects' && error.limit === api.MAX_BATCH_OBJECTS);
  const exact = api.buildTraceFeatures([{ color: '#ff0000', lines: Array.from({ length: api.MAX_BATCH_OBJECTS }, () => line) }], [{ color: '#ff0000', include: true, category: 'street' }], { x: 0, y: 0, width: 100, height: 100 }, 100, 100, 'T');
  assert.equal(exact.features.length, api.MAX_BATCH_OBJECTS);

  const fullLine = { points: Array.from({ length: api.MAX_LINE_POINTS }, (_, index) => ({ x: index, y: 0 })), closed: false };
  const thirty = Array.from({ length: 30 }, () => fullLine);
  const atLimit = api.buildTraceFeatures([{ color: '#00ff00', lines: thirty }], [{ color: '#00ff00', include: true, category: 'street' }], { x: 0, y: 0, width: 2000, height: 1000 }, 2000, 1000, 'T');
  assert.equal(atLimit.points, api.MAX_BATCH_POINTS);
  assert.equal(atLimit.features.length, 30);
  assert.throws(
    () => api.buildTraceFeatures([{ color: '#00ff00', lines: [...thirty, fullLine] }], [{ color: '#00ff00', include: true, category: 'street' }], { x: 0, y: 0, width: 2000, height: 1000 }, 2000, 1000, 'T'),
    (error) => error.code === 'too_many_points' && error.limit === api.MAX_BATCH_POINTS,
  );

  const zigzag = Array.from({ length: 2500 }, (_, index) => ({ x: index, y: index % 2 }));
  const fitted = api.buildTraceFeatures([{ color: '#ff0000', lines: [{ points: zigzag, closed: false }] }], [{ color: '#ff0000', include: true, category: 'street' }], { x: 0, y: 0, width: 2500, height: 100 }, 2500, 100, 'T');
  assert.ok(fitted.features[0].points.length >= 2 && fitted.features[0].points.length <= api.MAX_LINE_POINTS);
  const ring = Array.from({ length: 2500 }, (_, index) => {
    const angle = index / 2500 * Math.PI * 2;
    return { x: 500 + Math.cos(angle) * 500, y: 500 + Math.sin(angle) * 500 };
  });
  const closedFitted = api.buildTraceFeatures([{ color: '#ff0000', lines: [{ points: ring, closed: true }] }], [{ color: '#ff0000', include: true, category: 'street' }], { x: 0, y: 0, width: 1000, height: 1000 }, 1000, 1000, 'T');
  const closedPoints = closedFitted.features[0].points;
  assert.ok(closedPoints.length >= 4 && closedPoints.length <= api.MAX_LINE_POINTS);
  assert.deepEqual(closedPoints[0], closedPoints[closedPoints.length - 1]);
});

test('embedded worker traces RGBA roads into color centerlines', async () => {
  const api = await loadPlugin();
  const worker = makeWorker(api);
  const width = 80;
  const height = 60;
  const pixels = new Uint8Array(width * height * 4);
  const paintRect = (x0, y0, x1, y1, rgba) => {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const offset = (y * width + x) * 4;
        pixels[offset] = rgba[0];
        pixels[offset + 1] = rgba[1];
        pixels[offset + 2] = rgba[2];
        pixels[offset + 3] = rgba[3];
      }
    }
  };
  paintRect(10, 12, 70, 17, [230, 40, 40, 255]);
  paintRect(10, 42, 70, 47, [40, 90, 230, 255]);
  const options = api.buildEngineOptions({ maxColors: 4, filterSpeckle: 0, simplify: 0.5, maxEdge: 1024 });
  const response = request(worker, { id: 1, type: 'convert-pixels', pixels, width, height, options, reportProgress: false });
  assert.equal(response.type, 'success', response.error || 'worker failed');
  const result = response.result;
  assert.equal(result.width, width);
  assert.equal(result.height, height);
  assert.equal(result.opaque, 600);
  assert.equal(result.palette.length, 2);
  const red = result.palette.find((entry) => entry.color === '#e62828');
  const blue = result.palette.find((entry) => entry.color === '#285ae6');
  assert.ok(red && blue);
  for (const [entry, y] of [[red, 14.5], [blue, 44.5]]) {
    assert.equal(entry.background, false);
    assert.equal(entry.area, 300);
    assert.equal(entry.lines.length, 1);
    const line = entry.lines[0];
    assert.equal(line.closed, false);
    assert.ok(line.length > 45, 'road length ' + line.length);
    assert.ok(line.points.length >= 2);
    for (const point of line.points) {
      assert.ok(point.x >= 10 && point.x <= 70);
      assert.ok(Math.abs(point.y - y) < 3.5, 'centerline y ' + point.y);
    }
  }
  const parsed = api.parseTraceResult(result);
  assert.equal(parsed.totalLines, 2);
  const assignments = parsed.palette.map((entry, index) => ({ color: entry.color, include: true, category: index === 0 ? 'secondary' : 'primary' }));
  const batch = api.buildTraceFeatures(parsed.palette, assignments, { x: 0, y: 0, width: 160, height: 120 }, width, height, '道路');
  assert.equal(batch.features.length, 2);
  assert.deepEqual(new Set(batch.features.map((feature) => feature.category)), new Set(['secondary', 'primary']));
  for (const feature of batch.features) {
    assert.equal(feature.holes, undefined);
    assert.ok(feature.points.length >= 2);
  }

  const emptyPixels = new Uint8Array(8 * 8 * 4);
  const empty = request(worker, { id: 2, type: 'convert-pixels', pixels: emptyPixels, width: 8, height: 8, options, reportProgress: false });
  assert.equal(empty.type, 'success');
  assert.equal(empty.result.opaque, 0);
  assert.equal(empty.result.palette.length, 0);

  const whitePixels = new Uint8Array(80 * 60 * 4);
  const paint = (target, x0, y0, x1, y1, rgba) => {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const offset = (y * 80 + x) * 4;
        target[offset] = rgba[0];
        target[offset + 1] = rgba[1];
        target[offset + 2] = rgba[2];
        target[offset + 3] = 255;
      }
    }
  };
  paint(whitePixels, 0, 0, 80, 60, [250, 250, 250]);
  paint(whitePixels, 10, 28, 70, 34, [20, 20, 20]);
  const withBackground = request(worker, { id: 3, type: 'convert-pixels', pixels: whitePixels, width: 80, height: 60, options, reportProgress: false });
  assert.equal(withBackground.type, 'success', withBackground.error || 'worker failed');
  const white = withBackground.result.palette.find((entry) => entry.color === '#fafafa');
  const black = withBackground.result.palette.find((entry) => entry.color === '#141414');
  assert.ok(white && black);
  assert.equal(white.background, true);
  assert.equal(white.lines.length, 0, 'background color must never produce centerlines');
  assert.equal(black.background, false);
  assert.equal(black.area, 360);
  assert.equal(black.lines.length, 1);
  assert.ok(black.lines[0].length > 45);
  assert.ok(Math.abs(black.lines[0].points[0].y - 30.5) < 2.5);

  const badSize = request(worker, { id: 4, type: 'convert-pixels', pixels: emptyPixels, width: 0, height: 8, options, reportProgress: false });
  assert.equal(badSize.type, 'error');
  assert.equal(badSize.code, 'invalid_input');
  const badType = request(worker, { id: 5, type: 'nope', pixels: emptyPixels, width: 8, height: 8, options, reportProgress: false });
  assert.equal(badType.type, 'error');
  assert.equal(badType.code, 'invalid_request');
  const badOptions = request(worker, { id: 6, type: 'convert-pixels', pixels: emptyPixels, width: 8, height: 8, options: { maxColors: 1 }, reportProgress: false });
  assert.equal(badOptions.type, 'error');
  assert.equal(badOptions.code, 'invalid_options');
});

test('embedded worker removes fringes and speckles, merges junctions and closes rings', async () => {
  const api = await loadPlugin();
  const worker = makeWorker(api);
  const makeImage = (width, height, paint) => {
    const pixels = new Uint8Array(width * height * 4);
    const set = (x, y, rgba) => {
      const offset = (y * width + x) * 4;
      pixels[offset] = rgba[0];
      pixels[offset + 1] = rgba[1];
      pixels[offset + 2] = rgba[2];
      pixels[offset + 3] = rgba[3];
    };
    const rect = (x0, y0, x1, y1, rgba) => {
      for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) set(x, y, rgba);
    };
    paint({ width, height, set, rect });
    return pixels;
  };
  const trace = (pixels, width, height, options, id) => {
    const response = request(worker, { id, type: 'convert-pixels', pixels, width, height, options, reportProgress: false });
    assert.equal(response.type, 'success', response.error || 'worker failed');
    return response.result;
  };
  const WHITE = [255, 255, 255, 255];
  const RED = [220, 30, 30, 255];
  const PINK = [255, 160, 160, 255];
  const DARK_RED = [120, 0, 0, 255];
  const GREEN = [0, 200, 0, 255];
  const options = api.buildEngineOptions({ maxColors: 12, filterSpeckle: 4, simplify: 0.5, maxEdge: 1024 });

  // A red band with 2px anti-aliasing and 2px outline fringes, plus isolated 3x3 speckles.
  const width = 100;
  const height = 70;
  const fringed = makeImage(width, height, ({ rect, set }) => {
    rect(0, 0, width, height, WHITE);
    rect(10, 18, 90, 20, PINK);
    rect(10, 20, 90, 22, DARK_RED);
    rect(10, 22, 90, 34, RED);
    rect(10, 34, 90, 36, DARK_RED);
    rect(10, 36, 90, 38, PINK);
    for (let i = 0; i < 14; i += 1) {
      const x = 6 + (i % 7) * 13;
      const y = 48 + Math.floor(i / 7) * 10;
      for (let dy = 0; dy < 3; dy += 1) for (let dx = 0; dx < 3; dx += 1) set(x + dx, y + dy, GREEN);
    }
  });
  const fringedResult = trace(fringed, width, height, options, 11);
  assert.equal(fringedResult.palette.length, 2, 'only the background and true road colors may remain');
  const white = fringedResult.palette.find((entry) => entry.color === '#ffffff');
  const red = fringedResult.palette.find((entry) => entry.color === '#dc1e1e');
  assert.ok(white && white.background, 'white background must be kept as a background swatch');
  assert.equal(white.lines.length, 0, 'background must not be traced');
  assert.ok(red && !red.background, 'red road color must survive cleanup');
  assert.equal(red.lines.length, 1, 'one filled road must produce exactly one centerline');
  assert.ok(red.lines[0].length > 60, 'road centerline length ' + red.lines[0].length);
  assert.equal(red.lines[0].closed, false);
  for (const point of red.lines[0].points) {
    assert.ok(Math.abs(point.y - 27.5) < 1.5, 'centerline should sit in the middle of the fill, y=' + point.y);
    assert.ok(point.x >= 10 && point.x <= 90);
  }

  // Same-color crossing roads must be rejoined into two full centerlines, not four arms.
  const crossSize = 100;
  const cross = makeImage(crossSize, crossSize, ({ rect }) => {
    rect(0, 0, crossSize, crossSize, WHITE);
    rect(20, 44, 80, 56, RED);
    rect(44, 20, 56, 80, RED);
  });
  const crossResult = trace(cross, crossSize, crossSize, options, 12);
  assert.equal(crossResult.palette.length, 2);
  const crossRed = crossResult.palette.find((entry) => entry.color === '#dc1e1e');
  assert.equal(crossRed.lines.length, 2, 'crossing roads must produce two centerlines');
  let horizontal = 0;
  let vertical = 0;
  for (const line of crossRed.lines) {
    assert.equal(line.closed, false);
    assert.ok(line.points.length >= 2);
    const first = line.points[0];
    const last = line.points[line.points.length - 1];
    const dx = Math.abs(last.x - first.x);
    const dy = Math.abs(last.y - first.y);
    if (dx > dy * 3) {
      horizontal += 1;
      assert.ok(line.length > 40, 'horizontal arm length ' + line.length);
    } else if (dy > dx * 3) {
      vertical += 1;
      assert.ok(line.length > 40, 'vertical arm length ' + line.length);
    }
  }
  assert.equal(horizontal, 1, 'one horizontal centerline');
  assert.equal(vertical, 1, 'one vertical centerline');
  assert.equal(crossResult.palette.find((entry) => entry.background).lines.length, 0);

  // A filled ring must stay one closed centerline.
  const ringSize = 100;
  const ring = makeImage(ringSize, ringSize, ({ rect, set }) => {
    rect(0, 0, ringSize, ringSize, WHITE);
    for (let y = 0; y < ringSize; y += 1) {
      for (let x = 0; x < ringSize; x += 1) {
        const distance = Math.hypot(x - 50, y - 50);
        if (distance >= 25 && distance <= 37) set(x, y, RED);
      }
    }
  });
  const ringResult = trace(ring, ringSize, ringSize, options, 13);
  assert.equal(ringResult.palette.length, 2);
  const ringRed = ringResult.palette.find((entry) => entry.color === '#dc1e1e');
  assert.equal(ringRed.lines.length, 1);
  assert.equal(ringRed.lines[0].closed, true, 'a ring road must produce one closed centerline');
  assert.ok(ringRed.lines[0].length > 100, 'ring centerline length ' + ringRed.lines[0].length);
  assert.ok(ringRed.lines[0].points.length >= 4);
  assert.equal(ringResult.palette.find((entry) => entry.background).lines.length, 0);

  // Thin fills below the detail filter are treated as noise; filter 0 keeps them.
  const thinWidth = 100;
  const thinHeight = 60;
  const thin = makeImage(thinWidth, thinHeight, ({ rect }) => {
    rect(0, 0, thinWidth, thinHeight, WHITE);
    rect(10, 28, 90, 31, RED);
  });
  const thinFiltered = trace(thin, thinWidth, thinHeight, options, 14);
  assert.equal(thinFiltered.palette.length, 1, 'a 3px road is removed by the default 4px detail filter');
  assert.equal(thinFiltered.palette[0].background, true);
  const noFilterOptions = api.buildEngineOptions({ maxColors: 8, filterSpeckle: 0, simplify: 0.5, maxEdge: 1024 });
  const thinKept = trace(thin, thinWidth, thinHeight, noFilterOptions, 15);
  const thinRed = thinKept.palette.find((entry) => entry.color === '#dc1e1e');
  assert.ok(thinRed, 'filter 0 must keep thin roads');
  assert.equal(thinRed.lines.length, 1);
  assert.equal(thinRed.background, false);
});

test('AI road recognition settings, endpoints, prompts and errors are validated', async () => {
  const api = await loadPlugin();
  assert.deepEqual(
    api.normalizeAiConfig({ baseUrl: ' https://api.example.test/v1/ ', model: ' vision-model ', apiKey: ' sk-secret-12345 ', drawMode: 'preview' }),
    { baseUrl: 'https://api.example.test/v1', model: 'vision-model', apiKey: 'sk-secret-12345' }
  );
  assert.equal(api.resolveAiEndpoint('https://api.example.test/v1'), 'https://api.example.test/v1/chat/completions');
  assert.equal(api.resolveAiEndpoint('https://api.example.test'), 'https://api.example.test/v1/chat/completions');
  assert.equal(api.resolveAiEndpoint('https://api.example.test/custom'), 'https://api.example.test/custom/chat/completions');
  assert.equal(api.resolveAiEndpoint('https://api.example.test/api/chat/completions'), 'https://api.example.test/api/chat/completions');
  assert.equal(api.validateAiConfig({ baseUrl: 'http://localhost:11434/v1/', model: 'qwen', apiKey: '' }).baseUrl, 'http://localhost:11434/v1');
  for (const [input, reason] of [
    [{ baseUrl: '', model: 'm' }, 'baseUrlRequired'],
    [{ baseUrl: 'ftp://api.example.test/v1', model: 'm' }, 'baseUrlProtocol'],
    [{ baseUrl: 'https://user:pass@api.example.test/v1', model: 'm' }, 'baseUrlCredentials'],
    [{ baseUrl: 'https://api.example.test/v1?x=1', model: 'm' }, 'baseUrlQuery'],
    [{ baseUrl: 'https://api.example.test/v1', model: '' }, 'modelRequired'],
    [{ baseUrl: 'https://api.example.test/v1', model: 'm'.repeat(201) }, 'modelTooLong'],
    [{ baseUrl: 'https://api.example.test/v1', model: 'm', apiKey: 'k'.repeat(4097) }, 'apiKeyTooLong']
  ]) {
    assert.throws(() => api.validateAiConfig(input), (error) => error.code === 'ai_config_invalid' && error.reason === reason);
  }
  const config = { baseUrl: 'https://api.example.test/v1', model: 'vision-model', apiKey: 'sk-secret-12345' };
  const categories = [{ id: 'street', name: '街道' }, { id: 'motorway', name: '高速公路' }];
  const visionBody = JSON.parse(api.buildAiVisionBody(config, 'data:image/png;base64,AAAA', 640, 480, categories, 'zh'));
  assert.equal(visionBody.model, 'vision-model');
  assert.equal(visionBody.stream, false);
  assert.equal(visionBody.messages[1].content[1].type, 'image_url');
  assert.equal(visionBody.messages[1].content[1].image_url.url, 'data:image/png;base64,AAAA');
  const visionPrompt = visionBody.messages[1].content[0].text;
  assert.match(visionPrompt, /640 x 480/);
  assert.match(visionPrompt, /0 to 1000/);
  assert.match(visionPrompt, /street/);
  assert.match(visionPrompt, /motorway/);
  assert.ok(visionPrompt.includes('512'));
  const mappingBody = JSON.parse(api.buildAiMappingBody(config, [
    { color: '#dc1e1e', lines: [{ points: [] }], area: 321.6, background: false },
    { color: '#ffffff', lines: [], area: 5000, background: true }
  ], categories, 'zh'));
  const mappingPrompt = mappingBody.messages.map((message) => message.content).join('\n');
  assert.match(mappingPrompt, /#dc1e1e/);
  assert.match(mappingPrompt, /"roads":1/);
  assert.match(mappingPrompt, /街道/);
  assert.ok(!mappingPrompt.includes('#ffffff'), 'background colors without roads are not sent for mapping');
  const redacted = api.providerErrorMessage({
    ok: false, status: 401, statusText: 'Unauthorized',
    body: JSON.stringify({ error: { message: 'bad key sk-secret-12345 with Bearer sk-secret-12345' } })
  }, 'sk-secret-12345');
  assert.match(redacted, /401/);
  assert.ok(!redacted.includes('sk-secret-12345'));
  assert.throws(() => api.extractModelContent({ ok: false, status: 500, statusText: 'Error', body: 'boom' }, 'k'), (error) => error.code === 'ai_http');
  assert.throws(() => api.extractModelContent({ ok: true, status: 200, body: JSON.stringify({ error: { message: 'nope' } }) }, 'k'), (error) => error.code === 'ai_provider');
  assert.equal(api.extractModelContent({ ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] } }] }) }, 'k'), 'AB');
  for (const code of ['ai_not_configured', 'ai_unsupported', 'ai_invalid_response', 'ai_empty_response', 'ai_no_roads', 'ai_too_many_roads', 'ai_too_many_points', 'ai_request_too_large', 'ai_image_failed', 'ai_mapping_invalid', 'no_ai_selection', 'trace_empty']) {
    const text = api.describeError(api.traceError(code, null, { limit: 512 }));
    assert.ok(typeof text === 'string' && text.length > 0, code);
  }
  assert.match(api.describeError(api.traceError('ai_config_invalid', null, { reason: 'baseUrlProtocol' })), /http/);
  assert.match(api.describeError(api.traceError('road_layer_unavailable', null, { road: 'Main' })), /Main/);
  for (const key of ['aiTitle', 'aiHint', 'aiPrivacy', 'aiRun', 'aiRunning', 'aiMappingRunning', 'aiReady', 'aiResultCount', 'aiRoadsTitle', 'aiRoadsHint', 'aiRoadDefaultName', 'roadPointCount', 'closedRoad', 'aiNotConfigured', 'aiUnsupported', 'aiConfigInvalid', 'aiConfigRead', 'aiHttpError', 'aiProviderError', 'aiInvalidResponse', 'aiEmptyResponse', 'aiNoRoads', 'aiTooManyRoads', 'aiTooManyPoints', 'aiRequestTooLarge', 'aiImageFailed', 'aiMappingInvalid', 'aiFallback', 'aiFallbackMapped', 'aiFallbackMapFailed', 'aiFallbackEmpty', 'aiFallbackFailed', 'roadLayerUnavailable', 'noAiSelection']) {
    assert.ok(api.TEXTS[key] && typeof api.TEXTS[key].zh === 'string' && api.TEXTS[key].zh.length > 0, 'zh ' + key);
    assert.ok(api.TEXTS[key] && typeof api.TEXTS[key].en === 'string' && api.TEXTS[key].en.length > 0, 'en ' + key);
  }
});

test('parseVisionResponse accepts normalized, unit and pixel coordinates with fences', async () => {
  const api = await loadPlugin();
  const response = (content) => ({ ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content } }] }) });
  const roads = [
    { name: 'Main', layer: 'street', closed: false, points: [[0, 0], [500, 500], [1000, 1000]] },
    { name: '', layer: 'motorway', closed: true, points: [[0, 0], [1000, 0], [1000, 1000]] },
    { name: 'dropped', layer: 'street', points: [[100, 100]] }
  ];
  const parsed = api.parseVisionResponse(response('\u0060\u0060\u0060json\n' + JSON.stringify({ roads }) + '\n\u0060\u0060\u0060'), 1000, 500, '');
  assert.equal(parsed.coordinateMode, '1000');
  assert.equal(parsed.roads.length, 2);
  assert.deepEqual(parsed.roads[0].points, [{ x: 0, y: 0 }, { x: 500, y: 250 }, { x: 1000, y: 500 }]);
  assert.equal(parsed.roads[0].name, 'Main');
  assert.equal(parsed.roads[0].layer, 'street');
  assert.equal(parsed.roads[1].closed, true);
  assert.equal(parsed.roads[1].points.length, 3);

  const unit = api.parseVisionResponse(response(JSON.stringify([
    { name: 'A', closed: false, points: [[0, 0], [1, 0.5]] },
    { name: 'B', closed: true, points: [[0, 0], [0.5, 0]] }
  ])), 200, 100, '');
  assert.equal(unit.coordinateMode, 'unit');
  assert.deepEqual(unit.roads[0].points, [{ x: 0, y: 0 }, { x: 200, y: 50 }]);
  assert.equal(unit.roads[1].closed, false, 'a two-point closed road is treated as open');
  assert.equal(unit.roads[1].points.length, 2);

  const pixel = api.parseVisionResponse(response(JSON.stringify({ roads: [{ name: 'P', points: [[1500, 200], [100, 900]] }] })), 2000, 1000, '');
  assert.equal(pixel.coordinateMode, 'pixel');
  assert.deepEqual(pixel.roads[0].points, [{ x: 1500, y: 200 }, { x: 100, y: 900 }]);

  const objectPoints = api.parseVisionResponse(response('Here is the result: ' + JSON.stringify({ roads: [{ name: 'O', points: [{ x: 0.25, y: 0.5 }, { x: 0.75, y: 1 }] }] })), 100, 100, '');
  assert.equal(objectPoints.coordinateMode, 'unit');
  assert.deepEqual(objectPoints.roads[0].points, [{ x: 25, y: 50 }, { x: 75, y: 100 }]);

  assert.throws(() => api.parseVisionResponse(response('{"roads":[]}'), 100, 100, ''), (error) => error.code === 'ai_no_roads');
  assert.throws(() => api.parseVisionResponse(response('not json'), 100, 100, ''), (error) => error.code === 'ai_invalid_response');
  assert.throws(() => api.parseVisionResponse(response(JSON.stringify({ roads: [{ points: [[-5, 0], [1500, 10]] }] })), 1000, 100, ''), (error) => error.code === 'ai_invalid_response');
  const manyRoads = Array.from({ length: api.MAX_AI_ROADS + 1 }, () => ({ points: [[0, 0], [1, 1]] }));
  assert.throws(() => api.parseVisionResponse(response(JSON.stringify({ roads: manyRoads })), 100, 100, ''), (error) => error.code === 'ai_too_many_roads');
  const manyPoints = [{ points: Array.from({ length: 120001 }, () => [0, 0]) }];
  assert.throws(() => api.parseVisionResponse(response(JSON.stringify({ roads: manyPoints })), 100, 100, ''), (error) => error.code === 'ai_too_many_points');
  assert.throws(() => api.parseVisionResponse({ ok: false, status: 429, statusText: 'Too Many Requests', body: '{"error":{"message":"slow down"}}' }, 100, 100, ''), (error) => error.code === 'ai_http' && /429/.test(error.message));
});

test('AI layer mapping, road features and batch limits are validated', async () => {
  const api = await loadPlugin();
  const categories = [{ id: 'street', name: 'Street' }, { id: 'motorway', name: '高速公路' }];
  const palette = [
    { color: '#dc1e1e', lines: [{ points: [] }], area: 10, background: false },
    { color: '#2d7dd2', lines: [{ points: [] }], area: 8, background: false },
    { color: '#ffffff', lines: [], area: 100, background: true }
  ];
  const response = (content) => ({ ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content } }] }) });
  const mapping = api.parseMappingResponse(response(JSON.stringify({ assignments: [
    { color: '#DC1E1E', layer: 'Street' },
    { color: '#2d7dd2', layer: '高速公路' },
    { color: '#ffffff', layer: 'street' },
    { color: '#dc1e1e', layer: 'missing' },
    { color: '#000000', layer: 'street' }
  ] })), palette, categories, '');
  assert.deepEqual(mapping, { '#dc1e1e': 'street', '#2d7dd2': 'motorway', '#ffffff': 'street' });
  const mappingForm = api.parseMappingResponse(response(JSON.stringify({ mapping: { '#dc1e1e': 'street', '#2d7dd2': 'missing' } })), palette, categories, '');
  assert.deepEqual(mappingForm, { '#dc1e1e': 'street' });
  assert.throws(() => api.parseMappingResponse(response('{"assignments":[{"color":"#123456","layer":"street"}]}'), palette, categories, ''), (error) => error.code === 'ai_mapping_invalid');
  const trace = { assignments: [{ color: '#dc1e1e', include: true, category: 'street' }, { color: '#2d7dd2', include: true, category: 'street' }] };
  assert.equal(api.applyPaletteMapping(trace, mapping), 2);
  assert.deepEqual(trace.assignments.map((entry) => entry.category), ['street', 'motorway']);

  const roads = [
    { name: 'Main', points: [{ x: 0, y: 0 }, { x: 100, y: 100 }], closed: false, include: true, category: 'street' },
    { name: '', points: [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }], closed: true, include: true, category: 'motorway' }
  ];
  const batch = api.buildAiTraceFeatures(roads, { x: 100, y: 200, width: 200, height: 200 }, 100, 100, 'AI Road');
  assert.equal(batch.features.length, 2);
  assert.equal(batch.features[0].category, 'street');
  assert.equal(batch.features[0].name, 'Main');
  assert.deepEqual(batch.features[0].points, [{ x: 100, y: 200 }, { x: 300, y: 400 }]);
  assert.equal(batch.features[1].category, 'motorway');
  assert.equal(batch.features[1].name, 'AI Road #2');
  assert.deepEqual(batch.features[1].points, [
    { x: 100, y: 200 }, { x: 200, y: 200 }, { x: 200, y: 300 }, { x: 100, y: 200 }
  ]);
  assert.ok(!batch.features[1].holes);
  const openTwo = api.buildAiTraceFeatures([{ name: 'Tiny', points: [{ x: 0, y: 0 }, { x: 10, y: 10 }], closed: true, include: true, category: 'street' }], { x: 0, y: 0, width: 100, height: 100 }, 100, 100, '');
  assert.equal(openTwo.features[0].points.length, 2);
  assert.throws(() => api.buildAiTraceFeatures([{ ...roads[0], category: '' }], { x: 0, y: 0, width: 100, height: 100 }, 100, 100, ''), (error) => error.code === 'road_layer_unavailable');
  assert.throws(() => api.buildAiTraceFeatures([{ ...roads[0], include: false }], { x: 0, y: 0, width: 100, height: 100 }, 100, 100, ''), (error) => error.code === 'no_ai_selection');
  assert.throws(() => api.buildAiTraceFeatures(roads, { x: 0, y: 0, width: 0, height: 100 }, 100, 100, ''), (error) => error.code === 'invalid_placement');
  const many = Array.from({ length: 513 }, (_, index) => ({ name: 'R' + index, points: [{ x: 0, y: 0 }, { x: 10, y: 10 }], include: true, category: 'street' }));
  assert.throws(() => api.buildAiTraceFeatures(many, { x: 0, y: 0, width: 100, height: 100 }, 100, 100, ''), (error) => error.code === 'too_many_objects');
});

