// AI chat plugin tests: pure helpers, settings, chat, Shift+G and cleanup.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pluginDir = path.join(repoRoot, 'plugins', 'ofmp.ai.chat');

let pluginPromise = null;
function loadPlugin() {
  if (!pluginPromise) {
    pluginPromise = (async () => {
      const source = await fs.readFile(path.join(pluginDir, 'index.js'), 'utf8');
      const factory = vm.runInThisContext(
        '(function (module) {' + source + '\nreturn module.exports;})',
        { filename: 'ofmp.ai.chat/index.js' },
      );
      return factory({ exports: {} });
    })();
  }
  return pluginPromise;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
async function flushAll() {
  for (let index = 0; index < 5; index += 1) await flush();
}

function makeEvent(target, overrides = {}) {
  const event = { target, defaultPrevented: false, prevented: false, stopped: false, immediateStopped: false, ...overrides };
  event.preventDefault = function () { this.prevented = true; this.defaultPrevented = true; };
  event.stopPropagation = function () { this.stopped = true; };
  event.stopImmediatePropagation = function () { this.stopped = true; this.immediateStopped = true; };
  return event;
}

function addListener(map, type, callback) {
  if (!map.has(type)) map.set(type, []);
  const list = map.get(type);
  if (!list.includes(callback)) list.push(callback);
}

function removeListener(map, type, callback) {
  const list = map.get(type);
  if (!list) return;
  const index = list.indexOf(callback);
  if (index >= 0) list.splice(index, 1);
}

function dispatchListeners(map, target, type, event) {
  const e = event || makeEvent(target);
  if (!e.target) e.target = target;
  const list = [...(map.get(type) || [])];
  for (const callback of list) {
    callback.call(target, e);
    if (e.immediateStopped) break;
  }
  return e;
}

class FakeClassList {
  constructor(element) {
    this.element = element;
  }
  _list() {
    return String(this.element.className || '').split(/\s+/).filter(Boolean);
  }
  add(...names) {
    const set = new Set(this._list());
    for (const name of names) set.add(name);
    this.element.className = [...set].join(' ');
  }
  remove(...names) {
    const set = new Set(this._list());
    for (const name of names) set.delete(name);
    this.element.className = [...set].join(' ');
  }
  contains(name) {
    return this._list().includes(name);
  }
  toggle(name, force) {
    const has = this.contains(name);
    const on = force === undefined ? !has : Boolean(force);
    if (on) this.add(name);
    else this.remove(name);
    return on;
  }
}

class FakeElement {
  constructor(tag, document) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = document;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this._text = '';
    this.id = '';
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.placeholder = '';
    this.title = '';
    this.style = {};
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.classList = new FakeClassList(this);
    document.all.push(this);
  }
  get textContent() {
    if (this.children.length) return this.children.map((child) => child.textContent).join('');
    return this._text;
  }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this._text = value == null ? '' : String(value);
    this.children = [];
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) {
      this.children.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
  }
  getAttribute(name) {
    if (name === 'id') return this.id;
    if (name === 'class') return this.className;
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  addEventListener(type, callback) {
    addListener(this.listeners, type, callback);
  }
  removeEventListener(type, callback) {
    removeListener(this.listeners, type, callback);
  }
  dispatch(type, event) {
    return dispatchListeners(this.listeners, this, type, event);
  }
  click() {
    return this.dispatch('click', makeEvent(this));
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  closest(selector) {
    for (const part of String(selector).split(',').map((value) => value.trim().toLowerCase())) {
      if (part === this.tagName.toLowerCase()) return this;
      if (part === '[contenteditable="true"]' && this.getAttribute('contenteditable') === 'true') return this;
    }
    return null;
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }
  getBoundingClientRect() {
    return { width: 380, height: 320, left: 0, top: 0, right: 380, bottom: 320 };
  }
}

class FakeDocument {
  constructor() {
    this.all = [];
    this.listeners = new Map();
    this.blocked = null;
    this.body = new FakeElement('body', this);
    this.body.isConnected = true;
    this.activeElement = this.body;
  }
  createElement(tag) {
    return new FakeElement(tag, this);
  }
  addEventListener(type, callback) {
    addListener(this.listeners, type, callback);
  }
  removeEventListener(type, callback) {
    removeListener(this.listeners, type, callback);
  }
  dispatch(type, event) {
    return dispatchListeners(this.listeners, this, type, event);
  }
  querySelector() {
    return this.blocked;
  }
}

function installFakeDom() {
  const document = new FakeDocument();
  const window = {
    innerWidth: 1024,
    innerHeight: 768,
    listeners: new Map(),
    addEventListener(type, callback) { addListener(this.listeners, type, callback); },
    removeEventListener(type, callback) { removeListener(this.listeners, type, callback); },
    dispatch(type, event) { return dispatchListeners(this.listeners, this, type, event); },
  };
  return { document, window };
}

function byId(dom, id) {
  return dom.document.all.find((element) => element.id === id) || null;
}

function isAttached(dom, element) {
  let current = element;
  while (current) {
    if (current === dom.document.body) return true;
    current = current.parentNode;
  }
  return false;
}

function byClass(dom, name) {
  return dom.document.all.filter((element) => element.classList.contains(name) && isAttached(dom, element));
}

function button(dom, label) {
  return dom.document.all.find((element) => element.tagName === 'BUTTON' && element.textContent === label && isAttached(dom, element)) || null;
}

function textarea(dom) {
  return dom.document.all.find((element) => element.tagName === 'TEXTAREA' && isAttached(dom, element)) || null;
}

const DRAW_CONTEXT = {
  supported: true,
  coordinateSystem: 'local',
  viewport: { x: 1000, y: 500, w: 4000, h: 3000 },
  extent: { width: 12000, height: 8000 },
  activeCategory: 'primary',
  categories: [
    { id: 'primary', name: '主干道', group: '路网', geometry: 'line', text: false, available: true, reason: '' },
    { id: 'tree', name: '树', group: '设施', geometry: 'point', text: false, available: true, reason: '' },
    { id: 'park', name: '公园', group: '用地', geometry: 'polygon', text: false, available: true, reason: '' },
    { id: 'label_city', name: '城市', group: '标记', geometry: 'point', text: true, available: true, reason: '' },
    { id: 'building', name: '建筑', group: '建筑', geometry: 'polygon', text: false, available: false, reason: 'locked' },
  ],
};

function drawBlock(reply, actions) {
  return '好的。\n```ofmp-draw\n' + JSON.stringify({ reply, actions }) + '\n```';
}

function respondWith(ctx, content) {
  ctx.ofmp.http.request = (request) => {
    ctx.state.requests.push(request);
    const promise = Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      body: JSON.stringify({ choices: [{ message: { content } }] }),
    });
    promise.abort = () => {};
    return promise;
  };
}

function openFromMenu(ctx, world = { x: 3000, y: 2000 }) {
  ctx.state.contextMenus[0].run({ clientX: 600, clientY: 400, selection: [], world });
  return textarea(ctx.dom);
}

function sendText(dom, text) {
  const ta = textarea(dom);
  ta.value = text;
  ta.dispatch('keydown', makeEvent(ta, { key: 'Enter' }));
  return ta;
}

function makeOfmp(options = {}) {
  const state = {
    storage: { ...(options.storage || {}) },
    locale: options.locale || 'zh',
    project: options.project || {
      name: 'Demo map',
      coordinateSystem: { type: 'local', unit: 'm' },
      features: [
        { id: 'f1', category: 'road', geometry: 'LineString', nodes: ['n1', 'n2'], name: '人民路', length: 1200 },
        { id: 'f2', category: 'water', geometry: 'Polygon', nodes: ['n3'] },
      ],
    },
    selection: options.selection || ['f1', 'f2'],
    requests: [],
    storageSets: [],
    storageGetCalls: 0,
    aiConfig: options.aiConfig === undefined ? null : options.aiConfig,
    aiConfigSets: [],
    aiConfigGetCalls: 0,
    noSharedAiConfig: options.noSharedAiConfig === true,
    cleanups: [],
    contextMenus: [],
    notifications: [],
    drawingCalls: [],
    drawingContextCalls: 0,
    aborted: 0,
  };
  const ofmp = {
    state,
    locale: () => state.locale,
    project: { get: () => state.project },
    selection: { get: () => state.selection.slice() },
    storage: {
      async get(key) {
        state.storageGetCalls += 1;
        return Object.prototype.hasOwnProperty.call(state.storage, key) ? state.storage[key] : null;
      },
      async set(key, value) {
        state.storageSets.push([key, value]);
        state.storage[key] = value;
        return true;
      },
    },
    aiConfig: {
      async get() {
        state.aiConfigGetCalls += 1;
        return state.aiConfig === null || state.aiConfig === undefined
          ? null
          : JSON.parse(JSON.stringify(state.aiConfig));
      },
      async set(value) {
        state.aiConfigSets.push(JSON.parse(JSON.stringify(value)));
        state.aiConfig = JSON.parse(JSON.stringify(value));
        return true;
      },
    },
    http: {
      request: options.request || ((request) => {
        state.requests.push(request);
        const promise = Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          body: JSON.stringify({ choices: [{ message: { content: '已收到。' } }] }),
        });
        promise.abort = () => { state.aborted += 1; };
        return promise;
      }),
    },
    onCleanup(callback) {
      state.cleanups.push(callback);
      return () => {};
    },
    registerContextMenu(definition) {
      state.contextMenus.push(definition);
      return () => {};
    },
    notify(message) {
      state.notifications.push(String(message));
      return true;
    },
  };
  if (options.drawing) {
    ofmp.drawing = {
      context() {
        state.drawingContextCalls += 1;
        return typeof options.drawing === 'function' ? options.drawing() : options.drawing;
      },
      add(features) {
        state.drawingCalls.push(features.map((feature) => ({
          ...feature,
          points: feature.points.map((point) => ({ ...point })),
        })));
        if (options.drawError) throw new Error(options.drawError);
        return { ids: features.map((_, index) => 'ai-' + index), count: features.length };
      },
    };
  }
  if (options.noSharedAiConfig) delete ofmp.aiConfig;
  return ofmp;
}

async function activate(t, options = {}) {
  const plugin = await loadPlugin();
  const dom = installFakeDom();
  const ofmp = makeOfmp(options);
  const instance = plugin.createAiChatPlugin(ofmp, { document: dom.document, window: dom.window, console });
  await flushAll();
  return { plugin, dom, ofmp, state: ofmp.state, instance };
}

test('AI chat manifest and files are valid', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8'));
  assert.equal(manifest.id, 'ofmp.ai.chat');
  assert.equal(manifest.apiVersion, 1);
  assert.equal(manifest.main, 'index.js');
  assert.deepEqual(manifest.styles, ['style.css']);
  for (const name of ['plugin.json', 'index.js', 'style.css']) {
    await fs.access(path.join(pluginDir, name));
  }
});

test('resolves OpenAI-compatible endpoints from Base URL variants', async () => {
  const plugin = await loadPlugin();
  assert.equal(plugin.normalizeBaseUrl('https://api.example.test/v1/'), 'https://api.example.test/v1');
  assert.equal(plugin.resolveChatEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(plugin.resolveChatEndpoint('https://api.openai.com/v1/'), 'https://api.openai.com/v1/chat/completions');
  assert.equal(plugin.resolveChatEndpoint('http://localhost:11434'), 'http://localhost:11434/v1/chat/completions');
  assert.equal(plugin.resolveChatEndpoint('https://proxy.example.test/openai/v1'), 'https://proxy.example.test/openai/v1/chat/completions');
  assert.equal(
    plugin.resolveChatEndpoint('https://api.example.test/v1/chat/completions/'),
    'https://api.example.test/v1/chat/completions',
  );
  assert.equal(plugin.validateConfig({ baseUrl: 'http://localhost:11434', model: ' llama3 ', apiKey: '' }).model, 'llama3');
  const bad = [
    [{ baseUrl: '', model: 'm' }, 'baseUrlRequired'],
    [{ baseUrl: 'ftp://example.test', model: 'm' }, 'baseUrlProtocol'],
    [{ baseUrl: 'https://user:pass@example.test', model: 'm' }, 'baseUrlCredentials'],
    [{ baseUrl: 'https://example.test/?x=1', model: 'm' }, 'baseUrlQuery'],
    [{ baseUrl: 'https://example.test/#x', model: 'm' }, 'baseUrlQuery'],
    [{ baseUrl: 'https://example.test', model: '' }, 'modelRequired'],
    [{ baseUrl: 'https://example.test', model: 'm'.repeat(201) }, 'modelTooLong'],
    [{ baseUrl: 'https://example.test', model: 'm', apiKey: 'k'.repeat(4097) }, 'apiKeyTooLong'],
  ];
  for (const [config, code] of bad) {
    assert.throws(() => plugin.validateConfig(config), (error) => error.code === code, JSON.stringify(config));
  }
});

test('builds concise map context for selected objects and the right-click position', async () => {
  const plugin = await loadPlugin();
  const project = {
    name: '测试地图',
    coordinateSystem: { type: 'local', unit: 'm' },
    features: [
      {
        id: 'f1', category: 'road', geometry: 'LineString', nodes: ['n1', 'n2'], name: '人民路',
        length: 1200, flags: true, style: { color: '#fff' }, extensions: { hidden: 1 },
      },
      { id: 'f2', category: 'water', geometry: 'Polygon', nodes: ['n3'], depth: 3.5 },
    ],
  };
  const text = plugin.buildMapContext(project, ['f1', 'f1', 'f2', 'missing'], { x: 123.456, y: -7.891 }, 'zh');
  assert.match(text, /项目：测试地图/);
  assert.match(text, /选中对象：2 个/);
  assert.match(text, /id=f1, category=road, geometry=LineString, nodes=2; name=人民路, length=1200, flags=true/);
  assert.match(text, /id=f2, category=water, geometry=Polygon, nodes=1; depth=3.5/);
  assert.match(text, /右键位置（世界坐标）：x=123\.46，y=-7\.89/);
  assert.match(text, /坐标系：local \(m\)/);
  assert.equal(text.includes('style'), false);
  assert.equal(text.includes('#fff'), false);
  assert.equal(text.includes('extensions'), false);
  assert.equal(text.includes('missing'), false);

  const english = plugin.buildMapContext(project, ['f1'], null, 'en-US');
  assert.match(english, /Project: 测试地图/);
  assert.match(english, /Selected objects: 1/);
  assert.equal(english.includes('Right-click location'), false);

  const many = {
    name: 'Many',
    features: Array.from({ length: 30 }, (_, index) => ({ id: 'f' + index, category: 'road', name: 'Very long road name' })),
  };
  const truncated = plugin.buildMapContext(many, many.features.map((feature) => feature.id), null, 'zh');
  assert.match(truncated, /其余 \d+ 个选中对象已省略/);
  assert.ok(truncated.length < 6400, 'context stays bounded, got ' + truncated.length);

  const prompt = plugin.buildSystemPrompt(text, 'zh');
  assert.match(prompt, /OFMP/);
  assert.match(prompt, /不能直接修改地图/);
  assert.match(prompt, /项目：测试地图/);
});

test('formats provider failures, extracts responses and redacts secrets', async () => {
  const plugin = await loadPlugin();
  const secret = 'sk-secret-value-123456';
  const errorMessage = plugin.providerErrorMessage({
    ok: false,
    status: 401,
    statusText: 'Unauthorized',
    body: JSON.stringify({ error: { message: 'Invalid API key ' + secret } }),
  }, secret);
  assert.equal(errorMessage, 'HTTP 401 Unauthorized: Invalid API key ***');
  assert.equal(errorMessage.includes(secret), false);
  assert.equal(plugin.providerErrorMessage({ ok: false, status: 500, body: 'upstream failed' }, ''), 'HTTP 500: upstream failed');
  assert.equal(plugin.providerErrorMessage({ ok: false, status: 429, body: JSON.stringify({ detail: 'slow down' }) }, ''), 'HTTP 429: slow down');

  assert.equal(plugin.extractAssistantContent({ choices: [{ message: { content: 'hello' } }] }), 'hello');
  assert.equal(plugin.extractAssistantContent({
    choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, 'c'] } }],
  }), 'abc');
  assert.throws(() => plugin.extractAssistantContent({ choices: [{ message: { content: '   ' } }] }), (error) => error.code === 'emptyResponse');
  assert.throws(() => plugin.extractAssistantContent({ error: { message: 'quota exceeded' } }), (error) => error.code === 'providerError');

  assert.equal(plugin.redactSecret('key ' + secret + ' and Bearer ' + secret, secret), 'key *** and Bearer ***');
  assert.equal(plugin.errorText(Object.assign(new Error('x'), { code: 'baseUrlRequired' }), true, ''), 'Base URL is required.');
  assert.equal(plugin.errorText(Object.assign(new Error('x'), { code: 'providerError', message: 'quota' }), false, ''), '模型服务返回错误：quota');
  assert.equal(
    plugin.errorText(Object.assign(new Error('HTTP 401 Unauthorized: ' + secret), { code: 'httpError' }), false, secret),
    '请求失败：HTTP 401 Unauthorized: ***',
  );
  assert.equal(plugin.errorText(new Error('The plugin HTTP request timed out'), false, ''), '请求超时。');
  assert.equal(plugin.errorText(new Error('The plugin HTTP request was cancelled'), true, ''), 'Request cancelled.');
  assert.equal(
    plugin.errorText(new Error('No fetch implementation is available for plugin HTTP requests'), true, ''),
    'The plugin bridge is unavailable.',
  );
});

test('decides Shift+G behavior from focus, text and blockers', async () => {
  const plugin = await loadPlugin();
  const key = { shiftKey: true, key: 'G', code: 'KeyG' };
  assert.equal(plugin.shiftGDecision(key, {}), 'open');
  assert.equal(plugin.shiftGDecision({ ...key, shiftKey: false }, {}), 'ignore');
  assert.equal(plugin.shiftGDecision({ ...key, ctrlKey: true }, {}), 'ignore');
  assert.equal(plugin.shiftGDecision({ ...key, altKey: true }, {}), 'ignore');
  assert.equal(plugin.shiftGDecision({ ...key, metaKey: true }, {}), 'ignore');
  assert.equal(plugin.shiftGDecision({ ...key, repeat: true }, {}), 'ignore');
  assert.equal(plugin.shiftGDecision({ ...key, isComposing: true }, {}), 'ignore');
  assert.equal(plugin.shiftGDecision({ ...key, keyCode: 229 }, {}), 'ignore');
  assert.equal(plugin.shiftGDecision({ ...key, code: 'KeyH' }, {}), 'ignore');
  assert.equal(plugin.shiftGDecision({ shiftKey: true, key: 'g', code: '' }, {}), 'open');
  assert.equal(plugin.shiftGDecision({ shiftKey: true, key: 'G', code: '' }, {}), 'open');
  assert.equal(plugin.shiftGDecision(key, { blocked: true }), 'ignore');
  assert.equal(plugin.shiftGDecision(key, { typingElsewhere: true }), 'ignore');
  assert.equal(plugin.shiftGDecision(key, { panelOpen: true, composerFocused: false }), 'close');
  assert.equal(plugin.shiftGDecision(key, { panelOpen: true, composerFocused: true, composerEmpty: true }), 'close');
  assert.equal(plugin.shiftGDecision(key, { panelOpen: true, composerFocused: true, composerEmpty: false }), 'ignore');
});

test('opens from the context menu, saves settings and sends map context', async (t) => {
  const ctx = await activate(t);
  const { dom, state } = ctx;
  assert.equal(state.contextMenus.length, 1);
  assert.equal(state.contextMenus[0].id, 'chat');
  assert.equal(typeof state.contextMenus[0].title, 'function');
  assert.equal(state.contextMenus[0].title(), '对话…');

  state.contextMenus[0].run({
    clientX: 600, clientY: 400, selection: ['f1', 'f2'], world: { x: 123.456, y: -7.89 },
    target: null, reference: null, nodeSelection: null,
  });
  const panel = byId(dom, 'ofmpAiChatPanel');
  assert.ok(panel);
  assert.ok(openChatLayer(dom));
  assert.equal(openChatLayer(dom).inert, false);
  assert.equal(openChatLayer(dom).getAttribute('aria-hidden'), 'false');
  assert.equal(panel.getAttribute('role'), 'dialog');
  assert.equal(panel.getAttribute('aria-modal'), 'true');
  assert.equal(panel.hidden, false);
  assert.equal(byId(dom, 'ofmpAiChatTitle').textContent, 'AI 对话');
  assert.match(byClass(dom, 'ofmp-ai-chat-context')[0].textContent, /上下文：已选 2 个对象/);
  assert.match(byClass(dom, 'ofmp-ai-chat-context')[0].textContent, /点击位置 \(123\.46, -7\.89\)/);
  assert.equal(dom.document.activeElement, textarea(dom));

  const ta = textarea(dom);
  ta.value = '查看选中对象';
  ta.dispatch('keydown', makeEvent(ta, { key: 'Enter' }));
  await flushAll();
  const settingsView = byClass(dom, 'ofmp-ai-chat-settings')[0];
  const chatView = byClass(dom, 'ofmp-ai-chat-view')[0];
  assert.equal(settingsView.hidden, false);
  assert.equal(chatView.hidden, true);
  const settingsError = byClass(dom, 'ofmp-ai-chat-settings-error')[0];
  assert.equal(settingsError.hidden, false);
  assert.match(settingsError.textContent, /Base URL 不能为空/);
  assert.equal(ta.value, '查看选中对象');
  assert.equal(state.requests.length, 0);

  byId(dom, 'ofmpAiChatBaseUrl').value = 'https://api.example.test/v1/';
  byId(dom, 'ofmpAiChatModel').value = 'test-model';
  byId(dom, 'ofmpAiChatApiKey').value = 'sk-test-secret';
  button(dom, '保存').click();
  await flushAll();
  assert.deepEqual(state.aiConfig, {
    baseUrl: 'https://api.example.test/v1',
    model: 'test-model',
    apiKey: 'sk-test-secret',
    drawMode: 'direct',
  });
  assert.equal(state.aiConfigSets.length, 1);
  assert.equal(state.storageSets.length, 0);
  assert.equal(settingsView.hidden, true);
  assert.equal(chatView.hidden, false);
  assert.match(byClass(dom, 'ofmp-ai-chat-status')[0].textContent, /设置已保存/);

  button(dom, '发送').click();
  await flushAll();
  assert.equal(state.requests.length, 1);
  const request = state.requests[0];
  assert.equal(request.url, 'https://api.example.test/v1/chat/completions');
  assert.equal(request.method, 'POST');
  assert.equal(request.timeoutMs, 120000);
  assert.equal(request.headers['Content-Type'], 'application/json');
  assert.equal(request.headers.Accept, 'application/json');
  assert.equal(request.headers.Authorization, 'Bearer sk-test-secret');
  const payload = JSON.parse(request.body);
  assert.equal(payload.model, 'test-model');
  assert.equal(payload.stream, false);
  assert.equal(payload.messages[0].role, 'system');
  assert.match(payload.messages[0].content, /Demo map/);
  assert.match(payload.messages[0].content, /id=f1/);
  assert.match(payload.messages[0].content, /右键位置（世界坐标）：x=123\.46，y=-7\.89/);
  assert.deepEqual(payload.messages.slice(1), [{ role: 'user', content: '查看选中对象' }]);

  let bubbles = byClass(dom, 'ofmp-ai-chat-message');
  assert.equal(bubbles.length, 2);
  assert.equal(bubbles[0].textContent, '查看选中对象');
  assert.ok(bubbles[0].classList.contains('is-user'));
  assert.equal(bubbles[1].textContent, '已收到。');
  assert.ok(bubbles[1].classList.contains('is-assistant'));
  assert.equal(byClass(dom, 'ofmp-ai-chat-status')[0].hidden, true);
  assert.equal(ta.disabled, false);
  assert.equal(ta.value, '');

  ta.value = '继续';
  ta.dispatch('keydown', makeEvent(ta, { key: 'Enter' }));
  await flushAll();
  assert.equal(state.requests.length, 2);
  const payload2 = JSON.parse(state.requests[1].body);
  assert.deepEqual(payload2.messages.map((message) => message.role), ['system', 'user', 'assistant', 'user']);
  assert.deepEqual(payload2.messages.slice(-3).map((message) => message.content), ['查看选中对象', '已收到。', '继续']);
  bubbles = byClass(dom, 'ofmp-ai-chat-message');
  assert.equal(bubbles.length, 4);

  button(dom, '设置').click();
  await flushAll();
  assert.equal(byId(dom, 'ofmpAiChatApiKey').value, '');
  assert.match(byId(dom, 'ofmpAiChatApiKey').placeholder, /已保存/);
  assert.match(byClass(dom, 'ofmp-ai-chat-key-note')[0].textContent, /已在本机保存 API Key/);
  assert.equal(button(dom, '清除已保存的 Key').hidden, false);

  button(dom, '清除已保存的 Key').click();
  assert.match(byId(dom, 'ofmpAiChatApiKey').placeholder, /保存后将清除/);
  assert.equal(button(dom, '清除已保存的 Key').hidden, true);
  button(dom, '保存').click();
  await flushAll();
  assert.deepEqual(state.aiConfig, {
    baseUrl: 'https://api.example.test/v1', model: 'test-model', apiKey: '', drawMode: 'direct',
  });
  assert.equal(chatView.hidden, false);
});

test('validates settings inline and keeps the unsent message', async (t) => {
  const ctx = await activate(t);
  const { dom, state } = ctx;
  state.contextMenus[0].run({ clientX: 30, clientY: 30, selection: [], world: null });
  const ta = textarea(dom);
  ta.value = 'hello';
  button(dom, '设置').click();
  await flushAll();
  assert.equal(byId(dom, 'ofmpAiChatBaseUrl').value, '');
  button(dom, '保存').click();
  await flushAll();
  const error = byClass(dom, 'ofmp-ai-chat-settings-error')[0];
  assert.match(error.textContent, /Base URL 不能为空/);
  assert.equal(state.aiConfigSets.length, 0);
  assert.equal(state.storageSets.length, 0);

  byId(dom, 'ofmpAiChatBaseUrl').value = 'https://api.example.test';
  button(dom, '保存').click();
  await flushAll();
  assert.match(error.textContent, /模型名不能为空/);

  byId(dom, 'ofmpAiChatBaseUrl').value = 'https://user:pass@api.example.test';
  byId(dom, 'ofmpAiChatModel').value = 'test-model';
  button(dom, '保存').click();
  await flushAll();
  assert.match(error.textContent, /不能包含用户名或密码/);
  assert.equal(state.aiConfigSets.length, 0);
  assert.equal(state.storageSets.length, 0);

  button(dom, '返回对话').click();
  assert.equal(byClass(dom, 'ofmp-ai-chat-view')[0].hidden, false);
  assert.equal(ta.value, 'hello');
  assert.equal(dom.document.activeElement, ta);
});

test('Shift+G toggles the right-side chat drawer and respects typing', async (t) => {
  const ctx = await activate(t);
  const { dom } = ctx;
  const { document, window } = dom;

  let event = window.dispatch('keydown', makeEvent(document.body, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.equal(event.prevented, true);
  assert.ok(openChatLayer(dom));
  assert.match(byClass(dom, 'ofmp-ai-chat-context')[0].textContent, /上下文：已选 2 个对象/);
  const ta = textarea(dom);
  assert.equal(document.activeElement, ta);

  event = window.dispatch('keydown', makeEvent(ta, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.equal(event.prevented, true);
  assert.equal(openChatLayer(dom), null);

  window.dispatch('keydown', makeEvent(document.body, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.ok(openChatLayer(dom));
  ta.value = 'ABC';
  const ignored = window.dispatch('keydown', makeEvent(ta, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.equal(ignored.prevented, false);
  assert.ok(openChatLayer(dom));
  assert.equal(ta.value, 'ABC');

  ta.value = '';
  window.dispatch('keydown', makeEvent(ta, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.equal(openChatLayer(dom), null);

  const input = document.createElement('input');
  document.body.appendChild(input);
  window.dispatch('keydown', makeEvent(document.body, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.ok(openChatLayer(dom));
  const elsewhere = window.dispatch('keydown', makeEvent(input, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.equal(elsewhere.prevented, false);
  assert.ok(openChatLayer(dom));
  document.body.removeChild(input);
  window.dispatch('keydown', makeEvent(document.body, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.equal(openChatLayer(dom), null);

  document.blocked = document.createElement('div');
  const blocked = window.dispatch('keydown', makeEvent(document.body, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.equal(blocked.prevented, false);
  assert.equal(openChatLayer(dom), null);
  document.blocked = null;

  window.dispatch('keydown', makeEvent(document.body, { key: 'G', code: 'KeyG', shiftKey: true }));
  button(dom, '×').click();
  assert.equal(openChatLayer(dom), null);
});

test('uses the plugin-market drawer layout and supports locale changes', async (t) => {
  const ctx = await activate(t);
  const { dom, state } = ctx;
  state.contextMenus[0].run({ clientX: 1000, clientY: 700, selection: [], world: null });
  const panel = byId(dom, 'ofmpAiChatPanel');
  const layer = openChatLayer(dom);
  assert.ok(layer);
  assert.equal(layer.parentNode, dom.document.body);
  assert.equal(panel.parentNode, layer);
  assert.equal(panel.tagName, 'ASIDE');
  assert.ok(byClass(dom, 'ofmp-ai-chat-scrim').length === 1);
  assert.equal(layer.children[0], byClass(dom, 'ofmp-ai-chat-scrim')[0]);
  assert.equal(layer.children[1], panel);
  assert.equal(panel.style.left, undefined);
  assert.equal(panel.style.top, undefined);

  state.locale = 'en';
  dom.document.dispatch('ofmp:localechange', makeEvent(dom.document));
  assert.equal(byId(dom, 'ofmpAiChatTitle').textContent, 'AI Chat');
  assert.equal(state.contextMenus[0].title(), 'Chat with AI…');
  assert.match(byClass(dom, 'ofmp-ai-chat-empty')[0].textContent, /How can I help/);
  assert.equal(button(dom, 'Settings') !== null, true);
  assert.equal(button(dom, 'Settings').textContent, 'Settings');
  assert.equal(button(dom, 'Clear').textContent, 'Clear');

  state.locale = 'zh';
  dom.document.dispatch('ofmp:localechange', makeEvent(dom.document));
  assert.equal(byId(dom, 'ofmpAiChatTitle').textContent, 'AI 对话');
  assert.equal(state.contextMenus[0].title(), '对话…');
});

test('cancels requests, reports provider errors without leaking keys, and cleans up', async (t) => {
  const ctx = await activate(t, {
    storage: { settings: { baseUrl: 'https://api.example.test', model: 'test-model', apiKey: 'sk-secret-value-123456' } },
    request: (request) => {
      ctx.state.requests.push(request);
      const promise = new Promise((resolve, reject) => {
        ctx.pending = { resolve, reject };
      });
      ctx.aborted = false;
      promise.abort = () => {
        ctx.aborted = true;
        ctx.pending.reject(new Error('The plugin HTTP request was cancelled'));
      };
      return promise;
    },
  });
  const { dom, state } = ctx;
  state.contextMenus[0].run({ clientX: 100, clientY: 100, selection: [], world: null });
  const ta = textarea(dom);
  ta.value = '等待中的问题';
  ta.dispatch('keydown', makeEvent(ta, { key: 'Enter' }));
  await flushAll();
  assert.ok(ctx.pending);
  assert.equal(byClass(dom, 'ofmp-ai-chat-status')[0].textContent, '思考中…');
  assert.equal(ta.disabled, true);
  assert.equal(button(dom, '取消') !== null, true);
  button(dom, '取消').click();
  await flushAll();
  assert.equal(ctx.aborted, true);
  assert.equal(ta.value, '等待中的问题');
  assert.equal(ta.disabled, false);
  assert.equal(byClass(dom, 'ofmp-ai-chat-status')[0].textContent, '已取消请求。');
  assert.equal(byClass(dom, 'ofmp-ai-chat-message').length, 0);

  ctx.ofmp.http.request = (request) => {
    state.requests.push(request);
    const promise = Promise.resolve({
      ok: false, status: 401, statusText: 'Unauthorized',
      body: JSON.stringify({ error: { message: 'bad key sk-secret-value-123456' } }),
    });
    promise.abort = () => {};
    return promise;
  };
  ta.value = '出错的问题';
  ta.dispatch('keydown', makeEvent(ta, { key: 'Enter' }));
  await flushAll();
  let bubbles = byClass(dom, 'ofmp-ai-chat-message');
  assert.equal(bubbles.length, 1);
  assert.ok(bubbles[0].classList.contains('is-error'));
  assert.match(bubbles[0].textContent, /HTTP 401 Unauthorized: bad key \*\*\*/);
  assert.equal(bubbles[0].textContent.includes('sk-secret-value-123456'), false);
  assert.equal(ta.value, '出错的问题');
  assert.equal(byClass(dom, 'ofmp-ai-chat-status')[0].hidden, true);

  ctx.ofmp.http.request = (request) => {
    state.requests.push(request);
    const promise = new Promise((resolve, reject) => {
      ctx.pending2 = { resolve, reject };
    });
    ctx.aborted2 = false;
    promise.abort = () => {
      ctx.aborted2 = true;
      ctx.pending2.reject(new Error('The plugin HTTP request was cancelled'));
    };
    return promise;
  };
  ta.value = '清理中的问题';
  ta.dispatch('keydown', makeEvent(ta, { key: 'Enter' }));
  await flushAll();
  assert.ok(ctx.pending2);
  assert.equal(state.cleanups.length, 1);
  state.cleanups[0]();
  const panel = byId(dom, 'ofmpAiChatPanel');
  await flushAll();
  assert.equal(ctx.aborted2, true);
  assert.equal(panelsAttached(dom), 0);
  assert.equal(panel.parentNode, null);

  const shift = dom.window.dispatch('keydown', makeEvent(dom.document.body, { key: 'G', code: 'KeyG', shiftKey: true }));
  assert.equal(shift.prevented, false);
  assert.equal(panelsAttached(dom), 0);
});

test('parses and validates drawing plans with a draw-enabled prompt', async () => {
  const plugin = await loadPlugin();
  const BT = String.fromCharCode(96).repeat(3);
  const prompt = plugin.buildSystemPrompt('地图上下文', 'zh', DRAW_CONTEXT);
  assert.match(prompt, /ofmp-draw/);
  assert.match(prompt, /primary 主干道/);
  assert.match(prompt, /tree 树/);
  assert.match(prompt, /building \(locked\)/);
  assert.match(prompt, /当前激活的绘制图层：primary/);
  assert.match(prompt, /地图上下文/);
  assert.equal(prompt.includes('不能直接修改地图'), false);
  const fallback = plugin.buildSystemPrompt('地图上下文', 'zh');
  assert.match(fallback, /不能直接修改地图/);

  assert.deepEqual(plugin.parseDrawResponse('只是聊聊'), {
    found: false, reply: '只是聊聊', actions: [], protocolError: '',
  });
  const fenced = plugin.parseDrawResponse(
    '说明\n' + BT + 'ofmp-draw\n' +
    '{"reply":"画","actions":[{"category":"primary","points":[[0,0],[1,1]]}]}' + '\n' + BT,
  );
  assert.equal(fenced.found, true);
  assert.equal(fenced.reply, '画');
  assert.equal(fenced.actions.length, 1);
  assert.equal(fenced.protocolError, '');
  const jsonFence = plugin.parseDrawResponse(BT + 'json\n{"actions":[]}\n' + BT);
  assert.equal(jsonFence.found, true);
  assert.deepEqual(jsonFence.actions, []);
  const whole = plugin.parseDrawResponse('{"reply":"x","actions":[]}');
  assert.equal(whole.found, true);
  assert.equal(whole.reply, 'x');
  const later = plugin.parseDrawResponse('前言\n' + BT + 'ofmp-draw\n{"actions":[]}\n' + BT + '\n后记');
  assert.equal(later.found, true);
  assert.equal(plugin.parseDrawResponse(BT + 'ofmp-draw\n{oops}\n' + BT).protocolError, 'invalidJson');
  assert.equal(plugin.parseDrawResponse(BT + 'ofmp-draw\n{"reply":"x"}\n' + BT).protocolError, 'invalidSchema');

  const valid = plugin.validateDrawPlan([
    { category: 'primary', name: ' 人民路 ', points: [[1000, 2000], [1500, 2000], { x: 1500, y: 2000 }] },
    { category: 'tree', points: [[1200, 2100]] },
    { category: 'park', name: '公园', points: [[0, 0], [100, 0], [100, 100], [0, 0]] },
    { category: 'label_city', name: '示例城市', points: [[3000, 3000]] },
  ], DRAW_CONTEXT, 'zh');
  assert.equal(valid.ok, true);
  assert.equal(valid.features.length, 4);
  assert.equal(valid.features[0].name, '人民路');
  assert.equal(valid.features[0].geometry, 'line');
  assert.deepEqual(valid.features[0].points, [{ x: 1000, y: 2000 }, { x: 1500, y: 2000 }]);
  assert.equal(valid.features[1].geometry, 'point');
  assert.equal(valid.features[1].points.length, 1);
  assert.equal(valid.features[2].geometry, 'polygon');
  assert.equal(valid.features[2].points.length, 3);
  assert.equal(valid.features[3].text, true);

  const invalid = plugin.validateDrawPlan([
    { category: 'building', points: [[0, 0], [1, 0], [1, 1]] },
    { category: 'primary', points: [[0, 0]] },
    { category: 'park', points: [[0, 0], [1, 0], [2, 0]] },
    { category: 'tree', points: [[0, 0], [1, 1]] },
    { category: 'label_city', points: [[0, 0]] },
    { category: 'unknown', points: [[0, 0]] },
    { category: 'tree', name: 5, points: [[0, 0]] },
    { category: 'park', name: 'x'.repeat(121), points: [[0, 0], [1, 0], [1, 1]] },
  ], DRAW_CONTEXT, 'zh');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.features.length, 0);
  assert.equal(invalid.errors.length, 8);
  assert.ok(invalid.errors.some((item) => item.includes('图层当前不可用：building') && item.includes('图层已锁定')));
  assert.ok(invalid.errors.some((item) => item.includes('线对象至少需要 2 个不同的点')));
  assert.ok(invalid.errors.some((item) => item.includes('多边形面积不能为零')));
  assert.ok(invalid.errors.some((item) => item.includes('点对象必须恰好包含 1 个点')));
  assert.ok(invalid.errors.some((item) => item.includes('文字标注需要提供 name')));
  assert.ok(invalid.errors.some((item) => item.includes('未知图层：unknown')));
  assert.ok(invalid.errors.some((item) => item.includes('name 必须是字符串')));
  assert.ok(invalid.errors.some((item) => item.includes('name 不能超过 120 个字符')));

  const planet = plugin.validateDrawPlan(
    [{ category: 'tree', points: [[0, 0]] }],
    { ...DRAW_CONTEXT, supported: false },
    'zh',
  );
  assert.equal(planet.ok, false);
  assert.match(planet.errors[0], /星球地图暂不支持 AI 绘制/);
  const english = plugin.validateDrawPlan(
    [{ category: 'building', points: [[0, 0], [1, 0], [1, 1]] }],
    DRAW_CONTEXT,
    'en',
  );
  assert.equal(english.ok, false);
  assert.match(english.errors[0], /the layer is locked/);

  const features = valid.features;
  assert.match(plugin.drawHistoryContent('画好了', features, 'pending', false, ''), /待用户确认的绘制计划；尚未应用到地图/);
  assert.match(plugin.drawHistoryContent('画好了', features, 'applied', false, ''), /程序结果：已在地图上绘制 4 个对象并选中/);
  assert.match(plugin.drawHistoryContent('画好了', features, 'cancelled', false, ''), /用户取消了待确认的绘制，地图未修改/);
  assert.match(plugin.drawHistoryContent('画好了', features, 'error', false, '写入失败'), /绘制失败，地图未修改：写入失败/);
  assert.match(plugin.drawHistoryContent('Drawn', features, 'applied', true, ''), /Program result: drew 4 object\(s\)/);
});

test('draws a validated plan directly and records an undoable result', async (t) => {
  const ctx = await activate(t, {
    drawing: DRAW_CONTEXT,
    storage: {
      settings: { baseUrl: 'https://api.example.test', model: 'test-model', apiKey: '', drawMode: 'direct' },
    },
  });
  const { dom, state } = ctx;
  respondWith(ctx, drawBlock('好的，在附近画主干道和一棵树。', [
    { category: 'primary', name: '人民路', points: [[1000, 2000], [1500, 2000]] },
    { category: 'tree', points: [[1200, 2100]] },
  ]));
  const ta = openFromMenu(ctx);
  sendText(dom, '在附近画一条东西向主干道，并种一棵树');
  await flushAll();

  assert.equal(state.drawingContextCalls, 1);
  assert.equal(state.drawingCalls.length, 1);
  assert.equal(state.drawingCalls[0].length, 2);
  assert.deepEqual(state.drawingCalls[0].map((item) => ({
    category: item.category, name: item.name, geometry: item.geometry, points: item.points,
  })), [
    { category: 'primary', name: '人民路', geometry: 'line', points: [{ x: 1000, y: 2000 }, { x: 1500, y: 2000 }] },
    { category: 'tree', name: '', geometry: 'point', points: [{ x: 1200, y: 2100 }] },
  ]);
  assert.equal(state.notifications.length, 1);
  assert.match(state.notifications[0], /已绘制 2 个对象/);
  assert.match(byClass(dom, 'ofmp-ai-chat-status')[0].textContent, /已绘制到地图/);
  let cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.equal(cards.length, 1);
  assert.ok(cards[0].classList.contains('is-applied'));
  assert.match(cards[0].textContent, /已在地图上绘制 2 个对象/);
  assert.match(cards[0].textContent, /人民路/);
  assert.match(cards[0].textContent, /主干道/);
  let bubbles = byClass(dom, 'ofmp-ai-chat-message');
  assert.equal(bubbles.length, 2);
  assert.equal(bubbles[0].textContent, '在附近画一条东西向主干道，并种一棵树');
  assert.equal(bubbles[1].textContent, '好的，在附近画主干道和一棵树。');
  assert.equal(ta.value, '');

  const first = JSON.parse(state.requests[0].body);
  const system = first.messages[0].content;
  assert.match(system, /ofmp-draw/);
  assert.match(system, /primary 主干道/);
  assert.match(system, /tree 树/);
  assert.match(system, /building \(locked\)/);
  assert.match(system, /当前视口（世界坐标）：x=1000，y=500，宽=4000，高=3000/);
  assert.match(system, /右键位置（世界坐标）：x=3000，y=2000/);
  assert.equal(first.messages[1].content, '在附近画一条东西向主干道，并种一棵树');

  respondWith(ctx, '好的。');
  sendText(dom, '继续');
  await flushAll();
  const second = JSON.parse(state.requests[1].body);
  assert.deepEqual(second.messages.map((message) => message.role), ['system', 'user', 'assistant', 'user']);
  const assistantHistory = second.messages[2].content;
  assert.match(assistantHistory, /程序结果：已在地图上绘制 2 个对象并选中，可撤销/);
  assert.match(assistantHistory, /人民路 \(线\)/);
  assert.equal(assistantHistory.includes('ofmp-draw'), false);
  assert.equal(state.drawingCalls.length, 1);
  bubbles = byClass(dom, 'ofmp-ai-chat-message');
  assert.equal(bubbles.length, 4);
  cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.equal(cards.length, 1);
  assert.ok(cards[0].classList.contains('is-applied'));
});

test('rejects invalid or unreadable plans without changing the map', async (t) => {
  const ctx = await activate(t, {
    drawing: DRAW_CONTEXT,
    storage: {
      settings: { baseUrl: 'https://api.example.test', model: 'test-model', apiKey: '', drawMode: 'direct' },
    },
  });
  const { dom, state } = ctx;
  respondWith(ctx, drawBlock('画一个建筑。', [
    { category: 'building', name: '楼', points: [[0, 0], [100, 0], [100, 100]] },
  ]));
  const ta = openFromMenu(ctx);
  sendText(dom, '画一个建筑');
  await flushAll();
  assert.equal(state.drawingCalls.length, 0);
  assert.equal(byClass(dom, 'ofmp-ai-chat-draw').length, 0);
  let bubbles = byClass(dom, 'ofmp-ai-chat-message');
  assert.equal(bubbles.length, 1);
  assert.ok(bubbles[0].classList.contains('is-error'));
  assert.match(bubbles[0].textContent, /图层当前不可用：building/);
  assert.match(bubbles[0].textContent, /图层已锁定/);
  assert.equal(ta.value, '画一个建筑');
  assert.equal(byClass(dom, 'ofmp-ai-chat-status')[0].hidden, true);

  button(dom, '清空').click();
  assert.equal(byClass(dom, 'ofmp-ai-chat-message').length, 0);
  respondWith(ctx, '前言\n' + String.fromCharCode(96).repeat(3) + 'ofmp-draw\n{not json}\n' + String.fromCharCode(96).repeat(3));
  sendText(dom, '画一个公园');
  await flushAll();
  assert.equal(state.drawingCalls.length, 0);
  assert.equal(byClass(dom, 'ofmp-ai-chat-draw').length, 0);
  bubbles = byClass(dom, 'ofmp-ai-chat-message');
  assert.equal(bubbles.length, 1);
  assert.match(bubbles[0].textContent, /AI 返回的绘图计划无法解析，地图未修改/);
  assert.equal(ta.value, '画一个公园');

  respondWith(ctx, '好的。');
  sendText(dom, '继续');
  await flushAll();
  const payload = JSON.parse(state.requests[2].body);
  assert.deepEqual(payload.messages.map((message) => message.role), ['system', 'user']);
  assert.equal(payload.messages[1].content, '继续');
  bubbles = byClass(dom, 'ofmp-ai-chat-message');
  assert.equal(bubbles.length, 3);
  assert.ok(bubbles[0].classList.contains('is-error'));
  assert.equal(bubbles[1].textContent, '继续');
  assert.equal(bubbles[2].textContent, '好的。');
});

test('keeps history and the composer intact when the host refuses to draw', async (t) => {
  const ctx = await activate(t, {
    drawing: DRAW_CONTEXT,
    drawError: '写入失败',
    storage: {
      settings: { baseUrl: 'https://api.example.test', model: 'test-model', apiKey: '', drawMode: 'direct' },
    },
  });
  const { dom, state } = ctx;
  respondWith(ctx, drawBlock('种一棵树。', [{ category: 'tree', name: '树', points: [[2000, 2000]] }]));
  const ta = openFromMenu(ctx);
  sendText(dom, '种一棵树');
  await flushAll();
  assert.equal(state.drawingCalls.length, 1);
  assert.equal(state.drawingCalls[0][0].category, 'tree');
  assert.equal(byClass(dom, 'ofmp-ai-chat-draw').length, 0);
  const bubbles = byClass(dom, 'ofmp-ai-chat-message');
  assert.equal(bubbles.length, 1);
  assert.ok(bubbles[0].classList.contains('is-error'));
  assert.match(bubbles[0].textContent, /写入失败/);
  assert.equal(ta.value, '种一棵树');
  assert.equal(byClass(dom, 'ofmp-ai-chat-status')[0].hidden, true);

  respondWith(ctx, '好的。');
  sendText(dom, '继续');
  await flushAll();
  const payload = JSON.parse(state.requests[1].body);
  assert.deepEqual(payload.messages.map((message) => message.role), ['system', 'user']);
  assert.equal(payload.messages[1].content, '继续');
  assert.equal(state.notifications.length, 0);
});

test('previews plans and re-validates them before applying', async (t) => {
  let drawing = DRAW_CONTEXT;
  const ctx = await activate(t, {
    drawing: () => drawing,
    storage: {
      settings: { baseUrl: 'https://api.example.test', model: 'test-model', apiKey: '', drawMode: 'preview' },
    },
  });
  const { dom, state } = ctx;
  respondWith(ctx, drawBlock('预览：主干道和公园。', [
    { category: 'primary', name: '人民路', points: [[1000, 2000], [1500, 2000]] },
    { category: 'park', name: '公园', points: [[0, 0], [100, 0], [100, 100]] },
  ]));
  openFromMenu(ctx);
  sendText(dom, '画一条主干道和公园');
  await flushAll();
  assert.equal(state.drawingCalls.length, 0);
  let cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.equal(cards.length, 1);
  assert.ok(cards[0].classList.contains('is-pending'));
  assert.match(cards[0].textContent, /绘制计划/);
  assert.match(cards[0].textContent, /尚未应用到地图，请确认后再绘制/);
  assert.match(cards[0].textContent, /人民路/);
  assert.match(cards[0].textContent, /公园/);
  assert.ok(button(dom, '应用到地图'));
  assert.ok(button(dom, '取消'));
  let payload = JSON.parse(state.requests[0].body);
  assert.deepEqual(payload.messages.map((message) => message.role), ['system', 'user']);
  assert.match(payload.messages[0].content, /ofmp-draw/);

  const original = drawing;
  drawing = {
    ...original,
    categories: original.categories.map((item) => item.id === 'primary' ? { ...item, available: false, reason: 'locked' } : item),
  };
  button(dom, '应用到地图').click();
  await flushAll();
  assert.equal(state.drawingCalls.length, 0);
  cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.equal(cards.length, 1);
  assert.ok(cards[0].classList.contains('is-error'));
  assert.match(cards[0].textContent, /图层当前不可用：primary/);
  assert.match(cards[0].textContent, /图层已锁定/);
  assert.equal(button(dom, '应用到地图'), null);
  assert.equal(button(dom, '取消'), null);

  drawing = original;
  respondWith(ctx, drawBlock('预览：一棵树。', [{ category: 'tree', name: '树', points: [[2000, 2000]] }]));
  sendText(dom, '种一棵树');
  await flushAll();
  cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.equal(cards.length, 2);
  assert.ok(cards[1].classList.contains('is-pending'));

  respondWith(ctx, '好的。');
  sendText(dom, '先不画了');
  await flushAll();
  cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.equal(cards.length, 2);
  assert.ok(cards[0].classList.contains('is-error'));
  assert.ok(cards[1].classList.contains('is-cancelled'));
  assert.match(cards[1].textContent, /已取消，地图未修改/);
  assert.equal(state.drawingCalls.length, 0);
  payload = JSON.parse(state.requests.at(-1).body);
  const cancelledNote = payload.messages.filter((message) => message.role === 'assistant').at(-1);
  assert.ok(cancelledNote);
  assert.match(cancelledNote.content, /程序结果：用户取消了待确认的绘制，地图未修改/);

  respondWith(ctx, drawBlock('画一棵树。', [{ category: 'tree', name: '树', points: [[2100, 2100]] }]));
  sendText(dom, '再种一棵树');
  await flushAll();
  cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.equal(cards.length, 3);
  assert.ok(cards[2].classList.contains('is-pending'));
  button(dom, '应用到地图').click();
  await flushAll();
  assert.equal(state.drawingCalls.length, 1);
  assert.equal(state.drawingCalls[0][0].category, 'tree');
  assert.deepEqual(state.drawingCalls[0][0].points, [{ x: 2100, y: 2100 }]);
  cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.equal(cards.length, 3);
  assert.ok(cards[2].classList.contains('is-applied'));
  assert.match(cards[2].textContent, /已在地图上绘制 1 个对象/);
  assert.equal(state.notifications.length, 1);
  assert.match(state.notifications[0], /已绘制 1 个对象/);
  assert.match(byClass(dom, 'ofmp-ai-chat-status')[0].textContent, /已绘制到地图/);

  respondWith(ctx, drawBlock('画一个公园。', [
    { category: 'park', name: '公园', points: [[0, 0], [100, 0], [100, 100]] },
  ]));
  sendText(dom, '画一个公园');
  await flushAll();
  cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.equal(cards.length, 4);
  assert.ok(cards[3].classList.contains('is-pending'));
  assert.ok(button(dom, '取消'));
  button(dom, '取消').click();
  await flushAll();
  assert.equal(state.drawingCalls.length, 1);
  cards = byClass(dom, 'ofmp-ai-chat-draw');
  assert.ok(cards[3].classList.contains('is-cancelled'));
  assert.equal(button(dom, '取消'), null);
});

test('persists the preview-before-drawing mode from settings', async (t) => {
  const ctx = await activate(t);
  const { dom, state } = ctx;
  openFromMenu(ctx);
  button(dom, '设置').click();
  await flushAll();
  const checkbox = byId(dom, 'ofmpAiChatDrawPreview');
  assert.ok(checkbox);
  assert.equal(checkbox.type, 'checkbox');
  assert.equal(checkbox.checked, false);
  assert.match(byClass(dom, 'ofmp-ai-chat-check-label')[0].textContent, /绘制前先预览确认/);
  byId(dom, 'ofmpAiChatBaseUrl').value = 'https://api.example.test';
  byId(dom, 'ofmpAiChatModel').value = 'test-model';
  checkbox.checked = true;
  checkbox.dispatch('change', makeEvent(checkbox));
  button(dom, '保存').click();
  await flushAll();
  assert.equal(state.aiConfig.drawMode, 'preview');

  button(dom, '设置').click();
  await flushAll();
  assert.equal(byId(dom, 'ofmpAiChatDrawPreview').checked, true);
  byId(dom, 'ofmpAiChatDrawPreview').checked = false;
  byId(dom, 'ofmpAiChatDrawPreview').dispatch('change', makeEvent(byId(dom, 'ofmpAiChatDrawPreview')));
  button(dom, '保存').click();
  await flushAll();
  assert.equal(state.aiConfig.drawMode, 'direct');
});

test('migrates legacy chat settings to shared AI config and falls back on old hosts', async (t) => {
  const legacy = {
    baseUrl: 'https://legacy.example.test/v1/', model: 'legacy-model', apiKey: 'sk-legacy', drawMode: 'preview',
  };
  const migrated = await activate(t, { storage: { settings: legacy } });
  assert.equal(migrated.state.storageGetCalls, 1);
  assert.equal(migrated.state.aiConfigSets.length, 1);
  assert.equal(migrated.state.storageSets.length, 0);
  assert.deepEqual(migrated.state.aiConfig, {
    baseUrl: 'https://legacy.example.test/v1', model: 'legacy-model', apiKey: 'sk-legacy', drawMode: 'preview',
  });
  migrated.state.contextMenus[0].run({ selection: [], world: null });
  button(migrated.dom, '设置').click();
  await flushAll();
  assert.equal(byId(migrated.dom, 'ofmpAiChatDrawPreview').checked, true);

  const shared = { baseUrl: 'https://shared.example.test/v1', model: 'shared-model', apiKey: 'sk-shared', drawMode: 'direct' };
  const prefersShared = await activate(t, {
    storage: { settings: legacy },
    aiConfig: shared,
  });
  assert.equal(prefersShared.state.storageGetCalls, 0);
  assert.equal(prefersShared.state.aiConfigSets.length, 0);
  assert.deepEqual(prefersShared.state.aiConfig, shared);
  prefersShared.state.contextMenus[0].run({ selection: [], world: null });
  const ta = textarea(prefersShared.dom);
  ta.value = 'hello';
  ta.dispatch('keydown', makeEvent(ta, { key: 'Enter' }));
  await flushAll();
  const request = prefersShared.state.requests[0];
  assert.equal(request.url, 'https://shared.example.test/v1/chat/completions');
  assert.equal(request.headers.Authorization, 'Bearer sk-shared');

  const oldHost = await activate(t, { storage: { settings: legacy }, noSharedAiConfig: true });
  assert.equal(oldHost.state.aiConfigSets.length, 0);
  oldHost.state.contextMenus[0].run({ selection: [], world: null });
  button(oldHost.dom, '设置').click();
  await flushAll();
  assert.equal(byId(oldHost.dom, 'ofmpAiChatBaseUrl').value, 'https://legacy.example.test/v1');
  byId(oldHost.dom, 'ofmpAiChatModel').value = 'old-host-model';
  button(oldHost.dom, '保存').click();
  await flushAll();
  assert.deepEqual(oldHost.state.storage.settings, {
    baseUrl: 'https://legacy.example.test/v1', model: 'old-host-model', apiKey: 'sk-legacy', drawMode: 'preview',
  });
  assert.equal(oldHost.state.storageSets.length, 1);
});

test('closes the chat drawer with Escape and the scrim unless another overlay is open', async (t) => {
  const ctx = await activate(t);
  const { dom, state } = ctx;
  const { window, document } = dom;
  state.contextMenus[0].run({ selection: [], world: null });
  assert.ok(openChatLayer(dom));
  let event = window.dispatch('keydown', makeEvent(document.body, { key: 'Escape' }));
  assert.equal(event.prevented, true);
  assert.equal(openChatLayer(dom), null);

  state.contextMenus[0].run({ selection: [], world: null });
  const scrim = byClass(dom, 'ofmp-ai-chat-scrim')[0];
  scrim.click();
  assert.equal(openChatLayer(dom), null);

  state.contextMenus[0].run({ selection: [], world: null });
  document.blocked = document.createElement('div');
  event = window.dispatch('keydown', makeEvent(document.body, { key: 'Escape' }));
  assert.equal(event.prevented, false);
  assert.ok(openChatLayer(dom));
  document.blocked = null;
  window.dispatch('keydown', makeEvent(document.body, { key: 'Escape' }));
  assert.equal(openChatLayer(dom), null);
});

function panelsAttached(dom) {
  return dom.document.all.filter((element) => element.id === 'ofmpAiChatPanel' && isAttached(dom, element)).length;
}

function chatLayer(dom) {
  return dom.document.all.find((element) =>
    element.classList.contains('ofmp-ai-chat-layer') && isAttached(dom, element)) || null;
}

function openChatLayer(dom) {
  const layer = chatLayer(dom);
  return layer && layer.classList.contains('open') ? layer : null;
}
