// Лёгкие SVG-графики без библиотек. Цвета берутся из CSS-переменных (светлая и тёмная тема).
import { esc } from './format.js';

const short = (n) => {
  const a = Math.abs(n);
  const s = a >= 1e6 ? `${(a / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace('.', ',')} млн` : a >= 1e3 ? `${Math.round(a / 1e3)} тыс` : String(Math.round(a));
  return n < 0 ? `−${s}` : s;
};

function scale(values, h, pad) {
  let min = Math.min(0, ...values), max = Math.max(0, ...values);
  if (min === max) max = min + 1;
  const span = max - min;
  const y = (v) => pad.t + (h - pad.t - pad.b) * (1 - (v - min) / span);
  const ticks = [];
  for (let i = 0; i <= 4; i++) ticks.push(min + (span * i) / 4);
  return { y, ticks, zero: y(0) };
}

// Столбцы по периодам; b - период сравнения (рисуется рядом бледным цветом).
export function columnChart({ labels, a, b = null, fmt, height = 230, aName = 'Период', bName = 'Сравнение' }) {
  if (!labels.length) return '<p class="muted">Нет данных за период.</p>';
  const W = 760, pad = { l: 52, r: 8, t: 10, b: 28 };
  const values = [...a, ...(b ?? [])].filter((v) => v !== null && v !== undefined);
  const { y, ticks, zero } = scale(values, height, pad);
  const slot = (W - pad.l - pad.r) / labels.length;
  const bw = Math.max(2, Math.min(34, (slot * 0.7) / (b ? 2 : 1)));
  const step = Math.ceil(labels.length / 14);
  const bar = (v, x, cls, name, label) => {
    if (v === null || v === undefined) return '';
    const top = Math.min(y(v), zero), h = Math.max(1, Math.abs(y(v) - zero));
    return `<rect class="${cls}${v < 0 ? ' neg' : ''}" x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2"><title>${esc(name)} · ${esc(label)}: ${esc(fmt(v))}</title></rect>`;
  };
  const bars = labels.map((l, i) => {
    const cx = pad.l + slot * i + slot / 2;
    const xa = b ? cx - bw - 1 : cx - bw / 2;
    return bar(a[i], xa, 'ch-a', aName, l) + (b ? bar(b[i], cx + 1, 'ch-b', bName, l) : '');
  }).join('');
  const grid = ticks.map((t) => `<line class="ch-grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="ch-tick" x="${pad.l - 6}" y="${(y(t) + 4).toFixed(1)}" text-anchor="end">${short(t)}</text>`).join('');
  const xl = labels.map((l, i) => (i % step === 0 ? `<text class="ch-tick" x="${(pad.l + slot * i + slot / 2).toFixed(1)}" y="${height - 8}" text-anchor="middle">${esc(l)}</text>` : '')).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${height}" role="img" aria-label="График по периодам">${grid}<line class="ch-zero" x1="${pad.l}" x2="${W - pad.r}" y1="${zero.toFixed(1)}" y2="${zero.toFixed(1)}"/>${bars}${xl}</svg>`
    + (b ? `<div class="legend"><span><i class="dot ch-a-bg"></i>${esc(aName)}</span><span><i class="dot ch-b-bg"></i>${esc(bName)}</span></div>` : '');
}

// Линия накопленного значения; marker - подпись точки (например, выход в плюс).
export function lineChart({ labels, values, fmt, height = 230, marker = null }) {
  if (labels.length < 2) return '<p class="muted">Недостаточно данных.</p>';
  const W = 760, pad = { l: 56, r: 12, t: 12, b: 28 };
  const { y, ticks, zero } = scale(values, height, pad);
  const x = (i) => pad.l + ((W - pad.l - pad.r) * i) / (labels.length - 1);
  const path = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${path} L${x(values.length - 1).toFixed(1)},${zero.toFixed(1)} L${x(0).toFixed(1)},${zero.toFixed(1)} Z`;
  const grid = ticks.map((t) => `<line class="ch-grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="ch-tick" x="${pad.l - 6}" y="${(y(t) + 4).toFixed(1)}" text-anchor="end">${short(t)}</text>`).join('');
  const step = Math.ceil(labels.length / 10);
  const xl = labels.map((l, i) => (i % step === 0 ? `<text class="ch-tick" x="${x(i).toFixed(1)}" y="${height - 8}" text-anchor="middle">${esc(l)}</text>` : '')).join('');
  const hits = values.map((v, i) => `<circle class="ch-hit" cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="5"><title>${esc(labels[i])}: ${esc(fmt(v))}</title></circle>`).join('');
  let mk = '';
  if (marker && marker.index >= 0) {
    const mx = x(marker.index), my = y(values[marker.index]);
    mk = `<circle class="ch-mark" cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="5"/><text class="ch-note" x="${Math.min(mx, W - 150).toFixed(1)}" y="${(my - 12).toFixed(1)}">${esc(marker.label)}</text>`;
  }
  return `<svg class="chart" viewBox="0 0 ${W} ${height}" role="img" aria-label="Накопленный денежный поток">${grid}<line class="ch-zero" x1="${pad.l}" x2="${W - pad.r}" y1="${zero.toFixed(1)}" y2="${zero.toFixed(1)}"/><path class="ch-area" d="${area}"/><path class="ch-line" d="${path}"/>${hits}${mk}${xl}</svg>`;
}
