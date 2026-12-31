/* Background: grants live in memory only. The popup toggles read and
 * click access for its tab; the native helper relays MCP requests.
 * Nothing about a page is persisted; Firefox restart clears all. */

const NATIVE_APP = 'firefox_tab_mcp';
const CHUNK_BYTES = 32 * 1024;
/* UTF-16 units for placeholder strings plus their JSON framing —
 * not 32 KiB of wire. */
const MAX_REPLACEMENT_UNITS = 32 * 1024;
const PENDING_MS = 2 * 60 * 1000;
/* Screenshots: jpeg at most this wide, base64 small enough for the
 * 1 MiB native-messaging frame with JSON slack. */
const SHOT_MAX_WIDTH = 1280;
const SHOT_MAX_B64 = 700 * 1024;

const grants = new Map();  // tabId -> { tabId, origin, pattern, control, screenshot, snapshot, lastReadAt }
let pending = null;        // { tabId, origin, pattern, control, screenshot, at } while Firefox asks the user for the site permission
let controlSeq = 0;        // g.control: 0 = management off, >0 = generation
let port = null;           // native helper
let helper = 'off';        // 'on' | 'off' | 'missing'
let mask = makeMask([]);
const iconPorts = new Map();  // tabId -> tab-icon port (per document)

function originOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch (e) {
    return null;
  }
}

function sitePattern(origin) {
  const u = new URL(origin);
  return u.protocol + '//' + u.hostname + '/*';
}

function utf8Slice(str, start, maxBytes) {
  let i = start;
  let bytes = 0;
  while (i < str.length) {
    const cp = str.codePointAt(i);
    const w = cp > 0xFFFF ? 2 : 1;
    const cost = cp <= 0x7F ? 1 : (cp <= 0x7FF ? 2 : (cp <= 0xFFFF ? 3 : 4));
    if (bytes + cost > maxBytes) break;
    bytes += cost;
    i += w;
  }
  return { text: str.slice(start, i), next: i, done: i >= str.length };
}

/* Metadata stays inside the same reply, so it gets its own budget:
 * an oversized placeholder is dropped whole rather than cut
 * mid-string, smaller ones still fit. */
function replacementFields(used, budget = { left: MAX_REPLACEMENT_UNITS }) {
  const out = { replacements: [] };
  for (const v of used) {
    const cost = v.length + 4;    // quotes + comma + slack
    if (cost > budget.left) { out.replacements_truncated = true; continue; }
    budget.left -= cost;
    out.replacements.push(v);
  }
  return out;
}

function nativeMissing(err) {
  return !!err &&
    /no such native application/i.test(String(err.message || err));
}

/* Hidden words load before any handler may answer, so nothing leaves
 * unmasked; a rejected load fails the request. */
async function loadWords() {
  const r = await browser.storage.local.get('words');
  mask = makeMask(Array.isArray(r.words) ? r.words : []);
  for (const g of grants.values()) g.snapshot = null;
}
let ready = loadWords();
browser.storage.onChanged.addListener((chg, area) => {
  if (area === 'local' && chg.words) ready = loadWords();
});

/* Reflects the grant in the page-owned tab icon. Best effort only:
 * the port carries no page data and any failure here must not affect
 * the badge, the grant or MCP. */
function syncTabIcon(tabId) {
  const g = grants.get(tabId);
  const p = iconPorts.get(tabId);
  if (p) {
    try {
      p.postMessage({ mode: g
        ? (g.control ? 'control' : 'read') : null });
    } catch (e) {}
    return;
  }
  if (g) {
    inject(tabId, connectTabIcon,
           [g.origin, TAB_ICON_READ, TAB_ICON_CONTROL]);
  }
}

async function paint(tabId) {
  syncTabIcon(tabId);
  const g = grants.get(tabId);
  try {
    await browser.browserAction.setBadgeText(
      { tabId: tabId, text: g ? 'ВКЛ' : '' });
    if (g) {
      await browser.browserAction.setBadgeBackgroundColor(
        { tabId: tabId, color: g.control ? '#d97706' : '#2e6da4' });
    }
    await browser.browserAction.setTitle({ tabId: tabId, title: g
      ? (g.control ? 'Ассистент читает вкладку и управляет сайтом'
                   : 'Ассистент читает эту вкладку')
      : 'Вкладка для ассистента' });
  } catch (e) { /* tab gone */ }
}

function drop(tabId) {
  grants.delete(tabId);
  paint(tabId);
}

async function grantPending() {
  const p = pending;
  if (!p) return;
  if (Date.now() - p.at > PENDING_MS) { pending = null; return; }
  let ok = false, tab = null;
  try {
    ok = await browser.permissions.contains({ origins: [p.pattern] });
    tab = await browser.tabs.get(p.tabId);
  } catch (e) {}
  if (pending !== p || !ok) return;   // keep waiting for permissions.onAdded
  pending = null;
  if (!tab || originOf(tab.url || '') !== p.origin) return;
  grants.set(p.tabId, { tabId: p.tabId, origin: p.origin,
    pattern: p.pattern, control: p.control ? ++controlSeq : 0,
    screenshot: !!p.screenshot, snapshot: null, lastReadAt: null });
  paint(p.tabId);
}

browser.permissions.onAdded.addListener(grantPending);
browser.permissions.onRemoved.addListener((perm) => {
  const origins = perm && perm.origins;
  if (!Array.isArray(origins)) return;
  for (const g of [...grants.values()]) {
    if (origins.indexOf(g.pattern) >= 0) drop(g.tabId);
  }
});
browser.tabs.onRemoved.addListener((tabId) => {
  if (pending && pending.tabId === tabId) pending = null;
  grants.delete(tabId);
  const p = iconPorts.get(tabId);
  if (p) {
    iconPorts.delete(tabId);
    try { p.disconnect(); } catch (e) {}
  }
});
browser.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  /* The old document is going away: its marker channel dies with it,
   * before any grant bookkeeping paints. */
  const op = iconPorts.get(d.tabId);
  if (op) {
    iconPorts.delete(d.tabId);
    try { op.disconnect(); } catch (e) {}
  }
  const g = grants.get(d.tabId);
  if (!g) return;
  if (originOf(d.url) !== g.origin) { drop(d.tabId); return; }
  g.snapshot = null;     // a new document invalidates the snapshot
  if (g.control) g.control = ++controlSeq;  // bfcache ids must die too
  paint(d.tabId);        // Firefox resets the badge on navigation
});
browser.webNavigation.onCompleted.addListener((d) => {
  if (d.frameId === 0 && grants.has(d.tabId)) paint(d.tabId);
});

function connectNative() {
  if (port) return;
  try {
    const p = browser.runtime.connectNative(NATIVE_APP);
    port = p;
    helper = 'on';
    p.onMessage.addListener((msg) => onNativeMessage(p, msg));
    p.onDisconnect.addListener((d) => {
      if (d !== port) return;
      const err = d.error || browser.runtime.lastError;
      port = null;
      helper = nativeMissing(err) ? 'missing' : 'off';
    });
  } catch (e) {
    port = null;
    helper = nativeMissing(e) ? 'missing' : 'off';
  }
}
connectNative();

/* Let a navigation started by the click finish, so the next read sees
 * the new page. */
async function settle(tabId) {
  for (let i = 0; i < 40; i++) {     // 0.5 s minimum, about 10 s maximum
    await new Promise((r) => setTimeout(r, 250));
    let tab;
    try { tab = await browser.tabs.get(tabId); } catch (e) { return; }
    if (i > 0 && tab.status === 'complete') return;
  }
}

async function inject(tabId, func, args) {
  try {
    const res = await browser.scripting.executeScript({
      target: { tabId: tabId, frameIds: [0] },
      func: func, args: args });
    return res && res[0] ? res[0].result : null;
  } catch (e) {
    return null;
  }
}

/* ---- popup ---------------------------------------------------------- */

async function tabOrigin(tabId) {
  try {
    const tab = await browser.tabs.get(tabId);
    return originOf(tab.url || '');
  } catch (e) {
    return null;
  }
}

async function stateFor(tabId) {
  const origin = await tabOrigin(tabId);
  const g = grants.get(tabId);
  const pattern = origin ? sitePattern(origin) : null;
  let permitted = false;
  if (pattern) {
    try {
      permitted = await browser.permissions.contains(
        { origins: [pattern] });
    } catch (e) {}
  }
  let others = 0;
  for (const id of grants.keys()) if (id !== tabId) others++;
  /* A grant for an older origin must never show against the freshly
   * observed one (the onCommitted drop may not have landed yet). */
  const live = g && g.origin === origin ? g : null;
  return {
    site: origin ? new URL(origin).host : null,
    origin: origin,
    pattern: pattern,
    permitted: permitted,
    read: !!live,
    control: live ? live.control !== 0 : false,
    screenshot: live ? !!live.screenshot : false,
    lastReadAt: live ? live.lastReadAt : null,
    helper: helper,
    others: others,
    words: mask.count
  };
}

/* Named ports only: the granted top document asks for the current
 * mode and gets it plus the favicon Firefox last saw, so the marker
 * can restore it later. Anything else is dropped. */
browser.runtime.onConnect.addListener((p) => {
  if (p.name !== 'ftm-tab-icon') return;
  const sender = p.sender || {};
  const tab = sender.tab || {};
  const g = Number.isInteger(tab.id) ? grants.get(tab.id) : null;
  if (!g || sender.frameId !== 0 ||
      originOf(sender.url || '') !== g.origin) {
    try { p.disconnect(); } catch (e) {}
    return;
  }
  const prev = iconPorts.get(tab.id);
  if (prev && prev !== p) {
    try { prev.disconnect(); } catch (e) {}
  }
  iconPorts.set(tab.id, p);
  p.onDisconnect.addListener(() => {
    if (iconPorts.get(tab.id) === p) iconPorts.delete(tab.id);
  });
  try {
    p.postMessage({ mode: g.control ? 'control' : 'read',
                    original: tab.favIconUrl || '' });
  } catch (e) {}
});

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!sender || sender.url !== browser.runtime.getURL('popup.html')) {
    return Promise.resolve({ error: 'forbidden' });
  }
  return handlePopup(msg && typeof msg === 'object' ? msg : {});
});

async function handlePopup(msg) {
  await ready;
  if (msg.op === 'state') {
    if (!Number.isInteger(msg.tabId)) return { error: 'forbidden' };
    if (!port) connectNative();         // automatic retry, no button
    return stateFor(msg.tabId);
  }
  if (msg.op === 'set') {
    if (!Number.isInteger(msg.tabId)) return { error: 'forbidden' };
    const origin = await tabOrigin(msg.tabId);
    if (!msg.read) {
      if (pending && pending.tabId === msg.tabId) pending = null;
      drop(msg.tabId);
    } else if (!origin || msg.origin !== origin) {
      /* Enabling requires the popup to display THIS tab's current
       * origin: a stale popup left over for another site can neither
       * grant nor revoke it. */
    } else {
      const g = grants.get(msg.tabId);
      if (g && g.origin === origin) {
        g.control = msg.control ? (g.control || ++controlSeq) : 0;
        g.screenshot = !!msg.screenshot;
        paint(msg.tabId);
      } else {
        pending = { tabId: msg.tabId, origin: origin,
                    pattern: sitePattern(origin),
                    control: !!msg.control, screenshot: !!msg.screenshot,
                    at: Date.now() };
        await grantPending();
      }
    }
    return stateFor(msg.tabId);
  }
  if (msg.op === 'preview') {
    if (!Number.isInteger(msg.tabId)) return { error: 'forbidden' };
    const origin = await tabOrigin(msg.tabId);
    if (!origin) return { error: 'unreadable' };
    const r = await inject(msg.tabId, readDocument, [origin]);
    if (!r || !r.ok) {
      return { error: (r && r.error === 'not-ready')
        ? 'loading' : 'unreadable' };
    }
    return { html: mask.maskHtml(r.html), truncated: !!r.truncated };
  }
  if (msg.op === 'stop') {
    const tabs = [...grants.keys()];
    grants.clear();
    pending = null;
    for (const id of tabs) paint(id);
    return stateFor(msg.tabId);
  }
  return { error: 'forbidden' };
}

/* ---- native bridge --------------------------------------------------- */

/* captureTab is injected only when the extension holds the literal
 * <all_urls> permission (Firefox schema) — this extension never does,
 * so in practice captureVisibleTab is the path and only the active
 * tab can be captured. captureTab is still preferred when present:
 * it captures the exact tab even in the background. */
function shotCapture(tab, scale, quality) {
  const opts = { format: 'jpeg', quality: quality };
  if (scale !== null) opts.scale = scale;
  if (typeof browser.tabs.captureTab === 'function') {
    return browser.tabs.captureTab(tab.id, opts);
  }
  return browser.tabs.captureVisibleTab(tab.windowId, opts);
}

/* The capture API answers with a bare data URL; pixel dimensions come
 * from decoding it. */
function shotSize(url) {
  return new Promise((resolve) => {
    if (typeof Image !== 'function') { resolve(null); return; }
    const img = new Image();
    img.onload = () => resolve(
      { width: img.naturalWidth || 0, height: img.naturalHeight || 0 });
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

async function onNativeMessage(p, msg) {
  if (!msg || typeof msg !== 'object' ||
      (typeof msg.id !== 'string' && typeof msg.id !== 'number') ||
      typeof msg.op !== 'string') {
    return;
  }
  let body;
  try {
    await ready;
    body = await handleNative(msg);
  } catch (e) {
    body = { ok: false, error: 'Internal error.' };
  }
  try {
    p.postMessage(Object.assign({ id: msg.id }, body));
  } catch (e) {}
}

async function handleNative(msg) {
  if (msg.op === 'list') {
    const out = [];
    const budget = { left: MAX_REPLACEMENT_UNITS };   // shared across entries
    for (const g of [...grants.values()]) {
      let title = '';
      try {
        title = (await browser.tabs.get(g.tabId)).title || '';
      } catch (e) {}
      if (grants.get(g.tabId) !== g) continue;
      const control = g.control !== 0;
      const used = new Set();
      const entry = { tab: g.tabId,
                      site: mask.maskText(g.origin, used),
                      title: mask.maskText(title, used),
                      clicks: control, control: control };
      out.push(Object.assign(entry, replacementFields(used, budget)));
    }
    return { ok: true, result: out };
  }
  const g = grants.get(msg.tab);
  if (!g) {
    return { ok: false, error:
      'No access to this tab. Call list_tabs to see the shared tabs.' };
  }
  if (msg.op === 'read') {
    let offset = 0;
    if (msg.offset !== undefined) {
      if (!Number.isInteger(msg.offset) || msg.offset < 0) {
        return { ok: false, error: 'Bad offset.' };
      }
      offset = msg.offset;
    }
    if (offset === 0) {
      const r = await inject(g.tabId, readDocument, [g.origin]);
      if (grants.get(g.tabId) !== g) {
        return { ok: false, error: 'Access to this tab was turned off.' };
      }
      if (!r || !r.ok) {
        return { ok: false, error: (r && r.error === 'not-ready')
          ? 'The page is still loading. Try again in a moment.'
          : 'Cannot read this page right now.' };
      }
      const used = new Set();
      const snap = { html: mask.maskHtml(r.html, used),
                     site: mask.maskText(g.origin, used),
                     truncated: !!r.truncated };
      g.snapshot = Object.assign(snap, replacementFields(used));
    }
    const snap = g.snapshot;
    if (snap === null || offset > snap.html.length) {
      return { ok: false, error:
        'The page has changed. Read it again from the start.' };
    }
    const part = utf8Slice(snap.html, offset, CHUNK_BYTES);
    g.lastReadAt = Date.now();
    /* Every chunk repeats the same snapshot's masked site and its
     * whole placeholder list — the metadata is per snapshot, not
     * per chunk. */
    return { ok: true,
      result: Object.assign({}, snap,
        { html: part.text, next: part.done ? null : part.next }) };
  }
  if (msg.op === 'screenshot') {
    if (!g.screenshot) {
      return { ok: false, error:
        'Screenshots are not allowed for this tab. The user can allow them in the extension popup.' };
    }
    const off = 'Access to this tab was turned off.';
    let tab = null;
    try { tab = await browser.tabs.get(g.tabId); } catch (e) {}
    if (!tab || grants.get(g.tabId) !== g ||
        originOf(tab.url || '') !== g.origin) {
      return { ok: false, error: off };
    }
    const canInactive = typeof browser.tabs.captureTab === 'function';
    if (!canInactive && !tab.active) {
      return { ok: false, error: 'Only the active tab can be captured.' };
    }
    let held = false;
    try {
      held = await browser.permissions.contains(
        { origins: [g.pattern] });
    } catch (e) {}
    if (!held || grants.get(g.tabId) !== g || !g.screenshot) {
      return { ok: false, error: off };
    }
    /* Width guess from the tab's CSS viewport; the first capture is
     * measured and retried once with a corrected scale (or lower
     * quality when the jpeg alone is too heavy). */
    const widthCss = tab.width > 0 ? tab.width : 0;
    let scale = widthCss ? Math.min(1, SHOT_MAX_WIDTH / widthCss) : null;
    let quality = 70;
    let url = null, dims = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        url = await shotCapture(tab, scale, quality);
      } catch (e) {
        return { ok: false, error: 'Cannot capture this tab right now.' };
      }
      dims = url ? await shotSize(url) : null;
      const b64len = url ? url.length - url.indexOf(',') - 1 : 0;
      if (!dims || !dims.width || !dims.height) {
        return { ok: false, error: 'Cannot capture this tab right now.' };
      }
      const wide = dims.width > SHOT_MAX_WIDTH;
      const big = b64len > SHOT_MAX_B64;
      if (!wide && !big) break;
      if (attempt === 1) {
        return { ok: false, error: 'The screenshot is too large.' };
      }
      scale = (scale === null ? 1 : scale) *
        (wide ? (SHOT_MAX_WIDTH / dims.width) * 0.95 : 1) * (big ? 0.6 : 1);
      if (big) quality = 45;
      url = null;
    }
    /* The capture await is a race window: nothing may have been
     * revoked nor the tab navigated while it ran. */
    let after = null;
    try { after = await browser.tabs.get(g.tabId); } catch (e) {}
    if (!after || grants.get(g.tabId) !== g || !g.screenshot ||
        originOf(after.url || '') !== g.origin) {
      return { ok: false, error: off };
    }
    return { ok: true, result: {
      image: url.slice(url.indexOf(',') + 1),
      mimeType: 'image/jpeg',
      width: dims.width,
      height: dims.height } };
  }
  /* Management: all five ops need the same control flag. The grant
   * generation is rechecked around the inject so nothing released or
   * started after a revoke. The op name goes to the page as-is; an
   * unknown op never reaches an inject. */
  const sub = ['targets', 'click', 'fields', 'fill', 'scroll']
    .indexOf(msg.op) >= 0 ? msg.op : null;
  if (sub) {
    const clicky = msg.op === 'targets' || msg.op === 'click';
    if (!g.control) {
      return { ok: false, error: clicky
        ? 'Clicking is not allowed in this tab. The user can allow it in the extension popup.'
        : 'Managing this tab is not allowed. The user can allow it in the extension popup.' };
    }
    const off = 'Management was turned off.';
    let arg = null, text = null;
    if (msg.op === 'click' || msg.op === 'fill') {
      if (typeof msg.target !== 'string' || !msg.target ||
          msg.target.length > 512) {
        return { ok: false, error: clicky
          ? 'This target is no longer valid. Call list_click_targets again.'
          : 'This target is no longer valid. Call list_fields again.' };
      }
      arg = msg.target;
    }
    if (msg.op === 'fill') {
      if (typeof msg.text !== 'string' ||
          Array.from(msg.text).length > 4096) {
        return { ok: false, error: 'Bad text.' };
      }
      text = msg.text;
    }
    if (msg.op === 'scroll') {
      if (msg.direction !== 'up' && msg.direction !== 'down') {
        return { ok: false, error: 'Bad direction.' };
      }
      arg = msg.direction;
    }
    const gen = g.control;
    let held = false;
    try {
      held = await browser.permissions.contains(
        { origins: [g.pattern] });
    } catch (e) {}
    if (!held || grants.get(g.tabId) !== g || g.control !== gen) {
      return { ok: false, error: clicky
        ? 'Clicking was turned off.' : off };
    }
    const r = await inject(g.tabId, interact,
                           [g.origin, gen, sub, arg, text]);
    if (msg.op === 'targets' || msg.op === 'fields') {
      /* Lists carry ids minted under this generation: release them
       * only if the grant is still exactly ours. A dispatched action
       * below instead reports what it did — a valid click may itself
       * navigate and drop the grant before executeScript returns. */
      if (grants.get(g.tabId) !== g || g.control !== gen) {
        return { ok: false, error: clicky
          ? 'Clicking was turned off.' : off };
      }
      if (!r || !r.ok) {
        return { ok: false, error: clicky
          ? 'Cannot list buttons and links right now.'
          : 'Cannot list fields right now.' };
      }
      const list = Array.isArray(r.targets) ? r.targets : [];
      const used = new Set();
      const res = {
        site: mask.maskText(g.origin, used),
        targets: list.map((t) => ({ id: t.id, kind: t.kind,
                                    label: mask.maskText(t.label,
                                                         used) })),
        truncated: !!r.truncated };
      return { ok: true,
               result: Object.assign(res, replacementFields(used)) };
    }
    if (!r || !r.ok) {
      const stale = clicky
        ? 'This target is no longer valid. Call list_click_targets again.'
        : 'This target is no longer valid. Call list_fields again.';
      return { ok: false, error: (r && r.error === 'stale')
        ? stale
        : (msg.op === 'click' ? 'Cannot click right now.'
          : (msg.op === 'fill' ? 'Cannot fill this field right now.'
             : 'Cannot scroll right now.')) };
    }
    g.snapshot = null;    // the action may have changed the page
    if (msg.op === 'click') {
      await settle(g.tabId);
      return { ok: true, result: { clicked: true } };
    }
    if (msg.op === 'fill') {
      return { ok: true, result: { filled: true } };
    }
    return { ok: true, result: { scrolled: !!r.scrolled } };
  }
  return { ok: false, error: 'Unknown request.' };
}
