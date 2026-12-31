/* Shared test helpers: a minimal fake DOM and vm loaders for the
 * self-contained injected functions. No external deps. */
import vm from 'node:vm';
import fs from 'node:fs';
import crypto from 'node:crypto';

export const EXT_DIR = new URL('../../extension/', import.meta.url);

export const HTML_NS = 'http://www.w3.org/1999/xhtml';
export const SVG_NS = 'http://www.w3.org/2000/svg';

export function text(v) {
  return { nodeType: 3, nodeValue: String(v), childNodes: [] };
}

export function comment(v) {
  return { nodeType: 8, nodeValue: String(v), childNodes: [] };
}

/* Minimal matcher for the selectors the injected code uses:
 * 'tag', '[attr]', '[attr="v"]' and the same with a tag prefix. */
export function matchSel(node, sel) {
  const m = /^([a-zA-Z]+)?(?:\[([a-zA-Z-]+)(?:="([^"]*)")?\])?$/
    .exec(sel);
  if (!m) return false;
  const [, tag, attr, val] = m;
  if (!tag && !attr) return false;
  if (tag && node.localName !== tag.toLowerCase()) return false;
  if (attr) {
    const v = node.getAttribute(attr);
    if (v === null) return false;
    if (val !== undefined && v !== val) return false;
  }
  return true;
}

function firstMatch(root, sel) {
  const parts = sel.split(',').map((s) => s.trim());
  let found = null;
  (function walk(n) {
    if (found || !n) return;
    if (n.nodeType === 1 && parts.some((p) => matchSel(n, p))) {
      found = n;
      return;
    }
    for (const k of n.childNodes || []) walk(k);
  })(root);
  return found;
}

export function el(tag, attrs, kids, { ns = HTML_NS } = {}) {
  const node = {
    nodeType: 1,
    namespaceURI: ns,
    tagName: tag.toUpperCase(),
    localName: String(tag).toLowerCase(),
    attributes: Object.entries(attrs || {}).map(
      ([name, value]) => ({ name, value: String(value) })),
    childNodes: kids || [],
    isConnected: true,
    ownerDocument: null,
    clicks: [],
    click() { node.clicks.push(1); },
    getAttribute(name) {
      for (const a of node.attributes) {
        if (a.name === name) return a.value;
      }
      return null;
    },
    setAttribute(name, value) {
      value = String(value);
      for (const a of node.attributes) {
        if (a.name === name) { a.value = value; return; }
      }
      node.attributes.push({ name, value });
    },
    appendChild(k) {
      k.parentNode = node;
      node.childNodes.push(k);
      return k;
    },
    remove() {
      const p = node.parentNode;
      if (p && p.childNodes) {
        const i = p.childNodes.indexOf(node);
        if (i >= 0) p.childNodes.splice(i, 1);
      }
      node.isConnected = false;
    },
    /* ':disabled' covers the element itself and a disabled FIELDSET
     * ancestor */
    matches(sel) {
      if (sel !== ':disabled') return false;
      let n = node;
      let hops = 0;
      while (n && n.nodeType === 1 && hops++ < 64) {
        const dis = n.attributes.some((a) => a.name === 'disabled');
        if (n === node) {
          if (dis) return true;
        } else if (n.localName === 'fieldset' && dis) return true;
        n = n.parentNode;
      }
      return false;
    },
    closest(sel) {
      let n = node;
      while (n) {
        if (n.nodeType === 1 && matchSel(n, sel)) return n;
        n = n.parentNode;
      }
      return null;
    },
    querySelector(sel) { return firstMatch(node, sel); },
    getRootNode() { return node.ownerDocument; },
    getBoundingClientRect() {
      return node.rect ||
        { x: 0, y: 0, top: 0, left: 0, width: 10, height: 10 };
    },
  };
  node.value = node.localName === 'input'
    ? (node.getAttribute('value') || '') : '';
  Object.defineProperty(node, 'maxLength', { get() {
    if (node.localName !== 'input' &&
        node.localName !== 'textarea') return -1;
    const v = parseInt(node.getAttribute('maxlength'), 10);
    return v >= 0 ? v : -1;
  } });
  Object.defineProperty(node, 'isContentEditable', { get() {
    let n = node;
    while (n) {
      if (n.nodeType === 1 &&
          n.getAttribute('contenteditable') === 'true') return true;
      n = n.parentNode;
    }
    return false;
  } });
  /* Native el.labels: <label for=id> and wrapping labels, in tree
   * order. */
  Object.defineProperty(node, 'labels', { get() {
    const out = [];
    const d = node.ownerDocument;
    if (!d || (node.localName !== 'input' &&
               node.localName !== 'textarea')) return out;
    const id = node.getAttribute('id');
    const anc = [];
    let a = node.parentNode;
    while (a) { anc.push(a); a = a.parentNode; }
    (function walk(n) {
      if (n.nodeType === 1 && n.localName === 'label' &&
          ((id && n.getAttribute('for') === id) ||
           anc.indexOf(n) >= 0)) out.push(n);
      for (const k of n.childNodes || []) walk(k);
    })(d.documentElement);
    return out;
  } });
  node.id = node.getAttribute('id') || '';
  node.type = node.localName === 'input'
    ? (node.getAttribute('type') || 'text') : '';
  node.events = [];
  node.listeners = {};
  node.addEventListener = (t, f) => {
    (node.listeners[t] = node.listeners[t] || []).push(f);
  };
  node.dispatchEvent = (ev) => {
    node.events.push(ev.type);
    let n = node;
    do {
      for (const f of (n.listeners || {})[ev.type] || []) f(ev);
      if (!ev.bubbles) break;
      n = n.parentNode;
    } while (n);
    return true;
  };
  Object.defineProperty(node, 'innerText', { get() {
    let s = '';
    (function w(n) {
      for (const k of n.childNodes) {
        if (k.nodeType === 3) s += k.nodeValue;
        else if (k.nodeType === 1) w(k);
      }
    })(node);
    return s;
  } });
  if (node.localName === 'a') {
    const resolve = () => {
      try {
        const base = (node.ownerDocument && node.ownerDocument.baseURI) || '';
        return new URL(node.getAttribute('href'), base);
      } catch (e) { return null; }
    };
    Object.defineProperty(node, 'href',
      { get() { const u = resolve(); return u ? u.href : ''; } });
    Object.defineProperty(node, 'protocol',
      { get() { const u = resolve(); return u ? u.protocol : ''; } });
  }
  for (const k of node.childNodes) {
    if (k && typeof k === 'object') k.parentNode = node;
  }
  return node;
}

/* Build a document rooted at <html><head/><body>kids</body></html>. */
export function doc(url, bodyKids, { readyState = 'complete',
    headKids = [], designMode = 'off', htmlAttrs = {},
    bodyAttrs = {} } = {}) {
  const d = {
    documentElement: el('HTML', htmlAttrs, [
      el('HEAD', {}, headKids),
      el('BODY', bodyAttrs, bodyKids),
    ]),
    readyState,
    designMode,
    baseURI: url,
    contentType: 'text/html',
  };
  d.documentElement.parentNode = d;
  d.head = d.documentElement.childNodes[0];
  d.body = d.documentElement.childNodes[1];
  d.createElement = (tag) => {
    const n = el(tag);
    n.ownerDocument = d;
    return n;
  };
  (function own(n) {
    if (n && n.nodeType === 1) {
      n.ownerDocument = d;
      for (const k of n.childNodes || []) own(k);
    }
  })(d.documentElement);
  d.querySelector = (sel) => firstMatch(d.documentElement, sel);
  d.querySelectorAll = (sel) => {
    const parts = sel.split(',').map((s) => s.trim());
    const out = [];
    (function walk(n) {
      if (n.nodeType === 1 && parts.some((p) => matchSel(n, p))) {
        out.push(n);
      }
      for (const k of n.childNodes || []) walk(k);
    })(d.documentElement);
    return out;
  };
  return d;
}

/* A fresh "isolated world": its own globalThis, so injected stores
 * (__ftmTargets) live exactly where the real ones would. */
export function docContext(url, bodyKids, opts) {
  opts = opts || {};
  const loc = new URL(url);
  loc.assigned = null;
  loc.assign = (u) => { loc.assigned = u; };
  const valueProto = {};
  Object.defineProperty(valueProto, 'value', {
    set(v) { this.__filled = String(v); },
  });
  const sandbox = {
    document: doc(url, bodyKids, opts),
    location: loc,
    crypto: { getRandomValues: (a) => crypto.randomFillSync(a) },
    TextEncoder,
    URL,
    Event: class Event {
      constructor(type, o) {
        this.type = type;
        this.bubbles = !!(o && o.bubbles);
      }
    },
    HTMLInputElement: { prototype: valueProto },
    HTMLTextAreaElement: { prototype: valueProto },
    innerHeight: opts.innerHeight === undefined
      ? 1000 : opts.innerHeight,
    scrollY: opts.scrollY === undefined ? 0 : opts.scrollY,
    __timers: [],
    setTimeout: (f) => (sandbox.__timers.push(f),
                        sandbox.__timers.length),
    clearTimeout: (id) => { sandbox.__timers[id - 1] = null; },
    __winListeners: {},
    addEventListener: (t, f) => {
      (sandbox.__winListeners[t] =
        sandbox.__winListeners[t] || []).push(f);
    },
    __fire: (t) => {
      for (const f of sandbox.__winListeners[t] || []) f({ type: t });
    },
    getComputedStyle: (elm) => elm.computedStyle ||
      { display: 'inline', visibility: 'visible',
        pointerEvents: 'auto' },
  };
  sandbox.scrollBy = (o) => {
    const max = opts.maxScroll === undefined
      ? Infinity : opts.maxScroll;
    sandbox.scrollY = Math.min(
      Math.max(0, sandbox.scrollY + (o.top || 0)), max);
  };
  return vm.createContext(sandbox);
}

export function loadScript(ctx, name) {
  const src = fs.readFileSync(new URL(name, EXT_DIR), 'utf8');
  vm.runInContext(src, ctx, { filename: name });
}

export function callSanitizer(ctx, origin) {
  loadScript(ctx, 'document.js');
  return vm.runInContext(
    `readDocument(${JSON.stringify(origin)})`, ctx);
}

export function loadClicks(ctx) {
  loadScript(ctx, 'clicks.js');
}

export function callInteract(ctx, origin, controlId, op, arg, text) {
  loadClicks(ctx);
  return vm.runInContext(
    `interact(${JSON.stringify(origin)}, ${JSON.stringify(controlId)}, ` +
    `${JSON.stringify(op)}, ${JSON.stringify(arg === undefined ? null : arg)}, ` +
    `${JSON.stringify(text === undefined ? null : text)})`,
    ctx);
}

/* Tiny element fake for popup/words page tests: events, checkbox
 * toggling and a class-based querySelector. */
export function fe(tag) {
  const n = {
    tagName: tag.toUpperCase(), nodeType: 1,
    children: [], listeners: {},
    textContent: '', value: '', placeholder: '', type: '',
    checked: false, disabled: false, hidden: false, open: false,
    className: '', parentNode: null,
    append(...kids) {
      for (const k of kids) { k.parentNode = n; n.children.push(k); }
    },
    remove() {
      if (n.parentNode) {
        const i = n.parentNode.children.indexOf(n);
        if (i >= 0) n.parentNode.children.splice(i, 1);
      }
    },
    setAttribute(k, v) { n['__' + k] = String(v); },
    getAttribute(k) {
      return n['__' + k] === undefined ? null : n['__' + k];
    },
    addEventListener(t, f) {
      (n.listeners[t] = n.listeners[t] || []).push(f);
    },
    dispatch(t) {
      const ev = { preventDefault() { ev.pd = true; } };
      for (const f of n.listeners[t] || []) f(ev);
      return ev;
    },
    click() {
      if (n.type === 'checkbox') n.checked = !n.checked;
      return n.dispatch('click');
    },
    querySelector(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      let found = null;
      (function w(node) {
        for (const k of node.children) {
          if (found) return;
          if (cls && k.className === cls) { found = k; return; }
          w(k);
        }
      })(n);
      return found;
    },
  };
  return n;
}
