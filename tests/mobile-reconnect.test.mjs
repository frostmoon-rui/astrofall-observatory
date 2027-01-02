import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function createCoopHarness({ onLine = true, locale = 'en', random = () => 0.5 } = {}) {
  const source = read('co-op/client.mjs')
    .replace(/^import[^\n]+\n/gm, '')
    .replace(/scheduleDraw\(\);\s*$/, '');

  const makeEl = (extra = {}) => {
    const listeners = {};
    return Object.assign(
      {
        value: '',
        textContent: '',
        hidden: false,
        inert: false,
        dataset: {},
        attrs: {},
        options: [{ textContent: '' }, { textContent: '' }],
        classList: {
          toggle() {},
          add() {},
          remove() {},
        },
        style: {},
        children: [],
        addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
        dispatch(type, event = {}) { for (const fn of listeners[type] || []) fn(event); },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k]; },
        querySelector() { return { textContent: '' }; },
        hasPointerCapture() { return false; },
        releasePointerCapture() {},
        setPointerCapture() {},
        closest() { return null; },
        blur() {},
        focus() {},
        getContext() {
          return {
            fillStyle: '', strokeStyle: '', lineWidth: 1, font: '',
            fillRect() {}, strokeRect() {}, drawImage() {}, fillText() {},
            save() {}, restore() {}, translate() {}, beginPath() {}, roundRect() {},
            arc() {}, fill() {}, stroke() {},
            createLinearGradient() { return { addColorStop() {} }; },
          };
        },
      },
      extra
    );
  };

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      const defaults = id === 'room' ? { value: 'starlight' } : id === 'mode' ? { value: 'relay' } : id === 'language' ? { value: locale } : {};
      elements.set(id, makeEl(defaults));
    }
    return elements.get(id);
  };
  const mainEl = makeEl();
  const winListeners = {};
  const docListeners = {};
  const timers = [];
  let nextTimerId = 1;
  const sockets = [];
  let resetCalls = 0;

  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.sent = [];
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(type, ev = {}) {
      if (type === 'open') this.readyState = 1;
      if (type === 'close') this.readyState = 3;
      for (const fn of this.listeners[type] || []) fn(ev);
    }
    send(payload) { this.sent.push(JSON.parse(payload)); }
    close() {
      if (this.readyState !== 3) {
        this.emit('close', { wasClean: true });
      }
    }
  }

  const nav = { onLine };
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    activeElement: null,
    documentElement: { lang: locale, dataset: { locale } },
    getElementById: getEl,
    querySelector(sel) { return sel === 'main' ? mainEl : makeEl(); },
    querySelectorAll() { return []; },
    createElement() { return makeEl(); },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    dispatch(type) { for (const fn of docListeners[type] || []) fn(); },
  };
  const mathProxy = Object.assign(Object.create(Math), { random });
  const context = {
    URL,
    URLSearchParams,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math: mathProxy,
    JSON,
    RegExp,
    Error,
    location: { search: '?lang=' + locale, pathname: '/co-op/', href: 'https://example.org/co-op/?lang=' + locale, origin: 'https://example.org', protocol: 'https:' },
    history: { replaceState() {} },
    navigator: nav,
    performance: { now: () => 1000 },
    WebSocket: FakeWebSocket,
    document: doc,
    window: {
      addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
      dispatch(type) { for (const fn of winListeners[type] || []) fn(); },
      prompt() {},
    },
    setInterval() { return 0; },
    clearInterval() {},
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.push({ id, fn, delay, cancelled: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((item) => item.id === id);
      if (t) t.cancelled = true;
    },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    // Stubbed co-op module imports
    EXPANSION_MODES: ['gravity', 'tanks', 'brawl', 'comets'],
    LEGACY_MODES: ['jump', 'platform'],
    LEGACY_LEVELS: 8,
    SPAN: 960,
    LENGTH: 11,
    GATE_HOLD: 1,
    cacheSegments: () => () => null,
    gatePads: () => [],
    expansionStatus: () => '',
    expansionText: {
      en: { gravity: ['Opposite Orbits', ''], tanks: ['Ricochet Garage', ''], brawl: ['Bell Tower Brawl', ''], comets: ['Comet Circuit', ''], fire: 'Fire', strike: 'Strike', flip: 'Flip', guard: 'Guard' },
      zh: { gravity: ['逆轨', ''], tanks: ['弹射', ''], brawl: ['钟楼', ''], comets: ['彗星', ''], fire: '发射', strike: '挥击', flip: '翻转', guard: '格挡' },
      ru: { gravity: ['Орбиты', ''], tanks: ['Танки', ''], brawl: ['Башня', ''], comets: ['Кометы', ''], fire: 'Огонь', strike: 'Удар', flip: 'Смена', guard: 'Блок' },
      ja: { gravity: ['軌道', ''], tanks: ['戦車', ''], brawl: ['鐘楼', ''], comets: ['彗星', ''], fire: '発射', strike: '打撃', flip: '反転', guard: '防御' },
    },
    drawExpansion() {},
    drawLegacy() {},
    createMotion: () => ({
      track() {},
      control() {},
      push() {},
      sample: () => null,
      reset() { resetCalls += 1; },
      roundTrip: 0,
    }),
  };

  vm.runInNewContext(source, context, { timeout: 1000 });
  return {
    getEl,
    sockets,
    timers,
    nav,
    document: doc,
    window: context.window,
    getResetCalls: () => resetCalls,
    runNextTimer() {
      const next = timers.find((t) => !t.cancelled);
      assert.ok(next, 'expected a pending reconnect timer');
      next.cancelled = true;
      next.fn();
      return next.delay;
    },
    pendingTimers() {
      return timers.filter((t) => !t.cancelled);
    },
  };
}

test('mobile touch, safe-area insets, and zoom guards are present across solo and co-op', () => {
  const soloHtml = read('index.html');
  const soloCss = read('assets/exploration/game.css');
  const coopHtml = read('co-op/index.html');
  const coopCss = read('co-op/style.css');

  assert.match(soloHtml, /viewport-fit=cover/);
  assert.match(coopHtml, /viewport-fit=cover/);
  assert.match(coopHtml, /autocapitalize="none"/);
  assert.match(coopHtml, /autocorrect="off"/);
  assert.match(coopHtml, /spellcheck="false"/);
  assert.match(coopHtml, /id="reconnect"/);

  for (const css of [soloCss, coopCss]) {
    assert.match(css, /touch-action:\s*manipulation/);
    assert.match(css, /overscroll-behavior:\s*none/);
    assert.match(css, /-webkit-touch-callout:\s*none/);
    for (const inset of ['safe-area-inset-top', 'safe-area-inset-right', 'safe-area-inset-bottom', 'safe-area-inset-left']) {
      assert.ok(css.includes(inset), `missing ${inset}`);
    }
  }
});

test('co-op room code normalizes mobile auto-caps and rejects invalid codes', () => {
  const h = createCoopHarness({ locale: 'en' });
  const room = h.getEl('room');
  room.value = 'STAR_Light!!';
  room.dispatch('input');
  assert.equal(room.value, 'starlight');

  room.value = 'ab';
  h.getEl('lobby').dispatch('submit', { preventDefault() {} });
  assert.equal(h.sockets.length, 0);
  assert.match(h.getEl('status').textContent, /3–24/);

  room.value = 'Moon-01';
  h.getEl('lobby').dispatch('submit', { preventDefault() {} });
  assert.equal(room.value, 'moon-01');
  assert.equal(h.sockets.length, 1);
  assert.ok(h.sockets[0].url.endsWith('/socket/relay/moon-01'));
});

test('co-op retries unexpected disconnects with bounded backoff, resets seq, and pauses offline', () => {
  const h = createCoopHarness({ locale: 'zh', onLine: true });
  h.getEl('room').value = 'comet-7';
  h.getEl('lobby').dispatch('submit', { preventDefault() {} });
  const ws0 = h.sockets[0];
  ws0.emit('open');
  assert.equal(ws0.sent.length, 1);
  assert.equal(ws0.sent[0].seq, 1);
  assert.equal(h.getEl('reconnect').hidden, true);

  // Unexpected drop schedules bounded exponential backoff (1s -> 2s -> 4s -> 8s -> stop)
  const expectedDelays = [1000, 2000, 4000, 8000];
  for (let i = 0; i < expectedDelays.length; i++) {
    h.sockets[i].emit('close', { wasClean: false });
    assert.equal(h.getEl('reconnect').hidden, false);
    assert.match(h.getEl('status').textContent, new RegExp(`${i + 1}/4`));
    assert.equal(h.runNextTimer(), expectedDelays[i]);
    assert.equal(h.sockets.length, i + 2);
  }
  // After 4 failed attempts, automatic retry stops while manual Reconnect stays visible
  h.sockets[4].emit('close', { wasClean: false });
  assert.equal(h.pendingTimers().length, 0);
  assert.equal(h.getEl('reconnect').hidden, false);

  // Manual Reconnect resets sequence back to 1 and hides button once open
  h.getEl('reconnect').dispatch('click');
  const wsManual = h.sockets[5];
  wsManual.emit('open');
  assert.equal(wsManual.sent[0].seq, 1);
  assert.equal(h.getEl('reconnect').hidden, true);
  assert.ok(h.getResetCalls() >= 4);

  // Offline drop pauses retries and resumes immediately on online event
  h.nav.onLine = false;
  wsManual.emit('close', { wasClean: false });
  assert.equal(h.pendingTimers().length, 0);
  assert.match(h.getEl('status').textContent, /离线/);
  h.nav.onLine = true;
  h.window.dispatch('online');
  assert.equal(h.sockets.length, 7);
});

test('co-op visibilitychange reconnects when returning to foreground unless manually disconnected', () => {
  const h = createCoopHarness({ locale: 'en', onLine: true });
  h.getEl('room').value = 'aurora-9';
  h.getEl('lobby').dispatch('submit', { preventDefault() {} });
  const ws0 = h.sockets[0];
  ws0.emit('open');

  // Returning to foreground while socket is still open does NOT disrupt the live session
  h.document.hidden = true;
  h.document.visibilityState = 'hidden';
  h.document.dispatch('visibilitychange');
  h.document.hidden = false;
  h.document.visibilityState = 'visible';
  h.document.dispatch('visibilitychange');
  assert.equal(h.sockets.length, 1);

  // Drop while backgrounded -> pending backoff timer -> returning to foreground resets backoff & reconnects immediately
  h.document.hidden = true;
  h.document.visibilityState = 'hidden';
  ws0.emit('close', { wasClean: false });
  assert.equal(h.pendingTimers().length, 1);
  h.document.hidden = false;
  h.document.visibilityState = 'visible';
  h.document.dispatch('visibilitychange');
  assert.equal(h.pendingTimers().length, 0);
  assert.equal(h.sockets.length, 2);

  // After manual pagehide disconnect, returning to foreground must NOT auto-reconnect
  h.window.dispatch('pagehide');
  h.sockets[1].emit('close', { wasClean: true });
  h.document.visibilityState = 'visible';
  h.document.dispatch('visibilitychange');
  assert.equal(h.sockets.length, 2);
});

test('co-op reconnect jitter stays bounded within +/-15% and all 4 locales remain complete without innerHTML', () => {
  const low = createCoopHarness({ locale: 'ja', random: () => 0 });
  low.getEl('room').value = 'star-1';
  low.getEl('lobby').dispatch('submit', { preventDefault() {} });
  low.sockets[0].emit('open');
  const expectedLow = [850, 1700, 3400, 6800];
  for (let i = 0; i < expectedLow.length; i++) {
    low.sockets[i].emit('close', { wasClean: false });
    assert.equal(low.runNextTimer(), expectedLow[i]);
  }

  const high = createCoopHarness({ locale: 'ru', random: () => 1 });
  high.getEl('room').value = 'star-2';
  high.getEl('lobby').dispatch('submit', { preventDefault() {} });
  high.sockets[0].emit('open');
  const expectedHigh = [1150, 2300, 4600, 9200];
  for (let i = 0; i < expectedHigh.length; i++) {
    high.sockets[i].emit('close', { wasClean: false });
    assert.equal(high.runNextTimer(), expectedHigh[i]);
  }

  const clientSrc = read('co-op/client.mjs');
  assert.equal(clientSrc.includes('innerHTML'), false, 'co-op client must not use innerHTML');
  const copyBlock = clientSrc.match(/const reconnectCopy=\{([\s\S]*?)\};/);
  assert.ok(copyBlock, 'missing reconnectCopy table');
  for (const loc of ['en', 'zh', 'ru', 'ja']) {
    const m = copyBlock[1].match(new RegExp(`${loc}:\\[([^\\]]+)\\]`));
    assert.ok(m, `missing reconnectCopy locale ${loc}`);
    assert.equal([...m[1].matchAll(/'([^']+)'/g)].length, 4);
  }
});
