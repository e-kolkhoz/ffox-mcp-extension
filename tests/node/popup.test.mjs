import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { fe } from './helpers.mjs';

const EXT = 'moz-extension://x/';
const J = (o) => JSON.parse(JSON.stringify(o));
const flush = () => new Promise((r) => setImmediate(r));

/* Boot popup.js with a fake DOM + scripted background replies. */
function bootPopup({ state, tabUrl, replies } = {}) {
  const ids = ['site', 'version', 'read', 'shot', 'shotNote', 'control',
               'last', 'helper',
               'seen', 'seenHtml', 'seenOut', 'seenTrunc', 'seenErr',
               'words', 'others', 'othersN', 'stopAll'];
  const els = {};
  for (const id of ids) els[id] = fe('div');
  for (const id of ['read', 'shot', 'control', 'seenHtml']) els[id].type = 'checkbox';
  const h = {
    els,
    sent: [],
    order: [],
    window: { closed: false, close() { this.closed = true; } },
  };
  const base = Object.assign({
    site: 'a.test', origin: 'https://a.test',
    pattern: 'https://a.test/*', permitted: true,
    read: false, control: false, screenshot: false, lastReadAt: null,
    helper: 'on', others: 0, words: 0,
  }, state);
  const browser = {
    runtime: {
      getURL: (p) => EXT + p,
      getManifest: () => ({ version: '7.7.7-fake' }),
      sendMessage: async (m) => {
        h.sent.push(m);
        h.order.push('send:' + m.op);
        const r = replies && replies[m.op];
        if (r !== undefined) return typeof r === 'function' ? r(m) : r;
        return Object.assign({}, base, m.op === 'set'
          ? { read: m.read, control: m.control, screenshot: m.screenshot }
          : {});
      },
    },
    tabs: {
      query: async () => [{ id: 7, url: tabUrl || 'https://a.test/p' }],
      create: async (o) => { h.created = o.url; },
    },
    permissions: {
      request: async (p) => {
        h.order.push('perm:' + p.origins[0]);
        return true;
      },
    },
  };
  const document = {
    getElementById: (id) => els[id] || null,
  };
  const sandbox = { browser, document, window: h.window };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(new URL('../../extension/popup.js', import.meta.url),
                    'utf8'), ctx, { filename: 'popup.js' });
  return h;
}

const baseState = () => ({
  site: 'a.test', origin: 'https://a.test',
  pattern: 'https://a.test/*', permitted: true,
  read: false, control: false, screenshot: false, lastReadAt: null,
  helper: 'on', others: 0, words: 0,
});

test('renders site and checkboxes from state; unreadable disables', async () => {
  const h = bootPopup({ state: { read: true, control: false } });
  await flush();
  assert.equal(h.els.site.textContent, 'a.test');
  assert.equal(h.els.read.checked, true);
  assert.equal(h.els.control.checked, false);
  assert.equal(h.els.read.disabled, false);
  assert.equal(h.sent[0].op, 'state');
  assert.equal(h.sent[0].tabId, 7);

  const h2 = bootPopup({ state: { site: null, pattern: null } });
  await flush();
  assert.equal(h2.els.site.textContent, 'Эту страницу читать нельзя.');
  assert.equal(h2.els.read.disabled, true);
  assert.equal(h2.els.control.disabled, true);
});

test('checkbox flows: held permission vs Firefox ask', async () => {
  // permission already held: set is sent, no close, re-rendered
  const h = bootPopup();
  await flush();
  h.els.read.click();
  await flush();
  const set = h.sent.find((m) => m.op === 'set');
  assert.deepEqual(
    J({ read: set.read, control: set.control, origin: set.origin }),
    { read: true, control: false, origin: 'https://a.test' });
  assert.equal(h.window.closed, false);
  assert.equal(h.els.read.checked, true);
  assert.equal(h.order.indexOf('perm:https://a.test/*'), -1,
               'no permissions.request when already permitted');

  // not held: request synchronously in the handler, then close
  const h2 = bootPopup({ state: { permitted: false } });
  await flush();
  h2.els.read.click();
  await flush();
  assert.ok(h2.order.indexOf('perm:https://a.test/*') >= 0 &&
            h2.order.indexOf('perm:https://a.test/*') <
              h2.order.indexOf('send:set'),
            'request fires before the first await');
  assert.equal(h2.window.closed, true);

  // checking #control while read is off -> set(true, true)
  const h3 = bootPopup();
  await flush();
  h3.els.control.click();
  await flush();
  const s3 = h3.sent.find((m) => m.op === 'set');
  assert.deepEqual(J({ read: s3.read, control: s3.control }),
                   { read: true, control: true });

  // unchecking #read -> set(false, false)
  const h4 = bootPopup({ state: { read: true, control: true } });
  await flush();
  h4.els.read.click();            // toggles to unchecked
  await flush();
  const s4 = h4.sent.find((m) => m.op === 'set');
  assert.deepEqual(J({ read: s4.read, control: s4.control }),
                   { read: false, control: false });
});

test('seen details: excerpt, markup switch, errors, truncated', async () => {
  const html = '<p>Secret &amp; &lt;b&gt;</p><div>more</div>';
  const h = bootPopup({
    replies: { preview: { html, truncated: true } } });
  await flush();
  h.els.seen.open = true;
  h.els.seen.dispatch('toggle');
  await flush();
  assert.equal(h.els.seenOut.textContent, 'Secret & <b> more');
  assert.equal(h.els.seenTrunc.hidden, false);
  h.els.seenHtml.checked = true;
  h.els.seenHtml.dispatch('change');
  assert.equal(h.els.seenOut.textContent, html);

  const h2 = bootPopup({ replies: { preview: { error: 'loading' } } });
  await flush();
  h2.els.seen.open = true;
  h2.els.seen.dispatch('toggle');
  await flush();
  assert.equal(h2.els.seenErr.textContent, 'Страница ещё загружается.');
  const h3 = bootPopup({ replies: { preview: { error: 'unreadable' } } });
  await flush();
  h3.els.seen.open = true;
  h3.els.seen.dispatch('toggle');
  await flush();
  assert.equal(h3.els.seenErr.textContent, 'Не удалось прочитать страницу.');
});

test('helper lines, words link, stop-all', async () => {
  const h = bootPopup({ state: { helper: 'off', words: 3, others: 2 } });
  await flush();
  assert.equal(h.els.helper.textContent, 'Нет связи с программой-помощником.');
  assert.equal(h.els.words.textContent, 'Скрытые слова (3)');
  assert.equal(h.els.others.hidden, false);
  assert.equal(h.els.othersN.textContent, '2');

  const h2 = bootPopup({ state: { helper: 'missing' } });
  await flush();
  assert.match(h2.els.helper.textContent, /командой install/);

  h.els.words.click();
  await flush();
  assert.equal(h.created, EXT + 'words.html');
  assert.equal(h.window.closed, true);

  h.els.stopAll.click();
  await flush();
  assert.equal(h.sent[h.sent.length - 1].op, 'stop');
});

test('the management checkbox has the exact spec label', () => {
  const html = fs.readFileSync(
    new URL('../../extension/popup.html', import.meta.url), 'utf8');
  assert.match(html,
    /id="control"[^>]*> Ассистент сам управляет сайтом/);
  assert.match(html, /Может нажимать, заполнять поля и прокручивать\. Действия могут отправить данные или оформить заказ\./);
});

test('the screenshot checkbox sits between read and control with its warning', () => {
  const html = fs.readFileSync(
    new URL('../../extension/popup.html', import.meta.url), 'utf8');
  const readAt = html.indexOf('id="read"');
  const shotAt = html.indexOf('id="shot"');
  const noteAt = html.indexOf('id="shotNote"');
  const controlAt = html.indexOf('id="control"');
  assert.ok(readAt >= 0 && shotAt > readAt && noteAt > shotAt &&
            controlAt > noteAt, 'order: read, shot, note, control');
  assert.match(html,
    /id="shot"[^>]*> Ассистент видит снимки страницы/);
  assert.match(html,
    /Снимок показывает страницу как на экране: скрытые слова в нём не заменяются\./);
});

test('version label is set synchronously and survives bad states', async () => {
  // Set before any async state reply arrives.
  const h = bootPopup();
  assert.equal(h.els.version.textContent, 'Версия 7.7.7-fake');

  const h2 = bootPopup({ state: { site: null, pattern: null,
                                  helper: 'missing' } });
  await flush();
  assert.equal(h2.els.site.textContent, 'Эту страницу читать нельзя.');
  assert.equal(h2.els.version.textContent, 'Версия 7.7.7-fake');
});

test('screenshot checkbox dependencies', async () => {
  // enabling #shot while read is off -> read on, control stays off
  const h = bootPopup();
  await flush();
  h.els.shot.click();
  await flush();
  const s = h.sent.find((m) => m.op === 'set');
  assert.deepEqual(
    J({ read: s.read, control: s.control, screenshot: s.screenshot }),
    { read: true, control: false, screenshot: true });

  // enabling #control never implies screenshots
  const h2 = bootPopup();
  await flush();
  h2.els.control.click();
  await flush();
  const s2 = h2.sent.find((m) => m.op === 'set');
  assert.deepEqual(
    J({ read: s2.read, control: s2.control, screenshot: s2.screenshot }),
    { read: true, control: true, screenshot: false });

  // unchecking #read drops screenshots (and control) with it
  const h3 = bootPopup({ state: { read: true, control: true,
                                  screenshot: true } });
  await flush();
  h3.els.read.click();
  await flush();
  const s3 = h3.sent.find((m) => m.op === 'set');
  assert.deepEqual(
    J({ read: s3.read, control: s3.control, screenshot: s3.screenshot }),
    { read: false, control: false, screenshot: false });

  // unchecking only #shot keeps read and control
  const h4 = bootPopup({ state: { read: true, control: true,
                                  screenshot: true } });
  await flush();
  h4.els.shot.click();
  await flush();
  const s4 = h4.sent.find((m) => m.op === 'set');
  assert.deepEqual(
    J({ read: s4.read, control: s4.control, screenshot: s4.screenshot }),
    { read: true, control: true, screenshot: false });

  // checking #control keeps an already-enabled screenshot
  const h5 = bootPopup({ state: { read: true, control: false,
                                  screenshot: true } });
  await flush();
  h5.els.control.click();
  await flush();
  const s5 = h5.sent.find((m) => m.op === 'set');
  assert.deepEqual(
    J({ read: s5.read, control: s5.control, screenshot: s5.screenshot }),
    { read: true, control: true, screenshot: true });

  // render reflects the screenshot flag
  const h6 = bootPopup({ state: { read: true, screenshot: true } });
  await flush();
  assert.equal(h6.els.shot.checked, true);
  assert.equal(h6.els.shot.disabled, false);
  const h7 = bootPopup({ state: { site: null, pattern: null } });
  await flush();
  assert.equal(h7.els.shot.disabled, true);
});
