/* "Скрытые слова" page: edit the local replacement list kept in the
 * extension's own storage. Saved on every change. */

const rows = document.getElementById('rows');
const saved = document.getElementById('status');

function addRow(from, to) {
  const row = document.createElement('div');
  row.className = 'row';
  const f = document.createElement('input');
  f.className = 'from';
  f.placeholder = 'что скрыть';
  f.value = from || '';
  const arrow = document.createElement('span');
  arrow.textContent = '→';
  const t = document.createElement('input');
  t.className = 'to';
  t.placeholder = 'чем заменить (по умолчанию ***)';
  t.value = to || '';
  const del = document.createElement('button');
  del.type = 'button';
  del.textContent = '×';
  del.setAttribute('aria-label', 'Удалить');
  del.addEventListener('click', () => { row.remove(); save(); });
  f.addEventListener('change', save);
  t.addEventListener('change', save);
  row.append(f, arrow, t, del);
  rows.append(row);
}

async function save() {
  const words = [];
  for (const row of rows.children) {
    const from = row.querySelector('.from').value.trim();
    const to = row.querySelector('.to').value.trim();
    if (from) words.push({ from: from, to: to });
  }
  await browser.storage.local.set({ words: words });
  saved.textContent = 'Сохранено';
}

document.getElementById('add').addEventListener('click', () => addRow());

(async () => {
  const r = await browser.storage.local.get('words');
  const list = Array.isArray(r.words) ? r.words : [];
  for (const w of list) addRow(w.from, w.to);
  if (!rows.children.length) addRow();
})();
