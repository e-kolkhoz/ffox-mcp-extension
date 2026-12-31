/* Injected target lists + management actions for the granted tab.
 *
 * interact must stay fully self-contained: executeScript serializes it
 * into the tab's ISOLATED world, so the stored list lives in a global
 * the page cannot see. Every list call replaces the store; every
 * action attempt reaching this script clears it first, so one list
 * permits one action. `controlId` is the background's grant
 * generation: a batch from a bfcache-revived page or an older grant
 * fails the check even if the DOM looks the same.
 */
function interact(expectedOrigin, controlId, op, arg, text) {
  'use strict';

  if (typeof expectedOrigin !== 'string' || !expectedOrigin ||
      typeof location === 'undefined' || !location ||
      location.origin !== expectedOrigin) {
    return { ok: false, error: 'origin-mismatch' };
  }

  const FIELD_TYPES = { text: 1, search: 1, email: 1, tel: 1, url: 1 };
  const AUTOCOMPLETE_DENY = /^(?:username|current-password|new-password|one-time-code|cc-.+)$/;
  const norm = (v) => String(v == null ? '' : v)
    .replace(/\s+/g, ' ').trim();

  function isField(el) {
    if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      return false;
    }
    if (el.localName === 'textarea') return true;
    return el.localName === 'input' &&
      Object.prototype.hasOwnProperty.call(FIELD_TYPES, el.type);
  }

  /* Shared visibility/attachment checks; usableClick and usableField
   * add their own on top. Called before reading labels, both when
   * listing and when executing an action. */
  function usable(el) {
    if (!el || el.isConnected !== true) return false;
    if (el.getRootNode() !== document) return false;
    if (el.matches(':disabled')) return false;
    if (el.getAttribute('aria-disabled') === 'true') return false;
    if (el.closest('[inert]')) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility !== 'visible' || cs.pointerEvents === 'none') {
      return false;
    }
    if (el.localName === 'a') {
      if (el.protocol !== 'http:' && el.protocol !== 'https:') {
        return false;
      }
      if (el.getAttribute('download') !== null) return false;
    }
    return true;
  }

  function usableClick(el) {
    if (el.isContentEditable) return false;
    /* Only real button inputs are click targets; a text/password/etc
     * input with role=button is neither listed nor executed. */
    if (el.localName === 'textarea') return false;
    if (el.localName === 'input' &&
        el.type !== 'submit' && el.type !== 'button') return false;
    return usable(el);
  }

  function usableField(el) {
    if (!isField(el)) return false;
    if (el.getAttribute('readonly') !== null ||
        el.getAttribute('aria-readonly') === 'true') return false;
    if (el.isContentEditable) return false;
    const ac = el.getAttribute('autocomplete');
    if (ac) {
      for (const tok of ac.toLowerCase().split(/\s+/)) {
        if (AUTOCOMPLETE_DENY.test(tok)) return false;
      }
    }
    return usable(el);
  }

  /* An associated <label> may be used only when its own markup is
   * plain text: no nested fields, nothing editable, and it must be
   * rendered. Field values are never read. */
  function safeLabelText(lab) {
    if (!lab || lab.isContentEditable) return '';
    if (lab.querySelector('textarea') || lab.querySelector('select') ||
        lab.querySelector('[contenteditable]')) return '';
    const r = lab.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return '';
    const cs = getComputedStyle(lab);
    if (cs.visibility !== 'visible') return '';
    return norm(lab.innerText);
  }

  /* Labels for fields: aria-label, then native associated labels,
   * then placeholder/title/id, then a generic word. Each candidate is
   * normalized first so a blank one does not suppress the fallback. */
  function labelOfField(el) {
    let s = norm(el.getAttribute('aria-label'));
    if (!s && el.labels) {
      for (const lab of el.labels) {
        s = safeLabelText(lab);
        if (s) break;
      }
    }
    if (!s) s = norm(el.getAttribute('placeholder'));
    if (!s) s = norm(el.getAttribute('title'));
    if (!s) s = norm(el.id);
    if (!s) s = 'field';
    return s.length > 120 ? s.slice(0, 120) : s;
  }

  function labelOf(el) {
    let s = norm(el.getAttribute('aria-label'));
    if (!s) s = norm(el.innerText);
    /* Only real button inputs may lend their caption; a role=button
     * input must never leak an editable or password value. */
    if (!s && el.localName === 'input' &&
        (el.type === 'button' || el.type === 'submit')) {
      s = norm(el.value);
    }
    if (!s) s = norm(el.getAttribute('title'));
    if (!s) {
      const img = el.querySelector('img[alt]');
      if (img) s = norm(img.getAttribute('alt'));
    }
    return s.length > 120 ? s.slice(0, 120) : s;
  }

  if (op === 'targets' || op === 'fields') {
    const forFields = op === 'fields';
    const ok = forFields ? usableField : usableClick;
    const found = document.querySelectorAll(forFields
      ? 'textarea, input'
      : 'a[href], button, [role="button"],' +
        ' input[type="submit"], input[type="button"]');
    const buf = new Uint8Array(8);
    crypto.getRandomValues(buf);
    let batch = '';
    for (const b of buf) batch += (b % 36).toString(36);
    const items = [];
    const targets = [];
    let truncated = false;
    for (const el of found) {
      if (!ok(el)) continue;
      const label = forFields ? labelOfField(el) : labelOf(el);
      if (!label) continue;
      items.push({ el: el, label: label, type: el.type || '' });
      targets.push({ id: batch + ':' + (items.length - 1),
                     kind: forFields ? 'field'
                                     : (el.localName === 'a'
                                        ? 'link' : 'button'),
                     label: label });
      if (targets.length >= 200) { truncated = true; break; }
    }
    globalThis.__ftmTargets = { batch: batch, controlId: controlId,
                                op: op, items: items };
    return { ok: true, targets: targets, truncated: truncated };
  }

  const store = globalThis.__ftmTargets;
  globalThis.__ftmTargets = null;   // any action uses up the list

  if (op === 'scroll') {
    /* One 90%-viewport step in the top-level document, instant; the
     * site may still lazy-render content below. */
    const y0 = typeof scrollY === 'number' ? scrollY : 0;
    const step = Math.max(1, Math.floor(
      (typeof innerHeight === 'number' ? innerHeight : 0) * 0.9));
    scrollBy({ top: arg === 'down' ? step : -step, left: 0,
               behavior: 'instant' });
    return { ok: true, scrolled: scrollY !== y0 };
  }

  if (controlId !== (store && store.controlId) ||
      (op !== 'click' && op !== 'fill')) {
    return { ok: false, error: 'stale' };
  }
  const item = (store.op === (op === 'click' ? 'targets' : 'fields') &&
      typeof arg === 'string' && arg.slice(0, arg.lastIndexOf(':') + 1)
        === store.batch + ':' &&
      Object.prototype.hasOwnProperty.call(
        store.items, arg.slice(arg.lastIndexOf(':') + 1)))
    ? store.items[arg.slice(arg.lastIndexOf(':') + 1)] : null;
  const okNow = item &&
    (op === 'click' ? usableClick(item.el) : usableField(item.el)) &&
    (item.el.type || '') === item.type &&
    (op === 'click' ? labelOf(item.el) : labelOfField(item.el))
      === item.label;
  if (!item || !okNow) {
    return { ok: false, error: 'stale' };
  }
  const el = item.el;

  if (op === 'click') {
    if (el.localName === 'a') {
      let t = el.getAttribute('target');
      if (t === null) {
        const base = document.querySelector('base[target]');
        t = base ? base.getAttribute('target') : '';
      }
      if (t !== '' && t !== '_self') {
        /* A scripted click cannot open a new tab, and the assistant
         * must stay in the shared tab: navigate it explicitly. */
        location.assign(el.href);
        return { ok: true };
      }
    }
    el.click();
    return { ok: true };
  }

  /* op === 'fill': literal text through the native value setter, then
   * the events a real edit produces; no readback, focus or submit. */
  const multiline = el.localName === 'textarea';
  if (!multiline && /[\r\n]/.test(text)) {
    return { ok: false, error: 'multiline' };
  }
  if (el.maxLength >= 0 && text.length > el.maxLength) {
    return { ok: false, error: 'too-long' };
  }
  const proto = multiline
    ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
  if (el.isConnected === true && el.getRootNode() === document) {
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (el.isConnected === true && el.getRootNode() === document) {
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return { ok: true };
}

/* Exported for the Node test harness; harmless in the background page. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { interact };
}
