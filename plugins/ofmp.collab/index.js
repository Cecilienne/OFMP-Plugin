(function () {
  'use strict';

  var VERSION = 1;
  var SETTINGS_KEY = 'settings';
  var SYNC_CHANNEL_LABEL = 'ofmp-sync';
  var DEFAULT_STUN = 'stun:stun.l.google.com:19302';
  var ICE_GATHER_TIMEOUT_MS = 4000;
  var CONNECT_TIMEOUT_MS = 60000;
  var DISCONNECT_GRACE_MS = 5000;
  var PRESENCE_THROTTLE_MS = 50;
  var PRESENCE_POLL_MS = 500;
  var SEND_HIGH_WATER = 1024 * 1024;
  var SEND_LOW_WATER = 256 * 1024;
  var MAX_CHUNK_CHARS = 12000;
  var MAX_FRAGMENTS = 6000;
  var MAX_STATE_BYTES = 32 * 1024 * 1024;
  var MAX_UPDATE_BYTES = 16 * 1024 * 1024;
  var MAX_BUFFERED_BLOBS = 8;
  var MAX_MESSAGE_CHARS = MAX_CHUNK_CHARS + 2048;
  var CODE_PREFIX_GZIP = 'OFMP-COLLAB-1-G-';
  var CODE_PREFIX_PLAIN = 'OFMP-COLLAB-1-J-';
  var MAX_SIGNAL_CODE_CHARS = 700000;
  var MAX_SIGNAL_JSON_BYTES = 2 * 1024 * 1024;
  var MAX_SDP_CHARS = 400000;
  var MAX_CANDIDATES = 256;
  var MAX_CANDIDATE_CHARS = 1024;
  var MAX_NICK_CHARS = 32;
  var MAX_SETTINGS_NICK_CHARS = 40;
  var MAX_SELECTION_IDS = 100;
  var MAX_SELECTION_ID_CHARS = 80;
  var MAX_STUN_CHARS = 200;
  var MAX_STUN_SERVERS = 4;

  var ERROR_TEXT = {
    empty: ['请粘贴连接码。', 'Paste a connection code first.'],
    tooLong: ['连接码或数据过长，无法处理。', 'The connection code or data is too large.'],
    tooLarge: ['连接码或数据过长，无法处理。', 'The connection code or data is too large.'],
    badPrefix: ['无法识别的连接码，请确认已复制完整。', 'Unrecognized connection code. Make sure the whole code was copied.'],
    badBase64: ['连接码格式损坏。', 'The connection code is malformed.'],
    badJson: ['连接码内容无法解析。', 'The connection code could not be parsed.'],
    badPayload: ['连接码内容无效。', 'The connection code is invalid.'],
    badVersion: ['不支持的连接码版本。', 'Unsupported connection code version.'],
    badType: ['连接码类型不匹配：邀请码和应答码不能混用。', 'Wrong code type: invitation and answer codes cannot be swapped.'],
    badSdp: ['连接码中的会话描述无效。', 'The session description in the code is invalid.'],
    tooManyCandidates: ['连接码中的候选地址过多。', 'Too many network candidates in the code.'],
    badCandidate: ['连接码中的网络候选信息无效。', 'The network candidates in the code are invalid.'],
    gzipUnsupported: ['当前环境不支持解压连接码。', 'This environment cannot decompress connection codes.'],
    badGzip: ['无法解压连接码。', 'The connection code could not be decompressed.'],
    badStun: ['STUN 服务器地址无效，应以 stun: 或 stuns: 开头；多个地址用逗号分隔。', 'Invalid STUN server. Use stun: or stuns: and separate multiple servers with commas.'],
    badMessage: ['收到无法识别的协作消息，连接已断开。', 'Received an invalid collaboration message. The connection was closed.'],
  };

  function collabError(code, message) {
    var error = new Error(message || code);
    error.code = code;
    return error;
  }

  function runtimeGlobal() {
    if (typeof window !== 'undefined' && window) return window;
    if (typeof globalThis !== 'undefined' && globalThis) return globalThis;
    return {};
  }

  function collabEnglish(locale) {
    return String(locale || '').toLowerCase().indexOf('en') === 0;
  }

  function utf8Encode(text) {
    var g = runtimeGlobal();
    if (typeof g.TextEncoder !== 'function') throw collabError('unsupported', 'TextEncoder is unavailable');
    return new g.TextEncoder().encode(text);
  }

  function utf8Decode(bytes) {
    var g = runtimeGlobal();
    if (typeof g.TextDecoder !== 'function') throw collabError('unsupported', 'TextDecoder is unavailable');
    return new g.TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }

  async function gzipBytes(bytes) {
    var g = runtimeGlobal();
    if (typeof g.CompressionStream !== 'function' || typeof g.Blob !== 'function' || typeof g.Response !== 'function') {
      throw collabError('gzipUnsupported', 'Compression is unavailable');
    }
    var stream = new g.Blob([bytes]).stream().pipeThrough(new g.CompressionStream('gzip'));
    var buffer = await new g.Response(stream).arrayBuffer();
    return new Uint8Array(buffer);
  }

  async function gunzipBytes(bytes) {
    var g = runtimeGlobal();
    if (typeof g.DecompressionStream !== 'function' || typeof g.Blob !== 'function' || typeof g.Response !== 'function') {
      throw collabError('gzipUnsupported', 'Decompression is unavailable');
    }
    var stream = new g.Blob([bytes]).stream().pipeThrough(new g.DecompressionStream('gzip'));
    var buffer = await new g.Response(stream).arrayBuffer();
    return new Uint8Array(buffer);
  }

  function encodeBase64(bytes) {
    var g = runtimeGlobal();
    if (typeof g.btoa !== 'function') throw collabError('unsupported', 'Base64 encoding is unavailable');
    var parts = [];
    var step = 36864;
    for (var i = 0; i < bytes.length; i += step) {
      var end = Math.min(i + step, bytes.length);
      parts.push(g.btoa(String.fromCharCode.apply(null, bytes.subarray(i, end))));
    }
    return parts.join('');
  }

  function decodeBase64(text, maxBytes) {
    if (typeof text !== 'string' || !text.length || text.length % 4 !== 0) {
      throw collabError('badBase64', 'Invalid base64 data');
    }
    var padding = text.slice(-2) === '==' ? 2 : (text.slice(-1) === '=' ? 1 : 0);
    var byteLength = (text.length / 4) * 3 - padding;
    if (maxBytes && byteLength > maxBytes) throw collabError('tooLarge', 'Base64 data is too large');
    var g = runtimeGlobal();
    if (typeof g.atob !== 'function') throw collabError('unsupported', 'Base64 decoding is unavailable');
    var out = new Uint8Array(byteLength);
    var offset = 0;
    var step = 32768;
    for (var i = 0; i < text.length; i += step) {
      var binary;
      try {
        binary = g.atob(text.slice(i, Math.min(i + step, text.length)));
      } catch (error) {
        throw collabError('badBase64', 'Invalid base64 data');
      }
      for (var j = 0; j < binary.length; j += 1) out[offset++] = binary.charCodeAt(j);
    }
    if (offset !== byteLength) throw collabError('badBase64', 'Invalid base64 data');
    return out;
  }

  function normalizeSettings(value) {
    var source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    var nickname = typeof source.nickname === 'string'
      ? source.nickname.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_SETTINGS_NICK_CHARS)
      : '';
    var stun = typeof source.stun === 'string' ? source.stun.trim().slice(0, MAX_STUN_CHARS) : DEFAULT_STUN;
    return { nickname: nickname, stun: stun };
  }

  function parseStunUrls(value) {
    if (typeof value !== 'string') throw collabError('badStun', 'Invalid STUN server');
    var text = value.trim();
    if (!text) return [];
    var parts = text.split(/[\s,]+/);
    var urls = [];
    var seen = Object.create(null);
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i].trim();
      if (!part) continue;
      part = part.replace(/^(stuns?):\/\/?/i, '$1:');
      if (part.length > MAX_STUN_CHARS || !/^stuns?:[A-Za-z0-9.\-:\[\]]+(?:\?transport=(?:udp|tcp))?$/i.test(part)) {
        throw collabError('badStun', 'Invalid STUN server');
      }
      if (!seen[part]) {
        seen[part] = true;
        urls.push(part);
      }
    }
    if (urls.length > MAX_STUN_SERVERS) throw collabError('badStun', 'Too many STUN servers');
    return urls;
  }

  function buildIceServers(value) {
    var urls = parseStunUrls(value);
    return urls.length ? [{ urls: urls }] : [];
  }

  function sanitizeNickname(value, maxLength) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
  }

  function sanitizeSelection(value) {
    if (!Array.isArray(value)) return [];
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < value.length && out.length < MAX_SELECTION_IDS; i += 1) {
      var id = value[i];
      if (typeof id !== 'string' || !id || id.length > MAX_SELECTION_ID_CHARS) continue;
      if (seen[id]) continue;
      seen[id] = true;
      out.push(id);
    }
    return out;
  }

  function sanitizePresence(value) {
    var source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return {
      nick: sanitizeNickname(source.nick, MAX_NICK_CHARS),
      selection: sanitizeSelection(source.selection),
    };
  }

  function normalizeCandidate(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw collabError('badCandidate', 'Invalid ICE candidate');
    if (typeof value.candidate !== 'string' || !value.candidate.length || value.candidate.length > MAX_CANDIDATE_CHARS || /[\r\n]/.test(value.candidate)) {
      throw collabError('badCandidate', 'Invalid ICE candidate');
    }
    var sdpMid = value.sdpMid === undefined || value.sdpMid === null ? null : value.sdpMid;
    if (sdpMid !== null && (typeof sdpMid !== 'string' || sdpMid.length > 256)) throw collabError('badCandidate', 'Invalid candidate media id');
    var sdpMLineIndex = value.sdpMLineIndex === undefined || value.sdpMLineIndex === null ? null : value.sdpMLineIndex;
    if (sdpMLineIndex !== null && (!Number.isInteger(sdpMLineIndex) || sdpMLineIndex < 0 || sdpMLineIndex > 100000)) {
      throw collabError('badCandidate', 'Invalid candidate media index');
    }
    var usernameFragment = value.usernameFragment === undefined || value.usernameFragment === null ? null : value.usernameFragment;
    if (usernameFragment !== null && (typeof usernameFragment !== 'string' || usernameFragment.length > 512)) {
      throw collabError('badCandidate', 'Invalid candidate user fragment');
    }
    return { candidate: value.candidate, sdpMid: sdpMid, sdpMLineIndex: sdpMLineIndex, usernameFragment: usernameFragment };
  }

  function serializeCandidate(candidate) {
    if (!candidate || typeof candidate !== 'object') return null;
    return normalizeCandidate({
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid === undefined ? null : candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex === undefined ? null : candidate.sdpMLineIndex,
      usernameFragment: candidate.usernameFragment === undefined ? null : candidate.usernameFragment,
    });
  }

  function normalizeSignalPayload(raw, expectedType) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw collabError('badPayload', 'Invalid signal payload');
    if (raw.v !== VERSION) throw collabError('badVersion', 'Unsupported connection code version');
    if (raw.type !== 'offer' && raw.type !== 'answer') throw collabError('badPayload', 'Invalid connection code type');
    if (expectedType && raw.type !== expectedType) throw collabError('badType', 'Wrong connection code type');
    if (typeof raw.sdp !== 'string' || !raw.sdp.trim() || raw.sdp.length > MAX_SDP_CHARS) throw collabError('badSdp', 'Invalid session description');
    if (!Array.isArray(raw.candidates)) throw collabError('badPayload', 'Missing network candidates');
    if (raw.candidates.length > MAX_CANDIDATES) throw collabError('tooManyCandidates', 'Too many ICE candidates');
    var candidates = [];
    for (var i = 0; i < raw.candidates.length; i += 1) candidates.push(normalizeCandidate(raw.candidates[i]));
    return { v: VERSION, type: raw.type, sdp: raw.sdp, candidates: candidates };
  }

  async function encodeSignal(type, sdp, candidates) {
    var payload = normalizeSignalPayload({ v: VERSION, type: type, sdp: sdp, candidates: candidates }, null);
    var json = JSON.stringify({ v: VERSION, type: payload.type, sdp: payload.sdp, candidates: payload.candidates });
    var bytes = utf8Encode(json);
    if (bytes.length > MAX_SIGNAL_JSON_BYTES) throw collabError('tooLong', 'The connection code is too large');
    var compressed = null;
    try {
      compressed = await gzipBytes(bytes);
    } catch (error) {
      compressed = null;
    }
    var body = bytes;
    var prefix = CODE_PREFIX_PLAIN;
    if (compressed && compressed.length < bytes.length) {
      body = compressed;
      prefix = CODE_PREFIX_GZIP;
    }
    var base64 = encodeBase64(body).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return prefix + base64;
  }

  async function decodeSignal(input, expectedType) {
    var text = typeof input === 'string' ? input : '';
    text = text.replace(/[\s\u200B-\u200D\uFEFF]+/g, '');
    if (!text) throw collabError('empty', 'The connection code is empty');
    if (text.length > MAX_SIGNAL_CODE_CHARS) throw collabError('tooLong', 'The connection code is too long');
    var prefix;
    var compressed = false;
    if (text.indexOf(CODE_PREFIX_GZIP) === 0) {
      prefix = CODE_PREFIX_GZIP;
      compressed = true;
    } else if (text.indexOf(CODE_PREFIX_PLAIN) === 0) {
      prefix = CODE_PREFIX_PLAIN;
    } else {
      throw collabError('badPrefix', 'Unrecognized connection code');
    }
    var rest = text.slice(prefix.length);
    if (!rest || !/^[A-Za-z0-9_-]+={0,2}$/.test(rest)) throw collabError('badBase64', 'The connection code is malformed');
    var unpadded = rest.replace(/=+$/, '');
    if (!unpadded) throw collabError('badBase64', 'The connection code is malformed');
    var padded = unpadded.replace(/-/g, '+').replace(/_/g, '/');
    while (padded.length % 4) padded += '=';
    var bytes = decodeBase64(padded, MAX_SIGNAL_JSON_BYTES);
    var payloadBytes = bytes;
    if (compressed) {
      try {
        payloadBytes = await gunzipBytes(bytes);
      } catch (error) {
        if (error && error.code === 'gzipUnsupported') throw error;
        throw collabError('badGzip', 'The connection code could not be decompressed');
      }
      if (payloadBytes.length > MAX_SIGNAL_JSON_BYTES) throw collabError('tooLong', 'The connection code is too large');
    }
    var json;
    try {
      json = utf8Decode(payloadBytes);
    } catch (error) {
      throw collabError('badJson', 'The connection code is not UTF-8 text');
    }
    var parsed;
    try {
      parsed = JSON.parse(json);
    } catch (error) {
      throw collabError('badJson', 'The connection code could not be parsed');
    }
    return normalizeSignalPayload(parsed, expectedType || null);
  }

  function blobLimit(kind) {
    return kind === 'state' ? MAX_STATE_BYTES : MAX_UPDATE_BYTES;
  }

  function splitBlobMessages(kind, bytes, id) {
    if (kind !== 'state' && kind !== 'update') throw collabError('badMessage', 'Unknown payload kind');
    if (!(bytes instanceof Uint8Array)) throw collabError('badMessage', 'Payload must be bytes');
    if (!bytes.length) throw collabError('badMessage', 'Payload is empty');
    if (bytes.length > blobLimit(kind)) throw collabError('tooLarge', 'Payload is too large');
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw collabError('badMessage', 'Invalid transfer id');
    var base64 = encodeBase64(bytes);
    var count = Math.ceil(base64.length / MAX_CHUNK_CHARS);
    if (count > MAX_FRAGMENTS) throw collabError('tooLarge', 'Payload needs too many fragments');
    var messages = [];
    for (var i = 0; i < count; i += 1) {
      messages.push({
        v: VERSION,
        t: 'frag',
        id: id,
        k: kind,
        i: i,
        n: count,
        d: base64.slice(i * MAX_CHUNK_CHARS, (i + 1) * MAX_CHUNK_CHARS),
      });
    }
    return messages;
  }

  function collectFragment(store, message, maxBuffers) {
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.v !== VERSION || message.t !== 'frag') {
      throw collabError('badMessage', 'Invalid fragment message');
    }
    var id = message.id;
    var kind = message.k;
    var index = message.i;
    var count = message.n;
    var data = message.d;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw collabError('badMessage', 'Invalid transfer id');
    if (kind !== 'state' && kind !== 'update') throw collabError('badMessage', 'Unknown payload kind');
    if (!Number.isInteger(count) || count < 1 || count > MAX_FRAGMENTS) throw collabError('badMessage', 'Invalid fragment count');
    if (!Number.isInteger(index) || index < 0 || index >= count) throw collabError('badMessage', 'Invalid fragment index');
    if (typeof data !== 'string' || data.length < 1 || data.length > MAX_CHUNK_CHARS) throw collabError('badMessage', 'Invalid fragment data');
    var entry = store.get(id);
    if (!entry) {
      if (store.size >= (maxBuffers || MAX_BUFFERED_BLOBS)) throw collabError('badMessage', 'Too many concurrent transfers');
      entry = { kind: kind, count: count, parts: new Array(count), received: 0, total: 0 };
      store.set(id, entry);
    } else if (entry.kind !== kind || entry.count !== count) {
      store.delete(id);
      throw collabError('badMessage', 'Inconsistent fragment transfer');
    }
    if (entry.parts[index] !== undefined) {
      store.delete(id);
      throw collabError('badMessage', 'Duplicate fragment');
    }
    entry.parts[index] = data;
    entry.received += 1;
    entry.total += data.length;
    var maxChars = Math.ceil(blobLimit(kind) / 3) * 4 + 4;
    if (entry.total > maxChars) {
      store.delete(id);
      throw collabError('tooLarge', 'Transfer is too large');
    }
    if (entry.received !== entry.count) return null;
    store.delete(id);
    for (var i = 0; i < entry.parts.length; i += 1) {
      if (entry.parts[i] === undefined) throw collabError('badMessage', 'Missing fragment');
    }
    var bytes;
    try {
      bytes = decodeBase64(entry.parts.join(''), blobLimit(kind));
    } catch (error) {
      throw collabError('badMessage', 'Invalid fragment payload');
    }
    if (!bytes.length) throw collabError('badMessage', 'Payload is empty');
    return { kind: kind, bytes: bytes };
  }

  function createCollabPlugin(ofmp, env) {
    env = env || {};
    var document = env.document;
    var win = env.window;
    var consoleObj = env.console || (win && win.console) || null;

    if (!ofmp || typeof ofmp.registerCommand !== 'function' || typeof ofmp.onCleanup !== 'function' ||
        !ofmp.collab || typeof ofmp.collab.createSession !== 'function' ||
        !ofmp.storage || typeof ofmp.storage.get !== 'function' || typeof ofmp.storage.set !== 'function' ||
        !ofmp.clipboard || typeof ofmp.clipboard.writeText !== 'function' ||
        !ofmp.selection || typeof ofmp.selection.get !== 'function' ||
        typeof ofmp.locale !== 'function') {
      throw new Error('The collaboration plugin requires command, cleanup, collab, storage, clipboard, selection and locale APIs of OFMP.');
    }
    if (!win || !document || typeof document.createElement !== 'function' || typeof win.setTimeout !== 'function') {
      throw new Error('The collaboration plugin requires a browser document and window.');
    }

    function english() {
      return collabEnglish(ofmp.locale());
    }

    function t(zh, en) {
      return english() ? en : zh;
    }

    function describeError(error) {
      if (error && typeof error.code === 'string' && ERROR_TEXT[error.code]) {
        return t(ERROR_TEXT[error.code][0], ERROR_TEXT[error.code][1]);
      }
      if (error && error.message) return String(error.message);
      return t('未知错误。', 'Unknown error.');
    }

    function prefixedError(zh, en, error) {
      return t(zh, en) + ' ' + describeError(error);
    }

    var state = 'IDLE';
    var currentConn = null;
    var connSeq = 0;
    var flowSeq = 0;
    var notice = null;
    var confirmPending = false;
    var parsing = false;
    var ui = null;
    var els = {};
    var isOpen = false;
    var previouslyFocused = null;
    var disposed = false;
    var listenersAdded = false;
    var settingsState = { nickname: '', stun: DEFAULT_STUN };
    var settingsEdited = false;

    function makeEl(tag, className, text) {
      var node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = text;
      return node;
    }

    function appendAll(parent) {
      for (var i = 1; i < arguments.length; i += 1) {
        if (arguments[i]) parent.appendChild(arguments[i]);
      }
      return parent;
    }

    function reportUnexpected(error) {
      if (consoleObj && typeof consoleObj.error === 'function') consoleObj.error('OFMP collab action failed', error);
    }

    function runAction(handler) {
      return function (event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        try {
          var result = handler(event);
          if (result && typeof result.then === 'function') {
            result.then(undefined, function (error) {
              reportUnexpected(error);
              if (disposed) return;
              if (currentConn) failConnection(currentConn, error);
              else if (ui) {
                notice = { text: prefixedError('操作失败：', 'Operation failed:', error), kind: 'error' };
                renderUi();
              }
            });
          }
        } catch (error) {
          reportUnexpected(error);
          if (disposed) return;
          if (currentConn) failConnection(currentConn, error);
          else if (ui) {
            notice = { text: prefixedError('操作失败：', 'Operation failed:', error), kind: 'error' };
            renderUi();
          }
        }
      };
    }

    function makeButton(className, text, handler) {
      var node = makeEl('button', className, text || '');
      node.type = 'button';
      node.addEventListener('click', runAction(handler));
      return node;
    }

    function makeInput(tag, className) {
      var node = makeEl(tag, className);
      node.setAttribute('autocomplete', 'off');
      node.setAttribute('spellcheck', 'false');
      return node;
    }

    function makeTextArea(className, rows, readOnly) {
      var node = makeInput('textarea', className);
      node.setAttribute('rows', String(rows));
      if (readOnly) {
        node.readOnly = true;
        node.setAttribute('readonly', 'readonly');
      }
      return node;
    }

    function currentSettings() {
      if (els && els.nicknameInput && els.stunInput) {
        return normalizeSettings({ nickname: els.nicknameInput.value, stun: els.stunInput.value });
      }
      return normalizeSettings(settingsState);
    }

    function persistSettings() {
      settingsEdited = true;
      settingsState = currentSettings();
      try {
        var result = ofmp.storage.set(SETTINGS_KEY, { nickname: settingsState.nickname, stun: settingsState.stun });
        if (result && typeof result.catch === 'function') result.catch(function () {});
      } catch (error) { /* storage is optional */ }
    }

    function applyLoadedSettings(value) {
      if (disposed || settingsEdited) return;
      settingsState = normalizeSettings(value);
      if (els && els.nicknameInput) {
        els.nicknameInput.value = settingsState.nickname;
        els.stunInput.value = settingsState.stun;
      }
    }

    function loadSettings() {
      var pending;
      try {
        pending = ofmp.storage.get(SETTINGS_KEY);
      } catch (error) {
        return;
      }
      if (pending && typeof pending.then === 'function') pending.then(applyLoadedSettings, function () {});
      else applyLoadedSettings(pending);
    }

    function onSettingsInput() {
      settingsEdited = true;
    }

    function onSettingsChange() {
      persistSettings();
    }

    function isCurrent(conn) {
      return !disposed && !!conn && currentConn === conn && conn.token === connSeq && !conn.destroyed;
    }

    function newConnection(role) {
      var conn = {
        token: ++connSeq,
        role: role,
        session: null,
        pc: null,
        channel: null,
        candidates: [],
        channelOpen: false,
        snapshotEnqueued: false,
        applyingAnswer: false,
        connecting: false,
        offerCode: '',
        answerCode: '',
        peerName: '',
        peerSelection: [],
        peerReady: false,
        guestReady: false,
        importingState: false,
        destroyed: false,
        sendQueue: [],
        drainWait: null,
        fragments: new Map(),
        fragmentSeq: 0,
        receiveChain: Promise.resolve(),
        lastPresenceKey: '',
        lastPresenceAt: 0,
        presenceSendTimer: null,
        presenceTimer: null,
        connectTimer: null,
        countdownTimer: null,
        deadlineAt: 0,
        graceTimer: null,
        gatherAbort: null,
        unsubUpdate: null,
        unsubClose: null,
      };
      currentConn = conn;
      return conn;
    }

    function sendDirect(conn, message) {
      try {
        if (conn.channel && conn.channel.readyState === 'open') conn.channel.send(JSON.stringify(message));
      } catch (error) { /* the channel is going away */ }
    }

    function cancelDrain(conn) {
      var wait = conn.drainWait;
      if (!wait) return;
      wait.done = true;
      if (wait.timer) win.clearTimeout(wait.timer);
      if (wait.listener && wait.channel && typeof wait.channel.removeEventListener === 'function') {
        try { wait.channel.removeEventListener('bufferedamountlow', wait.listener); } catch (error) {}
      }
      conn.drainWait = null;
    }

    function clearConnectTimeout(conn) {
      if (conn.connectTimer) {
        win.clearTimeout(conn.connectTimer);
        conn.connectTimer = null;
      }
      if (conn.countdownTimer) {
        win.clearInterval(conn.countdownTimer);
        conn.countdownTimer = null;
      }
      conn.deadlineAt = 0;
    }

    function startConnectTimeout(conn) {
      clearConnectTimeout(conn);
      conn.deadlineAt = Date.now() + CONNECT_TIMEOUT_MS;
      conn.connectTimer = win.setTimeout(function () {
        if (!isCurrent(conn)) return;
        failConnection(conn, t('连接超时，请重新生成连接码后再试。', 'Connection timed out. Exchange new connection codes and try again.'));
      }, CONNECT_TIMEOUT_MS);
      conn.countdownTimer = win.setInterval(function () {
        if (!isCurrent(conn)) return;
        renderUi();
      }, 1000);
    }

    function destroyConnection(conn) {
      if (conn.destroyed) return;
      conn.destroyed = true;
      if (conn.unsubUpdate) { try { conn.unsubUpdate(); } catch (error) {} conn.unsubUpdate = null; }
      if (conn.unsubClose) { try { conn.unsubClose(); } catch (error) {} conn.unsubClose = null; }
      clearConnectTimeout(conn);
      if (conn.graceTimer) { win.clearTimeout(conn.graceTimer); conn.graceTimer = null; }
      if (conn.presenceTimer) { win.clearInterval(conn.presenceTimer); conn.presenceTimer = null; }
      if (conn.presenceSendTimer) { win.clearTimeout(conn.presenceSendTimer); conn.presenceSendTimer = null; }
      cancelDrain(conn);
      if (conn.gatherAbort) {
        var abort = conn.gatherAbort;
        conn.gatherAbort = null;
        try { abort(); } catch (error) {}
      }
      var channel = conn.channel;
      conn.channel = null;
      conn.channelOpen = false;
      if (channel) {
        channel.onopen = null;
        channel.onmessage = null;
        channel.onclose = null;
        channel.onerror = null;
        try { channel.close(); } catch (error) {}
      }
      var pc = conn.pc;
      conn.pc = null;
      if (pc) {
        pc.onicecandidate = null;
        pc.onconnectionstatechange = null;
        pc.ondatachannel = null;
        try { pc.close(); } catch (error) {}
      }
      var session = conn.session;
      conn.session = null;
      if (session) {
        try { session.close('closed'); } catch (error) {}
      }
      conn.sendQueue.length = 0;
      conn.fragments.clear();
    }

    function resetToIdle(noticeText, noticeKind, byeReason) {
      if (disposed) return;
      var conn = currentConn;
      currentConn = null;
      connSeq += 1;
      flowSeq += 1;
      state = 'IDLE';
      confirmPending = false;
      parsing = false;
      if (conn) {
        if (byeReason) sendDirect(conn, { v: VERSION, t: 'bye', reason: byeReason });
        destroyConnection(conn);
      }
      notice = noticeText ? { text: noticeText, kind: noticeKind || 'info' } : null;
      renderUi();
    }

    function failConnection(conn, errorOrText) {
      if (!isCurrent(conn)) return;
      var text = typeof errorOrText === 'string' ? errorOrText : describeError(errorOrText);
      resetToIdle(text, 'error', null);
    }

    function setState(nextState) {
      state = nextState;
      renderUi();
    }

    function cancelFlow() {
      if (disposed || state === 'IDLE' || state === 'CONNECTED') return;
      resetToIdle(t('已取消。', 'Cancelled.'), 'info', 'cancelled');
    }

    function disconnectByUser() {
      if (disposed || state !== 'CONNECTED') return;
      resetToIdle(t('已断开连接。', 'Disconnected.'), 'info', 'closed');
    }

    function currentSelection() {
      try {
        return sanitizeSelection(ofmp.selection.get());
      } catch (error) {
        return [];
      }
    }

    function displayNickname(conn) {
      var nickname = currentSettings().nickname;
      if (nickname) return nickname;
      return conn.role === 'host' ? t('房主', 'Host') : t('加入者', 'Guest');
    }

    function buildPresence(conn) {
      return { v: VERSION, t: 'presence', nick: displayNickname(conn), selection: currentSelection() };
    }

    function presenceKeyOf(presence) {
      return presence.nick + '\n' + presence.selection.join('\n');
    }

    function sendPresenceNow(conn, presence, key) {
      if (!isCurrent(conn) || !conn.channelOpen) return;
      try {
        sendSimple(conn, presence);
      } catch (error) {
        return;
      }
      conn.lastPresenceKey = key;
      conn.lastPresenceAt = Date.now();
    }

    function schedulePresence(conn, force) {
      if (!isCurrent(conn) || !conn.channelOpen) return;
      var presence = buildPresence(conn);
      var key = presenceKeyOf(presence);
      if (!force && key === conn.lastPresenceKey) return;
      var now = Date.now();
      var wait = Math.max(0, PRESENCE_THROTTLE_MS - (now - (conn.lastPresenceAt || 0)));
      if (conn.presenceSendTimer) {
        win.clearTimeout(conn.presenceSendTimer);
        conn.presenceSendTimer = null;
      }
      if (wait <= 0) {
        sendPresenceNow(conn, presence, key);
      } else {
        conn.presenceSendTimer = win.setTimeout(function () {
          conn.presenceSendTimer = null;
          if (!isCurrent(conn) || !conn.channelOpen) return;
          var latest = buildPresence(conn);
          sendPresenceNow(conn, latest, presenceKeyOf(latest));
        }, wait);
      }
    }

    function startPresencePolling(conn) {
      if (conn.presenceTimer) return;
      schedulePresence(conn, true);
      conn.presenceTimer = win.setInterval(function () {
        if (!isCurrent(conn) || !conn.channelOpen) return;
        schedulePresence(conn, false);
      }, PRESENCE_POLL_MS);
    }

    function pumpSend(conn) {
      if (!isCurrent(conn) || !conn.channel || conn.channel.readyState !== 'open') return;
      if (conn.drainWait) return;
      var channel = conn.channel;
      try {
        while (conn.sendQueue.length) {
          if ((channel.bufferedAmount || 0) > SEND_HIGH_WATER) {
            waitForDrain(conn);
            return;
          }
          channel.send(conn.sendQueue.shift());
        }
      } catch (error) {
        failConnection(conn, error);
      }
    }

    function waitForDrain(conn) {
      if (conn.drainWait || !conn.channel) return;
      var channel = conn.channel;
      var wait = { channel: channel, listener: null, timer: null, done: false };
      function resume() {
        if (wait.done) return;
        wait.done = true;
        if (wait.timer) win.clearTimeout(wait.timer);
        if (wait.listener && typeof channel.removeEventListener === 'function') {
          try { channel.removeEventListener('bufferedamountlow', wait.listener); } catch (error) {}
        }
        if (conn.drainWait === wait) conn.drainWait = null;
        if (isCurrent(conn)) pumpSend(conn);
      }
      wait.listener = resume;
      conn.drainWait = wait;
      try {
        if (typeof channel.addEventListener === 'function') {
          channel.bufferedAmountLowThreshold = SEND_LOW_WATER;
          channel.addEventListener('bufferedamountlow', resume);
        }
      } catch (error) {}
      wait.timer = win.setTimeout(resume, 100);
    }

    function enqueueOutgoing(conn, data) {
      if (!isCurrent(conn) || !conn.channel || conn.channel.readyState !== 'open') return;
      conn.sendQueue.push(data);
      pumpSend(conn);
    }

    function sendSimple(conn, message) {
      enqueueOutgoing(conn, JSON.stringify(message));
    }

    function sendBlob(conn, kind, bytes) {
      var id = 'f' + (++conn.fragmentSeq).toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      var messages = splitBlobMessages(kind, bytes, id);
      for (var i = 0; i < messages.length; i += 1) enqueueOutgoing(conn, JSON.stringify(messages[i]));
    }

    function addCandidate(conn, candidate) {
      var normalized;
      try {
        normalized = serializeCandidate(candidate);
      } catch (error) {
        return;
      }
      if (!normalized) return;
      for (var i = 0; i < conn.candidates.length; i += 1) {
        var existing = conn.candidates[i];
        if (existing.candidate === normalized.candidate && existing.sdpMid === normalized.sdpMid && existing.sdpMLineIndex === normalized.sdpMLineIndex) return;
      }
      conn.candidates.push(normalized);
    }

    function createPeerConnection(conn) {
      var Ctor = win.RTCPeerConnection || win.webkitRTCPeerConnection;
      if (typeof Ctor !== 'function') {
        throw new Error(t('当前环境不支持 WebRTC，无法使用协作联机。', 'This environment does not support WebRTC, so collaboration is unavailable.'));
      }
      var iceServers = buildIceServers(currentSettings().stun);
      var pc = new Ctor({ iceServers: iceServers });
      conn.pc = pc;
      pc.onicecandidate = function (event) {
        if (!isCurrent(conn)) return;
        if (event && event.candidate && typeof event.candidate.candidate === 'string' && event.candidate.candidate) addCandidate(conn, event.candidate);
      };
      pc.onconnectionstatechange = function () {
        handleConnectionState(conn);
      };
      return pc;
    }

    function waitForIceGathering(conn, pc) {
      return new Promise(function (resolve) {
        var done = false;
        var timer = null;
        function finish() {
          if (done) return;
          done = true;
          if (timer) win.clearTimeout(timer);
          if (typeof pc.removeEventListener === 'function') {
            try { pc.removeEventListener('icegatheringstatechange', onState); } catch (error) {}
          }
          if (conn.gatherAbort === finish) conn.gatherAbort = null;
          resolve();
        }
        function onState() {
          if (pc.iceGatheringState === 'complete') finish();
        }
        conn.gatherAbort = finish;
        timer = win.setTimeout(finish, ICE_GATHER_TIMEOUT_MS);
        if (typeof pc.addEventListener === 'function') {
          try { pc.addEventListener('icegatheringstatechange', onState); } catch (error) {}
        }
        if (pc.iceGatheringState === 'complete') finish();
      });
    }

    async function applyRemoteDescription(conn, signal) {
      await conn.pc.setRemoteDescription({ type: signal.type, sdp: signal.sdp });
      if (!isCurrent(conn)) return;
      for (var i = 0; i < signal.candidates.length; i += 1) {
        if (!isCurrent(conn)) return;
        var item = signal.candidates[i];
        var init = { candidate: item.candidate };
        if (item.sdpMid !== null) init.sdpMid = item.sdpMid;
        if (item.sdpMLineIndex !== null) init.sdpMLineIndex = item.sdpMLineIndex;
        if (typeof item.usernameFragment === 'string') init.usernameFragment = item.usernameFragment;
        try {
          await conn.pc.addIceCandidate(init);
        } catch (error) {
          if (consoleObj && typeof consoleObj.warn === 'function') consoleObj.warn('OFMP collab: could not add ICE candidate', error);
        }
      }
    }

    function handleConnectionState(conn) {
      if (!isCurrent(conn) || !conn.pc) return;
      var connectionState = conn.pc.connectionState;
      if (connectionState === 'connected') {
        if (conn.graceTimer) {
          win.clearTimeout(conn.graceTimer);
          conn.graceTimer = null;
        }
        if (notice && notice.kind === 'info') notice = null;
        renderUi();
      } else if (connectionState === 'failed') {
        failConnection(conn, t('连接失败，可能双方网络无法直连（例如对称 NAT）。请更换网络后重试，必要时可改用 EasyTier 共享节点方案。', 'Connection failed. The networks may not be able to connect directly (for example, symmetric NAT). Try another network or retry; if needed, use an EasyTier shared-node setup.'));
      } else if (connectionState === 'disconnected') {
        if (!conn.graceTimer) {
          notice = { text: t('连接不稳定，正在等待恢复…', 'Connection is unstable; waiting for it to recover…'), kind: 'info' };
          renderUi();
          conn.graceTimer = win.setTimeout(function () {
            conn.graceTimer = null;
            if (!isCurrent(conn)) return;
            failConnection(conn, t('连接已断开，请重新生成连接码后再试。', 'The connection was lost. Generate new connection codes and try again.'));
          }, DISCONNECT_GRACE_MS);
        }
      } else if (connectionState === 'closed' && !conn.destroyed) {
        failConnection(conn, t('连接已关闭，请重新生成连接码后再试。', 'The connection was closed. Generate new connection codes and try again.'));
      }
    }

    function enqueueIncoming(conn, data) {
      conn.receiveChain = conn.receiveChain.then(function () {
        if (!isCurrent(conn)) return undefined;
        return handleIncoming(conn, data);
      }).catch(function (error) {
        if (isCurrent(conn)) failConnection(conn, error);
      });
    }

    async function handleIncoming(conn, data) {
      if (typeof data !== 'string') throw collabError('badMessage', 'Collaboration messages must be text');
      if (data.length > MAX_MESSAGE_CHARS) throw collabError('badMessage', 'Collaboration message is too large');
      var message;
      try {
        message = JSON.parse(data);
      } catch (error) {
        throw collabError('badMessage', 'Collaboration message is not JSON');
      }
      if (!message || typeof message !== 'object' || Array.isArray(message) || message.v !== VERSION) {
        throw collabError('badMessage', 'Invalid collaboration message');
      }
      if (message.t === 'hello' || message.t === 'presence') {
        var presence = sanitizePresence(message);
        conn.peerName = presence.nick;
        conn.peerSelection = presence.selection;
        renderUi();
        return;
      }
      if (message.t === 'ready') {
        if (conn.role !== 'host') throw collabError('badMessage', 'Unexpected ready message');
        conn.peerReady = true;
        if (notice && notice.kind === 'info') notice = null;
        renderUi();
        return;
      }
      if (message.t === 'bye') {
        var info = message.reason === 'project-changed'
          ? t('对方切换了项目，协作已断开。', 'Your peer changed projects, so collaboration was disconnected.')
          : t('对方已断开连接。', 'Your peer disconnected.');
        resetToIdle(info, 'info', null);
        return;
      }
      if (message.t === 'frag') {
        var complete = collectFragment(conn.fragments, message, MAX_BUFFERED_BLOBS);
        if (complete) await applyBlob(conn, complete.kind, complete.bytes);
        return;
      }
      throw collabError('badMessage', 'Unknown collaboration message');
    }

    async function applyBlob(conn, kind, bytes) {
      if (!isCurrent(conn) || !conn.session) throw collabError('badMessage', 'No collaboration session');
      if (kind === 'state') {
        if (conn.role !== 'guest') throw collabError('badMessage', 'Unexpected project state from peer');
        if (conn.guestReady || conn.importingState) throw collabError('badMessage', 'Duplicate project state');
        conn.importingState = true;
        try {
          await conn.session.importState(bytes);
        } finally {
          conn.importingState = false;
        }
        if (!isCurrent(conn)) return;
        conn.guestReady = true;
        clearConnectTimeout(conn);
        notice = null;
        sendSimple(conn, { v: VERSION, t: 'ready' });
        startPresencePolling(conn);
        setState('CONNECTED');
        return;
      }
      if (kind === 'update') {
        if (conn.role === 'guest' && !conn.guestReady) throw collabError('badMessage', 'Received an update before the project state');
        conn.session.importUpdate(bytes);
        return;
      }
      throw collabError('badMessage', 'Unknown collaboration payload');
    }

    function attachSession(conn, session) {
      conn.session = session;
      conn.unsubUpdate = session.onUpdate(function (bytes) {
        if (!isCurrent(conn) || !conn.channelOpen || !conn.channel) return;
        if (conn.role === 'host' && !conn.snapshotEnqueued) return;
        if (conn.role === 'guest' && !conn.guestReady) return;
        try {
          sendBlob(conn, 'update', bytes);
        } catch (error) {
          failConnection(conn, error);
        }
      });
      conn.unsubClose = session.onClose(function (reason, error) {
        if (!isCurrent(conn)) return;
        if (reason === 'project-changed') {
          resetToIdle(t('当前项目已切换，协作已断开。', 'The project changed, so collaboration was disconnected.'), 'info', 'project-changed');
        } else if (reason === 'replaced') {
          resetToIdle(t('协作会话已被新的会话替换。', 'The collaboration session was replaced by a new session.'), 'info', 'replaced');
        } else if (reason === 'error') {
          resetToIdle(prefixedError('协作同步失败：', 'Collaboration sync failed:', error), 'error', null);
        } else {
          resetToIdle(t('协作会话已结束。', 'The collaboration session ended.'), 'info', null);
        }
      });
    }

    function handleChannelOpen(conn) {
      if (!isCurrent(conn) || conn.channelOpen || !conn.channel || conn.channel.readyState !== 'open') return;
      conn.channelOpen = true;
      if (conn.role === 'host') {
        if (state !== 'WAITING_ANSWER' || !conn.session) {
          failConnection(conn, t('协作状态异常。', 'Unexpected collaboration state.'));
          return;
        }
        try {
          var snapshot = conn.session.exportState();
          sendBlob(conn, 'state', snapshot);
          conn.snapshotEnqueued = true;
          sendSimple(conn, { v: VERSION, t: 'hello', nick: displayNickname(conn), selection: currentSelection() });
          clearConnectTimeout(conn);
          notice = null;
          setState('CONNECTED');
          startPresencePolling(conn);
        } catch (error) {
          failConnection(conn, error);
        }
      } else {
        sendSimple(conn, { v: VERSION, t: 'hello', nick: displayNickname(conn), selection: currentSelection() });
        renderUi();
      }
    }

    function attachChannel(conn, channel) {
      conn.channel = channel;
      try { channel.binaryType = 'arraybuffer'; } catch (error) {}
      channel.onopen = function () { handleChannelOpen(conn); };
      channel.onmessage = function (event) { if (!isCurrent(conn)) return; enqueueIncoming(conn, event.data); };
      channel.onclose = function () {
        if (!isCurrent(conn)) return;
        failConnection(conn, t('连接已断开。', 'The connection was closed.'));
      };
      channel.onerror = function () {
        if (!isCurrent(conn)) return;
        failConnection(conn, t('数据通道发生错误，连接已断开。', 'The data channel failed and the connection was closed.'));
      };
      if (channel.readyState === 'open') {
        win.setTimeout(function () { handleChannelOpen(conn); }, 0);
      }
    }

    async function beginHost() {
      if (disposed || state !== 'IDLE') return;
      persistSettings();
      notice = null;
      confirmPending = false;
      parsing = false;
      flowSeq += 1;
      setState('GENERATING_OFFER');
      var conn = newConnection('host');
      try {
        var session = ofmp.collab.createSession({ role: 'host' });
        if (!isCurrent(conn)) {
          try { session.close('closed'); } catch (error) {}
          return;
        }
        attachSession(conn, session);
        var pc = createPeerConnection(conn);
        var channel = pc.createDataChannel(SYNC_CHANNEL_LABEL, { ordered: true });
        attachChannel(conn, channel);
        var offer = await pc.createOffer();
        if (!isCurrent(conn)) return;
        await pc.setLocalDescription(offer);
        if (!isCurrent(conn)) return;
        await waitForIceGathering(conn, pc);
        if (!isCurrent(conn)) return;
        if (!pc.localDescription || typeof pc.localDescription.sdp !== 'string') throw new Error('The offer SDP is unavailable.');
        var code = await encodeSignal('offer', pc.localDescription.sdp, conn.candidates);
        if (!isCurrent(conn)) return;
        conn.offerCode = code;
        els.inviteOutput.value = code;
        setState('WAITING_ANSWER');
      } catch (error) {
        if (isCurrent(conn)) failConnection(conn, prefixedError('生成邀请码失败：', 'Could not generate the invitation code:', error));
      }
    }

    function enterJoinWait() {
      if (disposed || state !== 'IDLE') return;
      persistSettings();
      flowSeq += 1;
      notice = null;
      confirmPending = false;
      parsing = false;
      if (els.offerInput) els.offerInput.value = '';
      setState('WAITING_OFFER');
    }

    function showJoinConfirm() {
      if (disposed || state !== 'WAITING_OFFER' || parsing) return;
      if (!els.offerInput.value || !els.offerInput.value.trim()) {
        notice = { text: t('请粘贴房主发来的邀请码。', 'Paste the invitation code from the host.'), kind: 'error' };
        renderUi();
        return;
      }
      confirmPending = true;
      notice = null;
      renderUi();
    }

    function cancelJoinConfirm() {
      if (disposed || state !== 'WAITING_OFFER') return;
      confirmPending = false;
      renderUi();
    }

    async function confirmJoinAndGenerate() {
      if (disposed || state !== 'WAITING_OFFER' || parsing) return;
      var attempt = flowSeq;
      var input = els.offerInput.value;
      parsing = true;
      confirmPending = false;
      notice = null;
      renderUi();
      var offer;
      try {
        offer = await decodeSignal(input, 'offer');
      } catch (error) {
        if (!disposed && state === 'WAITING_OFFER' && attempt === flowSeq) {
          parsing = false;
          notice = { text: describeError(error), kind: 'error' };
          renderUi();
        }
        return;
      }
      if (disposed || state !== 'WAITING_OFFER' || attempt !== flowSeq) return;
      parsing = false;
      setState('GENERATING_ANSWER');
      var conn = newConnection('guest');
      try {
        var session = ofmp.collab.createSession({ role: 'guest' });
        if (!isCurrent(conn)) {
          try { session.close('closed'); } catch (error) {}
          return;
        }
        attachSession(conn, session);
        var pc = createPeerConnection(conn);
        pc.ondatachannel = function (event) {
          if (!isCurrent(conn)) return;
          var channel = event && event.channel;
          if (!channel) return;
          if (channel.label !== SYNC_CHANNEL_LABEL || conn.channel) {
            try { channel.close(); } catch (error) {}
            return;
          }
          attachChannel(conn, channel);
        };
        await applyRemoteDescription(conn, offer);
        if (!isCurrent(conn)) return;
        var answer = await pc.createAnswer();
        if (!isCurrent(conn)) return;
        await pc.setLocalDescription(answer);
        if (!isCurrent(conn)) return;
        await waitForIceGathering(conn, pc);
        if (!isCurrent(conn)) return;
        if (!pc.localDescription || typeof pc.localDescription.sdp !== 'string') throw new Error('The answer SDP is unavailable.');
        var answerCode = await encodeSignal('answer', pc.localDescription.sdp, conn.candidates);
        if (!isCurrent(conn)) return;
        conn.answerCode = answerCode;
        els.answerOutput.value = answerCode;
        setState('WAITING_CONNECT');
        startConnectTimeout(conn);
      } catch (error) {
        if (isCurrent(conn)) failConnection(conn, prefixedError('生成应答码失败：', 'Could not generate the answer code:', error));
      }
    }

    async function acceptAnswer() {
      if (disposed || state !== 'WAITING_ANSWER' || !currentConn || currentConn.role !== 'host' || currentConn.applyingAnswer) return;
      var conn = currentConn;
      var input = els.answerInput.value;
      if (!input || !input.trim()) {
        notice = { text: t('请粘贴加入者发回的应答码。', 'Paste the answer code from the guest.'), kind: 'error' };
        renderUi();
        return;
      }
      conn.applyingAnswer = true;
      notice = null;
      renderUi();
      try {
        var answer = await decodeSignal(input, 'answer');
        if (!isCurrent(conn)) return;
        await applyRemoteDescription(conn, answer);
        if (!isCurrent(conn)) return;
        conn.applyingAnswer = false;
        if (conn.channelOpen || state === 'CONNECTED') {
          renderUi();
          return;
        }
        conn.connecting = true;
        if (conn.pc.connectionState === 'failed') throw new Error('The connection failed.');
        startConnectTimeout(conn);
        renderUi();
      } catch (error) {
        if (!isCurrent(conn)) return;
        conn.applyingAnswer = false;
        notice = { text: prefixedError('无法接受应答码：', 'Could not accept the answer code:', error), kind: 'error' };
        renderUi();
      }
    }

    async function copyText(text) {
      if (!text) return;
      try {
        await ofmp.clipboard.writeText(text);
        notice = { text: t('已复制到剪贴板。', 'Copied to clipboard.'), kind: 'success' };
      } catch (error) {
        notice = { text: prefixedError('复制失败：', 'Copy failed:', error), kind: 'error' };
      }
      if (ui && !disposed) renderUi();
    }

    function buildUi() {
      if (ui) return;
      var prefix = 'ofmp-collab-' + Math.random().toString(36).slice(2, 8);
      var layer = makeEl('div', 'ofmp-collab-layer');
      var scrim = makeEl('div', 'ofmp-collab-scrim');
      var panel = makeEl('aside', 'ofmp-collab-panel');
      panel.setAttribute('role', 'dialog');
      var head = makeEl('header', 'ofmp-collab-head');
      var heading = makeEl('div', 'ofmp-collab-heading');
      var title = makeEl('h2', 'ofmp-collab-title', '');
      var subtitle = makeEl('p', 'ofmp-collab-subtitle', '');
      appendAll(heading, title, subtitle);
      var closeButton = makeButton('ofmp-collab-icon-button', '×', closeDrawer);
      appendAll(head, heading, closeButton);
      var body = makeEl('div', 'ofmp-collab-body');

      var statusCard = makeEl('div', 'ofmp-collab-status-card');
      var statusRow = makeEl('div', 'ofmp-collab-status-row');
      var statusDot = makeEl('span', 'ofmp-collab-status-dot');
      var statusText = makeEl('span', 'ofmp-collab-status-text');
      statusText.setAttribute('aria-live', 'polite');
      var cancelButton = makeButton('ofmp-collab-link-button', '', cancelFlow);
      appendAll(statusRow, statusDot, statusText, cancelButton);
      var statusDetail = makeEl('p', 'ofmp-collab-status-detail');
      appendAll(statusCard, statusRow, statusDetail);

      var noticeEl = makeEl('div', 'ofmp-collab-notice');
      noticeEl.hidden = true;
      noticeEl.setAttribute('role', 'status');

      var settingsSection = makeEl('section', 'ofmp-collab-section');
      var settingsTitle = makeEl('h3', 'ofmp-collab-section-title', '');
      var nicknameInput = makeInput('input', 'ofmp-collab-input');
      nicknameInput.type = 'text';
      nicknameInput.id = prefix + '-nickname';
      nicknameInput.setAttribute('maxlength', String(MAX_SETTINGS_NICK_CHARS));
      nicknameInput.value = settingsState.nickname;
      var nicknameLabel = makeEl('label', 'ofmp-collab-field-label', '');
      nicknameLabel.setAttribute('for', nicknameInput.id);
      var stunInput = makeInput('input', 'ofmp-collab-input');
      stunInput.type = 'text';
      stunInput.id = prefix + '-stun';
      stunInput.setAttribute('maxlength', String(MAX_STUN_CHARS));
      stunInput.value = settingsState.stun;
      var stunLabel = makeEl('label', 'ofmp-collab-field-label', '');
      stunLabel.setAttribute('for', stunInput.id);
      nicknameInput.addEventListener('input', onSettingsInput);
      nicknameInput.addEventListener('change', onSettingsChange);
      stunInput.addEventListener('input', onSettingsInput);
      stunInput.addEventListener('change', onSettingsChange);
      var settingsHint = makeEl('p', 'ofmp-collab-hint', '');
      var nicknameField = makeEl('div', 'ofmp-collab-field');
      appendAll(nicknameField, nicknameLabel, nicknameInput);
      var stunField = makeEl('div', 'ofmp-collab-field');
      appendAll(stunField, stunLabel, stunInput);
      appendAll(settingsSection, settingsTitle, nicknameField, stunField, settingsHint);

      var idleActions = makeEl('div', 'ofmp-collab-actions-row');
      var createButton = makeButton('ofmp-collab-button is-primary', '', beginHost);
      var joinButton = makeButton('ofmp-collab-button', '', enterJoinWait);
      appendAll(idleActions, createButton, joinButton);

      var hostInviteSection = makeEl('section', 'ofmp-collab-section');
      var hostInviteTitle = makeEl('h3', 'ofmp-collab-section-title', '');
      var inviteLabel = makeEl('label', 'ofmp-collab-field-label', '');
      var inviteOutput = makeTextArea('ofmp-collab-code', 4, true);
      inviteOutput.id = prefix + '-invite';
      inviteLabel.setAttribute('for', inviteOutput.id);
      inviteOutput.addEventListener('focus', function () { try { inviteOutput.select(); } catch (error) {} });
      var copyInviteButton = makeButton('ofmp-collab-button', '', function () { return copyText(inviteOutput.value); });
      var hostInviteRow = makeEl('div', 'ofmp-collab-actions-row');
      hostInviteRow.appendChild(copyInviteButton);
      var hostInviteHint = makeEl('p', 'ofmp-collab-hint', '');
      appendAll(hostInviteSection, hostInviteTitle, inviteLabel, inviteOutput, hostInviteRow, hostInviteHint);

      var hostAnswerSection = makeEl('section', 'ofmp-collab-section');
      var hostAnswerTitle = makeEl('h3', 'ofmp-collab-section-title', '');
      var answerLabel = makeEl('label', 'ofmp-collab-field-label', '');
      var answerInput = makeTextArea('ofmp-collab-code', 4, false);
      answerInput.id = prefix + '-answer-input';
      answerLabel.setAttribute('for', answerInput.id);
      var confirmAnswerButton = makeButton('ofmp-collab-button is-primary', '', acceptAnswer);
      var hostAnswerRow = makeEl('div', 'ofmp-collab-actions-row');
      hostAnswerRow.appendChild(confirmAnswerButton);
      var hostAnswerHint = makeEl('p', 'ofmp-collab-hint', '');
      appendAll(hostAnswerSection, hostAnswerTitle, answerLabel, answerInput, hostAnswerRow, hostAnswerHint);

      var guestOfferSection = makeEl('section', 'ofmp-collab-section');
      var guestOfferTitle = makeEl('h3', 'ofmp-collab-section-title', '');
      var offerLabel = makeEl('label', 'ofmp-collab-field-label', '');
      var offerInput = makeTextArea('ofmp-collab-code', 4, false);
      offerInput.id = prefix + '-offer-input';
      offerLabel.setAttribute('for', offerInput.id);
      var parseButton = makeButton('ofmp-collab-button is-primary', '', showJoinConfirm);
      var parseRow = makeEl('div', 'ofmp-collab-actions-row');
      parseRow.appendChild(parseButton);
      var confirmBox = makeEl('div', 'ofmp-collab-confirm');
      confirmBox.hidden = true;
      var confirmText = makeEl('p', 'ofmp-collab-confirm-text', '');
      var confirmJoinButton = makeButton('ofmp-collab-button is-primary', '', confirmJoinAndGenerate);
      var cancelJoinButton = makeButton('ofmp-collab-button', '', cancelJoinConfirm);
      var confirmRow = makeEl('div', 'ofmp-collab-actions-row');
      appendAll(confirmRow, confirmJoinButton, cancelJoinButton);
      appendAll(confirmBox, confirmText, confirmRow);
      var guestOfferHint = makeEl('p', 'ofmp-collab-hint', '');
      appendAll(guestOfferSection, guestOfferTitle, offerLabel, offerInput, parseRow, confirmBox, guestOfferHint);

      var guestAnswerSection = makeEl('section', 'ofmp-collab-section');
      var guestAnswerTitle = makeEl('h3', 'ofmp-collab-section-title', '');
      var guestAnswerLabel = makeEl('label', 'ofmp-collab-field-label', '');
      var answerBusy = makeEl('p', 'ofmp-collab-hint', '');
      var answerOutput = makeTextArea('ofmp-collab-code', 4, true);
      answerOutput.id = prefix + '-answer-output';
      guestAnswerLabel.setAttribute('for', answerOutput.id);
      answerOutput.addEventListener('focus', function () { try { answerOutput.select(); } catch (error) {} });
      var copyAnswerButton = makeButton('ofmp-collab-button', '', function () { return copyText(answerOutput.value); });
      var guestAnswerRow = makeEl('div', 'ofmp-collab-actions-row');
      guestAnswerRow.appendChild(copyAnswerButton);
      var guestAnswerHint = makeEl('p', 'ofmp-collab-hint', '');
      appendAll(guestAnswerSection, guestAnswerTitle, guestAnswerLabel, answerBusy, answerOutput, guestAnswerRow, guestAnswerHint);

      var connectedSection = makeEl('section', 'ofmp-collab-section');
      var connectedTitle = makeEl('h3', 'ofmp-collab-section-title', '');
      var connectedLine = makeEl('p', 'ofmp-collab-connected-line', '');
      var connectedInfo = makeEl('p', 'ofmp-collab-connected-info', '');
      var disconnectButton = makeButton('ofmp-collab-button is-danger', '', disconnectByUser);
      appendAll(connectedSection, connectedTitle, connectedLine, connectedInfo, disconnectButton);

      var footer = makeEl('p', 'ofmp-collab-footer', '');

      appendAll(body, statusCard, noticeEl, settingsSection, idleActions, hostInviteSection, hostAnswerSection, guestOfferSection, guestAnswerSection, connectedSection, footer);
      appendAll(panel, head, body);
      appendAll(layer, scrim, panel);
      document.body.appendChild(layer);

      scrim.addEventListener('click', closeDrawer);
      if (!listenersAdded) {
        win.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('ofmp:localechange', onLocaleChange);
        listenersAdded = true;
      }

      ui = { layer: layer, panel: panel, scrim: scrim };
      els = {
        title: title, subtitle: subtitle, closeButton: closeButton,
        statusDot: statusDot, statusText: statusText, statusDetail: statusDetail, cancelButton: cancelButton,
        notice: noticeEl,
        settingsSection: settingsSection, settingsTitle: settingsTitle, nicknameLabel: nicknameLabel, nicknameInput: nicknameInput,
        stunLabel: stunLabel, stunInput: stunInput, settingsHint: settingsHint,
        idleActions: idleActions, createButton: createButton, joinButton: joinButton,
        hostInviteSection: hostInviteSection, hostInviteTitle: hostInviteTitle, inviteLabel: inviteLabel, inviteOutput: inviteOutput,
        copyInviteButton: copyInviteButton, hostInviteHint: hostInviteHint,
        hostAnswerSection: hostAnswerSection, hostAnswerTitle: hostAnswerTitle, answerLabel: answerLabel, answerInput: answerInput,
        confirmAnswerButton: confirmAnswerButton, hostAnswerHint: hostAnswerHint,
        guestOfferSection: guestOfferSection, guestOfferTitle: guestOfferTitle, offerLabel: offerLabel, offerInput: offerInput,
        parseButton: parseButton, confirmBox: confirmBox, confirmText: confirmText, confirmJoinButton: confirmJoinButton,
        cancelJoinButton: cancelJoinButton, guestOfferHint: guestOfferHint,
        guestAnswerSection: guestAnswerSection, guestAnswerTitle: guestAnswerTitle, guestAnswerLabel: guestAnswerLabel,
        answerBusy: answerBusy, answerOutput: answerOutput, copyAnswerButton: copyAnswerButton, guestAnswerHint: guestAnswerHint,
        connectedSection: connectedSection, connectedTitle: connectedTitle, connectedLine: connectedLine,
        connectedInfo: connectedInfo, disconnectButton: disconnectButton, footer: footer,
      };
      renderUi();
    }

    function isElementVisible(node) {
      var current = node;
      while (current && current !== els.panel) {
        if (current.hidden) return false;
        current = current.parentNode;
      }
      return !!current;
    }

    function focusableElements() {
      var list = [
        els.closeButton, els.cancelButton, els.nicknameInput, els.stunInput, els.createButton, els.joinButton,
        els.copyInviteButton, els.answerInput, els.confirmAnswerButton, els.offerInput, els.parseButton,
        els.confirmJoinButton, els.cancelJoinButton, els.copyAnswerButton, els.disconnectButton,
      ];
      var out = [];
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && !list[i].disabled && isElementVisible(list[i])) out.push(list[i]);
      }
      return out;
    }

    function trapFocus(event) {
      var list = focusableElements();
      if (!list.length) {
        if (event.preventDefault) event.preventDefault();
        return;
      }
      var index = list.indexOf(document.activeElement);
      var next;
      if (event.shiftKey) next = index <= 0 ? list[list.length - 1] : list[index - 1];
      else next = index < 0 || index >= list.length - 1 ? list[0] : list[index + 1];
      if (event.preventDefault) event.preventDefault();
      try { next.focus(); } catch (error) {}
    }

    function onKeyDown(event) {
      if (!isOpen || !ui || !event) return;
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        if (typeof document.querySelector === 'function') {
          try {
            if (document.querySelector('dialog[open]') || document.querySelector('.plugin-market-layer.open') || document.querySelector('.popup-menu')) return;
          } catch (error) {}
        }
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        closeDrawer();
        return;
      }
      if (event.key === 'Tab') trapFocus(event);
    }

    function onLocaleChange() {
      if (!disposed) renderUi();
    }

    function openDrawer() {
      if (disposed) return;
      buildUi();
      if (isOpen) {
        try { els.closeButton.focus(); } catch (error) {}
        return;
      }
      isOpen = true;
      previouslyFocused = document.activeElement || null;
      ui.layer.classList.add('open');
      renderUi();
      try { els.closeButton.focus(); } catch (error) {}
    }

    function closeDrawer() {
      if (disposed || !ui || !isOpen) return;
      isOpen = false;
      ui.layer.classList.remove('open');
      var target = previouslyFocused;
      previouslyFocused = null;
      if (target && typeof target.focus === 'function') {
        try { target.focus(); } catch (error) {}
      }
    }

    function renderUi() {
      if (!els || !els.title) return;
      var conn = currentConn;
      var role = conn ? conn.role : null;
      var s = state;

      els.title.textContent = t('协作联机', 'Collaboration');
      els.subtitle.textContent = t('手动信令 · 点对点同步 · 无需服务器', 'Manual signaling · Peer-to-peer sync · No server');
      els.closeButton.textContent = '×';
      els.closeButton.setAttribute('aria-label', t('关闭协作联机面板', 'Close collaboration panel'));
      els.closeButton.title = t('关闭', 'Close');

      els.settingsTitle.textContent = t('连接设置', 'Connection settings');
      els.nicknameLabel.textContent = t('昵称', 'Nickname');
      els.nicknameInput.placeholder = t('可选，显示给对方', 'Optional, shown to your peer');
      els.stunLabel.textContent = t('STUN 服务器', 'STUN server');
      els.stunInput.placeholder = DEFAULT_STUN;
      els.settingsHint.textContent = t('默认使用公共 STUN；留空表示只在局域网内尝试。双方最好使用相同的 STUN。仅支持本地坐标项目。', 'Uses a public STUN server by default; leave empty for LAN-only attempts. Both peers should preferably use the same STUN. Local-coordinate projects only.');
      els.createButton.textContent = t('创建房间', 'Create room');
      els.joinButton.textContent = t('加入房间', 'Join room');
      els.cancelButton.textContent = t('取消', 'Cancel');

      els.hostInviteTitle.textContent = t('邀请码', 'Invitation code');
      els.inviteLabel.textContent = t('把下面的邀请码发给加入者', 'Send this invitation code to the guest');
      els.copyInviteButton.textContent = t('复制邀请码', 'Copy invitation code');
      els.hostInviteHint.textContent = t('通过微信、QQ 等任意方式发送；对方生成应答码后，请尽快发回。', 'Send it with any chat app; after your peer generates an answer code, get it back quickly.');

      els.hostAnswerTitle.textContent = t('完成连接', 'Complete the connection');
      els.answerLabel.textContent = t('粘贴加入者发回的应答码', 'Paste the answer code from the guest');
      els.answerInput.placeholder = t('在此粘贴应答码', 'Paste the answer code here');
      els.confirmAnswerButton.textContent = conn && conn.applyingAnswer ? t('正在确认…', 'Confirming…') : t('确认', 'Confirm');
      els.hostAnswerHint.textContent = t('请在几十秒内完成交换，否则连接可能超时。', 'Finish the exchange within a few tens of seconds, or the connection may time out.');

      els.guestOfferTitle.textContent = t('加入房间', 'Join a room');
      els.offerLabel.textContent = t('粘贴房主发来的邀请码', 'Paste the invitation code from the host');
      els.offerInput.placeholder = t('在此粘贴邀请码', 'Paste the invitation code here');
      els.parseButton.textContent = t('解析', 'Parse');
      els.guestOfferHint.textContent = t('解析只能识别连接码，不会修改地图。', 'Parsing only reads the code; it does not change the map.');
      els.confirmText.textContent = t('加入后将用对方的项目替换当前项目，未保存的修改会丢失。确认继续吗？', "Joining replaces your current project with your peer's project. Unsaved changes will be lost. Continue?");
      els.confirmJoinButton.textContent = t('确认替换', 'Replace and continue');
      els.cancelJoinButton.textContent = t('取消', 'Cancel');

      els.guestAnswerTitle.textContent = t('应答码', 'Answer code');
      els.guestAnswerLabel.textContent = t('把下面的应答码发回房主', 'Send this answer code back to the host');
      els.answerBusy.textContent = t('正在生成应答码，请稍候…', 'Generating the answer code…');
      els.copyAnswerButton.textContent = t('复制应答码', 'Copy answer code');
      els.guestAnswerHint.textContent = t('房主需要尽快粘贴应答码并确认；超时后请重新创建房间。', 'The host must paste and confirm the answer code quickly; if it times out, create a new room.');

      els.connectedTitle.textContent = t('已连接', 'Connected');
      els.connectedLine.textContent = t('地图修改会自动同步；可以关闭此面板继续编辑。', 'Map edits sync automatically. You can close this panel and keep editing.');
      els.disconnectButton.textContent = t('断开连接', 'Disconnect');
      els.footer.textContent = t('仅同步地图核心数据（对象、节点、图层、样式等）；参考图片、底图、隐藏/锁定和视图设置不同步。手动信令不经过服务器；对称 NAT 下可能无法直连。', 'Only core map data syncs (objects, nodes, layers, styles). Reference images, basemaps, hidden/locked state and view settings are not synced. Manual signaling uses no server; symmetric NAT may prevent a direct connection.');

      var statusText = '';
      var statusDetail = '';
      var statusKind = 'idle';
      if (s === 'IDLE') {
        statusText = t('未连接', 'Not connected');
        statusDetail = t('创建房间生成邀请码，或加入房间后粘贴对方的邀请码。', 'Create a room to generate an invitation code, or join a room by pasting one.');
      } else if (s === 'GENERATING_OFFER') {
        statusKind = 'generating';
        statusText = t('正在生成邀请码…', 'Generating invitation code…');
        statusDetail = t('正在收集网络候选，请稍候。', 'Collecting network candidates…');
      } else if (s === 'WAITING_ANSWER') {
        statusKind = 'waiting';
        if (conn && conn.connecting) {
          statusText = t('正在建立连接…', 'Connecting…');
          statusDetail = t('已接受应答码，等待数据通道打开。', 'Answer accepted. Waiting for the data channel to open.');
        } else {
          statusText = t('等待应答码', 'Waiting for the answer code');
          statusDetail = t('把邀请码发给加入者，并尽快粘贴对方生成的应答码。', 'Send the invitation code to the guest and paste their answer code as soon as possible.');
        }
      } else if (s === 'WAITING_OFFER') {
        statusKind = 'waiting';
        statusText = t('等待邀请码', 'Waiting for the invitation code');
        statusDetail = t('粘贴房主发来的邀请码并点击解析。', 'Paste the invitation code from the host and choose Parse.');
      } else if (s === 'GENERATING_ANSWER') {
        statusKind = 'generating';
        statusText = t('正在生成应答码…', 'Generating the answer code…');
        statusDetail = t('正在收集网络候选，请稍候。', 'Collecting network candidates…');
      } else if (s === 'WAITING_CONNECT') {
        statusKind = 'waiting';
        statusText = t('等待房主完成连接', 'Waiting for the host to connect');
        statusDetail = t('把应答码发回房主并等待数据通道打开。', 'Send the answer code back to the host and wait for the data channel.');
      } else if (s === 'CONNECTED') {
        statusKind = 'connected';
        if (role === 'host' && conn && !conn.peerReady) {
          statusText = t('已连接，正在发送项目…', 'Connected, sending project…');
          statusDetail = t('等待加入者接收房主项目。', 'Waiting for the guest to receive the host project.');
        } else {
          statusText = t('已连接', 'Connected');
          statusDetail = t('地图修改会自动同步。', 'Map edits sync automatically.');
        }
      }
      if (conn && conn.deadlineAt && s !== 'IDLE' && s !== 'CONNECTED') {
        var seconds = Math.max(0, Math.ceil((conn.deadlineAt - Date.now()) / 1000));
        statusDetail += t(' 连接超时倒计时：' + seconds + ' 秒。', ' Connection timeout: ' + seconds + ' s.');
      }
      els.statusText.textContent = statusText;
      els.statusDetail.textContent = statusDetail;
      els.statusDot.className = 'ofmp-collab-status-dot is-' + statusKind;

      if (notice && notice.text) {
        els.notice.hidden = false;
        els.notice.textContent = notice.text;
        els.notice.className = 'ofmp-collab-notice is-' + (notice.kind || 'info');
        els.notice.setAttribute('role', notice.kind === 'error' ? 'alert' : 'status');
      } else {
        els.notice.hidden = true;
        els.notice.textContent = '';
        els.notice.className = 'ofmp-collab-notice';
        els.notice.setAttribute('role', 'status');
      }

      els.settingsSection.hidden = s !== 'IDLE';
      els.idleActions.hidden = s !== 'IDLE';
      els.cancelButton.hidden = s === 'IDLE' || s === 'CONNECTED';
      els.hostInviteSection.hidden = !(role === 'host' && s === 'WAITING_ANSWER');
      els.hostAnswerSection.hidden = !(role === 'host' && s === 'WAITING_ANSWER');
      els.guestOfferSection.hidden = s !== 'WAITING_OFFER';
      els.guestAnswerSection.hidden = !(role === 'guest' && (s === 'GENERATING_ANSWER' || s === 'WAITING_CONNECT'));
      els.connectedSection.hidden = s !== 'CONNECTED';

      els.confirmBox.hidden = !(s === 'WAITING_OFFER' && confirmPending);
      els.parseButton.disabled = parsing || confirmPending;
      els.offerInput.disabled = parsing || confirmPending;
      els.confirmJoinButton.disabled = parsing;
      els.confirmAnswerButton.disabled = !(conn && role === 'host' && s === 'WAITING_ANSWER' && !conn.applyingAnswer);
      els.copyInviteButton.disabled = !(conn && conn.offerCode);
      els.copyAnswerButton.disabled = !(conn && conn.answerCode);
      var showAnswerCode = !!(conn && role === 'guest' && conn.answerCode);
      els.answerBusy.hidden = !(s === 'GENERATING_ANSWER' && !showAnswerCode);
      els.answerOutput.hidden = !showAnswerCode;
      els.copyAnswerButton.hidden = !showAnswerCode;

      if (role && conn) {
        var peer = conn.peerName ? conn.peerName : t('对方', 'Peer');
        var roleLabel = role === 'host' ? t('房主', 'Host') : t('加入者', 'Guest');
        var selectionCount = conn.peerSelection ? conn.peerSelection.length : 0;
        els.connectedInfo.textContent = t('我的角色：', 'My role: ') + roleLabel + t(' · 对方：', ' · Peer: ') + peer +
          (selectionCount ? t(' · 对方已选 ' + selectionCount + ' 个对象', ' · peer selected ' + selectionCount + ' objects') : '');
      } else {
        els.connectedInfo.textContent = '';
      }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      var conn = currentConn;
      currentConn = null;
      connSeq += 1;
      if (conn) destroyConnection(conn);
      if (listenersAdded) {
        try { win.removeEventListener('keydown', onKeyDown, true); } catch (error) {}
        try { document.removeEventListener('ofmp:localechange', onLocaleChange); } catch (error) {}
        listenersAdded = false;
      }
      if (ui) {
        if (ui.layer.parentNode) ui.layer.parentNode.removeChild(ui.layer);
      }
      ui = null;
      els = {};
      state = 'IDLE';
      isOpen = false;
      previouslyFocused = null;
      notice = null;
    }

    var commandTitle = english() ? 'Collaboration…' : '协作联机…';
    var commandDescription = english()
      ? 'Open the manual-signaling peer-to-peer collaboration drawer.'
      : '打开手动信令的点对点协作联机抽屉。';
    ofmp.registerCommand({
      id: 'open',
      title: commandTitle,
      description: commandDescription,
      run: function () { openDrawer(); },
    });
    ofmp.onCleanup(dispose);
    loadSettings();

    return {
      open: openDrawer,
      close: closeDrawer,
      dispose: dispose,
      getState: function () { return state; },
    };
  }

  var api = {
    VERSION: VERSION,
    SETTINGS_KEY: SETTINGS_KEY,
    SYNC_CHANNEL_LABEL: SYNC_CHANNEL_LABEL,
    DEFAULT_STUN: DEFAULT_STUN,
    ICE_GATHER_TIMEOUT_MS: ICE_GATHER_TIMEOUT_MS,
    CONNECT_TIMEOUT_MS: CONNECT_TIMEOUT_MS,
    PRESENCE_THROTTLE_MS: PRESENCE_THROTTLE_MS,
    MAX_CHUNK_CHARS: MAX_CHUNK_CHARS,
    MAX_STATE_BYTES: MAX_STATE_BYTES,
    MAX_UPDATE_BYTES: MAX_UPDATE_BYTES,
    CODE_PREFIX_GZIP: CODE_PREFIX_GZIP,
    CODE_PREFIX_PLAIN: CODE_PREFIX_PLAIN,
    normalizeSettings: normalizeSettings,
    parseStunUrls: parseStunUrls,
    buildIceServers: buildIceServers,
    sanitizeNickname: sanitizeNickname,
    sanitizeSelection: sanitizeSelection,
    sanitizePresence: sanitizePresence,
    normalizeCandidate: normalizeCandidate,
    serializeCandidate: serializeCandidate,
    normalizeSignalPayload: normalizeSignalPayload,
    encodeSignal: encodeSignal,
    decodeSignal: decodeSignal,
    encodeBase64: encodeBase64,
    decodeBase64: decodeBase64,
    splitBlobMessages: splitBlobMessages,
    collectFragment: collectFragment,
    createCollabPlugin: createCollabPlugin,
  };

  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
    return;
  }

  if (typeof ofmp !== 'undefined' && typeof document !== 'undefined' && typeof window !== 'undefined') {
    createCollabPlugin(ofmp, {
      document: document,
      window: window,
      console: typeof console !== 'undefined' ? console : null,
    });
  }
})();
