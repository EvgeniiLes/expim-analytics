import { Store, totals } from './db.js';
import { seed } from './seed.js';
import { ingest } from './ingest.js';
import { fetchOzon, fetchWb, normalizeOzon, normalizeWb, SCENARIOS } from './adapters.js';

const DB_KEY = 'expim-analytics-db-v1';
const LABEL = { revenue: 'Выручка', cogs: 'Себестоимость (FIFO)', expenses: 'Расходы', commission: 'Комиссия',
  logistics: 'Логистика', ads: 'Реклама', profit: 'Прибыль' };
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(n);
const pct = (n) => (n === null || n === undefined ? '—' : `${(n * 100).toFixed(1).replace('.', ',')}%`);
const day = (iso) => iso.split('-').reverse().join('.');
const signCls = (n) => (n > 0 ? 'pos' : n < 0 ? 'neg' : '');

let store;
let SQLMOD;
const state = { tab: 'overview', from: '', to: '', lastScenario: null, syncResult: null };

// ───────────── запуск ─────────────
async function boot() {
  const [schema, report, stock] = await Promise.all(['schema', 'report', 'stock'].map((n) =>
    fetch(`sql/${n}.sql`).then((r) => { if (!r.ok) throw new Error(`sql/${n}.sql: ${r.status}`); return r.text(); })));
  SQLMOD = await window.initSqlJs({ locateFile: () => 'vendor/sql-wasm.wasm' });
  const sql = { schema, report, stock };
  const saved = localStorage.getItem(DB_KEY);
  try {
    if (!saved) throw new Error('empty');
    store = new Store(SQLMOD, sql, b64ToBytes(saved));
    store.dateBounds(); // проверка, что база читается
  } catch {
    store = new Store(SQLMOD, sql);
    seed(store);
    persist();
  }
  store.sqlTexts = sql;
  setPeriodAll();
  bind();
  render();
}

function persist() {
  try { localStorage.setItem(DB_KEY, bytesToB64(store.export())); } catch { /* квота: работаем без сохранения */ }
}
function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBytes(b64) { return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); }

function setPeriodAll() {
  const b = store.dateBounds();
  state.from = b.min ?? '2026-12-01';
  state.to = b.max ?? '2026-12-31';
  $('#from').value = state.from;
  $('#to').value = state.to;
}

// ───────────── события ─────────────
function bind() {
  $('#tabs').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tab]');
    if (!t) return;
    state.tab = t.dataset.tab;
    render();
  });
  const onPeriod = () => {
    if ($('#from').value && $('#to').value && $('#from').value <= $('#to').value) {
      state.from = $('#from').value; state.to = $('#to').value; render();
    } else toast('Начало периода должно быть не позже конца');
  };
  $('#from').addEventListener('change', onPeriod);
  $('#to').addEventListener('change', onPeriod);
  $('#all-time').addEventListener('click', () => { setPeriodAll(); render(); });

  $('#app').addEventListener('click', onAppClick);
  $('#app').addEventListener('submit', onAppSubmit);
  $('#drill').addEventListener('click', (e) => { if (e.target.id === 'drill') e.target.close(); });
  document.addEventListener('keydown', (e) => {
    const el = e.target.closest?.('[data-drill][tabindex]');
    if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); el.click(); }
  });
}

function onAppClick(e) {
  const d = e.target.closest('[data-drill]');
  if (d) {
    const a = d.dataset;
    openDrill({ metric: a.drill, productId: a.p ? +a.p : null, marketplaceId: a.m ? +a.m : null, title: a.title });
    return;
  }
  const g = e.target.closest('[data-goto]');
  if (g) { e.preventDefault(); state.tab = g.dataset.goto; render(); window.scrollTo(0, 0); return; }
  const sc = e.target.closest('[data-sync]');
  if (sc) return runSync(sc.dataset.sync);
  if (e.target.closest('#reset-db')) {
    if (!confirm('Вернуть тестовые данные из задания? Введённые вручную операции будут удалены.')) return;
    store = new Store(SQLMOD, store.sqlTexts); store.sqlTexts = store.sql; seed(store); persist();
    state.lastScenario = null; state.syncResult = null; setPeriodAll(); render(); toast('Данные сброшены к тестовым');
  }
  if (e.target.closest('#dl-db')) {
    const url = URL.createObjectURL(new Blob([store.export()], { type: 'application/x-sqlite3' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'analytics.sqlite' });
    a.click(); URL.revokeObjectURL(url);
  }
}

function onAppSubmit(e) {
  e.preventDefault();
  const f = e.target;
  const v = Object.fromEntries(new FormData(f));
  const err = f.querySelector('.err');
  err.textContent = '';
  const before = totals(store.report(state.from, state.to)).profit;
  try {
    const id = `manual-${Date.now()}`;
    if (f.id === 'f-purchase') {
      store.upsertPurchase({ source: 'manual', externalId: id, productId: +v.product, date: v.date, qty: +v.qty, unitCost: +v.price });
    } else if (f.id === 'f-sale') {
      store.upsertSale({ source: 'manual', externalId: id, productId: +v.product, marketplaceId: +v.marketplace, date: v.date,
        qty: +v.qty, unitPrice: +v.price, fees: { commission: +v.commission || 0, logistics: +v.logistics || 0, ads: +v.ads || 0 } });
    } else if (f.id === 'f-return') {
      store.upsertReturn({ source: 'manual', externalId: id, saleId: +v.sale, date: v.date, qty: +v.qty });
    }
  } catch (ex) { err.textContent = ex.message; return; }
  persist();
  extendPeriodToData();
  const after = totals(store.report(state.from, state.to)).profit;
  render();
  toast(`Пересчитано. Прибыль за период: ${money(before)} → ${money(after)}`);
}

function extendPeriodToData() {
  const b = store.dateBounds();
  if (b.min < state.from) state.from = b.min;
  if (b.max > state.to) state.to = b.max;
  $('#from').value = state.from; $('#to').value = state.to;
}

function runSync(scenario) {
  const sc = scenario === 'repeat' ? (state.lastScenario ?? 'base') : scenario;
  const events = [...normalizeOzon(fetchOzon(sc)), ...normalizeWb(fetchWb(sc))];
  const before = totals(store.report('2000-01-01', '2999-12-31'));
  const res = ingest(store, events);
  const after = totals(store.report('2000-01-01', '2999-12-31'));
  store.logSync({ at: new Date().toLocaleString('ru-RU'), source: 'ozon+wb', scenario: SCENARIOS[scenario], ...pick(res) });
  if (scenario !== 'repeat') state.lastScenario = sc;
  state.syncResult = { ...res, scenario: SCENARIOS[scenario], before, after };
  persist(); extendPeriodToData(); render();
}
const pick = ({ received, inserted, updated, unchanged, unmapped }) => ({ received, inserted, updated, unchanged, unmapped });

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, 5000);
}

// ───────────── отрисовка ─────────────
function render() {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === state.tab));
  const views = { overview, breakdown, stock: stockView, ops, sync };
  $('#app').innerHTML = views[state.tab]();
}

function periodRows() { return store.report(state.from, state.to); }
function stockNow() {
  const lots = store.stock(state.to);
  return { lots, value: lots.reduce((a, r) => a + r.value, 0), qty: lots.reduce((a, r) => a + r.remaining, 0) };
}

function overview() {
  const rows = periodRows();
  const t = totals(rows);
  const st = stockNow();
  const sh = store.shortages();
  const byProduct = group(rows, 'product', 'product_id');
  const best = [...byProduct].sort((a, b) => b.profit - a.profit);
  const topExp = [...group(rows, 'marketplace', 'marketplace_id')].sort((a, b) => b.expenses - a.expenses)[0];

  const insights = [];
  if (t.revenue) {
    insights.push(`За период компания заработала <b class="${signCls(t.profit)}">${money(t.profit)}</b> при выручке ${money(t.revenue)} (маржа ${pct(t.margin)}).`);
    if (best.length) insights.push(`Больше всего прибыли приносит <b>${esc(best[0].product)}</b>: ${money(best[0].profit)}${best.length > 1 ? `; меньше всего — ${esc(best.at(-1).product)}: ${money(best.at(-1).profit)}` : ''}.`);
    const biggest = ['commission', 'logistics', 'ads'].map((k) => [k, t[k]]).sort((a, b) => b[1] - a[1])[0];
    insights.push(`Самая крупная статья расходов — ${LABEL[biggest[0]].toLowerCase()} (${money(biggest[1])}, ${pct(biggest[1] / t.expenses)} расходов)${topExp ? `; дороже всего обходится ${esc(topExp.marketplace)}: ${money(topExp.expenses)}, ${pct(topExp.expenses / (topExp.revenue || 1))} его выручки` : ''}.`);
  } else insights.push('За выбранный период продаж нет.');
  insights.push(`В товарных остатках на ${day(state.to)} заморожено <b>${money(st.value)}</b> (${st.qty} шт.).`);

  const k = (label, value, attrs, hint, cls = '') =>
    `<button class="kpi" ${attrs}><div class="label">${label}</div><div class="value ${cls}">${value}</div><div class="hint">${hint}</div></button>`;

  return `
    ${sh.length ? `<div class="banner">⚠ Есть продажи без полного остатка на складе (${sh.length}): себестоимость по ним посчитана не полностью, поэтому прибыль завышена. <a href="#" data-goto="stock">Показать</a></div>` : ''}
    <div class="insights"><h3>Главное за период ${day(state.from)} — ${day(state.to)}</h3><ul>${insights.map((i) => `<li>${i}</li>`).join('')}</ul></div>
    <div class="grid kpis">
      ${k('Выручка', money(t.revenue), 'data-drill="revenue" data-title="Выручка"', 'за вычетом возвратов')}
      ${k('Себестоимость', money(t.cogs), 'data-drill="cogs" data-title="Себестоимость по FIFO"', 'списано по партиям')}
      ${k('Расходы площадок', money(t.expenses), 'data-drill="expenses" data-title="Расходы площадок"', 'комиссия, логистика, реклама')}
      ${k('Прибыль', money(t.profit), 'data-drill="profit" data-title="Прибыль"', 'выручка − себестоимость − расходы', signCls(t.profit))}
      ${k('Маржинальность', pct(t.margin), 'data-goto="breakdown"', 'прибыль / выручка')}
      ${k('Деньги в остатках', money(st.value), 'data-goto="stock"', `${st.qty} шт. по закупочной цене`)}
    </div>
    <div class="grid two">
      <section class="card"><h2>Какие товары приносят прибыль</h2>${profitBars(best)}</section>
      <section class="card"><h2>Где самые высокие расходы</h2>${expenseBars(rows)}</section>
    </div>
    <section class="card"><h2>Товары по площадкам</h2>${breakdownTable(rows, t)}
      <p class="muted">Нажмите на сумму — откроется список операций, из которых она сложилась.</p></section>`;
}

function group(rows, nameKey, idKey) {
  const m = new Map();
  for (const r of rows) {
    const g = m.get(r[idKey]) ?? { [nameKey]: r[nameKey], id: r[idKey], revenue: 0, cogs: 0, commission: 0, logistics: 0, ads: 0, units: 0 };
    for (const key of ['revenue', 'cogs', 'commission', 'logistics', 'ads', 'units']) g[key] += r[key];
    m.set(r[idKey], g);
  }
  return [...m.values()].map((g) => ({ ...g, expenses: g.commission + g.logistics + g.ads, profit: g.revenue - g.cogs - g.commission - g.logistics - g.ads }));
}

function profitBars(items) {
  if (!items.length) return '<p class="muted">Нет данных.</p>';
  const max = Math.max(...items.map((i) => Math.abs(i.profit)), 1);
  return `<div class="bars">${items.map((i) => `
    <div class="bar-row">
      <span class="name" title="${esc(i.product)}">${esc(i.product)}</span>
      <div class="bar-track"><div class="bar-seg ${i.profit >= 0 ? 'pos' : 'neg'}" style="width:${(Math.abs(i.profit) / max) * 100}%"></div></div>
      <span class="bar-val ${signCls(i.profit)}" data-drill="profit" data-p="${i.id}" data-title="Прибыль: ${esc(i.product)}" tabindex="0" role="button" style="cursor:pointer">${money(i.profit)}</span>
    </div>`).join('')}</div>`;
}

function expenseBars(rows) {
  const groups = [...group(rows, 'marketplace', 'marketplace_id')].sort((a, b) => b.expenses - a.expenses);
  if (!groups.length || groups.every((g) => !g.expenses)) return '<p class="muted">Расходов за период нет.</p>';
  const max = Math.max(...groups.map((g) => g.expenses), 1);
  return `<div class="bars">${groups.map((g) => `
    <div class="bar-row">
      <span class="name">${esc(g.marketplace)}</span>
      <div class="bar-track" title="Комиссия ${money(g.commission)}, логистика ${money(g.logistics)}, реклама ${money(g.ads)}" style="width:${(g.expenses / max) * 100}%">
        ${['commission', 'logistics', 'ads'].map((c) => `<div class="bar-seg c-${c}" style="width:${g.expenses ? (g[c] / g.expenses) * 100 : 0}%"></div>`).join('')}
      </div>
      <span class="bar-val" data-drill="expenses" data-m="${g.id}" data-title="Расходы: ${esc(g.marketplace)}" tabindex="0" role="button" style="cursor:pointer">${money(g.expenses)}</span>
    </div>`).join('')}</div>
    <div class="legend">${['commission', 'logistics', 'ads'].map((c) => `<span><i class="dot c-${c}"></i>${LABEL[c]}</span>`).join('')}</div>
    <p class="muted" style="margin:10px 0 0">Доля расходов в выручке: ${groups.map((g) => `${esc(g.marketplace)} — ${pct(g.revenue ? g.expenses / g.revenue : null)}`).join(', ')}.</p>`;
}

function cell(metric, r, value, title) {
  return `<td class="click" data-drill="${metric}" data-p="${r.product_id}" data-m="${r.marketplace_id}" data-title="${esc(title)}" tabindex="0" role="button">${money(value)}</td>`;
}
function breakdownTable(rows, t) {
  if (!rows.length) return '<p class="muted">За период операций нет.</p>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>Товар</th><th>Площадка</th><th>Шт.</th><th>Выручка</th><th>Себестоимость</th><th>Комиссия</th><th>Логистика</th><th>Реклама</th><th>Прибыль</th><th>Маржа</th></tr></thead>
    <tbody>${rows.map((r) => { const ti = `${r.product} · ${r.marketplace}`; return `<tr>
      <td>${esc(r.product)}</td><td class="l">${esc(r.marketplace)}</td><td>${r.units}</td>
      ${cell('revenue', r, r.revenue, `Выручка: ${ti}`)}${cell('cogs', r, r.cogs, `Себестоимость: ${ti}`)}
      ${cell('commission', r, r.commission, `Комиссия: ${ti}`)}${cell('logistics', r, r.logistics, `Логистика: ${ti}`)}${cell('ads', r, r.ads, `Реклама: ${ti}`)}
      ${cell('profit', r, r.profit, `Прибыль: ${ti}`).replace('class="click"', `class="click ${signCls(r.profit)}"`)}<td>${pct(r.margin)}</td></tr>`; }).join('')}</tbody>
    <tfoot><tr><td>Итого</td><td></td><td>${t.units}</td><td>${money(t.revenue)}</td><td>${money(t.cogs)}</td><td>${money(t.commission)}</td><td>${money(t.logistics)}</td><td>${money(t.ads)}</td><td class="${signCls(t.profit)}">${money(t.profit)}</td><td>${pct(t.margin)}</td></tr></tfoot>
  </table></div>`;
}

function breakdown() {
  const rows = periodRows();
  const t = totals(rows);
  const byP = group(rows, 'product', 'product_id');
  const byM = group(rows, 'marketplace', 'marketplace_id');
  const mini = (items, key) => `<div class="table-wrap"><table><thead><tr><th>${key === 'product' ? 'Товар' : 'Площадка'}</th><th>Выручка</th><th>Себестоимость</th><th>Расходы</th><th>Прибыль</th><th>Маржа</th></tr></thead><tbody>
    ${items.map((g) => `<tr><td>${esc(g[key])}</td><td>${money(g.revenue)}</td><td>${money(g.cogs)}</td><td>${money(g.expenses)}</td><td class="${signCls(g.profit)}">${money(g.profit)}</td><td>${pct(g.revenue ? g.profit / g.revenue : null)}</td></tr>`).join('')}</tbody></table></div>`;
  return `<div class="grid two"><section class="card"><h2>По товарам</h2>${mini(byP, 'product')}</section>
    <section class="card"><h2>По площадкам</h2>${mini(byM, 'marketplace')}</section></div>
    <section class="card"><h2>Товар × площадка</h2>${breakdownTable(rows, t)}</section>
    <section class="card" style="margin-top:14px"><h2>SQL отчёта</h2><p class="muted">Файл <code>docs/sql/report.sql</code>; параметры <code>:from</code>, <code>:to</code>.</p><pre class="sql">${esc(store.sql.report)}</pre></section>`;
}

function stockView() {
  const st = stockNow();
  const sh = store.shortages();
  const byProduct = new Map();
  for (const l of st.lots) {
    const p = byProduct.get(l.product_id) ?? { name: l.product, qty: 0, value: 0 };
    p.qty += l.remaining; p.value += l.value; byProduct.set(l.product_id, p);
  }
  return `
    ${sh.length ? `<div class="banner">⚠ Продажи без полного остатка: ${sh.map((s) => `${day(s.date)} ${esc(s.product)} (${esc(s.marketplace)}), не хватило ${s.missing} из ${s.qty} шт.`).join('; ')}. Себестоимость этих продаж посчитана только по имевшемуся товару.</div>` : ''}
    <div class="grid two">
      <section class="card"><h2>Остатки на ${day(state.to)}</h2><div class="table-wrap"><table>
        <thead><tr><th>Товар</th><th>Остаток, шт.</th><th>Стоимость</th></tr></thead>
        <tbody>${[...byProduct.values()].map((p) => `<tr><td>${esc(p.name)}</td><td>${p.qty}</td><td>${money(p.value)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td>Итого</td><td>${st.qty}</td><td>${money(st.value)}</td></tr></tfoot></table></div>
        <p class="muted">Деньги в остатках = Σ (остаток партии × цена закупки этой партии).</p></section>
      <section class="card"><h2>Партии FIFO</h2><div class="table-wrap"><table>
        <thead><tr><th>Товар</th><th>Поступление</th><th>Цена</th><th>Пришло</th><th>Осталось</th><th>Стоимость</th></tr></thead>
        <tbody>${st.lots.map((l) => `<tr class="${l.remaining === 0 ? 'sub' : ''}"><td>${esc(l.product)}</td><td>${day(l.lot_date)}</td><td>${money(l.unit_cost)}</td><td>${l.received}</td><td>${l.remaining}</td><td>${money(l.value)}</td></tr>`).join('')}</tbody></table></div>
        <p class="muted">Серые строки — партии, полностью проданные к выбранной дате.</p></section>
    </div>
    <section class="card" style="margin-top:14px"><h2>SQL остатков</h2><pre class="sql">${esc(store.sql.stock)}</pre></section>`;
}

function options(items, label = (x) => x.name) { return items.map((x) => `<option value="${x.id}">${esc(label(x))}</option>`).join(''); }
function ops() {
  const prods = store.products();
  const mps = store.marketplaces();
  const today = state.to;
  const sales = store.listSales();
  return `
    <p class="muted">Любая добавленная операция сразу пересчитывает FIFO по товару, остатки и прибыль. Можно вводить и задним числом.</p>
    <div class="grid forms">
      <section class="card"><h2>Новое поступление</h2><form class="f" id="f-purchase">
        <label>Товар<select name="product">${options(prods)}</select></label>
        <div class="row"><label>Дата<input type="date" name="date" value="${today}" required></label>
          <label>Кол-во<input type="number" name="qty" min="1" step="1" value="1" required></label>
          <label>Цена закупки, ₽<input type="number" name="price" min="0" step="0.01" value="700" required></label></div>
        <div class="err"></div><button>Добавить поступление</button></form></section>
      <section class="card"><h2>Новая продажа</h2><form class="f" id="f-sale">
        <div class="row" style="grid-template-columns:1fr 1fr"><label>Площадка<select name="marketplace">${options(mps)}</select></label>
          <label>Товар<select name="product">${options(prods)}</select></label></div>
        <div class="row"><label>Дата<input type="date" name="date" value="${today}" required></label>
          <label>Кол-во<input type="number" name="qty" min="1" step="1" value="1" required></label>
          <label>Цена за ед., ₽<input type="number" name="price" min="0" step="0.01" value="1500" required></label></div>
        <div class="row"><label>Комиссия, ₽<input type="number" name="commission" min="0" step="0.01" value="0"></label>
          <label>Логистика, ₽<input type="number" name="logistics" min="0" step="0.01" value="0"></label>
          <label>Реклама, ₽<input type="number" name="ads" min="0" step="0.01" value="0"></label></div>
        <div class="err"></div><button>Добавить продажу</button></form></section>
      <section class="card"><h2>Возврат от покупателя</h2><form class="f" id="f-return">
        <label>Продажа<select name="sale">${options(sales, (s) => `${day(s.date)} · ${s.marketplace} · ${s.product} · ${s.qty} шт.`)}</select></label>
        <div class="row" style="grid-template-columns:1fr 1fr"><label>Дата<input type="date" name="date" value="${today}" required></label>
          <label>Кол-во<input type="number" name="qty" min="1" step="1" value="1" required></label></div>
        <div class="err"></div><button>Оформить возврат</button></form></section>
    </div>
    <div class="grid two" style="margin-top:14px">
      <section class="card"><h2>Поступления</h2>${table(['Дата', 'Товар', 'Шт.', 'Цена', 'Источник'],
        store.listPurchases().map((p) => [day(p.date), p.product, p.qty, money(p.unit_cost), `${p.source}`]))}</section>
      <section class="card"><h2>Продажи</h2>${table(['Дата', 'Площадка', 'Товар', 'Шт.', 'Цена', 'Возвр.', 'Расходы'],
        sales.map((s) => [day(s.date), s.marketplace, s.product, s.qty, money(s.unit_price), s.returned || '', money(s.expenses)]))}</section>
    </div>
    ${store.listReturns().length ? `<section class="card" style="margin-top:14px"><h2>Возвраты</h2>${table(['Дата', 'Площадка', 'Товар', 'Шт.'], store.listReturns().map((r) => [day(r.date), r.marketplace, r.product, r.qty]))}</section>` : ''}`;
}

function table(head, rows) {
  if (!rows.length) return '<p class="muted">Пока пусто.</p>';
  return `<div class="table-wrap"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

function sync() {
  const r = state.syncResult;
  const listings = store.all(`SELECT p.name AS product, m.name AS marketplace, l.external_id FROM listings l
    JOIN products p ON p.id = l.product_id JOIN marketplaces m ON m.id = l.marketplace_id ORDER BY p.name, m.name`);
  return `
    <p class="muted">Имитация API Ozon и Wildberries: ответы площадок приводятся к единым событиям и записываются по ключу «источник + номер операции».
    Повторная доставка той же операции ничего не дублирует, изменённая задним числом — обновляет запись и пересчитывает FIFO товара.</p>
    <div class="actions">
      <button data-sync="new">Загрузить новые заказы</button>
      <button data-sync="repeat" class="ghost">Повторить загрузку (те же данные)</button>
      <button data-sync="backdated" class="ghost">Правка задним числом + возврат</button>
      <button id="dl-db" class="ghost">Скачать SQLite</button>
      <button id="reset-db" class="danger">Сбросить к тестовым данным</button>
    </div>
    ${r ? `<div class="card" style="margin-bottom:14px"><h2>Результат: ${esc(r.scenario)}</h2>
      <p>Получено <b>${r.received}</b> операций: новых <b>${r.inserted}</b>, обновлено <b>${r.updated}</b>, без изменений <b>${r.unchanged}</b>,
      не сопоставлено с товаром <b>${r.unmapped}</b>${r.errors.length ? `, ошибок <b class="neg">${r.errors.length}</b>` : ''}.
      Полнота: ${r.inserted + r.updated + r.unchanged + r.unmapped + r.errors.length === r.received ? '<b class="pos">все операции учтены</b>' : '<b class="neg">есть расхождение</b>'}.</p>
      <p>Прибыль за всё время: ${money(r.before.profit)} → <b>${money(r.after.profit)}</b>; выручка: ${money(r.before.revenue)} → <b>${money(r.after.revenue)}</b>.</p>
      ${r.errors.length ? `<ul>${r.errors.map((e) => `<li class="neg">${esc(e)}</li>`).join('')}</ul>` : ''}</div>` : ''}
    <div class="grid two">
      <section class="card"><h2>Журнал загрузок</h2>${table(['Время', 'Сценарий', 'Получено', 'Новых', 'Обновл.', 'Без изм.', 'Не сопост.'],
        store.syncLog().map((l) => [l.at, l.scenario, l.received, l.inserted, l.updated, l.unchanged, l.unmapped]))}</section>
      <section class="card"><h2>Идентификаторы товаров на площадках</h2>${table(['Товар', 'Площадка', 'ID на площадке'],
        listings.map((l) => [l.product, l.marketplace, l.external_id]))}</section>
    </div>`;
}

// ───────────── детализация ─────────────
function openDrill({ metric, productId, marketplaceId, title }) {
  const rows = store.drill({ metric, from: state.from, to: state.to, productId, marketplaceId });
  const sign = (r) => (metric === 'profit' && r.metric !== 'revenue' ? -1 : 1);
  const total = rows.reduce((a, r) => a + sign(r) * r.amount, 0);
  const basis = (r) => {
    if (r.metric === 'revenue') return r.qty >= 0 ? `Продажа ${r.sale_ref}: ${r.sale_qty} × ${money(r.unit_price)}` : `Возврат по продаже ${r.sale_ref}: ${-r.qty} × ${money(r.unit_price)}`;
    if (r.metric === 'cogs') return `${r.qty >= 0 ? 'Списание' : 'Возврат на склад'} партии от ${day(r.lot_date)} (${money(r.lot_cost)}), продажа ${r.sale_ref}`;
    return `${LABEL[r.metric]}, продажа ${r.sale_ref}`;
  };
  $('#drill-title').textContent = title || LABEL[metric];
  $('#drill-sub').textContent = `Период ${day(state.from)} — ${day(state.to)}${metric === 'profit' ? '. Выручка со знаком «+», себестоимость и расходы со знаком «−».' : ''}`;
  $('#drill-body').innerHTML = rows.length ? `<table><thead><tr><th>Дата</th><th class="l">Площадка</th><th class="l">Товар</th><th class="l">Основание</th><th>Кол-во</th><th>Сумма</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td>${day(r.date)}</td><td class="l">${esc(r.marketplace)}</td><td class="l">${esc(r.product)}</td><td class="l">${esc(basis(r))}</td>
      <td>${r.qty ?? ''}</td><td class="${sign(r) * r.amount < 0 ? 'neg' : ''}">${money(sign(r) * r.amount)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td colspan="5">Итого</td><td>${money(total)}</td></tr></tfoot></table>` : '<p class="muted">Операций нет.</p>';
  $('#drill').showModal();
}

boot().catch((e) => {
  $('#app').innerHTML = `<p class="pad neg">Не удалось запустить: ${esc(e.message)}. Откройте страницу через сервер (npm start), а не как файл.</p>`;
  console.error(e);
});
