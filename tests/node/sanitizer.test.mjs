import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, comment, docContext, callSanitizer, SVG_NS } from './helpers.mjs';

const ORIGIN = 'https://example.com';
const URL_ = 'https://example.com/page?x=1';

function read(kids, opts) {
  const ctx = docContext(URL_, kids, opts);
  return callSanitizer(ctx, ORIGIN);
}

test('structural markup and text survive, escaped', () => {
  const r = read([
    el('h1', {}, [text('Hello')]),
    el('p', {}, [text('a <b> & "c"')]),
    el('div', { id: 'main', class: 'c1' }, [el('span', {}, [text('x')])]),
  ]);
  assert.equal(r.ok, true);
  assert.match(r.html, /<h1>Hello<\/h1>/);
  assert.match(r.html, /a &lt;b&gt; &amp; "c"/);
  assert.match(r.html, /<div id="main" class="c1"><span>x<\/span><\/div>/);
  assert.match(r.html, /^<html><body>.*<\/body><\/html>$/);
});

test('script, style, template, iframe, head and comments are omitted', () => {
  const r = read([
    el('script', {}, [text('alert(1)')]),
    el('style', {}, [text('body{color:red}')]),
    el('template', {}, [el('div', {}, [text('T')])]),
    el('iframe', { src: 'https://x.test/' }, []),
    el('noscript', {}, [text('N')]),
    el('p', {}, [text('keep')]),
    comment('secret-comment'),
  ], { headKids: [
    el('title', {}, [text('Page Title')]),
    el('meta', { name: 'x', content: 'y' }, []),
  ] });
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.html, /alert/);
  assert.doesNotMatch(r.html, /color:red/);
  assert.doesNotMatch(r.html, /iframe/);
  assert.doesNotMatch(r.html, /N<\/noscript>/);
  assert.doesNotMatch(r.html, /Page Title/);
  assert.doesNotMatch(r.html, /secret-comment/);
  assert.match(r.html, /keep/);
});

test('attributes: allowlist kept, handlers/data-*/src/style dropped', () => {
  const r = read([
    el('div', {
      id: 'ok', 'data-token': 'secret', onclick: 'x()', style: 'color:red',
      'aria-label': 'hi', role: 'main',
    }, [text('c')]),
    el('img', { src: 'https://example.com/i.png', alt: 'pic', title: 't' }, []),
  ]);
  assert.equal(r.ok, true);
  assert.match(r.html, /id="ok"/);
  assert.match(r.html, /aria-label="hi"/);
  assert.doesNotMatch(r.html, /data-token/);
  assert.doesNotMatch(r.html, /onclick/);
  assert.doesNotMatch(r.html, /color:red/);
  assert.doesNotMatch(r.html, /i\.png/);
  assert.match(r.html, /<img[^>]*alt="pic"/);
});

test('links: same-origin path only, external origin+path, no query/fragment/userinfo', () => {
  const r = read([
    el('a', { href: '/in?q=1#f' }, [text('in')]),
    el('a', { href: 'https://user:pw@other.com/x?y=1#z' }, [text('out')]),
    el('a', { href: 'javascript:alert(1)' }, [text('js')]),
    el('a', { href: 'mailto:a@b.c' }, [text('mail')]),
    el('a', { href: 'rel/path' }, [text('rel')]),
    el('area', { href: '/area?a=1' }, []),
  ]);
  assert.equal(r.ok, true);
  assert.match(r.html, /<a href="\/in">in<\/a>/);
  assert.match(r.html, /<a href="https:\/\/other\.com\/x">out<\/a>/);
  assert.doesNotMatch(r.html, /user:pw/);
  assert.doesNotMatch(r.html, /y=1/);
  assert.match(r.html, /<a>js<\/a>/);
  assert.match(r.html, /<a>mail<\/a>/);
  assert.match(r.html, /<a href="\/page\/rel\/path"|<a href="\/rel\/path"/);
  assert.match(r.html, /<area href="\/area">/);
});

test('form values stripped; password/hidden flagged without values', () => {
  const r = read([
    el('form', { action: '/s' }, [
      el('input', { type: 'password', name: 'pw', value: 'hunter2' }, []),
      el('input', { type: 'hidden', value: 'tok123' }, []),
      el('input', { type: 'text', name: 'q', value: 'visible' }, []),
      el('textarea', {}, [text('typed secret')]),
      el('select', {}, [el('option', { selected: '1', value: 'v' }, [text('opt')])]),
    ]),
    el('div', { contenteditable: 'true' }, [text('edited secret')]),
  ]);
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.html, /hunter2|tok123|typed secret|edited secret/);
  assert.match(r.html, /<input type="password">/);
  assert.match(r.html, /<input type="hidden">/);
  assert.match(r.html, /<textarea><\/textarea>/);
  assert.match(r.html, /<select><\/select>/);
  assert.ok(r.warnings.includes('password-field'));
  assert.ok(r.warnings.includes('hidden-input'));
  assert.ok(r.warnings.includes('editable-content'));
  assert.ok(r.warnings.includes('residual-secrets-possible'));
  assert.doesNotMatch(r.html, /value=/);
  assert.doesNotMatch(r.html, /name="pw"/);
});

test('hidden ordinary content is kept', () => {
  const r = read([
    el('div', { hidden: '' }, [text('hidden text')]),
    el('span', { style: 'display:none' }, [text('styled')]),
  ]);
  assert.equal(r.ok, true);
  assert.match(r.html, /hidden text/);
  assert.match(r.html, /styled/);
});

test('origin, readyState and argument guards', () => {
  const ctx = docContext(URL_, [text('x')]);
  assert.equal(callSanitizer(ctx, 'https://other.com').error,
               'origin-mismatch');
  assert.equal(callSanitizer(ctx, null).error, 'bad-origin-arg');
  assert.equal(callSanitizer(ctx, ORIGIN).ok, true);

  const loading = docContext(URL_, [text('x')], { readyState: 'loading' });
  const lp = callSanitizer(loading, ORIGIN);
  assert.equal(lp.ok, false);
  assert.equal(lp.error, 'not-ready');
  assert.equal(lp.readyState, 'loading');
});

test('512 KiB cap is exact: closes included, flag and prefix kept', () => {
  const big = 'x'.repeat(600 * 1024);
  const r = read([el('div', {}, [el('p', {}, [text(big)])])]);
  assert.equal(r.ok, true);
  assert.equal(r.truncated, true);
  const bytes = new TextEncoder().encode(r.html).length;
  assert.ok(bytes <= 512 * 1024, `output ${bytes} exceeds hard cap`);
  assert.ok(bytes > 512 * 1024 - 4096, 'uses most of the budget');
  assert.match(r.html, /<\/p><\/div><\/body><\/html>$/,
    'all open tags are closed inside the cap');
  assert.match(r.html, /<html><body><div><p>x{4}/, 'useful prefix kept');
  assert.ok(r.warnings.includes('oversized-content'));
});

test('an element opening at the cap boundary cannot overflow', () => {
  /* <html><body><p>TEXT</p></body></html> then <div>late</div>:
   * size TEXT so it exactly fills the budget; the div's open+close
   * together would exceed the cap, so it must be skipped whole and the
   * already-open tags still closed inside the cap. */
  const cap = 512 * 1024;
  const open = '<html><body><p>'.length;          // 15
  const closes = '</p></body></html>'.length;    // 18
  const textBytes = cap - open - closes;         // exact fit
  const big = 'x'.repeat(textBytes);
  const r = read([el('p', {}, [text(big)]),
                  el('div', {}, [text('late_element')])]);
  assert.equal(r.ok, true);
  assert.equal(r.truncated, true);
  const bytes = new TextEncoder().encode(r.html).length;
  assert.ok(bytes <= cap, `output ${bytes} exceeds cap`);
  assert.doesNotMatch(r.html, /late_element|<div>/);
  assert.match(r.html, /<\/p><\/body><\/html>$/);
});

test('unicode is not split at the byte cap', () => {
  const e = '\u{1F600}'; // 4-byte code point
  const big = e.repeat(140 * 1024);
  const r = read([text(big)]);
  assert.equal(r.truncated, true);
  assert.doesNotMatch(r.html, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test('foreign-namespace markup is excluded wholesale', () => {
  const r = read([
    el('svg', {}, [
      el('script', {}, [text('svg_script_payload')], { ns: SVG_NS }),
      el('div', {}, [text('svg_div_text')], { ns: SVG_NS }),
    ], { ns: SVG_NS }),
    el('script', {}, [text('lower_script_payload')]),
    el('p', {}, [text('keep')]),
  ]);
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.html, /svg_script_payload/);
  assert.doesNotMatch(r.html, /svg_div_text/);
  assert.doesNotMatch(r.html, /svg/);
  assert.doesNotMatch(r.html, /lower_script_payload/);
  assert.match(r.html, /keep/);
});

test('prototype-inherited attr names and aria state are not allowlisted', () => {
  const r = read([
    el('div', {
      constructor: 'x', hasOwnProperty: 'y', toString: 'z',
      valueOf: 'v', 'aria-checked': 'true', 'aria-hidden': 'true',
      'aria-label': 'ok-label', id: 'real',
    }, [text('c')]),
  ]);
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.html, /constructor/);
  assert.doesNotMatch(r.html, /hasOwnProperty/);
  assert.doesNotMatch(r.html, /toString/);
  assert.doesNotMatch(r.html, /valueOf/);
  assert.doesNotMatch(r.html, /aria-checked/);
  assert.doesNotMatch(r.html, /aria-hidden/);
  assert.match(r.html, /aria-label="ok-label"/);
  assert.match(r.html, /id="real"/);
});

test('contenteditable on body or root empties the snapshot', () => {
  const bodyEdit = read([el('p', {}, [text('body_edit_secret')])],
    { bodyAttrs: { contenteditable: 'true' } });
  assert.equal(bodyEdit.ok, true);
  assert.doesNotMatch(bodyEdit.html, /body_edit_secret/);
  assert.ok(bodyEdit.warnings.includes('editable-content'));

  const rootEdit = read([el('p', {}, [text('root_edit_secret')])],
    { htmlAttrs: { contenteditable: 'true' } });
  assert.equal(rootEdit.ok, true);
  assert.doesNotMatch(rootEdit.html, /root_edit_secret/);
});

test('designMode on empties the whole snapshot', () => {
  const r = read([el('p', {}, [text('design_secret')])],
    { designMode: 'on' });
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.html, /design_secret/);
  assert.ok(r.warnings.includes('editable-content'));
});
