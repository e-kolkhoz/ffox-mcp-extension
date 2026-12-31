import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, docContext, callInteract } from './helpers.mjs';

const ORIGIN = 'https://a.test';
const URL_ = 'https://a.test/p';
const GEN = 7;
const J = (o) => JSON.parse(JSON.stringify(o));

function run(ctx, op, arg, text, gen = GEN) {
  return callInteract(ctx, ORIGIN, gen, op, arg, text);
}

test('origin mismatch for lists and actions', () => {
  const ctx = docContext(URL_, [el('a', { href: '/x' }, [text('L')])]);
  run(ctx, 'targets');
  const wrong = 'https://b.test';
  assert.equal(callInteract(ctx, wrong, GEN, 'targets').error,
               'origin-mismatch');
  assert.equal(callInteract(ctx, wrong, GEN, 'fields').error,
               'origin-mismatch');
  const l = run(ctx, 'targets');
  assert.equal(callInteract(ctx, wrong, GEN, 'click',
                            l.targets[0].id).error,
               'origin-mismatch');
});

test('click listing keeps usable targets, labels in priority', () => {
  const link = el('a', { href: '/ok' }, [text(' Link A ')]);
  const btn = el('button', { 'aria-label': ' Aria btn ' },
                 [text('ignored')]);
  const inputBtn = el('input', { type: 'button', value: ' Input go ' });
  const roleBtn = el('div', { role: 'button', title: ' Titled ' },
                     [text('')]);
  const imgLink = el('a', { href: '/i' },
                     [el('img', { alt: ' Pic ' }, [])]);
  const zero = el('a', { href: '/zero' }, [text('z')]);
  zero.rect = { width: 0, height: 10 };
  const vis = el('a', { href: '/vis' }, [text('v')]);
  vis.computedStyle = { visibility: 'hidden', pointerEvents: 'auto' };
  const pe = el('a', { href: '/pe' }, [text('p')]);
  pe.computedStyle = { visibility: 'visible', pointerEvents: 'none' };
  const ctx = docContext(URL_, [
    link, btn, inputBtn, roleBtn, imgLink,
    zero, vis, pe,
    el('a', { href: '/dis', disabled: '' }, [text('d')]),
    el('a', { href: '/aria', 'aria-disabled': 'true' }, [text('a')]),
    el('div', { inert: '' }, [el('a', { href: '/inert' }, [text('i')])]),
    el('a', { href: 'javascript:void(0)' }, [text('j')]),
    el('a', { href: '/dl', download: 'f' }, [text('dl')]),
    el('a', { href: '/nolab' }, [text('   ')]),
    el('a', {}, [text('no href')]),
    el('fieldset', { disabled: '' },
       [el('button', {}, [text('fs')])]),
  ]);
  const l = run(ctx, 'targets');
  assert.equal(l.ok, true);
  assert.equal(l.truncated, false);
  assert.deepEqual(
    J(l.targets.map((t) => t.label)),
    ['Link A', 'Aria btn', 'Input go', 'Titled', 'Pic']);
  assert.equal(l.targets[0].kind, 'link');
  assert.equal(l.targets[1].kind, 'button');
});

test('inputs with role=button are not click targets, no value leaks', () => {
  const ctx = docContext(URL_, [
    el('input', { type: 'text', role: 'button',
                  value: 'SECRET_VALUE', 'aria-label': '' }),
    el('textarea', { role: 'button' }, []),
    el('input', { type: 'password', role: 'button',
                  value: 'pw' }),
    el('div', { role: 'button', contenteditable: 'true' },
       [text('ed')]),
    el('div', { role: 'button' }, [text('ok role')]),
  ]);
  const l = run(ctx, 'targets');
  assert.equal(l.ok, true);
  assert.deepEqual(J(l.targets.map((t) => t.label)), ['ok role']);
  const asText = JSON.stringify(l.targets);
  assert.equal(asText.includes('SECRET_VALUE'), false);
});

test('field listing: kinds, labels, exclusions', () => {
  const labelled = el('input', { id: 'f1', type: 'text' });
  const lab = el('label', { for: 'f1' }, [text(' Your name ')]);
  const unsafeLab = el('label', { for: 'f2' },
                     [el('select', {}, []), text('pick')]);
  const placeholder = el('input', { type: 'search',
                                    placeholder: ' Query ' });
  const area = el('textarea', { 'aria-label': ' Notes ' }, []);
  const wrapped = el('label', {},
                     [text(' Wrapped '), el('input', {})]);
  const ctx = docContext(URL_, [
    labelled, lab, unsafeLab,
    el('input', { id: 'f2', type: 'text', title: ' Via title ' }),
    placeholder, area, wrapped,
    el('input', { type: 'hidden', value: 'h' }),
    el('input', { type: 'password', value: 'pw' }),
    el('input', { type: 'file' }),
    el('input', { type: 'number' }),
    el('input', { readonly: '', value: 'ro' }),
    el('input', { 'aria-readonly': 'true' }),
    el('input', { disabled: '' }),
    el('div', { inert: '' }, [el('input', { type: 'text' })]),
    el('input', { autocomplete: 'username' }),
    el('input', { autocomplete: 'new-password' }),
    el('input', { autocomplete: 'section-x cc-number' }),
    el('input', { autocomplete: 'one-time-code' }),
    el('div', { contenteditable: 'true' }, [text('ed')]),
  ]);
  const l = run(ctx, 'fields');
  assert.equal(l.ok, true);
  assert.deepEqual(J(l.targets.map((t) => t.label)),
                   ['Your name', 'Via title', 'Query', 'Notes',
                    'Wrapped']);
  assert.ok(l.targets.every((t) => t.kind === 'field'));
  assert.equal(JSON.stringify(l.targets).includes('pw'), false);
});

test('200 cap sets truncated', () => {
  const kids = [];
  for (let i = 0; i < 210; i++) {
    kids.push(el('button', {}, [text('b' + i)]));
  }
  const l = run(docContext(URL_, kids), 'targets');
  assert.equal(l.ok, true);
  assert.equal(l.truncated, true);
  assert.equal(l.targets.length, 200);
});

test('one action per list; consumed, changed, removed go stale', () => {
  const link = el('a', { href: '/ok' }, [text('L')]);
  const btn = el('button', {}, [text('B')]);
  const ctx = docContext(URL_, [link, btn]);

  const l1 = run(ctx, 'targets');
  assert.equal(run(ctx, 'click', l1.targets[0].id).ok, true);
  assert.equal(link.clicks.length, 1);
  assert.equal(run(ctx, 'click', l1.targets[1].id).error, 'stale');
  assert.equal(btn.clicks.length, 0);

  const l2 = run(ctx, 'targets');
  run(ctx, 'targets');          // newer list replaces the store
  assert.equal(run(ctx, 'click', l2.targets[0].id).error, 'stale');
  assert.equal(link.clicks.length, 1);

  const l4 = run(ctx, 'targets');
  link.childNodes[0].nodeValue = 'Renamed';
  assert.equal(run(ctx, 'click', l4.targets[0].id).error, 'stale');
  assert.equal(link.clicks.length, 1);

  const l5 = run(ctx, 'targets');
  link.isConnected = false;
  assert.equal(run(ctx, 'click', l5.targets[0].id).error, 'stale');
  link.isConnected = true;

  const l6 = run(ctx, 'targets');
  btn.attributes.push({ name: 'disabled', value: '' });
  assert.equal(run(ctx, 'click', l6.targets[1].id).error, 'stale');
  assert.equal(btn.clicks.length, 0);

  // a node moved into shadow: getRootNode no longer is the document
  const l7 = run(ctx, 'targets');
  const realRoot = link.getRootNode;
  link.getRootNode = () => ({ nodeType: 11 });
  assert.equal(run(ctx, 'click', l7.targets[0].id).error, 'stale');
  link.getRootNode = realRoot;
});

test('generation mismatch invalidates old ids', () => {
  const link = el('a', { href: '/ok' }, [text('L')]);
  const ctx = docContext(URL_, [link]);
  const l = run(ctx, 'targets');
  assert.equal(run(ctx, 'click', l.targets[0].id, null, GEN + 1)
    .error, 'stale');
  assert.equal(link.clicks.length, 0);
});

test('wrong kind: field ids cannot be clicked, click ids filled', () => {
  const field = el('input', { type: 'text',
                              'aria-label': ' F ' });
  const btn = el('button', {}, [text('B')]);
  const ctx = docContext(URL_, [field, btn]);
  const lf = run(ctx, 'fields');
  assert.equal(run(ctx, 'click', lf.targets[0].id).error, 'stale');
  const lc = run(ctx, 'targets');
  assert.equal(run(ctx, 'fill', lc.targets[0].id, 'x').error,
               'stale');
  assert.equal(field.__filled, undefined);
  assert.equal(btn.clicks.length, 0);
});

test('fill uses the native setter and fires bubbling events', () => {
  const field = el('input', { type: 'text',
                              'aria-label': ' Name ',
                              value: 'old' });
  const ctx = docContext(URL_, [field]);
  const l = run(ctx, 'fields');
  const r = run(ctx, 'fill', l.targets[0].id, 'new text');
  assert.equal(r.ok, true);
  assert.equal(field.__filled, 'new text');
  assert.deepEqual(J(field.events), ['input', 'change']);
  assert.equal(field.clicks.length, 0, 'fill must not click');
  assert.equal(l.targets[0].label, 'Name');   // label, not the value
});

test('fill: empty clears, textarea keeps newlines, limits enforced', () => {
  const one = el('input', { type: 'text', 'aria-label': ' one ',
                            maxlength: '5' });
  const area = el('textarea', { 'aria-label': ' area ' }, []);
  const ctx = docContext(URL_, [one, area]);

  let l = run(ctx, 'fields');
  const oneId = l.targets[0].id, areaId = l.targets[1].id;
  assert.equal(run(ctx, 'fill', oneId, 'a\nb').error, 'multiline');
  assert.equal(one.__filled, undefined);

  l = run(ctx, 'fields');
  assert.equal(run(ctx, 'fill', l.targets[0].id,
                   'sixsix').error, 'too-long');

  l = run(ctx, 'fields');
  assert.equal(run(ctx, 'fill', l.targets[0].id, '').ok, true);
  assert.equal(one.__filled, '');

  l = run(ctx, 'fields');
  assert.equal(run(ctx, 'fill', l.targets[1].id, 'a\nb\nc').ok,
               true);
  assert.equal(area.__filled, 'a\nb\nc');

  // a field turned read-only after listing is stale
  l = run(ctx, 'fields');
  one.attributes.push({ name: 'readonly', value: '' });
  assert.equal(run(ctx, 'fill', l.targets[0].id, 'x').error,
               'stale');
});

test('scroll: one step each way, boundary, batch invalidated', () => {
  const btn = el('button', {}, [text('B')]);
  const ctx = docContext(URL_, [btn], { maxScroll: 3000 });
  const l = run(ctx, 'targets');

  const down = run(ctx, 'scroll', 'down');
  assert.equal(down.ok, true);
  assert.equal(down.scrolled, true);
  assert.equal(ctx.scrollY, 900);

  // the list died with the scroll
  assert.equal(run(ctx, 'click', l.targets[0].id).error, 'stale');
  assert.equal(btn.clicks.length, 0);

  ctx.scrollY = 2999;
  const d2 = run(ctx, 'scroll', 'down');
  assert.equal(d2.scrolled, true);
  assert.equal(ctx.scrollY, 3000);
  const d3 = run(ctx, 'scroll', 'down');
  assert.equal(d3.ok, true);
  assert.equal(d3.scrolled, false, 'boundary reports no movement');

  const up = run(ctx, 'scroll', 'up');
  assert.equal(up.scrolled, true);
  assert.equal(ctx.scrollY, 2100);
  ctx.scrollY = 0;
  assert.equal(run(ctx, 'scroll', 'up').scrolled, false);
});

test('target=_blank navigates the shared tab instead of clicking', () => {
  const own = el('a', { href: '/new', target: '_blank' }, [text('N')]);
  const implicit = el('a', { href: '/imp' }, [text('I')]);
  const ctx = docContext(URL_, [own, implicit],
                         { headKids: [el('base', { target: '_blank' })] });
  const loc = ctx.location;
  const l = run(ctx, 'targets');
  assert.equal(run(ctx, 'click', l.targets[0].id).ok, true);
  assert.equal(own.clicks.length, 0, 'no synthetic click for _blank');
  assert.equal(loc.assigned, 'https://a.test/new');
  const l2 = run(ctx, 'targets');
  assert.equal(run(ctx, 'click', l2.targets[1].id).ok, true);
  assert.equal(implicit.clicks.length, 0);
  assert.equal(loc.assigned, 'https://a.test/imp');
});

test('field labels: quoted id, blank aria, hidden label fall back', () => {
  const quoted = el('input', { id: 'a"b"c', type: 'text' });
  const lab = el('label', { for: 'a"b"c' }, [text(' Quoted id ')]);
  // a blank aria-label must not suppress the label fallback
  const blankAria = el('input', { id: 'f9', type: 'text',
                                  'aria-label': '   ' });
  const lab9 = el('label', { for: 'f9' }, [text(' Real label ')]);
  // an invisible label is skipped -> placeholder wins
  const hidLab = el('label', { for: 'f8' }, [text('hidden')]);
  hidLab.rect = { width: 0, height: 0 };
  const ph = el('input', { id: 'f8', type: 'text',
                           placeholder: ' Ph ' });
  // a label wrapping a textarea is unsafe -> title wins
  const dirtyLab = el('label', { for: 'f7' },
                      [el('textarea', {}, []), text('bad')]);
  const titled = el('input', { id: 'f7', type: 'text',
                               title: ' T ' });
  const ctx = docContext(URL_, [quoted, lab, blankAria, lab9,
                                hidLab, ph, dirtyLab, titled]);
  const l = run(ctx, 'fields');
  assert.deepEqual(J(l.targets.map((t) => t.label)),
                   ['Quoted id', 'Real label', 'Ph', 'field', 'T']);
});

test('a label that does not bubble value events is honored', () => {
  // events really bubble: the listener sits on the parent
  const wrap = el('div', {}, []);
  const field = el('input', { type: 'text', 'aria-label': ' F ' });
  wrap.childNodes.push(field);
  field.parentNode = wrap;
  const seen = [];
  wrap.addEventListener('input', (e) => seen.push(e.type));
  wrap.addEventListener('change', (e) => seen.push(e.type));
  const ctx = docContext(URL_, [wrap]);
  const l = run(ctx, 'fields');
  assert.equal(run(ctx, 'fill', l.targets[0].id, 'v').ok, true);
  assert.deepEqual(J(seen), ['input', 'change'], 'events must bubble');
});

test('type drift after listing makes the id stale', () => {
  const field = el('input', { type: 'search',
                              'aria-label': ' Q ' });
  const btn = el('input', { type: 'button', value: ' Go ' });
  const ctx = docContext(URL_, [field, btn]);
  let l = run(ctx, 'fields');
  field.type = 'email';
  assert.equal(run(ctx, 'fill', l.targets[0].id, 'x').error,
               'stale');
  assert.equal(field.__filled, undefined);
  field.type = 'search';
  l = run(ctx, 'targets');
  btn.type = 'submit';
  assert.equal(run(ctx, 'click', l.targets[0].id).error, 'stale');
  assert.equal(btn.clicks.length, 0);
});

test('fill skips events when the input handler detaches the node', () => {
  const field = el('input', { type: 'text', 'aria-label': ' F ' });
  const ctx = docContext(URL_, [field]);
  field.addEventListener('input', () => {
    field.isConnected = false;     // handler ripped the node out
  });
  const l = run(ctx, 'fields');
  assert.equal(run(ctx, 'fill', l.targets[0].id, 'v').ok, true);
  assert.deepEqual(J(field.events), ['input'],
                   'change must not fire on a detached node');
});
