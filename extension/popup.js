/* Popup for the current tab: two checkboxes drive the grant, the rest
 * is passive display. Page-derived data goes through textContent only. */

let tabId = null;
let state = null;
let seenData = null;

const el = {};
for (const id of ['site', 'version', 'read', 'shot', 'shotNote', 'control',
    'last', 'helper',
    'seen', 'seenHtml', 'seenOut', 'seenTrunc', 'seenErr', 'words',
    'others', 'othersN', 'stopAll']) {
  el[id] = document.getElementById(id);
}
el.version.textContent = 'Версия ' + browser.runtime.getManifest().version;

function send(msg) {
  return browser.runtime.sendMessage(Object.assign({ tabId }, msg));
}

/* Readable text of the filtered markup: drop tags, decode the entities
 * the sanitizer can emit, compact whitespace, cap the display. */
const EXCERPT_MAX = 20000;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
                   nbsp: ' ' };
function excerpt(html) {
  let t = String(html).replace(/<[^>]*>/g, ' ');
  t = t.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, name) => {
    if (Object.prototype.hasOwnProperty.call(ENTITIES, name)) {
      return ENTITIES[name];
    }
    let cp = -1;
    if (name.charAt(0) === '#') {
      cp = name.charAt(1).toLowerCase() === 'x'
        ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    }
    if (cp >= 0 && cp <= 0x10FFFF) {
      try { return String.fromCodePoint(cp); } catch (e) { return ' '; }
    }
    return ' ';
  });
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > EXCERPT_MAX ? t.slice(0, EXCERPT_MAX) : t;
}

function render(s) {
  state = s;
  const off = !s || s.site === null;
  el.site.textContent = off ? 'Эту страницу читать нельзя.' : s.site;
  el.read.disabled = off;
  el.shot.disabled = off;
  el.control.disabled = off;
  el.read.checked = !!(s && s.read);
  el.shot.checked = !!(s && s.screenshot);
  el.control.checked = !!(s && s.control);
  el.last.hidden = !(s && s.lastReadAt);
  if (s && s.lastReadAt) {
    const d = new Date(s.lastReadAt);
    const hm = String(d.getHours()).padStart(2, '0') + ':' +
               String(d.getMinutes()).padStart(2, '0');
    el.last.textContent = 'Ассистент читал страницу в ' + hm + '.';
  }
  el.helper.hidden = !s || s.helper === 'on';
  if (s && s.helper === 'off') {
    el.helper.textContent = 'Нет связи с программой-помощником.';
  } else if (s && s.helper === 'missing') {
    el.helper.textContent =
      'Firefox не нашёл программу-помощник. Запустите её один раз с' +
      ' командой install.';
  }
  el.others.hidden = !(s && s.others > 0);
  if (s && s.others > 0) el.othersN.textContent = String(s.others);
  el.words.textContent = s && s.words > 0
    ? 'Скрытые слова (' + s.words + ')' : 'Скрытые слова';
}

/* Firefox only accepts permissions.request() synchronously inside the
 * click handler, and it may draw its question behind this popup
 * (bug 1798454): request first, tell the background, then close. */
async function apply(read, control, screenshot) {
  const ask = read && !state.permitted;
  if (ask) browser.permissions.request(
    { origins: [state.pattern] }).catch(() => {});
  /* The displayed origin travels along: the background enables only
   * when it still matches the tab's current origin. */
  const next = await send({ op: 'set', read: read, control: control,
                            screenshot: screenshot,
                            origin: state.origin });
  if (ask) return window.close();
  render(next);
}

/* Screenshots and management each depend on reading alone: turning
 * reading off takes both with it, turning either on never implies
 * the other. */
el.read.addEventListener('click', () => {
  const on = el.read.checked;
  apply(on,
        on && state.read ? state.control : false,
        on && state.read ? state.screenshot : false);
});
el.shot.addEventListener('click', () => {
  apply(true, state.control, el.shot.checked);
});
el.control.addEventListener('click', () => {
  apply(true, el.control.checked, state.screenshot);
});

function renderSeen() {
  const r = seenData;
  el.seenErr.hidden = true;
  el.seenTrunc.hidden = true;
  if (!r) return;
  if (r.error) {
    el.seenOut.textContent = '';
    el.seenErr.textContent = r.error === 'loading'
      ? 'Страница ещё загружается.' : 'Не удалось прочитать страницу.';
    el.seenErr.hidden = false;
    return;
  }
  el.seenOut.textContent = el.seenHtml.checked ? r.html : excerpt(r.html);
  el.seenTrunc.hidden = !r.truncated;
}

el.seen.addEventListener('toggle', async () => {
  if (!el.seen.open) return;
  seenData = await send({ op: 'preview' });
  renderSeen();
});
el.seenHtml.addEventListener('change', renderSeen);

el.words.addEventListener('click', (e) => {
  e.preventDefault();
  browser.tabs.create({ url: browser.runtime.getURL('words.html') });
  window.close();
});

el.stopAll.addEventListener('click', async (e) => {
  e.preventDefault();
  render(await send({ op: 'stop' }));
});

(async () => {
  const tabs = await browser.tabs.query(
    { active: true, currentWindow: true });
  tabId = tabs && tabs[0] ? tabs[0].id : null;
  render(await send({ op: 'state' }));
})();
