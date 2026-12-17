// Работа с периодами: пресеты и периоды сравнения. Чистые функции, даты - строки YYYY-MM-DD.

export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function diffDays(a, b) { // b - a в днях
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
export function addYears(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const out = new Date(Date.UTC(y + n, m - 1, d));
  if (out.getUTCMonth() !== m - 1) out.setUTCDate(0); // 29 февраля -> 28 февраля
  return out.toISOString().slice(0, 10);
}
const firstOfMonth = (iso) => `${iso.slice(0, 7)}-01`;
const lastOfMonth = (iso) => { const [y, m] = iso.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
export const lengthDays = (from, to) => diffDays(from, to) + 1;

export const PRESETS = {
  all: 'Весь период',
  ytd: 'С начала года',
  month: 'Текущий месяц',
  lastmonth: 'Прошлый месяц',
  quarter: 'Текущий квартал',
  last90: 'Последние 90 дней',
  last30: 'Последние 30 дней',
};

// asOf - последняя дата с данными, min - первая.
export function preset(name, { min, max }) {
  const asOf = max;
  switch (name) {
    case 'ytd': return [`${asOf.slice(0, 4)}-01-01`, asOf];
    case 'month': return [firstOfMonth(asOf), asOf];
    case 'lastmonth': { const end = addDays(firstOfMonth(asOf), -1); return [firstOfMonth(end), end]; }
    case 'quarter': { const [y, m] = asOf.split('-').map(Number); const q = Math.floor((m - 1) / 3) * 3 + 1; return [`${y}-${String(q).padStart(2, '0')}-01`, asOf]; }
    case 'last90': return [addDays(asOf, -89), asOf];
    case 'last30': return [addDays(asOf, -29), asOf];
    default: return [min, max];
  }
}

export const COMPARE = { off: 'Без сравнения', prev: 'С предыдущим периодом', yoy: 'С тем же периодом год назад', custom: 'С выбранным периодом' };

// Период сравнения (B) для основного (A). custom: [from, to] из пользовательского ввода.
export function comparePeriod(mode, from, to, custom = null) {
  if (mode === 'prev') {
    // Календарный месяц сравниваем с предыдущим календарным месяцем, остальное - со смежным отрезком той же длины.
    if (from === firstOfMonth(from) && to === lastOfMonth(to) && from.slice(0, 7) === to.slice(0, 7)) {
      const end = addDays(from, -1);
      return [firstOfMonth(end), end];
    }
    const len = lengthDays(from, to);
    return [addDays(from, -len), addDays(from, -1)];
  }
  if (mode === 'yoy') return [addYears(from, -1), addYears(to, -1)];
  if (mode === 'custom' && custom && custom[0] && custom[1] && custom[0] <= custom[1]) return custom;
  return null;
}

// Корзина графика по длине периода.
export function bucketFor(from, to) {
  const n = lengthDays(from, to);
  return n > 120 ? 'month' : n > 35 ? 'week' : 'day';
}

export function delta(a, b) {
  if (b === null || b === undefined) return null;
  if (b === 0) return a === 0 ? 0 : null;
  return (a - b) / Math.abs(b);
}
