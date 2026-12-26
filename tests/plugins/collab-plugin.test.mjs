// Collaboration plugin integration tests: fake DOM + fake WebRTC peers against real Yjs bridges.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createProject } from '../../../OFMP/src/editor/model/model.js';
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

function hostProject() {
  const project = createProject();
  project.id = 'map-host';
  project.name = 'Host map';
  project.nodes = {
    n1: { id: 'n1', x: 10, y: 20 },
    n2: { id: 'n2', x: 40, y: 50 },
  };
  project.features = [
    { id: 'f1', geometry: 'point', category: 'place', nodes: ['n1'], extensions: { svgSource: { referenceId: 'ref1' }, keep: 'yes' } },
    { id: 'f2', geometry: 'line', category: 'road', nodes: ['n1', 'n2'] },
  ];
  project.relations = [{ id: 'r1', type: 'administrative', a: 'f1', b: 'f2' }];
  project.references = [{ id: 'ref1', kind: 'image', name: 'ref.png' }];
  project.extensions = {
    ...project.extensions,
    layers: { hidden: ['f2'], locked: [] },
    customLayers: [{ id: 'custom-1', name: 'My layer' }],
    display: {
      ...project.extensions.display,
      styleRanges: { road: [[1, 2]] },
      shortcuts: { 'Ctrl+Q': 'host-shortcut' },
    },
  };
  return project;
}

function guestProject() {
  const project = createProject();
  project.id = 'map-guest';
  project.name = 'Guest map';
  project.nodes = { g1: { id: 'g1', x: 1, y: 2 } };
  project.features = [{ id: 'g1', geometry: 'point', category: 'place', nodes: ['g1'] }];
  return project;
}

class FakeClassList {
  constructor(el) { this.el = el; }
  names() { return this.el.className.split(/\s+/).filter(Boolean); }
  add(...names) {
    const set = new Set(this.names());
    for (const name of names) set.add(name);
    this.el.className = [...set].join(' ');
  }
  remove(...names) {
    const set = new Set(this.names());
    for (const name of names) set.delete(name);
    this.el.className = [...set].join(' ');
  }
  contains(name) { return this.names().includes(name); }
}

class FakeElement {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.id = '';
    this.textContent = '';
    this.value = '';
    this.type = '';
    this.hidden = false;
    this.disabled = false;
    this.readOnly = false;
    this.placeholder = '';
    this.title = '';
    this.classList = new FakeClassList(this);
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) { this.children.splice(index, 1); child.parentNode = null; }
    return child;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); if (name === 'id') this.id = String(value); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    event = event || {};
    if (!event.type) event.type = 'event';
    event.target = event.target || this;
    event.currentTarget = this;
    event.preventDefault = event.preventDefault || (() => { event.defaultPrevented = true; });
    event.stopPropagation = event.stopPropagation || (() => {});
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
    return !event.defaultPrevented;
  }
  click() { this.dispatchEvent({ type: 'click' }); }
  focus() { this.ownerDocument.activeElement = this; }
  select() {}
}

function matchesSelector(el, selector) {
  if (selector === 'dialog[open]') return el.tagName === 'DIALOG' && el.hasAttribute('open');
  if (selector === '.plugin-market-layer.open') return el.classList.contains('plugin-market-layer') && el.classList.contains('open');
  if (selector === '.popup-menu') return el.classList.contains('popup-menu');
  return false;
}

class FakeDocument {
  constructor() {
    this.body = new FakeElement('body', this);
    this.listeners = new Map();
    this.activeElement = this.body;
  }
  createElement(tag) { return new FakeElement(tag, this); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    event = event || {};
    event.preventDefault = event.preventDefault || (() => { event.defaultPrevented = true; });
    event.stopPropagation = event.stopPropagation || (() => {});
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
    return !event.defaultPrevented;
  }
  querySelector(selector) {
    const stack = [...this.body.children];
    while (stack.length) {
      const el = stack.pop();
      if (matchesSelector(el, selector)) return el;
      stack.push(...el.children);
    }
    return null;
  }
  walk() {
    const out = [];
    const visit = (node) => { for (const child of node.children) { out.push(child); visit(child); } };
    visit(this.body);
    return out;
  }
  isVisible(el) {
    let cur = el;
    while (cur && cur !== this.body) { if (cur.hidden) return false; cur = cur.parentNode; }
    return true;
  }
}

class FakeDataChannel {
  constructor(label, options) {
    this.label = label;
    this.options = options;
    this.readyState = 'connecting';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this.peer = null;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.listeners = new Map();
    this.sent = [];
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }
  send(data) {
    if (this.readyState !== 'open') throw new Error('DataChannel is not open');
    this.sent.push(data);
    const peer = this.peer;
    if (!peer || peer.readyState !== 'open') return;
    setTimeout(() => {
      if (typeof peer.onmessage !== 'function') return;
      try { peer.onmessage({ data }); } catch (error) { setTimeout(() => { throw error; }, 0); }
    }, 0);
  }
  close() { this.readyState = 'closed'; }
  fireOpen() {
    this.readyState = 'open';
    if (typeof this.onopen === 'function') this.onopen({});
  }
}

class FakeRTCPeerConnection {
  static offers = new Map();
  static instances = [];
  static channelCalls = [];
  static mode = 'ok';
  static counter = 0;
  static reset() {
    FakeRTCPeerConnection.offers = new Map();
    FakeRTCPeerConnection.instances = [];
    FakeRTCPeerConnection.channelCalls = [];
    FakeRTCPeerConnection.mode = 'ok';
    FakeRTCPeerConnection.counter = 0;
  }
  constructor(config) {
    this.config = config;
    this.id = ++FakeRTCPeerConnection.counter;
    this.iceGatheringState = 'new';
    this.connectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this.closed = false;
    this.listeners = new Map();
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
    this.ondatachannel = null;
    this.localChannel = null;
    this.remoteChannel = null;
    this.offerId = null;
    FakeRTCPeerConnection.instances.push(this);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }
  emit(type) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn({ type, target: this });
  }
  createDataChannel(label, options) {
    FakeRTCPeerConnection.channelCalls.push({ label, options });
    this.localChannel = new FakeDataChannel(label, options);
    return this.localChannel;
  }
  async createOffer() {
    this.offerId = 'offer-' + this.id + '-' + FakeRTCPeerConnection.counter;
    const sdp = 'v=0\r\no=- ' + this.id + ' 0 IN IP4 127.0.0.1\r\ns=fake\r\norigin ' + this.offerId;
    this.pendingOffer = { type: 'offer', sdp };
    return this.pendingOffer;
  }
  async createAnswer() {
    const sdp = 'v=0\r\no=- ' + this.id + ' 0 IN IP4 127.0.0.1\r\ns=fake\r\nanswer-for ' + this.offerId;
    return { type: 'answer', sdp };
  }
  async setLocalDescription(desc) {
    this.localDescription = desc;
    const offerId = this.offerId;
    if (desc.type === 'offer' && offerId) FakeRTCPeerConnection.offers.set(offerId, this);
    setTimeout(() => {
      if (this.closed) return;
      if (typeof this.onicecandidate === 'function') {
        this.onicecandidate({
          candidate: {
            candidate: 'candidate:' + this.id + ' 1 udp 2122260223 192.0.2.' + this.id + ' 54321 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
            usernameFragment: 'u' + this.id,
          },
        });
      }
      if (this.closed) return;
      this.iceGatheringState = 'complete';
      this.emit('icegatheringstatechange');
    }, 0);
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    if (desc.type === 'offer') {
      const match = /origin (offer-[\w-]+)/.exec(desc.sdp || '');
      this.offerId = match ? match[1] : null;
      if (this.offerId) FakeRTCPeerConnection.offers.set(this.offerId, this);
    } else if (desc.type === 'answer') {
      const match = /answer-for (offer-[\w-]+)/.exec(desc.sdp || '');
      const guest = match ? FakeRTCPeerConnection.offers.get(match[1]) : null;
      if (guest) {
        setTimeout(() => {
          if (!guest.closed && !this.closed) this.connectGuest(guest);
        }, 0);
      }
    }
  }
  async addIceCandidate(init) { this.remoteCandidates = (this.remoteCandidates || []).concat(init); }
  setState(next) {
    this.connectionState = next;
    if (typeof this.onconnectionstatechange === 'function') this.onconnectionstatechange({ type: 'connectionstatechange', target: this });
  }
  connectGuest(guest) {
    if (this.closed || guest.closed) return;
    if (FakeRTCPeerConnection.mode === 'fail') {
      this.setState('failed');
      guest.setState('failed');
      return;
    }
    const hostChannel = this.localChannel;
    const guestChannel = new FakeDataChannel(hostChannel.label, hostChannel.options);
    hostChannel.peer = guestChannel;
    guestChannel.peer = hostChannel;
    this.remoteChannel = guestChannel;
    guest.remoteChannel = guestChannel;
    this.connectionState = 'connected';
    guest.connectionState = 'connected';
    if (typeof this.onconnectionstatechange === 'function') this.onconnectionstatechange({ type: 'connectionstatechange', target: this });
    if (typeof guest.onconnectionstatechange === 'function') guest.onconnectionstatechange({ type: 'connectionstatechange', target: guest });
    if (typeof guest.ondatachannel === 'function') guest.ondatachannel({ channel: guestChannel });
    hostChannel.readyState = 'open';
    guestChannel.readyState = 'open';
    if (typeof hostChannel.onopen === 'function') hostChannel.onopen({});
    if (typeof guestChannel.onopen === 'function') guestChannel.onopen({});
  }
  close() {
    this.closed = true;
    this.connectionState = 'closed';
    if (this.localChannel) this.localChannel.readyState = 'closed';
    if (this.remoteChannel) this.remoteChannel.readyState = 'closed';
  }
}

function createFakeWindow() {
  const win = {
    listeners: new Map(),
    RTCPeerConnection: FakeRTCPeerConnection,
    timers: new Set(),
    intervals: new Set(),
    addEventListener(type, fn) {
      if (!win.listeners.has(type)) win.listeners.set(type, []);
      win.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = win.listeners.get(type);
      if (!list) return;
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatchEvent(event) {
      event.preventDefault = event.preventDefault || (() => { event.defaultPrevented = true; });
      event.stopPropagation = event.stopPropagation || (() => {});
      for (const fn of [...(win.listeners.get(event.type) || [])]) fn(event);
      return !event.defaultPrevented;
    },
    setTimeout(fn, ms) {
      const handle = setTimeout(() => { win.timers.delete(handle); fn(); }, ms);
      if (handle.unref) handle.unref();
      win.timers.add(handle);
      return handle;
    },
    clearTimeout(handle) { win.timers.delete(handle); clearTimeout(handle); },
    setInterval(fn, ms) {
      const handle = setInterval(fn, ms);
      if (handle.unref) handle.unref();
      win.intervals.add(handle);
      return handle;
    },
    clearInterval(handle) { win.intervals.delete(handle); clearInterval(handle); },
    dispose() {
      for (const handle of win.timers) clearTimeout(handle);
      for (const handle of win.intervals) clearInterval(handle);
      win.timers.clear();
      win.intervals.clear();
    },
  };
  return win;
}

function createHarness(api, project, options = {}) {
  const document = new FakeDocument();
  const window = createFakeWindow();
  const storage = { ...(options.storage || {}) };
  let currentProject = project;
  let selection = [];
  const commands = [];
  const cleanups = [];
  const clipboard = { text: '' };
  const consoleStub = {
    errors: [],
    warnings: [],
    error(...args) { this.errors.push(args.map(String).join(' ')); },
    warn(...args) { this.warnings.push(args.map(String).join(' ')); },
  };
  const bridge = createCollabBridge({
    getProject: () => currentProject,
    applyIncrementalProject: (next) => { currentProject = next; return true; },
    replaceProject: async (next) => { currentProject = next; return true; },
    canSync: () => true,
  });
  const ofmp = {
    registerCommand: (command) => { commands.push(command); return () => {}; },
    registerContextMenu: () => () => {},
    onCleanup: (fn) => { cleanups.push(fn); },
    notify: () => {},
    locale: () => options.locale || 'zh-CN',
    collab: { createSession: (sessionOptions) => bridge.createSession(sessionOptions) },
    storage: {
      async get(key) { return Object.prototype.hasOwnProperty.call(storage, key) ? structuredClone(storage[key]) : null; },
      async set(key, value) { storage[key] = structuredClone(value); },
      async remove(key) { delete storage[key]; },
    },
    clipboard: { async writeText(text) { clipboard.text = text; } },
    selection: { get: () => selection.slice() },
  };
  const plugin = api.createCollabPlugin(ofmp, { document, window, console: consoleStub });

  function elementsByClass(className) {
    return document.walk().filter((el) => el.classList.contains(className));
  }
  function visibleElementsByClass(className) {
    return elementsByClass(className).filter((el) => document.isVisible(el));
  }
  function buttons() {
    return document.walk().filter((el) => el.tagName === 'BUTTON' && document.isVisible(el));
  }
  function button(text) { return buttons().find((el) => el.textContent === text) || null; }
  function clickButton(text) {
    const target = button(text);
    if (!target) throw new Error('Button not found: ' + text + '; visible: ' + buttons().map((b) => b.textContent).join(' | '));
    assert.equal(target.disabled, false, 'button should be enabled: ' + text);
    target.click();
  }
  function textareas() {
    return document.walk().filter((el) => el.tagName === 'TEXTAREA' && document.isVisible(el));
  }
  function inputBySuffix(suffix) {
    return document.walk().find((el) => el.tagName === 'INPUT' && el.id.endsWith(suffix)) || null;
  }
  function statusText() {
    const el = elementsByClass('ofmp-collab-status-text')[0];
    return el ? el.textContent : '';
  }
  function statusDetail() {
    const el = elementsByClass('ofmp-collab-status-detail')[0];
    return el ? el.textContent : '';
  }
  function connectedInfo() {
    const el = elementsByClass('ofmp-collab-connected-info')[0];
    return el ? el.textContent : '';
  }
  function notice() {
    const el = elementsByClass('ofmp-collab-notice')[0];
    if (!el || el.hidden) return '';
    return el.className + ' :: ' + el.textContent;
  }
  function layer() {
    return elementsByClass('ofmp-collab-layer')[0] || null;
  }
  return {
    document, window, storage, bridge, plugin, commands, consoleStub, clipboard,
    get project() { return currentProject; },
    set project(next) { currentProject = next; },
    get selection() { return selection; },
    set selection(ids) { selection = ids.slice(); },
    elementsByClass, visibleElementsByClass, buttons, button, clickButton, textareas, inputBySuffix,
    statusText, statusDetail, connectedInfo, notice, layer,
    setNickname(name) { const input = inputBySuffix('-nickname'); assert.ok(input, 'nickname input'); input.value = name; },
    dispose() {
      for (const fn of cleanups.splice(0)) { try { fn(); } catch (error) { /* ignore */ } }
      window.dispose();
    },
  };
}

async function waitFor(predicate, description, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    let value = false;
    try { value = predicate(); } catch (error) { value = false; }
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for ' + description);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectPair(api, host, guest, options = {}) {
  await tick();
  host.plugin.open();
  guest.plugin.open();
  host.setNickname('Host Alice');
  guest.setNickname('Guest Bob');
  assert.ok(host.layer() && host.layer().classList.contains('open'));
  host.clickButton('创建房间');
  await waitFor(() => host.statusText() === '等待应答码', 'host waiting for answer');
  const inviteTextarea = host.textareas().find((el) => el.readOnly && el.value);
  assert.ok(inviteTextarea, 'host invitation code textarea');
  const inviteCode = inviteTextarea.value;
  assert.match(inviteCode, /^OFMP-COLLAB-1-[GJ]-/);

  guest.clickButton('加入房间');
  await waitFor(() => guest.statusText() === '等待邀请码', 'guest waiting for offer');
  const offerTextarea = guest.textareas().find((el) => !el.readOnly);
  assert.ok(offerTextarea, 'guest offer textarea');
  offerTextarea.value = inviteCode;
  guest.clickButton('解析');
  await waitFor(() => guest.button('确认替换'), 'guest replacement confirmation');
  assert.equal(guest.project.name, 'Guest map', 'project must not be replaced before confirmation');
  assert.match(guest.elementsByClass('ofmp-collab-confirm-text')[0].textContent, /确认继续吗/);
  guest.clickButton('确认替换');
  await waitFor(() => {
    const output = guest.textareas().find((el) => el.readOnly && el.value);
    return output && guest.button('复制应答码') && output.value;
  }, 'guest answer code');
  const answerCode = guest.textareas().find((el) => el.readOnly && el.value).value;
  assert.match(answerCode, /^OFMP-COLLAB-1-[GJ]-/);

  if (options.failConnection) FakeRTCPeerConnection.mode = 'fail';
  const answerInput = host.textareas().find((el) => !el.readOnly);
  assert.ok(answerInput, 'host answer textarea');
  answerInput.value = answerCode;
  host.clickButton('确认');
  if (options.failConnection) return;
  await waitFor(() => host.statusText() === '已连接' && guest.statusText() === '已连接', 'both peers connected');
}

function addPointFeature(peer, id) {
  const project = peer.project;
  const nodeId = id + '-node';
  project.nodes[nodeId] = { id: nodeId, x: 100, y: 200 };
  project.features.push({ id, geometry: 'point', category: 'place', nodes: [nodeId] });
  peer.bridge.notifyProjectChanged();
}

test('collab plugin: full manual-signaling handshake, project replacement, sync, presence and project switch', async () => {
  FakeRTCPeerConnection.reset();
  const api = await loadPlugin();
  const host = createHarness(api, hostProject());
  const guest = createHarness(api, guestProject());
  try {
    assert.equal(host.commands.length, 1);
    assert.equal(host.commands[0].id, 'open');
    assert.equal(host.commands[0].title, '协作联机…');
    await connectPair(api, host, guest);

    assert.equal(FakeRTCPeerConnection.channelCalls.length, 1);
    assert.deepEqual(FakeRTCPeerConnection.channelCalls[0], { label: 'ofmp-sync', options: { ordered: true } });
    const hostPc = FakeRTCPeerConnection.instances.find((pc) => pc.localChannel && pc.config);
    assert.ok(hostPc && hostPc.config.iceServers.some((server) => server.urls.includes('stun:stun.l.google.com:19302')));

    await waitFor(() => guest.project.id === 'map-host' && guest.project.name === 'Host map', 'guest project replacement');
    assert.deepEqual(guest.project.features.map((f) => f.id), ['f1', 'f2']);
    assert.equal(guest.project.nodes.g1, undefined);
    assert.equal(guest.project.features[0].extensions.svgSource, undefined);
    assert.equal(guest.project.features[0].extensions.keep, 'yes');
    assert.deepEqual(guest.project.references, []);
    assert.deepEqual(guest.project.extensions.customLayers, [{ id: 'custom-1', name: 'My layer' }]);
    assert.deepEqual(guest.project.extensions.display.styleRanges, { road: [[1, 2]] });
    assert.equal(guest.project.extensions.layers, undefined);
    assert.ok(host.project.references.some((ref) => ref.id === 'ref1'), 'host keeps its own references');
    assert.deepEqual(host.project.features.find((f) => f.id === 'f1').extensions.svgSource, { referenceId: 'ref1' });

    await waitFor(() => host.connectedInfo().includes('Guest Bob') && guest.connectedInfo().includes('Host Alice'), 'peer nicknames in connected info');
    assert.equal(host.plugin.getState(), 'CONNECTED');
    assert.equal(guest.plugin.getState(), 'CONNECTED');

    addPointFeature(host, 'f-host');
    await waitFor(() => guest.project.features.some((f) => f.id === 'f-host') && guest.project.nodes['f-host-node'], 'host edit reaches guest');
    addPointFeature(guest, 'f-guest');
    await waitFor(() => host.project.features.some((f) => f.id === 'f-guest') && guest.project.features.some((f) => f.id === 'f-guest'), 'guest edit reaches host');
    await waitFor(() => guest.project.features.some((f) => f.id === 'f-guest'), 'guest keeps own edit');
    assert.deepEqual(host.project.features.map((f) => f.id).sort(), ['f-guest', 'f-host', 'f1', 'f2']);
    assert.deepEqual(guest.project.features.map((f) => f.id).sort(), ['f-guest', 'f-host', 'f1', 'f2']);
    assert.deepEqual(host.project.features.find((f) => f.id === 'f1').extensions.svgSource, { referenceId: 'ref1' });
    assert.ok(host.project.references.some((ref) => ref.id === 'ref1'));
    assert.equal(guest.project.features.find((f) => f.id === 'f1').extensions.svgSource, undefined);

    guest.selection = ['f1'];
    await waitFor(() => host.connectedInfo().includes('对方已选 1 个对象'), 'presence selection update', 3000);
    assert.match(host.connectedInfo(), /对方：Guest Bob/);

    host.bridge.closeSession('project-changed');
    await waitFor(() => host.statusText() === '未连接' && guest.statusText() === '未连接', 'project switch disconnects both');
    assert.match(host.notice(), /当前项目已切换，协作已断开/);
    assert.match(guest.notice(), /对方切换了项目，协作已断开/);
    assert.equal(host.plugin.getState(), 'IDLE');
    assert.equal(guest.plugin.getState(), 'IDLE');
    assert.match(guest.project.name, /Host map/);
    assert.equal(host.consoleStub.errors.length, 0, host.consoleStub.errors.join('\n'));
    assert.equal(guest.consoleStub.errors.length, 0, guest.consoleStub.errors.join('\n'));
  } finally {
    host.dispose();
    guest.dispose();
    FakeRTCPeerConnection.reset();
  }
});

test('collab plugin: invalid invitation code reports an error and never replaces the project', async () => {
  FakeRTCPeerConnection.reset();
  const api = await loadPlugin();
  const guest = createHarness(api, guestProject());
  try {
    guest.plugin.open();
    guest.clickButton('加入房间');
    await waitFor(() => guest.statusText() === '等待邀请码', 'guest waiting for offer');
    guest.textareas().find((el) => !el.readOnly).value = 'not-a-connection-code';
    guest.clickButton('解析');
    await waitFor(() => guest.button('确认替换'), 'replacement confirmation');
    guest.clickButton('确认替换');
    await waitFor(() => guest.notice().includes('is-error'), 'invalid code error notice');
    assert.match(guest.notice(), /无法识别的连接码|Unrecognized/);
    assert.equal(guest.statusText(), '等待邀请码');
    assert.equal(guest.project.name, 'Guest map');
    assert.deepEqual(guest.project.features.map((f) => f.id), ['g1']);
    assert.equal(guest.plugin.getState(), 'WAITING_OFFER');
  } finally {
    guest.dispose();
    FakeRTCPeerConnection.reset();
  }
});

test('collab plugin: failed connection suggests symmetric NAT and EasyTier and returns to idle', async () => {
  FakeRTCPeerConnection.reset();
  const api = await loadPlugin();
  const host = createHarness(api, hostProject());
  const guest = createHarness(api, guestProject());
  try {
    await connectPair(api, host, guest, { failConnection: true });
    await waitFor(() => host.notice().includes('is-error'), 'connection failure notice');
    assert.match(host.notice(), /对称 NAT/);
    assert.match(host.notice(), /EasyTier/);
    assert.equal(host.plugin.getState(), 'IDLE');
    assert.equal(host.statusText(), '未连接');
    assert.equal(guest.project.name, 'Guest map', 'failed connection does not replace the guest project');
    await waitFor(() => guest.notice().includes('is-error'), 'guest connection failure notice');
    assert.equal(guest.plugin.getState(), 'IDLE');
  } finally {
    host.dispose();
    guest.dispose();
    FakeRTCPeerConnection.reset();
  }
});

test('collab plugin: drawer closes on Escape, restores focus, and hides itself after dispose', async () => {
  FakeRTCPeerConnection.reset();
  const api = await loadPlugin();
  const host = createHarness(api, hostProject());
  try {
    await tick();
    host.plugin.open();
    assert.ok(host.layer().classList.contains('open'));
    assert.equal(host.document.activeElement, host.button('×'));
    host.window.dispatchEvent({ type: 'keydown', key: 'Escape', defaultPrevented: false, preventDefault() {}, stopPropagation() {} });
    assert.equal(host.layer().classList.contains('open'), false);
    host.plugin.close();
    assert.equal(host.layer().classList.contains('open'), false);
    host.dispose();
    assert.equal(host.layer(), null);
    assert.equal(host.window.listeners.get('keydown').length, 0);
  } finally {
    host.dispose();
    FakeRTCPeerConnection.reset();
  }
});
