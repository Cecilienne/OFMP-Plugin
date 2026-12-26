// Collaboration tests: connection codes, fragments, project sync, Yjs merging, bridge handshake.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createProject } from '../../../OFMP/src/editor/model/model.js';
import {
  SHARED_DISPLAY_KEYS,
  applyDocumentUpdate,
  buildProjectFromCore,
  createDocumentFromProject,
  createEmptyDocument,
  encodeDocumentState,
  extractProjectCore,
  isSupportedProject,
  materializeCore,
  resetBaseline,
  syncProjectToDoc,
  COLLAB_REMOTE_ORIGIN,
} from '../../../OFMP/src/editor/collab/project-sync.js';
import { createCollabBridge } from '../../../OFMP/src/editor/collab/bridge.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pluginDir = path.join(repoRoot, 'plugins', 'ofmp.collab');

let pluginPromise = null;
function loadPlugin() {
  if (!pluginPromise) {
    pluginPromise = (async () => {
      const source = await fs.readFile(path.join(pluginDir, 'index.js'), 'utf8');
      const factory = vm.runInThisContext(
        '(function (module) {' + source + '\nreturn module.exports;})',
        { filename: 'ofmp.collab/index.js' },
      );
      return factory({ exports: {} });
    })();
  }
  return pluginPromise;
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

function clone(value) {
  return structuredClone(value);
}

function sampleProject(name, id) {
  const project = createProject();
  project.id = id || 'map-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  project.name = name;
  project.nodes = {
    n1: { id: 'n1', x: 10, y: 20 },
    n2: { id: 'n2', x: 30, y: 40 },
    n3: { id: 'n3', x: 50, y: 60 },
  };
  project.features = [
    { id: 'f1', geometry: 'point', category: 'place', nodes: ['n1'], extensions: { svgSource: { referenceId: 'ref-1' }, custom: 'keep' } },
    { id: 'f2', geometry: 'line', category: 'road', nodes: ['n1', 'n2'] },
    { id: 'f3', geometry: 'text', category: 'label', nodes: ['n3'], text: 'Hello', style: { color: '#123456' } },
  ];
  project.relations = [{ id: 'r1', type: 'administrative', a: 'f1', b: 'f2' }];
  project.styles = { ...project.styles, place: { ...(project.styles && project.styles.place ? project.styles.place : {}), color: '#ff0000', fontSize: 12 } };
  project.references = [{ id: 'ref-1', kind: 'image', name: 'ref.png' }];
  project.extensions = {
    ...project.extensions,
    layers: { hidden: ['f2'], locked: [] },
    planet: { seed: 42 },
    planetAtlas: { tiles: [] },
    terrainSources: [{ id: 'terrain-1' }],
    gridVisible: false,
    customLayers: [{ id: 'custom-1', name: 'Custom layer' }],
    styleTheme: { id: 'theme-1' },
    smartRoadModel: 3,
  };
  project.extensions.display = {
    ...project.extensions.display,
    styleRanges: { road: [[1, 2]] },
    minZoom: 2,
    maxZoom: 21,
    styleRevision: 7,
    styleLabelOverridesByLayer: { road: { 1: { name: 'Main' } } },
    drivingSide: 'right',
    shortcuts: { 'Ctrl+Q': 'guest' },
    favorites: ['road'],
    smoothRealRailway: true,
    activeLabelPlace: 'somewhere',
    stylePreset: 'local-only',
  };
  return project;
}

test('collab plugin manifest and files are valid', async () => {
  for (const name of ['index.js', 'style.css', 'plugin.json']) {
    await fs.access(path.join(pluginDir, name));
  }
  const manifest = JSON.parse(await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(manifest.id, 'ofmp.collab');
  assert.equal(manifest.apiVersion, 1);
  assert.equal(manifest.main, 'index.js');
  assert.deepEqual(manifest.styles, ['style.css']);
  assert.equal(manifest.version, '1.0.0');
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.length > 20);
});

test('settings and STUN servers are normalized and validated', async () => {
  const api = await loadPlugin();
  assert.deepEqual(api.normalizeSettings(null), { nickname: '', stun: api.DEFAULT_STUN });
  assert.deepEqual(api.normalizeSettings({ nickname: '  Alice\n Bob  ', stun: '  stun:a.example:3478, stuns:b.example  ' }), {
    nickname: 'Alice Bob',
    stun: 'stun:a.example:3478, stuns:b.example',
  });
  assert.equal(api.normalizeSettings({ nickname: 'x'.repeat(80) }).nickname.length, 40);
  assert.equal(api.normalizeSettings({ nickname: 12 }).nickname, '');

  assert.deepEqual(api.parseStunUrls(''), []);
  assert.deepEqual(api.parseStunUrls('stun:stun.l.google.com:19302, stun://stun1.example.org:3478 stuns://secure.example:5349?transport=tcp'), [
    'stun:stun.l.google.com:19302',
    'stun:stun1.example.org:3478',
    'stuns:secure.example:5349?transport=tcp',
  ]);
  assert.deepEqual(api.parseStunUrls('stun:a, stun:a'), ['stun:a']);
  assert.deepEqual(api.buildIceServers(''), []);
  assert.deepEqual(api.buildIceServers('stun:a:3478, stun:b:3478'), [{ urls: ['stun:a:3478', 'stun:b:3478'] }]);
  for (const bad of ['http://example.org', 'stun:', 'turn:turn.example.org', 'stun:a, stun:b, stun:c, stun:d, stun:e', 'stun:a b@c', 'stun:a:3478/extra']) {
    assert.throws(() => api.parseStunUrls(bad), (error) => error.code === 'badStun', bad);
  }
  assert.throws(() => api.parseStunUrls('stun:' + 'a'.repeat(210)), (error) => error.code === 'badStun');
});

test('base64 helpers handle chunk boundaries and reject tampered data', async () => {
  const api = await loadPlugin();
  const bytes = new Uint8Array(100000);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 31 + 7) & 0xff;
  const encoded = api.encodeBase64(bytes);
  assert.equal(encoded.length, Math.ceil(bytes.length / 3) * 4);
  assert.deepEqual(Array.from(api.decodeBase64(encoded)), Array.from(bytes));
  await expectCode(Promise.resolve().then(() => api.decodeBase64('AAAA', 2)), 'tooLarge');
  await expectCode(Promise.resolve().then(() => api.decodeBase64('AA=A', 100)), 'badBase64');
});

test('signal codes round-trip with plain and gzip prefixes and validate payloads', async () => {
  const api = await loadPlugin();
  const candidates = [
    { candidate: 'candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host generation 0', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd' },
    { candidate: 'candidate:2 1 udp 1686052607 203.0.113.5 40000 typ srflx raddr 192.168.1.10 rport 54321 generation 0', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: null },
  ];
  const longSdp = Array.from({ length: 160 }, (_, index) => 'a=rtpmap:' + index + ' opus/48000/2').join('\r\n');
  const code = await api.encodeSignal('offer', longSdp, candidates);
  assert.ok(code.startsWith(api.CODE_PREFIX_GZIP), 'repetitive SDP should use the gzip prefix');
  assert.match(code, /^[A-Za-z0-9_-]+$/);
  const decoded = await api.decodeSignal(' \n' + code + '\n', 'offer');
  assert.equal(decoded.type, 'offer');
  assert.equal(decoded.sdp, longSdp);
  assert.deepEqual(decoded.candidates, candidates);
  await expectCode(api.decodeSignal(code, 'answer'), 'badType');

  const plainPayload = { v: 1, type: 'answer', sdp: 'v=0\r\na=sendrecv', candidates: [] };
  const plainCode = api.CODE_PREFIX_PLAIN + Buffer.from(JSON.stringify(plainPayload), 'utf8').toString('base64url');
  const plainDecoded = await api.decodeSignal(plainCode, 'answer');
  assert.deepEqual(plainDecoded, plainPayload);
  await expectCode(api.decodeSignal('', 'offer'), 'empty');
  await expectCode(api.decodeSignal('   ', 'offer'), 'empty');
  await expectCode(api.decodeSignal('OFMP-OTHER-1-AAAA', 'offer'), 'badPrefix');
  await expectCode(api.decodeSignal(api.CODE_PREFIX_PLAIN + '***', 'offer'), 'badBase64');
  await expectCode(api.decodeSignal(api.CODE_PREFIX_PLAIN + 'AAAA', 'offer'), 'badJson');
  await expectCode(api.decodeSignal(api.CODE_PREFIX_GZIP + 'AAAA', 'offer'), 'badGzip');
  const makePlain = (payload) => api.CODE_PREFIX_PLAIN + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  await expectCode(api.decodeSignal(makePlain({ ...plainPayload, v: 2 }), 'answer'), 'badVersion');
  await expectCode(api.decodeSignal(makePlain({ ...plainPayload, type: 'other' }), 'answer'), 'badPayload');
  await expectCode(api.decodeSignal(makePlain({ ...plainPayload, sdp: '' }), 'answer'), 'badSdp');
  await expectCode(api.decodeSignal(makePlain({ ...plainPayload, candidates: 'nope' }), 'answer'), 'badPayload');
  await expectCode(api.decodeSignal(makePlain({ ...plainPayload, candidates: new Array(257).fill(candidates[0]) }), 'answer'), 'tooManyCandidates');
  await expectCode(api.decodeSignal(makePlain({ ...plainPayload, candidates: [{ candidate: '', sdpMid: '0', sdpMLineIndex: 0 }] }), 'answer'), 'badCandidate');
  await expectCode(api.decodeSignal(makePlain({ ...plainPayload, candidates: [{ candidate: 'a'.repeat(1025), sdpMid: '0', sdpMLineIndex: 0 }] }), 'answer'), 'badCandidate');
  await expectCode(api.decodeSignal(api.CODE_PREFIX_PLAIN + 'A'.repeat(700100), 'offer'), 'tooLong');
  await expectCode(api.encodeSignal('bogus', 'v=0', []), 'badPayload');
  await expectCode(api.encodeSignal('offer', '', []), 'badSdp');
  assert.deepEqual(api.serializeCandidate({ candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 }), { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: null });
});

test('presence sanitizes nickname and selection lists', async () => {
  const api = await loadPlugin();
  const longList = new Array(150).fill('id').map((value, index) => (index === 3 ? 'id' : 'id-' + index));
  const sanitized = api.sanitizePresence({ nick: '  Bob\nBuilder  ', selection: [...longList, 'x'.repeat(81), 7, null] });
  assert.equal(sanitized.nick, 'Bob Builder');
  assert.equal(sanitized.selection.length, 100);
  assert.equal(new Set(sanitized.selection).size, 100);
  assert.equal(sanitized.selection.includes('x'.repeat(81)), false);
  assert.deepEqual(api.sanitizePresence(null), { nick: '', selection: [] });
  assert.deepEqual(api.sanitizePresence({ nick: 'n'.repeat(50) }).nick.length, 32);
});

test('blob fragmentation and reassembly handle out-of-order and reject malformed fragments', async () => {
  const api = await loadPlugin();
  const bytes = new Uint8Array(30000);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 13 + 5) & 0xff;
  const messages = api.splitBlobMessages('update', bytes, 'transfer-1');
  assert.equal(messages.length, Math.ceil(api.encodeBase64(bytes).length / api.MAX_CHUNK_CHARS));
  assert.ok(messages.length >= 3);
  for (const message of messages) {
    assert.equal(message.v, 1);
    assert.equal(message.t, 'frag');
    assert.equal(message.k, 'update');
    assert.equal(message.id, 'transfer-1');
    assert.ok(message.d.length <= api.MAX_CHUNK_CHARS);
    assert.ok(JSON.stringify(message).length <= 14048 + 512);
  }
  const store = new Map();
  const ordered = messages.slice().reverse();
  let result = null;
  for (let index = 0; index < ordered.length; index += 1) {
    result = api.collectFragment(store, ordered[index], 8) || result;
  }
  assert.deepEqual(Array.from(result.bytes), Array.from(bytes));
  assert.equal(result.kind, 'update');
  assert.equal(store.size, 0);

  const first = messages[0];
  assert.equal(api.collectFragment(store, first, 8), null);
  assert.throws(() => api.collectFragment(store, first, 8), (error) => error.code === 'badMessage');
  assert.equal(store.size, 0);
  assert.throws(() => api.collectFragment(store, { ...first, n: 0 }, 8), (error) => error.code === 'badMessage');
  assert.throws(() => api.collectFragment(store, { ...first, i: 5 }, 8), (error) => error.code === 'badMessage');
  assert.throws(() => api.collectFragment(store, { ...first, k: 'other' }, 8), (error) => error.code === 'badMessage');
  assert.throws(() => api.collectFragment(store, { ...first, d: 'A'.repeat(api.MAX_CHUNK_CHARS + 1) }, 8), (error) => error.code === 'badMessage');
  assert.throws(() => api.collectFragment(store, { ...first, id: 'bad id!' }, 8), (error) => error.code === 'badMessage');
  assert.throws(() => api.collectFragment(store, { v: 1, t: 'frag', id: 'bad-base64', k: 'update', i: 0, n: 1, d: '***!' }, 8), (error) => error.code === 'badMessage');

  const secondMessages = api.splitBlobMessages('state', new Uint8Array([1, 2, 3, 4]), 'transfer-2');
  assert.equal(secondMessages.length, 1);
  const bigMessages = api.splitBlobMessages('update', bytes.slice(0, 50000), 'transfer-3');
  assert.ok(bigMessages.length >= 2);
  const interleaved = new Map();
  let resultTwo = null;
  let resultThree = null;
  const max = Math.max(secondMessages.length, bigMessages.length);
  for (let index = 0; index < max; index += 1) {
    if (index < secondMessages.length) resultTwo = api.collectFragment(interleaved, secondMessages[index], 8) || resultTwo;
    if (index < bigMessages.length) resultThree = api.collectFragment(interleaved, bigMessages[index], 8) || resultThree;
  }
  assert.deepEqual(Array.from(resultTwo.bytes), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(resultThree.bytes), Array.from(bytes.slice(0, 50000)));
  assert.equal(interleaved.size, 0);

  for (let index = 0; index < 8; index += 1) {
    assert.equal(api.collectFragment(interleaved, { v: 1, t: 'frag', id: 'partial-' + index, k: 'update', i: 0, n: 2, d: 'AAAA' }, 8), null);
  }
  assert.throws(() => api.collectFragment(interleaved, { v: 1, t: 'frag', id: 'partial-8', k: 'update', i: 0, n: 2, d: 'AAAA' }, 8), (error) => error.code === 'badMessage');
  await expectCode(Promise.resolve().then(() => api.splitBlobMessages('bogus', bytes, 'id')), 'badMessage');
  await expectCode(Promise.resolve().then(() => api.splitBlobMessages('update', [1, 2], 'id')), 'badMessage');
  await expectCode(Promise.resolve().then(() => api.splitBlobMessages('update', new Uint8Array(0), 'id')), 'badMessage');
  await expectCode(Promise.resolve().then(() => api.splitBlobMessages('update', bytes, 'bad id')), 'badMessage');
  await expectCode(Promise.resolve().then(() => api.splitBlobMessages('update', new Uint8Array(api.MAX_UPDATE_BYTES + 1), 'id')), 'tooLarge');
});

test('project core keeps map data and strips local-only state and references', () => {
  const host = sampleProject('Host Map', 'host-map');
  const { doc, baseline, core } = createDocumentFromProject(host);
  assert.equal(core.name, 'Host Map');
  assert.equal(core.format, 'ofmp');
  assert.deepEqual(core.nodes, host.nodes);
  assert.deepEqual(Object.keys(core.features).sort(), ['f1', 'f2', 'f3']);
  assert.deepEqual(core.features.f1.extensions, { custom: 'keep' });
  assert.equal(core.features.f2.geometry, 'line');
  assert.equal(core.features.f3.text, 'Hello');
  assert.ok(core.features.f1.__ofmpOrder < core.features.f2.__ofmpOrder);
  assert.ok(core.features.f2.__ofmpOrder < core.features.f3.__ofmpOrder);
  assert.equal(core.features.f1.id, 'f1');
  assert.equal(Object.keys(core).includes('references'), false);
  for (const key of ['layers', 'planet', 'planetAtlas', 'terrainSources', 'gridVisible']) {
    assert.equal(key in core.extensions, false, key + ' must stay local');
  }
  assert.deepEqual(core.extensions.customLayers, [{ id: 'custom-1', name: 'Custom layer' }]);
  assert.deepEqual(core.extensions.styleTheme, { id: 'theme-1' });
  assert.equal(core.extensions.smartRoadModel, 3);
  assert.equal(core.extensions.display.minZoom, 2);
  assert.equal(core.extensions.display.maxZoom, 21);
  assert.equal(core.extensions.display.styleRevision, 7);
  assert.equal(core.extensions.display.drivingSide, 'right');
  assert.deepEqual(core.extensions.display.styleRanges, { road: [[1, 2]] });
  for (const key of ['shortcuts', 'favorites', 'smoothRealRailway', 'activeLabelPlace', 'stylePreset']) {
    assert.equal(key in core.extensions.display, false, key + ' must stay local');
  }
  for (const key of ['__ofmpBaselineRanges', '__ofmpBaselineStyles']) {
    assert.equal(key in core.extensions.display, false);
  }
  assert.deepEqual(baseline, core);
  assert.deepEqual(materializeCore(doc), core);
  assert.deepEqual(extractProjectCore(host, null), core);
  assert.equal(syncProjectToDoc(doc, baseline, host).changed, false);

  host.name = 'Host Map Edited';
  host.nodes.n1.x = 99;
  const synced = syncProjectToDoc(doc, baseline, host);
  assert.equal(synced.changed, true);
  assert.equal(materializeCore(doc).name, 'Host Map Edited');
  assert.equal(materializeCore(doc).nodes.n1.x, 99);
  assert.equal(syncProjectToDoc(doc, baseline, host).changed, false);
});

test('guest adopts host project with replace and preserves only local editor preferences', () => {
  const host = sampleProject('Host Map', 'host-map');
  const { core } = createDocumentFromProject(host);
  const guestBase = sampleProject('Guest Old', 'guest-map');
  guestBase.extensions = {
    ...guestBase.extensions,
    layers: { hidden: ['old'], locked: [] },
    planet: { seed: 9 },
    planetAtlas: { tiles: ['guest'] },
    terrainSources: [{ id: 'guest-terrain' }],
    gridVisible: true,
    privateProjectData: { secret: 1 },
    railwayTool: { width: 3 },
  };
  guestBase.extensions.display = {
    ...guestBase.extensions.display,
    shortcuts: { guestOnly: true },
    minZoom: 9,
    styleRevision: 1,
    favorites: ['place'],
    activeLabelPlace: 'guest-place',
    stylePreset: 'guest-style',
  };
  guestBase.references = [{ id: 'guest-ref' }];

  const adopted = buildProjectFromCore(core, guestBase, { replace: true });
  assert.equal(adopted.name, 'Host Map');
  assert.equal(adopted.id, 'host-map');
  assert.deepEqual(adopted.nodes, host.nodes);
  assert.deepEqual(adopted.styles, core.styles);
  assert.deepEqual(adopted.defaults, core.defaults);
  assert.deepEqual(adopted.references, []);
  assert.deepEqual(adopted.features.map((feature) => feature.id), ['f1', 'f2', 'f3']);
  assert.deepEqual(adopted.features[0].extensions, { custom: 'keep' });
  assert.equal(adopted.features.some((feature) => '__ofmpOrder' in feature), false);
  assert.deepEqual(adopted.relations.map((relation) => relation.id), ['r1']);
  assert.equal(adopted.extensions.layers, undefined);
  assert.equal(adopted.extensions.planet, undefined);
  assert.equal(adopted.extensions.planetAtlas, undefined);
  assert.equal(adopted.extensions.terrainSources, undefined);
  assert.equal(adopted.extensions.privateProjectData, undefined);
  assert.equal(adopted.extensions.gridVisible, true);
  assert.deepEqual(adopted.extensions.railwayTool, { width: 3 });
  assert.deepEqual(adopted.extensions.customLayers, core.extensions.customLayers);
  assert.deepEqual(adopted.extensions.styleTheme, core.extensions.styleTheme);
  assert.deepEqual(adopted.extensions.display.shortcuts, { guestOnly: true });
  assert.deepEqual(adopted.extensions.display.favorites, ['place']);
  assert.equal(adopted.extensions.display.activeLabelPlace, 'guest-place');
  assert.equal(adopted.extensions.display.stylePreset, 'guest-style');
  assert.equal(adopted.extensions.display.minZoom, 2);
  assert.equal(adopted.extensions.display.styleRevision, 7);
  assert.deepEqual(adopted.extensions.display.styleRanges, { road: [[1, 2]] });
  assert.equal(Object.prototype.propertyIsEnumerable.call(adopted.extensions.display, '__ofmpBaselineRanges'), false);
  assert.equal(Object.prototype.propertyIsEnumerable.call(adopted.extensions.display, '__ofmpBaselineStyles'), false);
  assert.deepEqual(adopted.extensions.display.__ofmpBaselineRanges, { road: [[1, 2]] });
  assert.deepEqual(adopted.extensions.display.__ofmpBaselineStyles, adopted.styles);
  assert.equal(Object.keys(adopted.extensions.display).includes('__ofmpBaselineStyles'), false);

  const guestLocal = sampleProject('Guest Local', 'guest-map');
  guestLocal.extensions.layers = { hidden: ['f2'] };
  guestLocal.references = [{ id: 'local-ref' }];
  guestLocal.extensions.gridVisible = true;
  guestLocal.extensions.display.activeLabelPlace = 'local-place';
  const merged = buildProjectFromCore(core, guestLocal, { replace: false });
  assert.deepEqual(merged.references, [{ id: 'local-ref' }]);
  assert.deepEqual(merged.extensions.layers, { hidden: ['f2'] });
  assert.equal(merged.extensions.gridVisible, true);
  assert.equal(merged.extensions.display.activeLabelPlace, 'local-place');
  assert.equal(merged.extensions.display.minZoom, 2);
  assert.deepEqual(merged.extensions.customLayers, core.extensions.customLayers);
  assert.deepEqual(SHARED_DISPLAY_KEYS.includes('styleRanges'), true);
  assert.equal(isSupportedProject(host), true);
  assert.equal(isSupportedProject({ ...host, coordinateSystem: { type: 'planet', unit: 'm' } }), false);
});

test('concurrent edits merge deterministically across two Yjs documents and deletions propagate', () => {
  const hostBaseProject = sampleProject('Host Map', 'shared-map');
  const host = createDocumentFromProject(hostBaseProject);
  const guest = createEmptyDocument();
  applyDocumentUpdate(guest.doc, encodeDocumentState(host.doc), COLLAB_REMOTE_ORIGIN);
  const initialCore = materializeCore(guest.doc);
  guest.baseline = {};
  resetBaseline(guest.baseline, initialCore);
  const hostProject = buildProjectFromCore(materializeCore(host.doc), hostBaseProject, { replace: false });
  const guestBase = sampleProject('Guest Local', 'guest-map');
  guestBase.extensions.layers = { hidden: ['f2'] };
  const guestProject = buildProjectFromCore(initialCore, guestBase, { replace: true });
  guestBase.references = [];
  guestBase.extensions.gridVisible = true;

  hostProject.name = 'Host v2';
  hostProject.nodes.n1.x = 111;
  hostProject.extensions.display.minZoom = 5;
  hostProject.features.push({ id: 'f4', geometry: 'point', category: 'place', nodes: ['n3'] });
  hostProject.relations.push({ id: 'r-host', type: 'link', a: 'f1', b: 'f3' });
  guestProject.name = 'Guest v2';
  guestProject.nodes.n2.y = 222;
  guestProject.extensions.customLayers.push({ id: 'custom-2', name: 'Guest layer' });
  guestProject.features.find((feature) => feature.id === 'f2').style = { color: '#00ff00' };
  guestProject.relations.push({ id: 'r-guest', type: 'link', a: 'f1', b: 'f2' });
  guestProject.extensions.gridVisible = true;

  assert.equal(syncProjectToDoc(host.doc, host.baseline, hostProject).changed, true);
  assert.equal(syncProjectToDoc(guest.doc, guest.baseline, guestProject).changed, true);
  const hostState = encodeDocumentState(host.doc);
  const guestState = encodeDocumentState(guest.doc);
  applyDocumentUpdate(host.doc, guestState, COLLAB_REMOTE_ORIGIN);
  applyDocumentUpdate(guest.doc, hostState, COLLAB_REMOTE_ORIGIN);
  const hostCore = materializeCore(host.doc);
  const guestCore = materializeCore(guest.doc);
  assert.deepEqual(hostCore, guestCore);
  assert.ok(hostCore.name === 'Host v2' || hostCore.name === 'Guest v2');
  assert.equal(hostCore.nodes.n1.x, 111);
  assert.equal(hostCore.nodes.n2.y, 222);
  assert.equal(hostCore.nodes.n3.x, 50);
  assert.equal(hostCore.features.f4.id, 'f4');
  assert.equal(hostCore.features.f2.style.color, '#00ff00');
  assert.equal(hostCore.extensions.display.minZoom, 5);
  assert.equal(hostCore.extensions.gridVisible, undefined);
  assert.deepEqual(hostCore.extensions.customLayers.map((layer) => layer.id).sort(), ['custom-1', 'custom-2']);
  assert.deepEqual(hostCore.relations.r1.id, 'r1');
  assert.equal(hostCore.relations['r-host'].type, 'link');
  assert.equal(hostCore.relations['r-guest'].type, 'link');
  assert.ok(hostCore.relations['r-host'].__ofmpOrder > hostCore.relations.r1.__ofmpOrder);
  assert.ok(hostCore.relations['r-guest'].__ofmpOrder > hostCore.relations.r1.__ofmpOrder);
  assert.deepEqual(hostCore.extensions.display.styleRanges, { road: [[1, 2]] });

  const mergedHostProject = buildProjectFromCore(hostCore, hostProject, { replace: false });
  const mergedGuestProject = buildProjectFromCore(guestCore, guestBase, { replace: false });
  assert.deepEqual(mergedHostProject.features.map((feature) => feature.id), ['f1', 'f2', 'f3', 'f4']);
  assert.deepEqual(mergedHostProject.features.find((feature) => feature.id === 'f1').extensions.svgSource, { referenceId: 'ref-1' });
  assert.equal(mergedHostProject.features.find((feature) => feature.id === 'f1').extensions.custom, 'keep');
  assert.deepEqual(mergedGuestProject.features.map((feature) => feature.id), ['f1', 'f2', 'f3', 'f4']);
  assert.deepEqual(mergedGuestProject.relations.map((relation) => relation.id), mergedHostProject.relations.map((relation) => relation.id));
  assert.deepEqual(mergedGuestProject.references, []);
  assert.deepEqual(mergedGuestProject.extensions.layers, { hidden: ['f2'] });
  assert.equal(mergedGuestProject.extensions.gridVisible, true);

  resetBaseline(host.baseline, hostCore);
  resetBaseline(guest.baseline, guestCore);
  mergedHostProject.features = mergedHostProject.features.filter((feature) => feature.id !== 'f2');
  mergedHostProject.nodes.n5 = { id: 'n5', x: 1, y: 2 };
  assert.equal(syncProjectToDoc(host.doc, host.baseline, mergedHostProject).changed, true);
  syncProjectToDoc(guest.doc, guest.baseline, mergedGuestProject);
  const deletionHostState = encodeDocumentState(host.doc);
  const deletionGuestState = encodeDocumentState(guest.doc);
  applyDocumentUpdate(host.doc, deletionGuestState, COLLAB_REMOTE_ORIGIN);
  applyDocumentUpdate(guest.doc, deletionHostState, COLLAB_REMOTE_ORIGIN);
  const finalHost = materializeCore(host.doc);
  const finalGuest = materializeCore(guest.doc);
  assert.deepEqual(finalHost, finalGuest);
  assert.equal('f2' in finalHost.features, false);
  assert.equal(finalHost.features.f1.id, 'f1');
  assert.deepEqual(finalHost.nodes.n5, { id: 'n5', x: 1, y: 2 });
  assert.deepEqual(finalHost.nodes.n1, { id: 'n1', x: 111, y: 20 });
});

test('collab bridge syncs host snapshot, guest replacement, buffered updates and incremental edits', async () => {
  function makeSide(initialProject) {
    let current = initialProject;
    let syncAllowed = true;
    const counters = { incremental: 0, replace: 0 };
    const bridge = createCollabBridge({
      getProject: () => current,
      applyIncrementalProject: async (nextProject) => {
        counters.incremental += 1;
        current = nextProject;
        return true;
      },
      replaceProject: async (nextProject) => {
        counters.replace += 1;
        current = nextProject;
        return true;
      },
      canSync: () => syncAllowed,
    });
    return {
      bridge,
      counters,
      get current() { return current; },
      set current(value) { current = value; },
      setSyncAllowed(value) { syncAllowed = value; },
    };
  }

  const host = makeSide(sampleProject('Host Live', 'host-live'));
  const guest = makeSide(sampleProject('Guest Live', 'guest-live'));
  guest.current.extensions.display.shortcuts = { guestOnly: true };
  guest.current.extensions.layers = { hidden: ['f1'] };
  guest.current.references = [{ id: 'guest-ref' }];
  guest.current.extensions.gridVisible = true;
  let hostSession = null;
  let guestSession = null;
  try {
    hostSession = host.bridge.createSession({ role: 'host' });
    guestSession = guest.bridge.createSession({ role: 'guest' });
    assert.equal(hostSession.ready, true);
    assert.equal(guestSession.ready, false);
    assert.throws(() => guestSession.exportState(), /尚未收到房主的项目数据/);
    await assert.rejects(hostSession.importState(hostSession.exportState()), /只有加入者/);

    const hostUpdates = [];
    const guestUpdates = [];
    hostSession.onUpdate((bytes) => hostUpdates.push(new Uint8Array(bytes)));
    guestSession.onUpdate((bytes) => guestUpdates.push(new Uint8Array(bytes)));

    host.current.name = 'Host Before Snapshot';
    host.current.nodes.n1.x = 77;
    host.bridge.notifyProjectChanged();
    await hostSession.flush();
    assert.ok(hostUpdates.length >= 1);
    const earlyUpdate = hostUpdates[0];

    guestSession.importUpdate(earlyUpdate);
    assert.equal(guestSession.ready, false);

    const snapshot = hostSession.exportState();
    assert.ok(snapshot instanceof Uint8Array);
    await guestSession.importState(snapshot);
    assert.equal(guestSession.ready, true);
    assert.equal(guest.counters.replace, 1);
    assert.equal(guest.current.name, 'Host Before Snapshot');
    assert.equal(guest.current.id, 'host-live');
    assert.deepEqual(guest.current.references, []);
    assert.equal(guest.current.extensions.layers, undefined);
    assert.equal(guest.current.extensions.gridVisible, true);
    assert.deepEqual(guest.current.extensions.display.shortcuts, { guestOnly: true });
    await guestSession.flush();
    assert.equal(guest.current.name, 'Host Before Snapshot');
    assert.equal(guest.current.nodes.n1.x, 77);

    guest.current.name = 'Guest Edited';
    guest.current.extensions.display.activeLabelPlace = 'guest-place';
    guest.bridge.notifyProjectChanged();
    await guestSession.flush();
    assert.ok(guestUpdates.length >= 1);
    for (const update of guestUpdates) hostSession.importUpdate(update);
    await hostSession.flush();
    assert.equal(host.current.name, 'Guest Edited');
    assert.equal(host.current.nodes.n1.x, 77);

    const updatesBefore = hostUpdates.length;
    host.current.extensions.display.minZoom = 7;
    host.current.extensions.customLayers = [{ id: 'layer-host', name: 'Host layer' }];
    host.current.nodes.n1.x = 88;
    host.bridge.notifyProjectChanged();
    await hostSession.flush();
    const laterUpdates = hostUpdates.slice(updatesBefore);
    assert.ok(laterUpdates.length >= 1);
    for (const update of laterUpdates) guestSession.importUpdate(update);
    await guestSession.flush();
    assert.equal(guest.current.extensions.display.minZoom, 7);
    assert.deepEqual(guest.current.extensions.customLayers, [{ id: 'layer-host', name: 'Host layer' }]);
    assert.equal(guest.current.nodes.n1.x, 88);
    assert.deepEqual(guest.current.extensions.display.shortcuts, { guestOnly: true });
    assert.equal(guest.current.extensions.display.activeLabelPlace, 'guest-place');
    assert.deepEqual(guest.current.extensions.layers, undefined);

    let closeReason = null;
    hostSession.onClose((reason) => { closeReason = reason; });
    host.bridge.closeSession('project-changed');
    assert.equal(closeReason, 'project-changed');
    assert.equal(hostSession.ready, false);
    assert.throws(() => hostSession.exportState(), /协作会话已结束/);
    assert.equal(host.bridge.getActiveSession(), null);
    assert.ok(guestUpdates.length >= 1);
    assert.equal(host.counters.incremental >= 1, true);
  } finally {
    host.bridge.closeSession('test');
    guest.bridge.closeSession('test');
  }
});

test('collab bridge validates roles and projects, supports busy retry and replacement close', async () => {
  let current = sampleProject('Busy Map', 'busy-map');
  let syncAllowed = false;
  const bridge = createCollabBridge({
    getProject: () => current,
    applyIncrementalProject: async (nextProject) => { current = nextProject; return true; },
    replaceProject: async (nextProject) => { current = nextProject; return true; },
    canSync: () => syncAllowed,
  });
  assert.throws(() => bridge.createSession({ role: 'other' }), TypeError);
  assert.throws(() => bridge.createSession({}), TypeError);
  const session = bridge.createSession({ role: 'host' });
  const updates = [];
  session.onUpdate((bytes) => updates.push(new Uint8Array(bytes)));
  current.name = 'Changed While Busy';
  await session.flush();
  assert.equal(updates.length, 0);
  syncAllowed = true;
  await session.flush();
  assert.ok(updates.length >= 1);
  const restarted = bridge.createSession({ role: 'host' });
  assert.equal(session.ready, false);
  assert.equal(bridge.getActiveSession(), restarted);
  restarted.close('test');

  const closed = createCollabBridge({
    getProject: () => current,
    applyIncrementalProject: async (nextProject) => { current = nextProject; return true; },
    replaceProject: async (nextProject) => { current = nextProject; return true; },
  });
  current = { ...sampleProject('Planet Map', 'planet-map'), coordinateSystem: { type: 'planet', unit: 'm' } };
  assert.throws(() => closed.createSession({ role: 'host' }), /仅支持本地坐标项目/);
  assert.throws(() => closed.createSession({ role: 'guest' }), /仅支持本地坐标项目/);

  const noSessionBridge = createCollabBridge({
    getProject: () => current,
    applyIncrementalProject: async () => true,
    replaceProject: async () => true,
  });
  noSessionBridge.notifyProjectChanged();
  noSessionBridge.closeSession('test');
  assert.equal(noSessionBridge.getActiveSession(), null);
});
