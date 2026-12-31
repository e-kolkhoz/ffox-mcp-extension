import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { fe } from './helpers.mjs';

const J = (o) => JSON.parse(JSON.stringify(o));
const flush = () => new Promise((r) => setImmediate(r));

function bootWords(seed) {
  const els = { rows: fe('div'), add: fe('button'), status: fe('div') };
  const h = { els, saved: [] };
  const browser = {
    storage: {
      local: {
        get: async () => ({ words: seed }),
        set: async (o) => { h.saved.push(J(o.words)); },
      },
    },
  };
  const document = {
    getElementById: (id) => els[id] || null,
    createElement: (tag) => fe(tag),
  };
  const ctx = vm.createContext({ browser, document });
  vm.runInContext(
    fs.readFileSync(new URL('../../extension/words.js', import.meta.url),
                    'utf8'), ctx, { filename: 'words.js' });
  return h;
}

test('loads rows, always at least one empty row', async () => {
  const h = bootWords([{ from: 'секрет', to: 'X' }, { from: 'b', to: '' }]);
  await flush();
  assert.equal(h.els.rows.children.length, 2);
  assert.equal(h.els.rows.children[0].querySelector('.from').value,
               'секрет');
  assert.equal(h.els.rows.children[0].querySelector('.to').value, 'X');

  const h2 = bootWords([]);
  await flush();
  assert.equal(h2.els.rows.children.length, 1);
  assert.equal(h2.els.rows.children[0].querySelector('.from').value, '');
});

test('add/edit/delete save the trimmed list without empty rows', async () => {
  const h = bootWords([]);
  await flush();
  const row = h.els.rows.children[0];
  row.querySelector('.from').value = '  word  ';
  row.querySelector('.to').value = '  repl ';
  row.querySelector('.from').dispatch('change');
  await flush();
  assert.deepEqual(h.saved.at(-1), [{ from: 'word', to: 'repl' }]);
  assert.equal(h.els.status.textContent, 'Сохранено');

  // add button appends an empty row; empty from is omitted on save
  h.els.add.dispatch('click');
  assert.equal(h.els.rows.children.length, 2);
  const r2 = h.els.rows.children[1];
  r2.querySelector('.from').value = '';
  r2.querySelector('.to').value = 'ignored';
  r2.querySelector('.to').dispatch('change');
  await flush();
  assert.deepEqual(h.saved.at(-1), [{ from: 'word', to: 'repl' }]);

  // delete saves immediately
  h.els.rows.children[1].children[3].click();   // the × button
  await flush();
  assert.equal(h.els.rows.children.length, 1);
  assert.deepEqual(h.saved.at(-1), [{ from: 'word', to: 'repl' }]);
});
