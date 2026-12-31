/* Sanitizer injected into the granted tab's ISOLATED world.
 *
 * readDocument must stay fully self-contained: scripting.executeScript
 * serializes the function source, so every helper is nested inside it.
 * It never mutates the page, never runs page JS, never uses eval or
 * network, and returns only JSON-safe data. A non-complete document
 * answers 'not-ready'; on success it returns a filtered HTML snapshot
 * of the main document's light DOM.
 */
function readDocument(expectedOrigin) {
  'use strict';

  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const MAX_BYTES = 512 * 1024;
  const MAX_NODES = 20000;
  const MAX_DEPTH = 64;
  const MAX_ATTRS = 64;
  const MAX_ATTR_VALUE = 4096;

  function fail(code) {
    return { ok: false, error: code };
  }

  if (typeof expectedOrigin !== 'string' || expectedOrigin.length === 0) {
    return fail('bad-origin-arg');
  }
  if (typeof document === 'undefined' || !document || !document.documentElement) {
    return fail('no-document');
  }
  if (typeof location === 'undefined' || !location) return fail('no-location');
  if (location.protocol !== 'http:' && location.protocol !== 'https:') {
    return fail('bad-scheme');
  }
  if (location.origin !== expectedOrigin) return fail('origin-mismatch');
  if (document.readyState !== 'complete') {
    return { ok: false, error: 'not-ready', readyState: document.readyState };
  }

  const owns = function (obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  };
  const SKIP = {
    HEAD: 1, SCRIPT: 1, STYLE: 1, TEMPLATE: 1, NOSCRIPT: 1, IFRAME: 1,
    FRAME: 1, FRAMESET: 1, OBJECT: 1, EMBED: 1, APPLET: 1, SVG: 1, MATH: 1,
    LINK: 1, META: 1, BASE: 1, TITLE: 1, PLAINTEXT: 1, XMP: 1
  };
  const VOID = {
    AREA: 1, BASE: 1, BR: 1, COL: 1, EMBED: 1, HR: 1, IMG: 1, INPUT: 1,
    LINK: 1, META: 1, PARAM: 1, SOURCE: 1, TRACK: 1, WBR: 1
  };
  const EMPTY_FORM = { TEXTAREA: 1, SELECT: 1, DATALIST: 1 };
  const FORM_FIELD = {
    FORM: 1, INPUT: 1, TEXTAREA: 1, SELECT: 1, BUTTON: 1, OPTION: 1,
    OPTGROUP: 1, DATALIST: 1
  };
  const GLOBAL_ATTRS = {
    id: 1, class: 1, role: 1, alt: 1, title: 1, lang: 1, dir: 1,
    hidden: 1
  };
  const ARIA_ATTRS = {
    'aria-label': 1, 'aria-labelledby': 1, 'aria-describedby': 1
  };
  const PER_TAG_ATTRS = {
    TABLE: { summary: 1 },
    TD: { colspan: 1, rowspan: 1, headers: 1 },
    TH: { colspan: 1, rowspan: 1, headers: 1, scope: 1, abbr: 1 },
    COL: { span: 1 },
    COLGROUP: { span: 1 },
    LABEL: { for: 1 },
    OL: { start: 1, reversed: 1 },
    LI: { value: 1 },
    INPUT: { type: 1 },
    BUTTON: { type: 1 }
  };

  let base = expectedOrigin + '/';
  try {
    if (typeof document.baseURI === 'string' && document.baseURI) {
      base = document.baseURI;
    }
  } catch (e) { /* keep fallback */ }

  const wholeDocEditable = document.designMode === 'on';
  const encoder = new TextEncoder();
  const parts = [];
  const openTags = [];      // lowercased tag names still needing a close
  let closeBytes = 0;       // bytes reserved for those close tags
  const warnings = { 'residual-secrets-possible': 1 };
  let outBytes = 0;
  let visited = 0;
  let truncated = false;
  let stopped = false;

  function esc(cp) {
    if (cp === 0x26) return '&amp;';
    if (cp === 0x3C) return '&lt;';
    if (cp === 0x3E) return '&gt;';
    return null;
  }
  function escAttr(cp) {
    if (cp === 0x22) return '&quot;';
    return esc(cp);
  }
  function utf8Cost(cp) {
    return cp <= 0x7F ? 1 : (cp <= 0x7FF ? 2 : (cp <= 0xFFFF ? 3 : 4));
  }

  /* Incremental escaping with a byte budget: keeps a useful prefix and
   * never builds an unbounded intermediate string. */
  function escapedFit(v, escapeFn, budget) {
    let out = '';
    let cost = 0;
    let i = 0;
    let fitAll = true;
    while (i < v.length) {
      const cp = v.codePointAt(i);
      const w = cp > 0xFFFF ? 2 : 1;
      const e = escapeFn(cp);
      const piece = e !== null ? e : v.slice(i, i + w);
      const n = e !== null ? e.length : utf8Cost(cp);
      if (cost + n > budget) { fitAll = false; break; }
      out += piece;
      cost += n;
      i += w;
    }
    return { text: out, bytes: cost, fitAll: fitAll };
  }

  function emitRaw(s, n) {
    if (stopped) return false;
    if (outBytes + n + closeBytes > MAX_BYTES) {
      truncated = true;
      stopped = true;
      return false;
    }
    parts.push(s);
    outBytes += n;
    return true;
  }
  /* Open-tag emit: the prospective close tag's bytes count toward the
   * cap BEFORE anything is appended, so the output can never end a byte
   * over budget. */
  function emitOpen(s, tag) {
    if (stopped) return false;
    const n = encoder.encode(s).length;
    const cl = tag.length + 3;           // '</' + tag + '>' is ASCII
    if (outBytes + n + closeBytes + cl > MAX_BYTES) {
      truncated = true;
      stopped = true;
      return false;
    }
    parts.push(s);
    outBytes += n;
    openTags.push(tag.toLowerCase());
    closeBytes += cl;
    return true;
  }
  function emit(s) {
    return emitRaw(s, encoder.encode(s).length);
  }
  function emitText(v) {
    if (stopped) return;
    const budget = MAX_BYTES - outBytes - closeBytes;
    const r = escapedFit(v, esc, budget);
    if (!r.fitAll) {
      warnings['oversized-content'] = 1;
      truncated = true;
      stopped = true;
    }
    if (r.bytes) { parts.push(r.text); outBytes += r.bytes; }
  }
  /* Close tags always fit: their bytes were reserved when the tag
   * opened. */
  function emitCloseTag() {
    const t = openTags.pop();
    const s = '</' + t + '>';
    parts.push(s);
    outBytes += s.length;
    closeBytes -= s.length;
  }
  function cleanHref(raw) {
    let u;
    try {
      u = new URL(raw, base);
    } catch (e) {
      return null;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const path = u.pathname || '/';
    if (u.origin === expectedOrigin) return path;
    return u.origin + path;
  }
  function attrAllowed(tag, name) {
    const n = String(name).toLowerCase();
    if (!n) return false;
    if (n.indexOf('on') === 0) return false;
    if (n.indexOf('data-') === 0) return false;
    if (owns(ARIA_ATTRS, n)) return true;
    if (n === 'href') return tag === 'A' || tag === 'AREA';
    if (owns(GLOBAL_ATTRS, n)) return true;
    if (owns(PER_TAG_ATTRS, tag) && owns(PER_TAG_ATTRS[tag], n)) return true;
    if (n === 'name' && !owns(FORM_FIELD, tag)) return true;
    return false;
  }

  function openTagFor(el, tag) {
    let s = '<' + tag.toLowerCase();
    const attrs = el.attributes;
    if (!attrs) return s + '>';
    let seen = 0;
    for (let i = 0; i < attrs.length; i++) {
      const a = attrs[i];
      if (!a || typeof a.name !== 'string') continue;
      if (!attrAllowed(tag, a.name)) continue;
      if (seen >= MAX_ATTRS) {
        /* a safety cap shortened the record */
        truncated = true;
        warnings['oversized-content'] = 1;
        break;
      }
      seen++;
      const n = a.name.toLowerCase();
      let v = (typeof a.value === 'string') ? a.value : '';
      if (v.length > MAX_ATTR_VALUE) {
        /* never parse an oversized href; other values are shortened
         * and the record flagged */
        if (n === 'href') {
          truncated = true;
          warnings['oversized-content'] = 1;
          continue;
        }
        v = v.slice(0, MAX_ATTR_VALUE);
        truncated = true;
        warnings['oversized-content'] = 1;
      }
      if (n === 'href') {
        const clean = cleanHref(v);
        if (clean === null) continue;
        v = clean;
      }
      const r = escapedFit(v, escAttr, MAX_ATTR_VALUE * 8);
      if (!r.fitAll) {
        truncated = true;
        warnings['oversized-content'] = 1;
      }
      s += ' ' + n + '="' + r.text + '"';
    }
    return s + '>';
  }

  function visit(el, tag, depth) {
    if (depth > MAX_DEPTH) {
      truncated = true;
      stopped = true;
      return;
    }
    let editable = wholeDocEditable;
    const attrs = el.attributes;
    if (attrs) {
      for (let i = 0; i < attrs.length; i++) {
        const a = attrs[i];
        if (!a) continue;
        if (a.name === 'contenteditable' && a.value !== 'false') {
          editable = true;
        }
        if (tag === 'INPUT' && a.name === 'type') {
          const t = String(a.value).toLowerCase();
          if (t === 'password') warnings['password-field'] = 1;
          if (t === 'hidden') warnings['hidden-input'] = 1;
        }
      }
    }
    if (owns(VOID, tag)) {
      /* void tags have no close to reserve */
      const s = openTagFor(el, tag);
      emitRaw(s, encoder.encode(s).length);
      return;
    }
    if (!emitOpen(openTagFor(el, tag), tag)) return;
    if (owns(EMPTY_FORM, tag) || editable) {
      if (editable) warnings['editable-content'] = 1;
      emitCloseTag();
      return;
    }
    const kids = el.childNodes;
    if (kids) {
      for (let i = 0; i < kids.length; i++) {
        walk(kids[i], depth + 1);
        if (stopped) break;
      }
    }
    if (!stopped) emitCloseTag();
  }

  function walk(node, depth) {
    if (stopped || !node) return;
    visited++;
    if (visited > MAX_NODES) {
      truncated = true;
      stopped = true;
      return;
    }
    if (node.nodeType === 3) {
      const v = node.nodeValue;
      if (typeof v === 'string' && v.length) emitText(v);
      return;
    }
    if (node.nodeType !== 1) return;
    /* Foreign content (SVG, MathML, other namespaces) is excluded
     * entirely: tag filters are meaningless outside HTML. */
    if (node.namespaceURI !== HTML_NS) return;
    let tag = node.localName;
    if (typeof tag !== 'string' || !tag) tag = node.tagName;
    if (typeof tag !== 'string' || !tag) return;
    tag = tag.toUpperCase();
    if (owns(SKIP, tag)) return;
    visit(node, tag, depth);
  }

  walk(document.documentElement, 0);

  while (openTags.length) emitCloseTag();

  return {
    ok: true,
    origin: location.origin,
    html: parts.join(''),
    truncated: truncated,
    warnings: Object.keys(warnings),
    visited: visited,
    bytes: outBytes
  };
}

/* Exported for the Node test harness; harmless in the background page. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { readDocument };
}
