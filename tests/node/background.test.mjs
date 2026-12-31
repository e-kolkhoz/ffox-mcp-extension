import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { el, text, docContext } from './helpers.mjs';

const EXT = 'moz-extension://x/';
const J = (o) => JSON.parse(JSON.stringify(o));
const flush = () => new Promise((r) => setImmediate(r));

/* Fake browser: grants/badge/native port/storage, injected functions
 * run for real inside each tab's own isolated-world vm context. */
function makeHarness() {
  const h = {
    tabs: new Map(),          // id -> { id,url,title,ctx }
    perms: new Set(),         // granted site patterns
    badge: new Map(),         // tabId -> { text, color, title }
    posted: [],
    popup: null,
    nativeMsg: null,
    disconnect: null,
    port: null,
    connectError: null,
    storage: { words: [] },
    storageGetDelay: null,    // when set, get() waits on it
    execCalls: 0,             // non-marker injections (read/actions)
    iconCalls: 0,             // connectTabIcon injections only
    iconPorts: [],            // page-side marker ports made by connects
    listeners: {},
    calls: [],
    now: Date.now(),
    capCalls: [],
    capUrl: 'data:image/jpeg;base64,AAAA',
    capError: null,
    capWait: null,
    imageDims: null,          // url -> {width,height} or null
  };
  class FakeDate extends Date {
    static now() { return h.now; }
  }
  function fakePort() {
    const p = {
      posted: h.posted,
      postMessage(m) { h.posted.push(J(m)); },
      onMessage: { addListener: (f) => { h.nativeMsg = f; } },
      onDisconnect: { addListener: (f) => { h.disconnect = f; } },
      error: null,
    };
    return p;
  }
  const browser = {
    browserAction: {
      setBadgeText: async (o) => {
        const b = h.badge.get(o.tabId) || {};
        b.text = o.text;
        h.badge.set(o.tabId, b);
      },
      setBadgeBackgroundColor: async (o) => {
        const b = h.badge.get(o.tabId) || {};
        b.color = o.color;
        h.badge.set(o.tabId, b);
      },
      setTitle: async (o) => {
        const b = h.badge.get(o.tabId) || {};
        b.title = o.title;
        h.badge.set(o.tabId, b);
      },
    },
    permissions: {
      contains: async (p) => h.perms.has(p.origins[0]),
      request: async () => true,
      onAdded: { addListener: (f) => { h.listeners.permAdded = f; } },
      onRemoved: { addListener: (f) => { h.listeners.permRemoved = f; } },
    },
    tabs: {
      get: async (id) => {
        const t = h.tabs.get(id);
        if (!t) throw new Error('no tab');
        if (h.statusQueue && h.statusQueue.length) {
          return Object.assign({}, t,
                               { status: h.statusQueue.shift() });
        }
        return t;
      },
      captureVisibleTab: async (windowId, opts) => {
        h.capCalls.push({ windowId, opts });
        if (h.capWait) await h.capWait;
        if (h.capError) throw h.capError;
        return h.capUrl;
      },
      onRemoved: { addListener: (f) => { h.listeners.tabRemoved = f; } },
    },
    webNavigation: {
      onCommitted: { addListener: (f) => { h.listeners.committed = f; } },
      onCompleted: { addListener: (f) => { h.listeners.completed = f; } },
    },
    runtime: {
      getURL: (p) => EXT + p,
      onMessage: { addListener: (f) => { h.popup = f; } },
      onConnect: { addListener: (f) => { h.listeners.connect = f; } },
      connectNative: () => {
        if (h.connectError) throw h.connectError;
        h.port = fakePort();
        return h.port;
      },
      lastError: null,
    },
    execCalls: 0,
    scripting: {
      executeScript: async ({ target, func, args }) => {
        const t = h.tabs.get(target.tabId);
        if (!t) throw new Error('no tab');
        if (func.name === 'connectTabIcon') {
          h.iconCalls++;
          if (!t.ctx.browser) {
            t.ctx.browser = { runtime: { connect: (o) => {
              const p = fakeIconPort(t);
              p.name = o.name;
              h.iconPorts.push(p);
              return p;
            } } };
          }
        } else {
          h.execCalls++;
        }
        const src = '(' + func.toString() + ')(' +
          (args || []).map((a) => JSON.stringify(a)).join(',') + ')';
        return [{ frameId: 0, result: vm.runInContext(src, t.ctx) }];
      },
    },
    storage: {
      local: {
        get: async () => {
          if (h.storageGetDelay) await h.storageGetDelay;
          return { words: h.storage.words };
        },
        set: async (o) => {
          h.storage.words = o.words;
          h.listeners.storageChanged({ words: { newValue: o.words } },
                                     'local');
        },
      },
      onChanged: { addListener: (f) => { h.listeners.storageChanged = f; } },
    },
  };
  h.browser = browser;
  class FakeImage {
    constructor() { this.naturalWidth = 0; this.naturalHeight = 0; }
    set src(u) {
      const d = typeof h.imageDims === 'function'
        ? h.imageDims(u) : { width: 100, height: 50 };
      if (d) {
        this.naturalWidth = d.width;
        this.naturalHeight = d.height;
        if (this.onload) this.onload();
      } else if (this.onerror) {
        this.onerror();
      }
    }
  }
  const ctx = vm.createContext({ browser, Date: FakeDate, URL,
                                 Image: FakeImage,
                                 setTimeout: (f) => (f(), 0) });
  for (const f of ['document.js', 'clicks.js', 'mask.js',
                   'tab-icon.js', 'background.js']) {
    const src = fs.readFileSync(
      new URL('../../extension/' + f, import.meta.url), 'utf8');
    vm.runInContext(src, ctx, { filename: f });
  }
  return h;
}

function makeTab(h, id, url, bodyKids) {
  const tab = { id, url, title: 'Tab ' + id, status: 'complete',
                active: true, width: 1280, height: 800, windowId: 1,
                ctx: docContext(url, bodyKids || [text('page')]) };
  h.tabs.set(id, tab);
  return tab;
}

const sendPopup = (h, msg, url) =>
  h.popup(msg, { url: url === undefined ? EXT + 'popup.html' : url });

/* The marker channel uses one object for both port ends: background
 * postMessage records and reaches the page listener, disconnect()
 * fires every registered listener. */
function fakeIconPort(t, opts) {
  opts = opts || {};
  const p = {
    name: 'ftm-tab-icon',
    sender: { tab: { id: t.id,
                     get favIconUrl() { return t.favIconUrl || ''; } },
              url: opts.url || t.url,
              frameId: 'frameId' in opts ? opts.frameId : 0 },
    posted: [],
    closed: false,
    onMsg: null,
    onDisc: [],
    postMessage(m) {
      const j = J(m);
      p.posted.push(j);
      if (p.onMsg) p.onMsg(j);
    },
    onMessage: { addListener: (f) => { p.onMsg = f; } },
    onDisconnect: { addListener: (f) => { p.onDisc.push(f); } },
    disconnect() { p.closed = true; for (const f of p.onDisc) f(); },
  };
  return p;
}

function headLinks(t) {
  return t.ctx.document.head.childNodes.filter(
    (n) => n.localName === 'link' && n.rel === 'icon');
}

/* setTimeout callbacks fire once: consume each entry as it runs. */
const runTimers = (t) => {
  const timers = t.ctx.__timers || [];
  timers.forEach((f, i) => { timers[i] = null; if (f) f(); });
};

const nat = async (h, msg) => {
  await h.nativeMsg(msg);
  return h.posted.find((m) => m.id === msg.id);
};

async function grant(h, id, url,
    { permitted = true, control = false, screenshot = false } = {}) {
  const tab = makeTab(h, id, url);
  const origin = new URL(url).origin;
  if (permitted) h.perms.add(origin + '/*');
  await sendPopup(h, { op: 'set', tabId: id, read: true,
                       control: control, screenshot: screenshot,
                       origin: origin });
  return tab;
}

test('grant flows: permission held, onAdded, expiry, moved tab', async () => {
  const h = makeHarness();
  makeTab(h, 1, 'https://a.test/p');

  // Firefox already holds the site permission -> instant grant
  h.perms.add('https://a.test/*');
  let s = await sendPopup(h, { op: 'set', tabId: 1,
                               read: true, control: false,
                               origin: 'https://a.test' });
  assert.equal(s.read, true);
  assert.equal(h.badge.get(1).text, 'ВКЛ');
  assert.equal(h.badge.get(1).color, '#2e6da4');
  assert.equal(h.badge.get(1).title, 'Ассистент читает эту вкладку');

  // without it: nothing until permissions.onAdded fires
  makeTab(h, 2, 'https://b.test/p');
  s = await sendPopup(h, { op: 'set', tabId: 2,
                           read: true, control: false,
                           origin: 'https://b.test' });
  assert.equal(s.read, false);
  h.perms.add('https://b.test/*');
  await h.listeners.permAdded({ origins: ['https://b.test/*'] });
  s = await sendPopup(h, { op: 'state', tabId: 2 });
  assert.equal(s.read, true);
  assert.equal(s.others, 1);

  // pending older than PENDING_MS grants nothing
  makeTab(h, 3, 'https://c.test/p');
  await sendPopup(h, { op: 'set', tabId: 3,
                       read: true, control: false,
                       origin: 'https://c.test' });
  h.now += 2 * 60 * 1000 + 1;
  h.perms.add('https://c.test/*');
  await h.listeners.permAdded({ origins: ['https://c.test/*'] });
  s = await sendPopup(h, { op: 'state', tabId: 3 });
  assert.equal(s.read, false, 'stale pending must not grant');

  // tab moved to another origin while Firefox was asking
  const t4 = makeTab(h, 4, 'https://d.test/p');
  await sendPopup(h, { op: 'set', tabId: 4,
                       read: true, control: false,
                       origin: 'https://d.test' });
  t4.url = 'https://evil.test/p';
  h.perms.add('https://d.test/*');
  await h.listeners.permAdded({ origins: ['https://d.test/*'] });
  s = await sendPopup(h, { op: 'state', tabId: 4 });
  assert.equal(s.read, false);
});

test('no grant for non-http(s) tabs; drop paths', async () => {
  const h = makeHarness();
  makeTab(h, 1, 'about:config');
  let s = await sendPopup(h, { op: 'set', tabId: 1,
                               read: true, control: false,
                               origin: 'https://a.test' });
  assert.equal(s.read, false);
  assert.equal(s.site, null);
  h.listeners.permAdded({ origins: ['about:config/*'] });
  s = await sendPopup(h, { op: 'state', tabId: 1 });
  assert.equal(s.read, false);

  await grant(h, 2, 'https://a.test/p');
  // set(read:false) drops
  s = await sendPopup(h, { op: 'set', tabId: 2,
                           read: false, control: false,
                           origin: 'https://a.test' });
  assert.equal(s.read, false);
  assert.equal(h.badge.get(2).text, '');

  // stop drops all
  await grant(h, 3, 'https://a.test/p');
  await grant(h, 4, 'https://b.test/p');
  s = await sendPopup(h, { op: 'stop', tabId: 3 });
  assert.equal(s.read, false);
  assert.equal(s.others, 0);
  assert.equal(h.badge.get(4).text, '');

  // tab closed drops
  await grant(h, 5, 'https://c.test/p');
  h.listeners.tabRemoved(5);
  s = await sendPopup(h, { op: 'state', tabId: 5 });
  assert.equal(s.read, false);

  // permission removal drops matching grants
  await grant(h, 6, 'https://d.test/p');
  h.listeners.permRemoved({ origins: ['https://d.test/*'] });
  s = await sendPopup(h, { op: 'state', tabId: 6 });
  assert.equal(s.read, false);
});

test('navigation: same origin keeps grant, other origin drops', async () => {
  const h = makeHarness();
  await grant(h, 1, 'https://a.test/p');
  const r = await nat(h, { id: 1, op: 'read', tab: 1 });
  assert.equal(r.ok, true);

  // same-origin commit clears the cached snapshot and repaints
  h.listeners.committed({ tabId: 1, frameId: 0,
                          url: 'https://a.test/other' });
  const r2 = await nat(h, { id: 2, op: 'read', tab: 1, offset: 5 });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /changed/);
  const r3 = await nat(h, { id: 3, op: 'read', tab: 1 });
  assert.equal(r3.ok, true, 'grant survives same-origin navigation');

  // different origin, including a different port, drops
  h.listeners.committed({ tabId: 1, frameId: 0,
                          url: 'https://a.test:8443/p' });
  const r4 = await nat(h, { id: 4, op: 'read', tab: 1 });
  assert.equal(r4.ok, false);
  assert.match(r4.error, /No access/);
  assert.equal(h.badge.get(1).text, '');
});

test('control flag toggles badge without recreating the grant', async () => {
  const h = makeHarness();
  await grant(h, 1, 'https://a.test/p');
  let s = await sendPopup(h, { op: 'set', tabId: 1,
                               read: true, control: true,
                               origin: 'https://a.test' });
  assert.equal(s.control, true);
  assert.equal(h.badge.get(1).color, '#d97706');
  assert.equal(h.badge.get(1).title,
               'Ассистент читает вкладку и управляет сайтом');
  s = await sendPopup(h, { op: 'set', tabId: 1,
                           read: true, control: false,
                           origin: 'https://a.test' });
  assert.equal(s.control, false);
  assert.equal(h.badge.get(1).color, '#2e6da4');
});

test('native list/read: masked output, chunking, errors', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p');
  h.storage.words = [{ from: 'page', to: 'PG' }];
  h.listeners.storageChanged({ words: { newValue: h.storage.words } },
                             'local');
  await flush();
  tab.title = 'my page title';

  const l = await nat(h, { id: 1, op: 'list' });
  assert.deepEqual(l.result, [
    { tab: 1, site: 'https://a.test', title: 'my PG title',
      clicks: false, control: false, replacements: ['PG'] }]);

  // no grant -> error naming list_tabs
  const no = await nat(h, { id: 2, op: 'read', tab: 9 });
  assert.equal(no.ok, false);
  assert.match(no.error, /No access to this tab/);

  // masked html + chunking via next offsets, continuation cached
  const big = el('p', {}, [text('page ' + 'z'.repeat(60000))]);
  tab.ctx = docContext('https://a.test/p', [big]);
  const r1 = await nat(h, { id: 3, op: 'read', tab: 1 });
  assert.equal(r1.ok, true);
  assert.match(r1.result.html, /PG z/);
  assert.ok(r1.result.next > 0);
  const execBefore = h.execCalls;
  const r2 = await nat(h, { id: 4, op: 'read', tab: 1,
                            offset: r1.result.next });
  assert.equal(r2.ok, true);
  assert.equal(h.execCalls, execBefore,
               'continuation served from the cached snapshot');

  // bad offset
  const bad = await nat(h, { id: 5, op: 'read', tab: 1, offset: -1 });
  assert.match(bad.error, /Bad offset/);
  const bad2 = await nat(h, { id: 6, op: 'read', tab: 1, offset: 1.5 });
  assert.match(bad2.error, /Bad offset/);
  const beyond = await nat(h, { id: 7, op: 'read', tab: 1,
                                offset: 10 ** 9 });
  assert.match(beyond.error, /changed/);

  // replies carry the request id
  assert.equal(r1.id, 3);
  assert.equal(bad.id, 5);

  // unknown op on a granted tab
  const unk = await nat(h, { id: 8, op: 'eval', tab: 1 });
  assert.match(unk.error, /Unknown request/);
});

test('read errors: not-ready, failed inject, revoke mid-flight', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p');

  tab.ctx = docContext('https://a.test/p', [text('x')],
                       { readyState: 'loading' });
  const lr = await nat(h, { id: 1, op: 'read', tab: 1 });
  assert.match(lr.error, /still loading/);

  h.tabs.delete(1);                      // inject throws -> failure
  const tab2 = { id: 1, url: 'https://a.test/p', title: 't',
                 ctx: docContext('https://a.test/p', [text('x')]) };
  // simulate a failed injection by a tab whose ctx lacks document
  tab2.ctx = vm.createContext({ location: new URL('https://a.test/p') });
  h.tabs.set(1, tab2);
  const fr = await nat(h, { id: 2, op: 'read', tab: 1 });
  assert.match(fr.error, /Cannot read/);

  // revoke between the inject await and the cache write
  const good = makeTab(h, 2, 'https://b.test/p', [text('b')]);
  h.perms.add('https://b.test/*');
  await sendPopup(h, { op: 'set', tabId: 2,
                       read: true, control: false,
                       origin: 'https://b.test' });
  const oldExec = h.browser.scripting.executeScript;
  h.browser.scripting.executeScript = async (o) => {
    const p = oldExec(o);
    h.listeners.committed({ tabId: 2, frameId: 0,
                            url: 'https://other.test/p' });
    return p;
  };
  const rv = await nat(h, { id: 3, op: 'read', tab: 2 });
  h.browser.scripting.executeScript = oldExec;
  assert.match(rv.error, /turned off/);
  const r2 = await nat(h, { id: 4, op: 'read', tab: 2, offset: 0 });
  assert.match(r2.error, /No access/, 'nothing cached after revoke');
});

test('targets/click: gated by control flag, masked labels, stale', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p');
  tab.ctx = docContext('https://a.test/p', [
    el('a', { href: '/ok' }, [text(' page link ')])]);
  h.storage.words = [{ from: 'page', to: 'PG' }];
  h.listeners.storageChanged({ words: { newValue: h.storage.words } },
                             'local');
  await flush();

  // refused without the control flag and no injection happens
  const ref = await nat(h, { id: 1, op: 'targets', tab: 1 });
  assert.match(ref.error, /Clicking is not allowed/);
  const refc = await nat(h, { id: 2, op: 'click', tab: 1, target: 'x' });
  assert.match(refc.error, /Clicking is not allowed/);

  await sendPopup(h, { op: 'set', tabId: 1,
                       read: true, control: true,
                       origin: 'https://a.test' });
  const lt = await nat(h, { id: 3, op: 'targets', tab: 1 });
  assert.equal(lt.ok, true);
  assert.equal(lt.result.targets[0].label, 'PG link');

  const ck = await nat(h, { id: 4, op: 'click', tab: 1,
                            target: lt.result.targets[0].id });
  assert.deepEqual(ck.result, { clicked: true });
  // a second click on the consumed list -> stale text
  const ck2 = await nat(h, { id: 5, op: 'click', tab: 1,
                             target: lt.result.targets[0].id });
  assert.match(ck2.error, /no longer valid/);
});

test('click reply waits for the page to settle', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p');
  tab.ctx = docContext('https://a.test/p', [
    el('button', {}, [text('Go')])]);
  await sendPopup(h, { op: 'set', tabId: 1,
                       read: true, control: true,
                       origin: 'https://a.test' });
  const lt = await nat(h, { id: 1, op: 'targets', tab: 1 });
  // the page is still loading when the click lands: the reply is sent
  // only after tabs.get reports 'complete'
  h.statusQueue = ['loading', 'loading', 'complete'];
  const ck = await nat(h, { id: 2, op: 'click', tab: 1,
                            target: lt.result.targets[0].id });
  assert.deepEqual(ck.result, { clicked: true });
  assert.equal(h.statusQueue.length, 0,
               'reply waited for the navigation to settle');
});

test('words gating, spoofed sender, preview, helper status', async () => {
  const h = makeHarness();
  await grant(h, 1, 'https://a.test/p');
  // a words change whose load is still pending blocks the answer
  let resolveGet;
  h.storageGetDelay = new Promise((r) => { resolveGet = r; });
  h.storage.words = [{ from: 'a.test', to: 'SITE' }];
  h.listeners.storageChanged(
    { words: { newValue: h.storage.words } }, 'local');
  const req = h.nativeMsg({ id: 1, op: 'list' });
  await flush();
  assert.equal(h.posted.length, 0, 'request waits for the words load');
  resolveGet();
  const rep = await req.then(() =>
    h.posted.find((m) => m.id === 1));
  assert.equal(rep.result[0].site, 'https://SITE');

  // words change clears cached snapshots
  await nat(h, { id: 2, op: 'read', tab: 1 });
  h.listeners.storageChanged({ words: { newValue: [] } }, 'local');
  await flush();
  const cont = await nat(h, { id: 3, op: 'read', tab: 1, offset: 1 });
  assert.match(cont.error, /changed/);

  // spoofed sender refused
  const bad = await sendPopup(h, { op: 'state', tabId: 1 },
                              'moz-extension://evil/x.html');
  assert.equal(bad.error, 'forbidden');

  // preview: masked html, no native post, lastReadAt untouched
  const posts = h.posted.length;
  const stB = await sendPopup(h, { op: 'state', tabId: 1 });
  const pv = await sendPopup(h, { op: 'preview', tabId: 1 });
  assert.equal(typeof pv.html, 'string');
  assert.equal(h.posted.length, posts);
  const st = await sendPopup(h, { op: 'state', tabId: 1 });
  assert.equal(st.lastReadAt, stB.lastReadAt);

  // helper status: on after connect, missing on Gecko error
  assert.equal(st.helper, 'on');
  h.port.error = new Error('No such native application firefox_tab_mcp');
  h.disconnect(h.port);
  const st2 = await sendPopup(h, { op: 'state', tabId: 1 });
  assert.equal(st2.helper, 'on', 'state triggers an automatic retry');
  // drop the retry port, then a throwing connect classifies missing
  h.port.error = new Error('No such native application');
  h.disconnect(h.port);
  h.connectError = new Error('No such native application');
  const st3 = await sendPopup(h, { op: 'state', tabId: 1 });
  assert.equal(st3.helper, 'missing');
  h.connectError = new Error('other');
  const st4 = await sendPopup(h, { op: 'state', tabId: 1 });
  assert.equal(st4.helper, 'off');
});

test('management ops gated: no injection under read-only', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p');
  tab.ctx = docContext('https://a.test/p', [
    el('input', { type: 'text', 'aria-label': ' F ' })]);
  const exec = h.execCalls;
  for (const [i, op] of ['fields', 'fill', 'scroll'].entries()) {
    const r = await nat(h, { id: 10 + i, op: op, tab: 1,
                             target: 'x', text: 'y',
                             direction: 'down' });
    assert.equal(r.ok, false);
    assert.match(r.error, /Managing this tab is not allowed/);
  }
  assert.equal(h.execCalls, exec, 'no script injected without control');
});

test('fields/fill/scroll: masked labels, no values, stale ids', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p',
                          { control: true });
  tab.ctx = docContext('https://a.test/p', [
    el('input', { type: 'text', 'aria-label': ' page field ',
                  value: 'SECRET' }),
    el('input', { type: 'password', value: 'pw' })]);
  h.storage.words = [{ from: 'page', to: 'PG' }];
  h.listeners.storageChanged({ words: { newValue: h.storage.words } },
                             'local');
  await flush();

  const lf = await nat(h, { id: 1, op: 'fields', tab: 1 });
  assert.equal(lf.ok, true);
  assert.equal(lf.result.targets.length, 1);
  assert.equal(lf.result.targets[0].label, 'PG field');
  assert.equal(lf.result.targets[0].kind, 'field');
  assert.equal(JSON.stringify(lf.result).includes('SECRET'), false,
               'field values never leave the browser');

  // direct invalid args: validation happens in the extension too
  for (const [i, m] of [
    { op: 'fill', tab: 1, target: 'x', text: 5 },
    { op: 'fill', tab: 1, target: '', text: 'y' },
    { op: 'fill', tab: 1, target: 'x'.repeat(513), text: 'y' },
    { op: 'scroll', tab: 1, direction: 'sideways' },
    { op: 'scroll', tab: 1 },
  ].entries()) {
    const exec = h.execCalls;
    const r = await nat(h, { id: 20 + i, ...m });
    assert.equal(r.ok, false);
    assert.equal(h.execCalls, exec, 'bad args never reach the page');
  }

  const fid = lf.result.targets[0].id;
  const fl = await nat(h, { id: 6, op: 'fill', tab: 1,
                            target: fid, text: 'typed' });
  assert.deepEqual(fl.result, { filled: true });
  const field = tab.ctx.document.querySelectorAll('input')[0];
  assert.equal(field.__filled, 'typed');
  assert.deepEqual(J(field.events), ['input', 'change']);

  // reusing the consumed id is stale even before a new list
  const again = await nat(h, { id: 7, op: 'fill', tab: 1,
                               target: fid, text: 'z' });
  assert.match(again.error, /no longer valid/);

  // scroll moves the page and reports boundaries
  tab.ctx.scrollY = 0;
  const sc = await nat(h, { id: 8, op: 'scroll', tab: 1,
                            direction: 'down' });
  assert.deepEqual(sc.result, { scrolled: true });
  assert.equal(tab.ctx.scrollY, 900);

  // a field id cannot be clicked and vice versa
  const lf2 = await nat(h, { id: 9, op: 'fields', tab: 1 });
  const bad = await nat(h, { id: 10, op: 'click', tab: 1,
                             target: lf2.result.targets[0].id });
  assert.match(bad.error, /no longer valid/);

  // control off -> on is a new generation: old ids stay dead
  const lf3 = await nat(h, { id: 11, op: 'fields', tab: 1 });
  await sendPopup(h, { op: 'set', tabId: 1, read: true,
                       control: false, origin: 'https://a.test' });
  await sendPopup(h, { op: 'set', tabId: 1, read: true,
                       control: true, origin: 'https://a.test' });
  const re = await nat(h, { id: 12, op: 'fill', tab: 1,
                            target: lf3.result.targets[0].id,
                            text: 'z' });
  assert.match(re.error, /no longer valid/);
  assert.equal(field.__filled, 'typed');
});

test('scroll and fill clear the cached read snapshot', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p',
                          { control: true });
  tab.ctx = docContext('https://a.test/p', [
    el('input', { type: 'text', 'aria-label': ' F ' })]);
  const r = await nat(h, { id: 1, op: 'read', tab: 1 });
  assert.equal(r.ok, true);
  await nat(h, { id: 2, op: 'scroll', tab: 1, direction: 'down' });
  const cont = await nat(h, { id: 3, op: 'read', tab: 1, offset: 5 });
  assert.match(cont.error, /changed/);

  // oversized fill text is rejected before any injection
  const exec = h.execCalls;
  const big = await nat(h, { id: 4, op: 'fill', tab: 1,
                             target: 'x', text: 'q'.repeat(4097) });
  assert.equal(big.ok, false);
  assert.equal(h.execCalls, exec);

  // a real fill also invalidates the snapshot
  await nat(h, { id: 5, op: 'read', tab: 1 });
  const lf = await nat(h, { id: 6, op: 'fields', tab: 1 });
  const fl = await nat(h, { id: 7, op: 'fill', tab: 1,
                            target: lf.result.targets[0].id,
                            text: 'v' });
  assert.deepEqual(fl.result, { filled: true });
  const cont2 = await nat(h, { id: 8, op: 'read', tab: 1,
                               offset: 5 });
  assert.match(cont2.error, /changed/);
});

test('a stale popup for another origin cannot enable read', async () => {
  const h = makeHarness();
  const tab = makeTab(h, 1, 'https://b.test/p');
  h.perms.add('https://b.test/*');
  // the popup still displays site A: set carries its origin
  const s = await sendPopup(h, { op: 'set', tabId: 1, read: true,
                                 control: false,
                                 origin: 'https://a.test' });
  assert.equal(s.read, false);
  const b = h.badge.get(1);
  assert.ok(!b || !b.text, 'no badge for a refused grant');
  // a matching origin enables, incl. a different port of the "same" site
  const s2 = await sendPopup(h, { op: 'set', tabId: 1, read: true,
                                  control: false,
                                  origin: 'https://b.test' });
  assert.equal(s2.read, true);
});

test('unknown ops never inject, even under an active grant', async () => {
  const h = makeHarness();
  await grant(h, 1, 'https://a.test/p', { control: true });
  for (const [i, op] of ['constructor', '__proto__', 'eval',
                         'toString'].entries()) {
    const exec = h.execCalls;
    const r = await nat(h, { id: 30 + i, op: op, tab: 1 });
    assert.equal(r.ok, false);
    assert.match(r.error, /Unknown request/);
    assert.equal(h.execCalls, exec, op + ' reached the page');
  }
});

test('dispatch wins: a click that navigates still reports clicked', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p',
                          { control: true });
  tab.ctx = docContext('https://a.test/p', [
    el('button', {}, [text('Go')])]);
  const lt = await nat(h, { id: 1, op: 'targets', tab: 1 });
  // the commit lands between dispatch and the reply: the ack is
  // still {clicked:true} because it reports the dispatched action,
  // and the grant is gone right after
  const oldExec = h.browser.scripting.executeScript;
  h.browser.scripting.executeScript = async (o) => {
    const p = oldExec(o);
    h.listeners.committed({ tabId: 1, frameId: 0,
                            url: 'https://other.test/p' });
    return p;
  };
  const ck = await nat(h, { id: 2, op: 'click', tab: 1,
                            target: lt.result.targets[0].id });
  h.browser.scripting.executeScript = oldExec;
  assert.deepEqual(ck.result, { clicked: true });
  const r = await nat(h, { id: 3, op: 'read', tab: 1 });
  assert.match(r.error, /No access/);
});

test('same-origin navigation rotates the generation: old ids die', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p',
                          { control: true });
  const field = el('input', { type: 'text', 'aria-label': ' F ' });
  // the same document survives in the world (bfcache-like)
  tab.ctx = docContext('https://a.test/p', [field]);
  const lf = await nat(h, { id: 1, op: 'fields', tab: 1 });
  h.listeners.committed({ tabId: 1, frameId: 0,
                          url: 'https://a.test/other' });
  const r = await nat(h, { id: 2, op: 'fill', tab: 1,
                           target: lf.result.targets[0].id,
                           text: 'v' });
  assert.match(r.error, /no longer valid/);
  assert.equal(field.__filled, undefined);
});

test('replacements metadata: scope, dedup, no originals', async () => {
  const h = makeHarness();
  const t1 = await grant(h, 1, 'https://a.test/p');
  const t2 = await grant(h, 2, 'https://b.test/p');
  h.storage.words = [{ from: 'a.test', to: 'SITEA' },
                     { from: 'b.test', to: 'SITEB' },
                     { from: 'ttw', to: 'TMARK' },
                     { from: 'never', to: 'NOWHERE' }];
  h.listeners.storageChanged({ words: { newValue: h.storage.words } },
                             'local');
  await flush();
  t1.title = 'a.test ttw';
  t2.title = 'b.test ttw';

  const l = await nat(h, { id: 1, op: 'list' });
  const e1 = l.result.find((e) => e.tab === 1);
  const e2 = l.result.find((e) => e.tab === 2);
  assert.equal(e1.site, 'https://SITEA');
  // site and title markers are each entry's own, deduped
  assert.deepEqual(e1.replacements.sort(), ['SITEA', 'TMARK']);
  assert.deepEqual(e2.replacements.sort(), ['SITEB', 'TMARK']);
  const blob = JSON.stringify(l.result);
  assert.equal(blob.includes('a.test'), false, 'original site A');
  assert.equal(blob.includes('b.test'), false, 'original site B');
  assert.equal(blob.includes('ttw'), false, 'original title word');
  assert.equal(blob.includes('NOWHERE'), false,
               'unused rule output must not appear');

  // click and field lists collect distinct label markers too
  t1.ctx = docContext('https://a.test/p', [
    el('a', { href: '/x' }, [text('ttw link')]),
    el('input', { type: 'text', 'aria-label': 'a.test ttw' })]);
  await sendPopup(h, { op: 'set', tabId: 1, read: true,
                       control: true, origin: 'https://a.test' });
  const lt = await nat(h, { id: 2, op: 'targets', tab: 1 });
  assert.deepEqual(lt.result.replacements.sort(), ['SITEA', 'TMARK']);
  assert.equal(lt.result.targets[0].label, 'TMARK link');
  assert.equal(lt.result.site, 'https://SITEA');
  const lf = await nat(h, { id: 3, op: 'fields', tab: 1 });
  assert.deepEqual(lf.result.replacements.sort(), ['SITEA', 'TMARK']);
  assert.equal(lf.result.targets[0].label, 'SITEA ttw'
               .replace('a.test', 'SITEA').replace('ttw', 'TMARK'));
  assert.equal(JSON.stringify(lt.result).includes('a.test'), false);
  assert.equal(JSON.stringify(lf.result).includes('a.test'), false);

  // no markers -> empty list, key still present
  await grant(h, 3, 'https://c.test/p');
  const l2 = await nat(h, { id: 4, op: 'list' });
  const e3 = l2.result.find((e) => e.tab === 3);
  assert.deepEqual(e3.replacements, []);
});

test('read snapshot: markers from the whole page, stable per chunk', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p');
  h.storage.words = [{ from: 'a.test', to: 'SITE' },
                     { from: 'deep', to: 'DEEPMARK' }];
  h.listeners.storageChanged({ words: { newValue: h.storage.words } },
                             'local');
  await flush();
  // the marker lives past the first 32 KiB chunk
  tab.ctx = docContext('https://a.test/p', [
    el('p', {}, [text('x'.repeat(40000) + ' deep end')])]);

  const r1 = await nat(h, { id: 1, op: 'read', tab: 1 });
  assert.equal(r1.ok, true);
  assert.ok(r1.result.next > 0, 'page must need a second chunk');
  assert.equal(r1.result.site, 'https://SITE');
  assert.equal(r1.result.html.includes('DEEPMARK'), false,
               'late marker is not in the first chunk');
  assert.deepEqual(r1.result.replacements.sort(),
                   ['DEEPMARK', 'SITE'],
                   'markers from the whole snapshot incl. beyond');
  const r2 = await nat(h, { id: 2, op: 'read', tab: 1,
                            offset: r1.result.next });
  assert.equal(r2.result.site, 'https://SITE',
               'same masked site on every chunk');
  assert.equal(r2.result.html.includes('DEEPMARK'), true);
  assert.deepEqual(r2.result.replacements.sort(), ['DEEPMARK', 'SITE'],
                   'same list on every chunk');
  assert.equal(JSON.stringify(r2.result).includes('deep end'), false);
  assert.equal('replacements_truncated' in r2.result, false,
               'no flag when the list is complete');

  // changing the rules drops the cache: next read has new metadata
  h.storage.words = [{ from: 'a.test', to: 'SITE' },
                     { from: 'deep', to: 'NEWMARK' }];
  h.listeners.storageChanged({ words: { newValue: h.storage.words } },
                             'local');
  await flush();
  const stale = await nat(h, { id: 3, op: 'read', tab: 1,
                               offset: 5 });
  assert.match(stale.error, /changed/);
  const r3 = await nat(h, { id: 4, op: 'read', tab: 1 });
  assert.deepEqual(r3.result.replacements.sort(), ['NEWMARK', 'SITE'],
                   'only the current markers, site rule kept');
  assert.equal(r3.result.site, 'https://SITE');
});

test('replacement budget: oversized dropped whole, flag set', async () => {
  const h = makeHarness();
  const tab = await grant(h, 1, 'https://a.test/p');
  h.storage.words = [
    { from: 'short', to: 'S' },
    { from: 'big', to: 'B'.repeat(40 * 1024) }];
  h.listeners.storageChanged({ words: { newValue: h.storage.words } },
                             'local');
  await flush();
  tab.ctx = docContext('https://a.test/p',
                       [text('short ' + 'x'.repeat(40000) + ' big')]);
  const r = await nat(h, { id: 1, op: 'read', tab: 1 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.result.replacements, ['S'],
                   'oversized placeholder omitted whole, short kept');
  assert.equal(r.result.replacements_truncated, true);
  assert.equal(r.result.truncated, false,
               'metadata flag must not mark the html cut');
  assert.ok(r.result.next > 0, 'html still chunked at 32 KiB');
  const r2 = await nat(h, { id: 2, op: 'read', tab: 1,
                            offset: r.result.next });
  assert.equal(r2.result.replacements_truncated, true,
               'flag repeats on every chunk');
});

test('replacement budget is shared across list_tabs entries', async () => {
  const h = makeHarness();
  const t1 = await grant(h, 1, 'https://a.test/p');
  const t2 = await grant(h, 2, 'https://b.test/p');
  const big = 'B'.repeat(20 * 1024);
  h.storage.words = [{ from: 'ttl', to: big }];
  h.listeners.storageChanged({ words: { newValue: h.storage.words } },
                             'local');
  await flush();
  t1.title = 'ttl one';
  t2.title = 'ttl two';

  const l = await nat(h, { id: 1, op: 'list' });
  const e1 = l.result.find((e) => e.tab === 1);
  const e2 = l.result.find((e) => e.tab === 2);
  // ~20 KiB fits the first entry's budget, not the second's
  assert.deepEqual(e1.replacements, [big]);
  assert.equal('replacements_truncated' in e1, false);
  assert.equal(e2.title, big + ' two',
               'title still masked even when metadata ran out');
  assert.deepEqual(e2.replacements, []);
  assert.equal(e2.replacements_truncated, true);
});

test('tab icon: port gated on grant, modes and restore follow it', async () => {
  const h = makeHarness();
  const t = await grant(h, 1, 'https://a.test/p');
  t.favIconUrl = 'https://a.test/f.ico';
  await flush();
  assert.equal(h.iconCalls, 1, 'marker inject under the grant');
  assert.equal(h.execCalls, 0, 'marker is not an action inject');
  const p = h.iconPorts[0];
  assert.equal(p.name, 'ftm-tab-icon');
  assert.deepEqual(headLinks(t), [], 'no marker before accept');

  h.listeners.connect(p);
  assert.deepEqual(p.posted,
                   [{ mode: 'read', original: 'https://a.test/f.ico' }]);
  let links = headLinks(t);
  assert.equal(links.length, 1);
  assert.ok(String(links[0].href).indexOf('f59e0b') >= 0,
            'read mode paints the amber icon');

  await sendPopup(h, { op: 'set', tabId: 1, read: true,
                       control: true, origin: 'https://a.test' });
  assert.equal(p.posted[p.posted.length - 1].mode, 'control');
  assert.ok(String(links[0].href).indexOf('dc2626') >= 0,
            'management mode paints the red icon');

  await sendPopup(h, { op: 'set', tabId: 1, read: false,
                       control: false, origin: 'https://a.test' });
  assert.equal(p.posted[p.posted.length - 1].mode, null);
  assert.equal(links[0].href, 'https://a.test/f.ico',
               'revoke restores the original first');
  runTimers(t);
  assert.deepEqual(headLinks(t), [],
                   'marker element removed after the delay');

  // Re-grant in the same document reuses the inert port.
  await sendPopup(h, { op: 'set', tabId: 1, read: true,
                       control: false, origin: 'https://a.test' });
  await flush();
  assert.equal(h.iconCalls, 1, 'no second inject for the same doc');
  assert.equal(p.posted[p.posted.length - 1].mode, 'read');
  links = headLinks(t);
  assert.equal(links.length, 1);
  assert.ok(String(links[0].href).indexOf('f59e0b') >= 0);

  // Rapid revoke+grant: the delayed removal is cancelled, not raced.
  await sendPopup(h, { op: 'set', tabId: 1, read: false,
                       control: false, origin: 'https://a.test' });
  await sendPopup(h, { op: 'set', tabId: 1, read: true,
                       control: false, origin: 'https://a.test' });
  runTimers(t);
  links = headLinks(t);
  assert.equal(links.length, 1,
               'cancelled removal must not drop the live marker');
  assert.ok(String(links[0].href).indexOf('f59e0b') >= 0);

  // stop-all and permission removal also post null on the live port.
  sendPopup(h, { op: 'stop', tabId: 1 });
  await flush();
  assert.equal(p.posted[p.posted.length - 1].mode, null);
  await sendPopup(h, { op: 'set', tabId: 1, read: true,
                       control: false, origin: 'https://a.test' });
  await flush();
  h.listeners.permRemoved({ origins: ['https://a.test/*'] });
  await flush();
  assert.equal(p.posted[p.posted.length - 1].mode, null);
});

test('tab icon: connect validation, commit teardown, stale port', async () => {
  const h = makeHarness();
  const t = await grant(h, 1, 'https://a.test/p');
  await flush();
  const p = h.iconPorts[0];

  // No grant, wrong origin and subframe attach are all refused.
  const noGrant = fakeIconPort({ id: 9, url: 'https://a.test/' });
  h.listeners.connect(noGrant);
  assert.equal(noGrant.closed, true);
  assert.deepEqual(noGrant.posted, []);
  const wrong = fakeIconPort(t, { url: 'https://z.test/x' });
  h.listeners.connect(wrong);
  assert.equal(wrong.closed, true);
  const sub = fakeIconPort(t, { frameId: 3 });
  h.listeners.connect(sub);
  assert.equal(sub.closed, true);

  h.listeners.connect(p);
  assert.equal(p.posted[0].mode, 'read');

  // A subframe commit is not ours; a top-frame commit drops the port.
  h.listeners.committed({ tabId: 1, frameId: 2,
                          url: 'https://a.test/f' });
  assert.equal(p.closed, false);
  h.listeners.committed({ tabId: 1, frameId: 0,
                          url: 'https://a.test/two' });
  assert.equal(p.closed, true, 'old document port disconnected');

  // Same-origin commit keeps the grant: completed re-injects into the
  // new document and the fresh port gets the current mode.
  t.url = 'https://a.test/two';
  t.ctx = docContext(t.url, [text('page two')]);
  t.favIconUrl = 'https://a.test/t.ico';
  h.listeners.completed({ tabId: 1, frameId: 0,
                          url: 'https://a.test/two' });
  await flush();
  /* commit itself repaints and tries an inject; the dying document
   * refuses it, completed lands a working one. */
  assert.equal(h.iconCalls, 3);
  const p2 = h.iconPorts[h.iconPorts.length - 1];
  assert.notEqual(p2, p);
  h.listeners.connect(p2);
  assert.equal(p2.posted[0].mode, 'read');
  assert.equal(p2.posted[0].original, 'https://a.test/t.ico');

  // The dead port's disconnect must not evict its replacement.
  p.onDisc.forEach((f) => f());
  await sendPopup(h, { op: 'set', tabId: 1, read: true,
                       control: true, origin: 'https://a.test' });
  assert.equal(p2.posted[p2.posted.length - 1].mode, 'control',
               'modes keep flowing to the live port');

  // A second port on the same tab replaces, not doubles.
  const p3 = fakeIconPort(t);
  h.listeners.connect(p3);
  assert.equal(p2.closed, true);
  assert.equal(p3.posted[0].mode, 'control');

  // Tab close cleans the channel.
  h.listeners.tabRemoved(1);
  assert.equal(p3.closed, true);
});

test('tab icon: pagehide tears down its own marker only', async () => {
  const h = makeHarness();
  const t = await grant(h, 1, 'https://a.test/p');
  await flush();
  const p = h.iconPorts[0];
  h.listeners.connect(p);
  assert.equal(headLinks(t).length, 1);
  t.ctx.__fire('pagehide');
  assert.deepEqual(headLinks(t), [],
                   'marker link must not survive into BFCache');
  assert.equal(p.closed, true);
  assert.equal(t.ctx.__ftmTabIconPort, null);
  // A re-inject into a document whose pagehide already ran can start
  // fresh: the marker is gone.
  h.listeners.completed({ tabId: 1, frameId: 0,
                          url: 'https://a.test/p' });
  await flush();
  assert.equal(h.iconCalls, 2);
  assert.equal(h.iconPorts.length, 2);
});

test('screenshot op: gating, capture options, shape', async () => {
  const h = makeHarness();
  await grant(h, 1, 'https://a.test/p');

  // no screenshot flag -> exact refusal
  let r = await nat(h, { id: 1, op: 'screenshot', tab: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.error,
    'Screenshots are not allowed for this tab. The user can allow them in the extension popup.');

  // enable screenshots through the popup path
  await sendPopup(h, { op: 'set', tabId: 1, read: true, control: false,
                       screenshot: true, origin: 'https://a.test' });
  let s = await sendPopup(h, { op: 'state', tabId: 1 });
  assert.equal(s.screenshot, true, 'state carries the flag');

  r = await nat(h, { id: 2, op: 'screenshot', tab: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.result.mimeType, 'image/jpeg');
  assert.equal(r.result.image, 'AAAA', 'base64 without the data prefix');
  assert.equal(r.result.width, 100);
  assert.equal(r.result.height, 50);
  const call = h.capCalls[h.capCalls.length - 1];
  assert.equal(call.windowId, 1);
  assert.equal(call.opts.format, 'jpeg');
  assert.equal(call.opts.quality, 70);
  assert.equal(call.opts.scale, 1, '1280 css-wide tab needs no shrink');

  // wider viewport: scale guess shrinks to the 1280 cap
  const t = h.tabs.get(1);
  t.width = 2560;
  await nat(h, { id: 3, op: 'screenshot', tab: 1 });
  assert.equal(h.capCalls[h.capCalls.length - 1].opts.scale, 0.5);
  t.width = 1280;

  // inactive tab cannot be captured without captureTab
  t.active = false;
  r = await nat(h, { id: 4, op: 'screenshot', tab: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Only the active tab can be captured.');
  t.active = true;

  // capture failure is bounded
  h.capError = new Error('Missing activeTab permission');
  r = await nat(h, { id: 5, op: 'screenshot', tab: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Cannot capture this tab right now.');
  h.capError = null;

  // unknown tab id
  r = await nat(h, { id: 6, op: 'screenshot', tab: 99 });
  assert.equal(r.ok, false);
  assert.equal(r.error,
    'No access to this tab. Call list_tabs to see the shared tabs.');
});

test('screenshot retry: too wide, too heavy, decode failure', async () => {
  const h = makeHarness();
  await grant(h, 1, 'https://a.test/p', { screenshot: true });

  // first capture measures over 1280 wide: one retry with corrected scale
  h.imageDims = (u) => h.capCalls.length === 1
    ? { width: 2000, height: 1000 } : { width: 1200, height: 600 };
  let r = await nat(h, { id: 1, op: 'screenshot', tab: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.result.width, 1200);
  assert.equal(h.capCalls.length, 2);
  const s2 = h.capCalls[1].opts.scale;
  assert.ok(s2 < 1 && s2 > 0.4, 'corrected scale, got ' + s2);

  // oversize base64 stays oversize -> bounded error
  h.capCalls.length = 0;
  h.capUrl = 'data:image/jpeg;base64,' + 'A'.repeat(701 * 1024);
  h.imageDims = () => ({ width: 100, height: 50 });
  r = await nat(h, { id: 2, op: 'screenshot', tab: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'The screenshot is too large.');
  assert.equal(h.capCalls.length, 2, 'exactly one retry');
  assert.equal(h.capCalls[1].opts.quality, 45);
  h.capUrl = 'data:image/jpeg;base64,AAAA';

  // undecodable capture -> bounded error
  h.imageDims = () => null;
  r = await nat(h, { id: 3, op: 'screenshot', tab: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Cannot capture this tab right now.');
});

test('screenshot race: revoke while the capture is in flight', async () => {
  const h = makeHarness();
  await grant(h, 1, 'https://a.test/p', { screenshot: true });
  let release;
  h.capWait = new Promise((res) => { release = res; });
  const pending = nat(h, { id: 1, op: 'screenshot', tab: 1 });
  await flush();
  await sendPopup(h, { op: 'set', tabId: 1, read: false,
                       control: false, screenshot: false,
                       origin: 'https://a.test' });
  release();
  const r = await pending;
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Access to this tab was turned off.');
});

test('screenshot prefers captureTab when injected; inactive works', async () => {
  const h = makeHarness();
  const calls = [];
  h.browser.tabs.captureTab = async (tabId, opts) => {
    calls.push({ tabId, opts });
    return 'data:image/jpeg;base64,BBBB';
  };
  await grant(h, 1, 'https://a.test/p', { screenshot: true });
  h.tabs.get(1).active = false;
  const r = await nat(h, { id: 1, op: 'screenshot', tab: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.result.image, 'BBBB');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tabId, 1);
  assert.equal(h.capCalls.length, 0, 'captureVisibleTab untouched');
});

test('popup set toggles screenshot on a live grant', async () => {
  const h = makeHarness();
  await grant(h, 1, 'https://a.test/p');
  let s = await sendPopup(h, { op: 'state', tabId: 1 });
  assert.equal(s.screenshot, false);
  await sendPopup(h, { op: 'set', tabId: 1, read: true, control: false,
                       screenshot: true, origin: 'https://a.test' });
  s = await sendPopup(h, { op: 'state', tabId: 1 });
  assert.equal(s.screenshot, true);
  await sendPopup(h, { op: 'set', tabId: 1, read: true, control: true,
                       screenshot: false, origin: 'https://a.test' });
  s = await sendPopup(h, { op: 'state', tabId: 1 });
  assert.equal(s.screenshot, false);
  assert.equal(s.control, true, 'control untouched by the shot toggle');
});
