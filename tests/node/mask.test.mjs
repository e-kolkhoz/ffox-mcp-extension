import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { EXT_DIR } from './helpers.mjs';

const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(new URL('mask.js', EXT_DIR), 'utf8'), ctx);
const makeMask = ctx.makeMask;

test('no words -> identity for text and html', () => {
  const m = makeMask([]);
  const m2 = makeMask(null);
  assert.equal(m.count, 0);
  const html = '<p>a &amp; b "q" &lt;x&gt;</p>';
  assert.equal(m.maskText('same'), 'same');
  assert.equal(m.maskHtml(html), html);
  assert.equal(m2.maskHtml(html), html);
});

test('case-insensitive literal substring', () => {
  const m = makeMask([{ from: 'Иван', to: 'ИМЯ' }]);
  assert.equal(m.maskText('иван ИВАН'), 'ИМЯ ИМЯ');
});

test('longest match first', () => {
  const m = makeMask([{ from: 'Иван', to: 'ИМЯ' },
                      { from: 'Иванов', to: 'ФАМИЛИЯ' }]);
  assert.equal(m.maskText('Иванов Иван'), 'ФАМИЛИЯ ИМЯ');
});

test('regex characters in from are literal', () => {
  const m = makeMask([{ from: 'a.b*c', to: 'X' }]);
  assert.equal(m.maskText('a.b*c axbxc'), 'X axbxc');
});

test('single pass: replacements are never re-processed', () => {
  const m = makeMask([{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }]);
  assert.equal(m.maskText('A B'), 'B C');
});

test('empty to -> ***, empty/non-string from ignored, first wins', () => {
  const m = makeMask([
    { from: 'keep', to: 'first' },
    { from: 'KEEP', to: 'second' },   // duplicate, case-insensitive
    { from: '' , to: 'x' },
    { from: 5, to: 'x' },
    { from: 'empty' },
  ]);
  assert.equal(m.count, 2);
  assert.equal(m.maskText('keep empty'), 'first ***');
});

test('html: text and attribute values masked, names untouched', () => {
  const m = makeMask([{ from: 'li', to: 'X' }]);
  assert.equal(m.maskHtml('<li class="list">li</li>'),
               '<li class="Xst">X</li>');
});

test('html: entities match decoded words; replacements escaped', () => {
  const m = makeMask([{ from: 'AT&T', to: 'b<"' }]);
  assert.equal(m.maskHtml('<p title="AT&amp;T">x AT&amp;T</p>'),
               '<p title="b&lt;&quot;">x b&lt;"</p>');
});

test('filter-shaped html with no match is byte-identical', () => {
  const m = makeMask([{ from: 'zzz', to: 'X' }]);
  const html = '<p title="a&quot;b">t &amp; &lt; &gt; "raw" &amp;quot;</p>';
  assert.equal(m.maskHtml(html), html);
});

test('used set: raw emitted values, deduped, originals never leak', () => {
  const m = makeMask([{ from: 'secret', to: 'A"<' },
                      { from: 'zzz', to: 'UNUSED' },
                      { from: 'keep', to: 'keep' }]);
  const used = new Set();
  const out = m.maskText('a SECRET b keep', used);
  assert.equal(out, 'a A"< b keep');
  assert.deepEqual([...used], ['A"<'],
    'raw value collected once; unused and no-op rules absent');

  // a word composed through entities matches decoded input in both
  // text and attributes; metadata stays raw, html stays escaped
  const m3e = makeMask([{ from: 's&x', to: 'A"<' }]);
  const u2 = new Set();
  const masked = m3e.maskHtml(
    '<p title="s&amp;x">s&amp;x</p>', u2);
  assert.deepEqual([...u2], ['A"<']);
  assert.equal(masked, '<p title="A&quot;&lt;">A"&lt;</p>',
    'raw marker in metadata, escaped in the html');

  // the default fallback *** is collected like any rule output
  const m2 = makeMask([{ from: 'gone' }]);
  const u4 = new Set();
  m2.maskText('gone', u4);
  assert.deepEqual([...u4], ['***']);

  // text already containing the output does not add it
  const u5 = new Set();
  m.maskText('A"< only', u5);
  assert.deepEqual([...u5], []);

  // a single pass never re-masks what a rule emitted
  const u6 = new Set();
  const m3 = makeMask([{ from: 'x', to: 'y' }, { from: 'y', to: 'Z' }]);
  assert.equal(m3.maskText('x', u6), 'y');
  assert.deepEqual([...u6], ['y'], 'no second-pass substitution');

  // no rules at all: the identity path accepts a Set untouched
  const empty = makeMask([]);
  const ue = new Set();
  assert.equal(empty.maskText('a b', ue), 'a b');
  assert.equal(ue.size, 0);
});
