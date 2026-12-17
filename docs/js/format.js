export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const money = (n) => new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: Math.abs(n ?? 0) >= 1000 ? 0 : 2, minimumFractionDigits: 0 }).format(n ?? 0);
export const num = (n, d = 0) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: d }).format(n ?? 0);
export const pct = (n, d = 1) => (n === null || n === undefined || Number.isNaN(n) ? '—' : `${(n * 100).toFixed(d).replace('.', ',')}%`);
export const day = (iso) => (iso ? iso.split('-').reverse().join('.') : '—');
export const signCls = (n) => (n > 0 ? 'pos' : n < 0 ? 'neg' : '');
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
export const monthLabel = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(2, 4)}`;
export const shortDay = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
// Минимальный Markdown для ответов ИИ: заголовки, списки, таблицы, **жирный**, `код`. Всё экранируется.
export function md(src) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const lines = String(src ?? '').split('\n');
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isSep = (l) => /^\s*\|[\s:|-]+\|\s*$/.test(l ?? '');
  const isList = (l) => /^\s*([-*•]|\d+[.)])\s+/.test(l);
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
  let out = '', i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (isRow(l) && isSep(lines[i + 1])) {
      const head = cells(l); i += 2;
      const body = [];
      while (i < lines.length && isRow(lines[i])) body.push(cells(lines[i++]));
      out += `<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    } else if (isList(l)) {
      const ordered = /^\s*\d/.test(l);
      const items = [];
      while (i < lines.length && isList(lines[i])) items.push(inline(lines[i++].replace(/^\s*([-*•]|\d+[.)])\s+/, '')));
      out += `<${ordered ? 'ol' : 'ul'}>${items.map((x) => `<li>${x}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`;
    } else if (/^#{1,4}\s/.test(l)) {
      out += `<h4>${inline(l.replace(/^#{1,4}\s+/, ''))}</h4>`; i++;
    } else if (!l.trim()) i++;
    else {
      const para = [];
      while (i < lines.length && lines[i].trim() && !isList(lines[i]) && !/^#{1,4}\s/.test(lines[i]) && !(isRow(lines[i]) && isSep(lines[i + 1]))) para.push(inline(lines[i++]));
      out += `<p>${para.join('<br>')}</p>`;
    }
  }
  return out;
}
export const signedPct =(n) => (n === null || n === undefined ? '—' : `${n > 0 ? '+' : ''}${(n * 100).toFixed(1).replace('.', ',')}%`);
