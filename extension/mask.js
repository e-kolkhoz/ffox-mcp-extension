/* "Скрытые слова": literal, case-insensitive word replacement applied
 * to everything that leaves the extension for the assistant. Pure
 * functions over strings; no page access. */

function makeMask(words) {
  'use strict';

  const map = Object.create(null);
  if (Array.isArray(words)) {
    for (const w of words) {
      if (!w || typeof w.from !== 'string' || w.from === '') continue;
      const key = w.from.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(map, key)) continue;
      map[key] = (typeof w.to === 'string' && w.to !== '')
        ? w.to : '***';
    }
  }
  const froms = Object.keys(map);
  if (!froms.length) {
    const identity = (s) => s;
    return { count: 0, maskText: identity, maskHtml: identity };
  }

  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  froms.sort((a, b) => b.length - a.length);
  /* single pass, longest alternative first: replacements are never
   * re-processed */
  const pattern = new RegExp(froms.map(escRe).join('|'), 'gi');

  /* `used`, when given, collects the raw placeholders actually
   * emitted (the user's own `to`, never the original `from`); an
   * identical replacement is a no-op and is not collected. */
  function maskText(s, used) {
    return String(s).replace(pattern, (m) => {
      let r = map[m.toLowerCase()];
      if (r === undefined) r = '***';
      if (used && r !== m) used.add(r);
      return r;
    });
  }

  /* The page filter escapes every '&' as '&amp;', so its output
   * contains only these entities; decode them for matching and
   * re-escape after masking. Tag and attribute names are untouched. */
  const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' };
  const CH = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  const plain = (s) => s.replace(/&(?:amp|lt|gt|quot);/g, (m) => ENT[m]);
  const maskIn = (s, chars, used) =>
    maskText(plain(s), used).replace(chars, (c) => CH[c]);
  function maskHtml(html, used) {
    return String(html).replace(/<[^>]*>|[^<]+/g, (tok) => tok[0] !== '<'
      ? maskIn(tok, /[&<>]/g, used)
      : tok.replace(/"[^"]*"/g, (v) =>
          '"' + maskIn(v.slice(1, -1), /[&<>"]/g, used) + '"'));
  }

  return { count: froms.length, maskText: maskText, maskHtml: maskHtml };
}

/* Exported for the Node test harness; harmless in the background page. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { makeMask };
}
