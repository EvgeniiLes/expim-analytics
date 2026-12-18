// Отрисовка вкладок: функции возвращают HTML-строки. Состояние и события живут в app.js.
import { totals } from './db.js';
import { compareTotals, reorderPlan, REORDER_LABEL, paybackByLot, paybackByProduct, cashCurve, forecast30 } from './analytics.js';
import { maskToken } from './live.js';
import { bucketFor, addDays, PRESETS, COMPARE } from './periods.js';
import { columnChart, lineChart } from './charts.js';
import { decide, templateFor, DEFAULT_AUTO_REPLY } from './reviews.js';
import { esc, money, num, pct, day, signCls, monthLabel, shortDay, signedPct } from './format.js';

export const LABEL = { revenue: 'Выручка', cogs: 'Себестоимость (FIFO)', expenses: 'Расходы', commission: 'Комиссия',
  logistics: 'Логистика', ads: 'Реклама', profit: 'Прибыль', units: 'Продано, шт.' };

// ───────────── общие помощники ─────────────
export function group(rows, nameKey, idKey) {
  const m = new Map();
  for (const r of rows) {
    const g = m.get(r[idKey]) ?? { [nameKey]: r[nameKey], id: r[idKey], revenue: 0, cogs: 0, commission: 0, logistics: 0, ads: 0, units: 0 };
    for (const key of ['revenue', 'cogs', 'commission', 'logistics', 'ads', 'units']) g[key] += r[key];
    m.set(r[idKey], g);
  }
  return [...m.values()].map((g) => ({ ...g, expenses: g.commission + g.logistics + g.ads, profit: g.revenue - g.cogs - g.commission - g.logistics - g.ads }));
}
export function table(head, rows, { cls = '' } = {}) {
  if (!rows.length) return '<p class="muted">Пока пусто.</p>';
  return `<div class="table-wrap"><table class="${cls}"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
const options = (items, label = (x) => x.name, sel = null) => items.map((x) => `<option value="${x.id}"${x.id === sel ? ' selected' : ''}>${esc(label(x))}</option>`).join('');
const chip = (text, cls) => `<span class="chip ${cls}">${esc(text)}</span>`;
const dl = (value, { goodUp = true, neutral = false } = {}) => {
  if (value === null || value === undefined) return '';
  const up = value > 0.0005, down = value < -0.0005;
  const good = neutral ? '' : up === goodUp && (up || down) ? 'pos' : (up || down) ? 'neg' : '';
  return `<span class="delta ${good}">${up ? '▲' : down ? '▼' : '•'} ${signedPct(value)}</span>`;
};
const bucketLabels = (keys, bucket) => keys.map((k) => (bucket === 'month' ? monthLabel(k) : bucket === 'week' ? `нед. ${shortDay(k)}` : shortDay(k)));

// ───────────── Обзор ─────────────
// Состояние загрузки из API у выбранного кабинета: что пришло и что нет.
const hhmm = (ts) => {
  const d = new Date(ts), today = new Date();
  const t = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === today.toDateString() ? t : `${d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })} ${t}`;
};
// Человеческий текст вместо ответа площадки; сырой ответ остаётся в «Подробности».
function stepView(r, s, now) {
  const rate = r.status === 429 || /^429/.test(r.text ?? '');
  const auth = r.status === 401 || /^401/.test(r.text ?? '');
  if (r.ok) return { icon: '✓', cls: 'pos', text: r.text };
  if (rate) return { icon: '⏳', cls: 'warn', text: `WB ограничил частоту запросов. ${s?.nextAt > now ? `Повтор в ${hhmm(s.nextAt)}, приложение сделает его само.` : 'Скоро повторим.'}` };
  if (auth) return { icon: '✕', cls: 'neg', text: 'Токен не принят или у него нет нужной категории (Статистика, Продвижение, Контент, Отзывы): проверьте токен в кабинете WB.' };
  return { icon: '✕', cls: 'neg', text: `Не удалось загрузить${s?.nextAt > now ? `, повтор в ${hhmm(s.nextAt)}` : ''}.` };
}
// Состояние загрузки из API у выбранного кабинета: что пришло и что нет.
function cabinetStatus(store, state) {
  const cab = store.mpScope;
  if (store.live && !state.conns.length) return '<div class="banner">Набор «Мои данные» пуст: здесь только то, что придёт из ваших кабинетов. <button data-goto="api">Добавить подключение</button></div>';
  if (!store.live && (!cab || cab === 1)) return '';
  const names = new Map(store.cabinets().map((c) => [c.id, c.name]));
  const conns = state.conns.filter((c) => (!cab || c.cabinetId === cab) && names.has(c.cabinetId));
  if (!conns.length) return `<div class="banner">Кабинет «${esc(names.get(cab) ?? '')}» без подключений: данных нет. <button class="ghost" data-goto="api">Добавить подключение</button></div>`;
  return conns.map((c) => {
    const LABEL = { cards: 'Карточки', sales: 'Продажи и возвраты', feedbacks: 'Отзывы', logistics: 'Логистика WB', ads: 'Реклама WB', tariffs: 'Тарифы комиссий', products: 'Товары' };
    const now = Date.now();
    const items = Object.entries(c.report?.map ?? {}).map(([k, r]) => ({ k: LABEL[k] ?? k, raw: r.text, ...stepView(r, c.steps?.[k], now), ok: r.ok }));
    const bad = items.filter((i) => !i.ok);
    const head = c.syncing ? '<b>Идёт загрузка из API…</b>' : !items.length ? '<b>Загрузка из API ещё не завершалась.</b>'
      : bad.length ? `<b class="warn">Часть данных ещё грузится</b> <span class="muted">(обновлено ${esc(c.report.at)})</span>` : `<b class="pos">Всё загружено</b> <span class="muted">(${esc(c.report.at)})</span>`;
    return `<div class="banner ${bad.length ? '' : 'info'}"><div class="st-head">${c.marketplace === 'ozon' ? 'Ozon' : 'WB'} · «${esc(names.get(c.cabinetId))}»: ${head}</div>
      <ul class="steps">${items.map((i) => `<li class="${i.cls}"><span class="st-icon">${i.icon}</span><span><b>${esc(i.k)}</b> — ${esc(i.text)}${i.ok ? '' : `<details><summary>Подробности</summary><small>${esc(i.raw)}</small></details>`}</span></li>`).join('')}</ul>
      <button data-act="conn-sync" data-id="${c.id}" ${c.syncing ? 'disabled' : ''}>Загрузить сейчас</button> <button class="ghost" data-act="diag">Скопировать диагностику</button>${state.diag ? `<pre class="sql" style="margin-top:8px">${esc(state.diag)}</pre>` : ''}</div>`;
  }).join('');
}

// Недостачи одним сжатым списком: по товарам, а не по каждой продаже.
function shortBanner(sh) {
  const by = new Map();
  for (const s of sh) { const x = by.get(s.product_id) ?? { name: s.product, miss: 0, sales: 0 }; x.miss += s.missing; x.sales++; by.set(s.product_id, x); }
  const list = [...by.values()].sort((a, b) => b.miss - a.miss);
  const top = list.slice(0, 5).map((x) => `${esc(x.name)} — не хватило ${num(x.miss)} шт. (продаж: ${x.sales})`);
  return `<div class="banner">⚠ Продано больше, чем есть на складе: ${list.length} товаров, ${sh.length} продаж. Себестоимость по ним неполная, прибыль завышена.
    <ul style="margin:6px 0">${top.map((t) => `<li>${t}</li>`).join('')}</ul>${list.length > 5 ? `<div class="muted">…и ещё ${list.length - 5}.</div>` : ''}
    <button data-goto="products">Задать себестоимость</button></div>`;
}

export function overview(ctx) {
  const { store, state } = ctx;
  const A = [state.from, state.to];
  const rows = store.report(...A);
  const t = totals(rows);
  let B = state.cmpPeriod;
  let cmp = B ? compareTotals(store, A, B) : null;
  const cmpEmpty = !!cmp && !cmp.b.revenue && !cmp.b.cogs && !cmp.b.expenses;
  if (cmpEmpty) { cmp = null; B = null; }
  const st = stockSummary(store, state.to);
  const sh = store.shortages();
  const byProduct = group(rows, 'product', 'product_id');
  const best = [...byProduct].sort((a, b) => b.profit - a.profit);
  const topExp = [...group(rows, 'marketplace', 'marketplace_id')].sort((a, b) => b.expenses - a.expenses)[0];

  const insights = [];
  if (t.revenue) {
    insights.push(`За период компания заработала <b class="${signCls(t.profit)}">${money(t.profit)}</b> при выручке ${money(t.revenue)} (маржа ${pct(t.margin)}).`);
    if (cmp) insights.push(`К периоду ${day(B[0])} — ${day(B[1])}: выручка ${dl(cmp.delta.revenue)}, прибыль ${dl(cmp.delta.profit)}, маржа ${cmp.delta.marginPp >= 0 ? '+' : ''}${(cmp.delta.marginPp * 100).toFixed(1).replace('.', ',')} п.п.`);
    if (best.length) insights.push(`Больше всего прибыли приносит <b>${esc(best[0].product)}</b>: ${money(best[0].profit)}${best.length > 1 ? `; меньше всего — ${esc(best.at(-1).product)}: ${money(best.at(-1).profit)}` : ''}.`);
    const biggest = ['commission', 'logistics', 'ads'].map((k) => [k, t[k]]).sort((a, b) => b[1] - a[1])[0];
    insights.push(`Самая крупная статья расходов — ${LABEL[biggest[0]].toLowerCase()} (${money(biggest[1])}, ${pct(biggest[1] / t.expenses)} расходов)${topExp ? `; дороже всего обходится ${esc(topExp.marketplace)}: ${money(topExp.expenses)}, ${pct(topExp.expenses / (topExp.revenue || 1))} его выручки` : ''}.`);
  } else {
    const waiting = store.live && state.conns.some((c) => c.steps?.sales?.nextAt > Date.now());
    const at = waiting ? Math.min(...state.conns.filter((c) => c.steps?.sales?.nextAt > Date.now()).map((c) => c.steps.sales.nextAt)) : 0;
    insights.push(waiting ? `Продажи ещё не загружены: WB ограничил частоту запросов, повтор в <b>${hhmm(at)}</b>. Страница должна быть открыта, дальше всё придёт само. Подробности в блоке загрузки выше.` : 'За выбранный период продаж нет.');
  }
  if (cmpEmpty) insights.push('За период сравнения в данных нет операций, поэтому сравнение не показано.');
  insights.push(st.qty ? `В товарных остатках на ${day(state.to)} заморожено <b>${money(st.value)}</b> (${num(st.qty)} шт.).` : `На ${day(state.to)} остатков на складе нет.`);

  const TIPS = { 'Выручка': 'Сумма продаж за период минус возвраты покупателям', 'Себестоимость': 'Закупочная стоимость проданных единиц по FIFO: сначала списываются самые старые партии', 'Расходы площадок': 'Комиссия + логистика + реклама по продажам периода', 'Прибыль': 'Выручка − себестоимость − расходы площадок', 'Маржинальность': 'Прибыль ÷ выручка', 'Деньги в остатках': 'Остаток товара на складе × закупочная цена его партий (FIFO)' };
  const kpi = (label, value, attrs, hint, cls = '', d = '') =>
    `<button class="kpi" title="${TIPS[label] ?? ''}" ${attrs}><div class="label">${label}</div><div class="value ${cls}">${value}</div><div class="hint">${hint}</div>${d ? `<div class="hint">${d}</div>` : ''}</button>`;
  const dd = (k, o) => (cmp ? `${dl(cmp.delta[k], o)} <span class="muted">к ${cmp.b[k] !== undefined && k !== 'margin' ? money(cmp.b[k]) : ''}</span>` : '');

  // график
  const bucket = bucketFor(...A);
  const sa = store.series({ from: A[0], to: A[1], bucket });
  const sb = B ? store.series({ from: B[0], to: B[1], bucket }) : null;
  const metric = state.chartMetric;
  const pick = (s) => s.map((x) => (metric === 'margin' ? (x.revenue ? x.profit / x.revenue : 0) * 100 : x[metric]));
  const fmt = metric === 'margin' ? (v) => `${v.toFixed(1)}%` : metric === 'units' ? (v) => `${num(v)} шт.` : money;
  const bAligned = sb ? sa.map((_, i) => (sb[i] ? pick(sb)[i] : null)) : null;
  const chart = columnChart({ labels: bucketLabels(sa.map((x) => x.key), bucket), a: pick(sa), b: bAligned, fmt,
    aName: `${day(A[0])} — ${day(A[1])}`, bName: B ? `${day(B[0])} — ${day(B[1])}` : '' });
  const metrics = [['profit', 'Прибыль'], ['revenue', 'Выручка'], ['expenses', 'Расходы'], ['margin', 'Маржа, %'], ['units', 'Штуки']];

  return `
    ${cabinetStatus(store, state)}
    ${sh.length ? (store.live ? `<div class="banner">⚠ Себестоимость не задана у ${new Set(sh.map((x) => x.product_id)).size} товаров: прибыль и маржа завышены. <button data-goto="products">Задать закупочную цену</button></div>` : `<div class="banner">⚠ Есть продажи без полного остатка на складе (${sh.length}): себестоимость по ним посчитана не полностью, поэтому прибыль завышена. <a href="#" data-goto="stock">Показать</a></div>`) : ''}
    <div class="insights"><h3>Главное за период ${day(state.from)} — ${day(state.to)}</h3><ul>${insights.map((i) => `<li>${i}</li>`).join('')}</ul></div>
    <div class="grid kpis">
      ${kpi('Выручка', money(t.revenue), 'data-drill="revenue" data-title="Выручка"', 'за вычетом возвратов', '', dd('revenue'))}
      ${kpi('Себестоимость', money(t.cogs), 'data-drill="cogs" data-title="Себестоимость по FIFO"', 'списано по партиям', '', dd('cogs', { neutral: true }))}
      ${kpi('Расходы площадок', money(t.expenses), 'data-drill="expenses" data-title="Расходы площадок"', 'комиссия, логистика, реклама', '', dd('expenses', { goodUp: false }))}
      ${kpi('Прибыль', money(t.profit), 'data-drill="profit" data-title="Прибыль"', 'выручка − себестоимость − расходы', signCls(t.profit), dd('profit'))}
      ${kpi('Маржинальность', pct(t.margin), 'data-goto="breakdown"', 'прибыль / выручка', '', cmp ? `<span class="delta ${signCls(cmp.delta.marginPp)}">${cmp.delta.marginPp >= 0 ? '+' : ''}${(cmp.delta.marginPp * 100).toFixed(1).replace('.', ',')} п.п.</span>` : '')}
      ${kpi('Деньги в остатках', money(st.value), 'data-goto="stock"', `${num(st.qty)} шт. по закупочной цене`)}
    </div>
    <section class="card" style="margin-bottom:14px">
      <div class="card-head"><h2>Динамика</h2>
        <div class="seg" role="group" aria-label="Показатель графика">${metrics.map(([k, l]) => `<button class="${metric === k ? 'on' : ''}" data-act="chart-metric" data-v="${k}">${l}</button>`).join('')}</div></div>
      ${chart}
      <p class="muted" style="margin:6px 0 0">${bucket === 'month' ? 'По месяцам' : bucket === 'week' ? 'По неделям' : 'По дням'}. ${B ? 'Периоды сравниваются по порядку отрезков.' : 'Включите «Сравнение» вверху, чтобы наложить другой период.'}</p>
    </section>
    ${forecastCard(store, state)}
    <div class="grid two">
      <section class="card"><h2>Какие товары приносят прибыль</h2>${profitBars(best, cmp)}</section>
      <section class="card"><h2>Где самые высокие расходы</h2>${expenseBars(rows)}</section>
    </div>
    ${cmp ? `<section class="card" style="margin-bottom:14px"><h2>Что изменилось по товарам</h2>${compareTable(cmp, A, B)}</section>` : ''}
    <section class="card"><h2>Товары по площадкам</h2>${breakdownTable(rows, t)}
      <p class="muted">Нажмите на сумму — откроется список операций, из которых она сложилась.</p></section>`;
}

const STATUS_CLS = { out: 'bad', now: 'bad', soon: 'warn', ok: 'good', no_sales: '' };
function forecastCard(store, state) {
  const f = forecast30(store, state.asOf);
  const rows = f.items.map((i) => [esc(i.product), num(i.stock) + (i.incomingQty ? ` <small class="muted">+${num(i.incomingQty)} в пути</small>` : ''),
    i.coverDays === null ? '—' : `${num(Math.floor(i.coverDays))} дн.`, i.orderBy ? day(i.orderBy) : '—',
    money(i.revenue), money(i.profit), i.lostRevenue > 0 ? `<span class="neg">−${money(i.lostRevenue)}</span>` : '—', chip(REORDER_LABEL[i.status], STATUS_CLS[i.status])]);
  return `<section class="card" style="margin-bottom:14px">
    <div class="card-head"><h2>Остатки и прогноз на 30 дней <small class="muted">на ${day(state.asOf)}</small></h2>
      <button class="ghost" data-goto="stock">Полный план закупок</button></div>
    <div class="grid kpis">
      <div class="kpi static"><div class="label">Прогноз выручки</div><div class="value">${money(f.revenue)}</div><div class="hint">при текущей скорости продаж</div></div>
      <div class="kpi static"><div class="label">Прогноз прибыли</div><div class="value ${signCls(f.profit)}">${money(f.profit)}</div><div class="hint">по марже последних 30 дней</div></div>
      <div class="kpi static"><div class="label">Недопродажи из-за остатков</div><div class="value ${f.lostRevenue > 0 ? 'neg' : ''}">${money(f.lostRevenue)}</div><div class="hint">${num(f.lostUnits)} шт. не хватит до конца срока</div></div>
      <div class="kpi static"><div class="label">Заказать срочно</div><div class="value ${f.urgent ? 'neg' : ''}">${f.urgent} из ${f.items.length}</div><div class="hint">срок заказа уже наступил</div></div>
    </div>
    ${table(['Товар', 'Остаток', 'Хватит на', 'Заказать до', 'Прогноз выручки', 'Прогноз прибыли', 'Недопродажи', 'Статус'], rows)}
    <p class="muted" style="margin:6px 0 0">Оценка по текущей скорости продаж без сезонности и акций. Остатки и закупки считаются по складу выбранного кабинета.</p></section>`;
}

function compareTable(cmp, A, B) {
  return table(['Товар', `Выручка ${day(A[0])}–${day(A[1])}`, `Выручка ${day(B[0])}–${day(B[1])}`, 'Δ выручки', 'Прибыль (период)', 'Прибыль (сравнение)', 'Δ ₽'],
    cmp.products.map((p) => [esc(p.product), money(p.revA), money(p.revB), dl(p.deltaRevenue), money(p.a), money(p.b),
      `<span class="${signCls(p.diff)}">${p.diff > 0 ? '+' : ''}${money(p.diff)}</span>`]));
}

function profitBars(items, cmp) {
  if (!items.length) return '<p class="muted">Нет данных.</p>';
  const max = Math.max(...items.map((i) => Math.abs(i.profit)), 1);
  const diffOf = (id) => cmp?.products.find((p) => p.id === id);
  return `<div class="bars">${items.map((i) => {
    const d = diffOf(i.id);
    return `<div class="bar-row">
      <span class="name" title="${esc(i.product)}">${esc(i.product)}</span>
      <div class="bar-track"><div class="bar-seg ${i.profit >= 0 ? 'pos' : 'neg'}" style="width:${(Math.abs(i.profit) / max) * 100}%"></div></div>
      <span class="bar-val ${signCls(i.profit)}" data-drill="profit" data-p="${i.id}" data-title="Прибыль: ${esc(i.product)}" tabindex="0" role="button" style="cursor:pointer">${money(i.profit)}${d ? `<small class="${signCls(d.diff)}">${d.diff > 0 ? '+' : ''}${money(d.diff)}</small>` : ''}</span>
    </div>`; }).join('')}</div>`;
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
export function breakdownTable(rows, t) {
  if (!rows.length) return '<p class="muted">За период операций нет.</p>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>Товар</th><th>Площадка</th><th>Шт.</th><th>Выручка</th><th>Себестоимость</th><th>Комиссия</th><th>Логистика</th><th>Реклама</th><th>Прибыль</th><th>Маржа</th></tr></thead>
    <tbody>${rows.map((r) => { const ti = `${r.product} · ${r.marketplace}`; return `<tr>
      <td>${esc(r.product)}</td><td class="l">${esc(r.marketplace)}</td><td>${num(r.units)}</td>
      ${cell('revenue', r, r.revenue, `Выручка: ${ti}`)}${cell('cogs', r, r.cogs, `Себестоимость: ${ti}`)}
      ${cell('commission', r, r.commission, `Комиссия: ${ti}`)}${cell('logistics', r, r.logistics, `Логистика: ${ti}`)}${cell('ads', r, r.ads, `Реклама: ${ti}`)}
      ${cell('profit', r, r.profit, `Прибыль: ${ti}`).replace('class="click"', `class="click ${signCls(r.profit)}"`)}<td>${pct(r.margin)}</td></tr>`; }).join('')}</tbody>
    <tfoot><tr><td>Итого</td><td></td><td>${num(t.units)}</td><td>${money(t.revenue)}</td><td>${money(t.cogs)}</td><td>${money(t.commission)}</td><td>${money(t.logistics)}</td><td>${money(t.ads)}</td><td class="${signCls(t.profit)}">${money(t.profit)}</td><td>${pct(t.margin)}</td></tr></tfoot>
  </table></div>`;
}

export function stockSummary(store, to) {
  const lots = store.stock(to);
  return { lots, value: lots.reduce((a, r) => a + r.value, 0), qty: lots.reduce((a, r) => a + r.remaining, 0) };
}

// ───────────── Товары и площадки ─────────────
export function breakdown(ctx) {
  const { store, state } = ctx;
  const rows = store.report(state.from, state.to);
  const t = totals(rows);
  const mini = (items, key) => table([key === 'product' ? 'Товар' : 'Площадка', 'Выручка', 'Себестоимость', 'Расходы', 'Прибыль', 'Маржа'],
    items.map((g) => [esc(g[key]), money(g.revenue), money(g.cogs), money(g.expenses), `<span class="${signCls(g.profit)}">${money(g.profit)}</span>`, pct(g.revenue ? g.profit / g.revenue : null)]));
  return `<div class="grid two"><section class="card"><h2>По товарам</h2>${mini(group(rows, 'product', 'product_id'), 'product')}</section>
    <section class="card"><h2>По площадкам</h2>${mini(group(rows, 'marketplace', 'marketplace_id'), 'marketplace')}</section></div>
    <section class="card"><h2>Товар × площадка</h2>${breakdownTable(rows, t)}</section>
    <section class="card" style="margin-top:14px"><h2>SQL отчёта</h2><p class="muted">Файл <code>docs/sql/report.sql</code>; параметры <code>:from</code>, <code>:to</code>.</p><pre class="sql">${esc(store.sql.report)}</pre></section>`;
}

// ───────────── Товары ─────────────
const TYPE_RU = { ads: 'Реклама', logistics: 'Логистика' };
function allocCard(store, state, crows) {
  if (!crows.length) return '';
  const names = new Map(crows.map((r) => [r.product_id, r.name]));
  const list = store.allocations().filter((a) => !store.mpScope || !a.cabinetId || a.cabinetId === store.mpScope);
  const rows = list.map((a) => {
    const n = store.allocShares(a).length;
    const who = a.productIds.map((id) => names.get(id) ?? '?');
    return [chip(TYPE_RU[a.type], a.type === 'ads' ? 'warn' : ''), esc(who.slice(0, 3).join(', ') + (who.length > 3 ? ` и ещё ${who.length - 3}` : '')), `${day(a.from)} — ${day(a.to)}`,
      money(a.amount), a.basis === 'units' ? 'по штукам' : 'по выручке', n ? `${n}` : '<span class="neg">нет продаж</span>', `<button class="ghost" data-act="alloc-del" data-id="${a.id}">Удалить</button>`];
  });
  return `<section class="card" style="margin-bottom:14px"><h2>Реклама и логистика: распределить на продажи</h2>
    <p class="muted" style="margin:0 0 8px">Выберите товары, период и сумму из рекламного кабинета или отчёта площадки: сумма разложится на продажи этих товаров за период пропорционально выручке или штукам и попадёт в расходы и прибыль. Новые продажи в периоде подхватываются сами. Автоматическая подгрузка рекламы и логистики по API пока не подключена.</p>
    <div class="api-exp"><b>Из WB по API за нужный период:</b>
      <label>с<input type="date" id="api-from" value="${state.from}"></label><label>по<input type="date" id="api-to" value="${state.to}"></label>
      <button data-act="api-exp" data-type="all">Загрузить всё за период</button>
      <button class="ghost" data-act="api-exp" data-type="logistics">Логистика из отчёта о реализации</button>
      <button class="ghost" data-act="api-exp" data-type="ads">Реклама из рекламного кабинета</button></div>
    ${state.expLog ? `<div class="exp-log">${state.expLog.busy ? '<b>Загружаю…</b> (реклама за длинный период идёт дольше, WB пускает 1–3 запроса в минуту)' : `<b>Итог в ${esc(state.expLog.at)}:</b>`}<ul>${state.expLog.lines.map((l) => `<li class="${l.ok ? 'pos' : 'neg'}"><b>${esc(l.name)}</b>: ${esc(l.text)}</li>`).join('')}</ul></div>` : ''}
    <p class="muted" style="margin:6px 0 10px">«Загрузить всё» по очереди берёт продажи, логистику и рекламу (разные серверы WB, у каждого свой лимит, одним запросом их получить нельзя). Загрузка заменяет прежние данные из API только внутри выбранных дат. Отчёт о реализации у WB ограничен одним запросом в минуту, рекламу для длинных периодов страница запрашивает окнами по 31 день с паузами.</p>
    <form class="f" id="f-alloc"><div class="row">
      <label>Что распределяем<select name="type"><option value="ads">Реклама</option><option value="logistics">Логистика</option></select></label>
      <label>Период с<input type="date" name="from" value="${state.from}" required></label>
      <label>по<input type="date" name="to" value="${state.to}" required></label>
      <label>Сумма, ₽<input type="number" name="amount" min="0.01" step="0.01" placeholder="например 12500"></label>
      <label>Делить<select name="basis"><option value="revenue">по выручке</option><option value="units">по штукам</option></select></label>
    </div>
    <label style="display:block;margin-top:8px">Товары (Ctrl или Shift — несколько)<select name="products" multiple size="6" style="width:100%">${crows.map((r) => `<option value="${r.product_id}">${esc(r.name)} · ${esc(r.sku)}${r.sold ? '' : ' (нет продаж)'}</option>`).join('')}</select></label>
    <div class="actions" style="margin-top:8px"><button>Распределить на продажи</button>
      <label class="filebtn ghost-btn">Или файл: артикул; сумма<input type="file" accept=".csv,.txt" data-allocfile hidden></label></div></form>
    ${rows.length ? table(['Тип', 'Товары', 'Период', 'Сумма', 'База', 'Продаж', ''], rows) : ''}</section>`;
}

export function products(ctx) {
  const { store, state } = ctx;
  const mapBy = (rows) => { const m = new Map(); for (const r of rows) m.set(`${r.product_id}:${r.marketplace_id}`, r); return m; };
  const r90 = mapBy(store.report(addDays(state.asOf, -89), state.asOf));
  const r30 = mapBy(store.report(addDays(state.asOf, -29), state.asOf));
  const lastCost = new Map();
  for (const l of store.lots()) lastCost.set(l.product_id, l.unit_cost);
  const stockBy = new Map();
  for (const l of store.stock(state.asOf)) stockBy.set(l.product_id, (stockBy.get(l.product_id) ?? 0) + l.remaining);
  const infos = store.listingsInfo().filter((l) => !store.mpScope || l.cabinet_id === store.mpScope);
  const rows = infos.map((l) => {
    const a = r90.get(`${l.product_id}:${l.marketplace_id}`), b = r30.get(`${l.product_id}:${l.marketplace_id}`);
    const fact = a && a.revenue ? a.commission / a.revenue : null;
    const tariff = l.commission_pct ?? null;
    const gap = fact !== null && tariff !== null ? (fact - tariff) * 100 : null;
    return [`<b>${esc(l.product)}</b><br><small class="muted">${esc(l.sku)}</small>`, esc(l.marketplace), esc(l.external_id),
      l.price ? money(l.price) : l.sale_price != null ? `<span title="Цены в каталоге нет: показана цена последней продажи">${money(l.sale_price)}<br><small class="muted">по продаже</small></span>` : '—', tariff !== null ? pct(tariff) : '—', fact !== null ? pct(fact) : '—',
      gap === null ? '—' : `<span class="${Math.abs(gap) > 1 ? 'neg' : 'pos'}">${gap > 0 ? '+' : ''}${gap.toFixed(1).replace('.', ',')} п.п.</span>`,
      b ? num(b.units) : '0', b ? `<span class="${signCls(b.profit)}">${money(b.profit)}</span>` : '—', pct(b && b.revenue ? b.profit / b.revenue : null),
      money(lastCost.get(l.product_id) ?? 0), num(stockBy.get(l.product_id) ?? 0)];
  });
  const live = state.live;
  const tariffBy = new Map((live?.tariffs ?? []).map((x) => [x.subjectName, x]));
  const liveCode = live?.marketplace === 'ozon' ? 'ozon' : 'wb';
  const known = new Set(store.listingsInfo().filter((l) => l.code === liveCode && l.cabinet_id === live?.cabinetId).map((l) => String(l.external_id)));
  const cards = (live?.cards ?? []).slice(0, 100).map((c) => {
    const tr = tariffBy.get(c.subjectName);
    return [esc(c.nmId), esc(c.vendorCode), esc(c.title ?? ''), esc(c.subjectName ?? ''),
      tr ? `FBO ${num(tr.fbo, 1)}% · FBS ${num(tr.fbs, 1)}% · DBS ${num(tr.dbs, 1)}%` : '—',
      known.has(String(liveCode === 'ozon' ? c.vendorCode : c.nmId)) ? chip('в учёте', 'good') : `<button class="ghost" data-act="card-add" data-nm="${esc(c.nmId)}">Добавить в учёт</button>`];
  });
  const crows = store.costRows();
  const noCostN = crows.filter((r) => r.sold > 0 && !r.real_lots && r.start_cost == null).length;
  const costTable = crows.map((r) => {
    const saved = store.getSetting(`cost:${r.product_id}`, null) ?? {};
    const has = r.real_lots > 0;
    const inp = (name, v) => `<input name="${name}" form="cf-${r.product_id}" type="number" min="0" step="0.01" value="${v ?? ''}" placeholder="0" ${has ? 'disabled' : ''} aria-label="${name} ${esc(r.name)}">`;
    const startPurchase = saved.purchase ?? (r.start_cost != null && !saved.logistics && !saved.other ? r.start_cost : '');
    return `<tr data-costrow><td><b>${esc(r.name)}</b><br><small class="muted">${esc(r.sku)}</small></td><td>${num(r.sold)}</td>
      <td>${inp('purchase', startPurchase)}</td><td>${inp('logistics', saved.logistics)}</td><td>${inp('other', saved.other)}</td>
      <td><b data-total>${r.start_cost != null ? money(r.start_cost) : '—'}</b></td>
      <td>${has ? '<small class="muted">есть закупки: считается по ним (вкладка «Операции»)</small>' : `<form id="cf-${r.product_id}" data-cost="1" class="inline"><input type="hidden" name="product" value="${r.product_id}"><button>Сохранить</button></form>`}</td></tr>`;
  });
  const costCard = crows.length ? `<section class="card" style="margin-bottom:14px">
    <div class="card-head"><div><h2 style="margin:0">Себестоимость товаров ${noCostN ? `<small class="neg">не задана у ${noCostN}</small>` : ''}</h2>
      <p class="muted" style="margin:4px 0 0">Итоговая себестоимость единицы = закупка + логистика до склада + прочие расходы (упаковка, маркировка, брак). Сумма считается сразу при вводе. На проданное количество создаётся стартовая партия, дальше FIFO считает прибыль. Реальные поступления добавляйте на вкладке «Операции»: тогда товар считается по ним.</p></div>
      <div class="actions"><button class="ghost" data-act="cost-template">Скачать шаблон файла</button>
        <label class="filebtn">Загрузить файл (CSV)<input type="file" accept=".csv,.txt" data-costfile hidden></label></div></div>
    <div class="table-wrap"><table><thead><tr><th>Товар</th><th>Продано, шт.</th><th>Закупка, ₽</th><th>Логистика, ₽</th><th>Прочее, ₽</th><th>Итого за шт.</th><th></th></tr></thead>
      <tbody>${costTable.join('')}</tbody></table></div>
    <p class="muted" style="margin:8px 0 0">Файл: колонки <code>артикул; закупка; логистика; прочее</code> (или <code>артикул; себестоимость</code>). Артикул — артикул продавца, ID на площадке или название. Разделитель — точка с запятой, запятая или табуляция.</p></section>` : '';
  return `
    ${costCard}${allocCard(store, state, crows)}
    <div class="card-head"><div><h2 style="margin:0">Товары и тарифы</h2>
      <p class="muted" style="margin:4px 0 0">Список товаров из учёта с ценами и комиссиями площадок. «Комиссия по тарифу» приходит из API каталога, «факт» считается по реальным расходам за 90 дней: расхождение показывает, что площадка берёт не то, что заявлено. Цена берётся из каталога; если каталога нет (тестовые данные), показывается цена последней продажи.</p></div>
      <div class="actions"><button data-act="sync-catalog">${store.mpScope && store.mpScope !== 1 ? 'Подтянуть товары из API кабинета' : 'Подтянуть каталог и тарифы из API'}</button></div></div>
    <section class="card">${rows.length ? '' : `<p class="muted">${store.mpScope && store.mpScope !== 1 ? 'В этом кабинете пока нет товаров. Добавьте токен на вкладке «API» и нажмите «Подтянуть товары из API кабинета».' : 'Товаров пока нет.'}</p>`}${table(['Товар', 'Площадка', 'ID на площадке', 'Цена', 'Комиссия по тарифу', 'Комиссия факт (90 дн.)', 'Расхождение', 'Продано за 30 дн.', 'Прибыль за 30 дн.', 'Маржа', 'Последняя закупка', 'Остаток (склад)'], rows)}
      <p class="muted">${state.dataset === 'year' ? 'В демо тарифы и цены генерируются имитацией API, это не актуальные комиссии WB и Ozon. ' : ''}Подключите боевой кабинет на вкладке «API», чтобы подтянуть настоящие карточки и тарифы WB.</p></section>
    ${live?.cards ? `<section class="card" style="margin-top:14px"><h2>Товары из подключения: ${esc(live.name)} <small class="muted">${num(live.cards.length)} шт.${liveCode === 'wb' ? ', комиссии по предмету из тарифов WB' : ''}</small></h2>
      ${table(['ID', 'Артикул', 'Название', 'Предмет', 'Комиссия по тарифу', ''], cards)}
      ${live.cards.length > 100 ? '<p class="muted">Показаны первые 100.</p>' : ''}</section>` : ''}`;
}

// ───────────── Остатки и дозаказ ─────────────
export function stock(ctx) {
  const { store, state } = ctx;
  const plan = reorderPlan(store, state.asOf);
  const st = stockSummary(store, state.to);
  const sh = store.shortages();
  const statusCls = { out: 'bad', now: 'bad', soon: 'warn', ok: 'good', no_sales: '' };
  const planRows = plan.map((p) => [
    esc(p.product),
    `${num(p.stock)}${p.incomingQty ? `<br><small class="muted">в пути ${num(p.incomingQty)} шт. к ${day(p.incomingDate)}${p.gapDays ? `, <span class="neg">разрыв ${p.gapDays} дн.</span>` : ''}</small>` : ''}`,
    `${num(p.velocity, 1)}${p.trend !== null ? ` <small class="${p.trend > 1.1 ? 'pos' : p.trend < 0.9 ? 'neg' : 'muted'}">${p.trend > 1.1 ? '▲' : p.trend < 0.9 ? '▼' : '•'} ${num(p.trend * 100)}% к 90 дн.</small>` : ''}`,
    p.coverDays === null ? '—' : `${num(Math.floor(p.coverDays))} дн.`,
    p.stockoutDate ? day(p.stockoutDate) : '—',
    p.orderBy ? `<b>${day(p.orderBy)}</b>${p.daysToOrder < 0 ? ` <small class="neg">просрочено на ${-p.daysToOrder} дн.</small>` : p.daysToOrder <= 14 ? ` <small>через ${p.daysToOrder} дн.</small>` : ''}` : '—',
    p.recQty ? `<b>${num(p.recQty)} шт.</b><br><small class="muted">≈ ${money(p.capital)}</small>` : '—',
    chip(REORDER_LABEL[p.status], statusCls[p.status]),
  ]);
  const paramRows = store.productParams().map((p) => `<tr>
      <td>${esc(p.product)}</td>
      <td><input type="number" min="0" step="1" value="${p.lead_days}" data-param="lead_days" data-p="${p.product_id}" aria-label="Срок поставки"></td>
      <td><input type="number" min="0" step="1" value="${p.safety_days}" data-param="safety_days" data-p="${p.product_id}" aria-label="Страховой запас"></td>
      <td><input type="number" min="1" step="1" value="${p.cover_days}" data-param="cover_days" data-p="${p.product_id}" aria-label="Горизонт заказа"></td></tr>`).join('');
  return `
    ${sh.length ? shortBanner(sh) : ''}
    <section class="card" style="margin-bottom:14px"><h2>Когда и сколько заказывать <small class="muted">(на ${day(state.asOf)})</small></h2>
      <p class="muted">Скорость — чистые продажи (за вычетом возвратов) за 30 дней. Дата заказа = дата, когда товар закончится, минус срок поставки и страховой запас.
      Количество = скорость × (срок поставки + запас + горизонт заказа) − остаток − заказанное и ещё не пришедшее (из ERP).</p>
      ${table(['Товар', 'Остаток, шт.', 'Продаж в день', 'Хватит на', 'Закончится', 'Заказать до', 'Рекомендуем', 'Статус'], planRows)}</section>
    <div class="grid two">
      <section class="card"><h2>Параметры закупки</h2>
        <p class="muted">Меняйте срок поставки, страховой запас и горизонт: план пересчитается сразу.</p>
        <div class="table-wrap"><table><thead><tr><th>Товар</th><th>Срок поставки, дн.</th><th>Страховой запас, дн.</th><th>Горизонт заказа, дн.</th></tr></thead><tbody>${paramRows}</tbody></table></div></section>
      <section class="card"><h2>Остатки на ${day(state.to)}</h2>${stockTable(st)}
        <p class="muted">Деньги в остатках = Σ (остаток партии × цена закупки этой партии).</p></section>
    </div>
    <section class="card" style="margin-top:14px"><h2>Партии FIFO</h2>${lotsTable(st.lots)}
      <p class="muted">Серые строки — партии, полностью проданные к выбранной дате.</p></section>
    <section class="card" style="margin-top:14px"><h2>SQL остатков</h2><pre class="sql">${esc(store.sql.stock)}</pre></section>`;
}
function stockTable(st) {
  const byProduct = new Map();
  for (const l of st.lots) {
    const p = byProduct.get(l.product_id) ?? { name: l.product, qty: 0, value: 0 };
    p.qty += l.remaining; p.value += l.value; byProduct.set(l.product_id, p);
  }
  return `<div class="table-wrap"><table><thead><tr><th>Товар</th><th>Остаток, шт.</th><th>Стоимость</th></tr></thead>
    <tbody>${[...byProduct.values()].map((p) => `<tr><td>${esc(p.name)}</td><td>${num(p.qty)}</td><td>${money(p.value)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td>Итого</td><td>${num(st.qty)}</td><td>${money(st.value)}</td></tr></tfoot></table></div>`;
}
function lotsTable(lots) {
  const open = lots.filter((l) => l.remaining > 0);
  const closed = lots.length - open.length;
  return `<div class="table-wrap"><table>
    <thead><tr><th>Товар</th><th>Поступление</th><th>Цена</th><th>Пришло</th><th>Осталось</th><th>Стоимость</th></tr></thead>
    <tbody>${open.map((l) => `<tr><td>${esc(l.product)}</td><td>${day(l.lot_date)}</td><td>${money(l.unit_cost)}</td><td>${num(l.received)}</td><td>${num(l.remaining)}</td><td>${money(l.value)}</td></tr>`).join('')}</tbody></table></div>
    ${closed ? `<p class="muted">Ещё ${closed} полностью проданных партий скрыто.</p>` : ''}`;
}

// ───────────── Окупаемость ─────────────
export function payback(ctx) {
  const { store, state } = ctx;
  const pid = state.paybackProduct;
  const bounds = store.dateBounds();
  const curve = cashCurve(store, { from: bounds.min, to: state.asOf, productId: pid, bucket: 'week' });
  const prods = paybackByProduct(store, state.asOf);
  const lots = paybackByLot(store, state.asOf).filter((l) => !pid || l.productId === pid);
  const invested = lots.reduce((a, l) => a + l.invested, 0);
  const recovered = lots.reduce((a, l) => a + l.recovered, 0);
  const idx = curve.breakEven ? curve.points.findIndex((p) => p.key === curve.breakEven) : -1;
  const chart = lineChart({ labels: curve.points.map((p) => shortDay(p.key)), values: curve.points.map((p) => p.cum), fmt: money,
    marker: idx >= 0 ? { index: idx, label: `Выход в плюс ${day(curve.breakEven)}` } : null });
  const statusChip = { paid: chip('Окупилась', 'good'), open: chip('Окупается', 'warn'), loss: chip('Не окупается', 'bad') };
  const productsSel = store.products();
  return `
    <p class="muted">Партия окупилась, когда деньги от проданных из неё единиц (цена минус комиссия, логистика и реклама) сравнялись с тем, что на неё потрачено. Для ещё не окупившихся партий дата прогнозируется по текущей скорости продаж.</p>
    <div class="actions"><label class="inline">Товар
      <select id="payback-product"><option value="">Все товары</option>${options(productsSel, (x) => x.name, pid)}</select></label></div>
    <div class="grid kpis">
      <div class="kpi static"><div class="label">Вложено в закупки</div><div class="value">${money(invested)}</div><div class="hint">за всё время</div></div>
      <div class="kpi static"><div class="label">Вернулось деньгами</div><div class="value">${money(recovered)}</div><div class="hint">продажи минус расходы площадок</div></div>
      <div class="kpi static"><div class="label">Денежный поток сейчас</div><div class="value ${signCls(curve.current)}">${money(curve.current)}</div><div class="hint">без учёта товара на складе</div></div>
      <div class="kpi static"><div class="label">Выход в плюс</div><div class="value">${curve.breakEven ? day(curve.breakEven) : 'ещё нет'}</div><div class="hint">накопленный поток ≥ 0</div></div>
      <div class="kpi static"><div class="label">Максимальная яма</div><div class="value neg">${money(curve.minCum)}</div><div class="hint">сколько денег нужно было вложить</div></div>
    </div>
    <section class="card" style="margin-bottom:14px"><h2>Накопленный денежный поток${pid ? `: ${esc(productsSel.find((p) => p.id === pid)?.name)}` : ''}</h2>${chart}
      <p class="muted" style="margin:6px 0 0">Закупки уводят линию вниз, продажи (за вычетом расходов площадок) возвращают вверх. Товар на складе в график не входит: это ещё не вернувшиеся деньги.</p></section>
    <section class="card" style="margin-bottom:14px"><h2>По товарам</h2>${table(['Товар', 'Вложено', 'Прибыль', 'ROI', 'Средний срок окупаемости партии', 'Партий окупается', 'Не окупаются'],
      prods.map((p) => [esc(p.product), money(p.invested), `<span class="${signCls(p.profit)}">${money(p.profit)}</span>`, pct(p.roi, 0),
        p.avgDays === null ? '—' : `${num(p.avgDays)} дн.`, p.open, p.loss ? `<span class="neg">${p.loss}</span>` : 0]))}
      <p class="muted">ROI = прибыль / вложено в закупки за всё время.</p></section>
    <section class="card"><h2>По партиям</h2>${table(['Товар', 'Поступила', 'Вложено', 'Вернулось', 'Продано / всего', 'Статус', 'Окупилась / прогноз'],
      lots.map((l) => [esc(l.product), day(l.date), money(l.invested), money(l.recovered), `${num(l.sold)} / ${num(l.qty)}`, statusChip[l.status],
        l.status === 'paid' ? `${day(l.paidDate)} <small class="muted">за ${l.days} дн.</small>` : l.status === 'open' ? (l.forecastDate ? `≈ ${day(l.forecastDate)}` : 'нет продаж') : 'при текущих ценах не вернётся']))}</section>`;
}

// ───────────── Возвраты ─────────────
export function returns(ctx) {
  const { store, state } = ctx;
  const rows = store.returnsBySale(state.from, state.to);
  const sold = rows.reduce((a, r) => a + r.sold, 0), ret = rows.reduce((a, r) => a + r.returned, 0);
  const refunded = rows.reduce((a, r) => a + r.refunded, 0), sunk = rows.reduce((a, r) => a + r.sunk_expenses, 0);
  const reasons = store.returnReasons(state.from, state.to);
  const monthly = store.returnsMonthly(state.from, state.to);
  const rate = (r) => (r.sold ? r.returned / r.sold : null);
  const rateCls = (v) => (v === null ? '' : v >= 0.1 ? 'neg' : v >= 0.07 ? 'warn-t' : '');
  const maxReason = Math.max(...reasons.map((r) => r.qty), 1);
  const chart = columnChart({ labels: monthly.map((m) => monthLabel(m.key)), a: monthly.map((m) => (m.sold ? (m.returned / m.sold) * 100 : 0)),
    fmt: (v) => `${v.toFixed(1)}%`, aName: 'Доля возвратов' });
  return `
    ${returnQueue(store)}
    <p class="muted">Доля возвратов считается по когорте продаж: сколько из проданного в периоде покупатели вернули (в любую дату). Свежие продажи ещё «дозревают»: возвраты по ним приходят с задержкой до 3 недель, поэтому последние недели выглядят лучше, чем есть.
    Данные тянутся из API площадок (на вкладке «API» — какие методы).</p>
    <div class="grid kpis">
      <div class="kpi static"><div class="label">Продано</div><div class="value">${num(sold)} шт.</div></div>
      <div class="kpi static"><div class="label">Возвращено</div><div class="value">${num(ret)} шт.</div><div class="hint">${pct(sold ? ret / sold : null)} от продаж</div></div>
      <div class="kpi static"><div class="label">Сумма возвратов</div><div class="value">${money(refunded)}</div><div class="hint">вернули покупателям</div></div>
      <div class="kpi static"><div class="label">Потерянные расходы</div><div class="value neg">${money(sunk)}</div><div class="hint">комиссия, логистика, реклама по возвращённым заказам (оценка)</div></div>
    </div>
    <div class="grid two">
      <section class="card"><h2>Доля возвратов по месяцам</h2>${chart}</section>
      <section class="card"><h2>Причины возвратов</h2>${reasons.length ? `<div class="bars">${reasons.map((r) => `<div class="bar-row"><span class="name" title="${esc(r.reason)}">${esc(r.reason)}</span>
        <div class="bar-track"><div class="bar-seg pos" style="width:${(r.qty / maxReason) * 100}%;background:var(--c-logistics)"></div></div><span class="bar-val">${num(r.qty)} шт.</span></div>`).join('')}</div>` : '<p class="muted">Возвратов нет.</p>'}</section>
    </div>
    <section class="card" style="margin-top:14px"><h2>По товарам и площадкам</h2>${table(['Товар', 'Площадка', 'Продано', 'Возвращено', 'Доля', 'Сумма возвратов', 'Потерянные расходы'],
      rows.map((r) => [esc(r.product), esc(r.marketplace), num(r.sold), num(r.returned), `<b class="${rateCls(rate(r))}">${pct(rate(r))}</b>`, money(r.refunded), money(r.sunk_expenses)]))}
      <p class="muted">Красным выделена доля от 10%, жёлтым — от 7%. Высокая доля возвратов — повод проверить качество, описание и фото карточки.</p></section>`;
}

function returnQueue(store) {
  const all = store.listReturnRequests();
  const pending = all.filter((r) => r.status === 'pending');
  const done = all.filter((r) => r.status !== 'pending').slice(0, 8);
  const row = (r) => `<tr>
    <td>${day(r.date)}</td><td class="l">${esc(r.product)}</td><td class="l">${esc(r.marketplace)}</td>
    <td>${num(r.qty)} шт. · ${money(r.amount)}</td><td class="l">${esc(r.reason ?? '—')}</td>
    <td class="l"><small class="muted">продажа ${esc(r.sale_ref)}, возвращено ранее ${num(r.already_returned)} из ${num(r.sale_qty)}</small></td>
    <td class="l"><input id="rc-${r.id}" placeholder="Комментарий (необязательно)" aria-label="Комментарий к решению"></td>
    <td class="l"><button data-act="return-approve" data-id="${r.id}">Одобрить</button> <button class="danger" data-act="return-reject" data-id="${r.id}">Отказать</button></td></tr>`;
  return `<section class="card" style="margin-bottom:14px"><div class="card-head"><h2>Заявки на возврат: ждут решения <span class="chip ${pending.length ? 'warn' : 'good'}">${pending.length}</span></h2>
      ${pending.length > 1 ? '<button class="ghost" data-act="return-approve-all">Одобрить все</button>' : ''}</div>
    <p class="muted">Свежие возвраты приходят из API площадок как заявки и в учёт не попадают, пока вы их не одобрите: одобренная заявка уменьшает выручку и возвращает товар на склад (в ту же партию FIFO), отказ ничего не меняет. На боевом сервере решение отправляется в API площадки. Заявки старше 10 дней площадка закрывает сама.</p>
    ${pending.length ? `<div class="table-wrap"><table><thead><tr><th>Дата</th><th class="l">Товар</th><th class="l">Площадка</th><th>Что вернуть</th><th class="l">Причина</th><th class="l">Контекст</th><th class="l">Комментарий</th><th class="l">Решение</th></tr></thead><tbody>${pending.map(row).join('')}</tbody></table></div>` : '<p class="muted">Заявок, ожидающих решения, нет.</p>'}
    ${done.length ? `<h3 style="margin-top:14px">Последние решения</h3>${table(['Дата', 'Товар', 'Площадка', 'Шт.', 'Решение', 'Комментарий'], done.map((r) => [day(r.date), esc(r.product), esc(r.marketplace), r.qty, chip(r.status === 'approved' ? 'одобрено' : 'отказано', r.status === 'approved' ? 'good' : 'bad'), esc(r.comment ?? '')]))}` : ''}</section>`;
}

// ───────────── Отзывы ─────────────
export function reviews(ctx) {
  const { store, state } = ctx;
  const settings = store.getSetting('auto_reply', DEFAULT_AUTO_REPLY);
  const stats = store.reviewStats(state.from, state.to);
  const total = stats.reduce((a, s) => a + s.n, 0);
  const avg = total ? stats.reduce((a, s) => a + s.avg * s.n, 0) / total : null;
  const neg = stats.reduce((a, s) => a + s.negative, 0), un = stats.reduce((a, s) => a + s.unanswered, 0);
  const f = state.reviewFilter;
  const list = store.listReviews({ from: state.from, to: state.to, onlyUnanswered: f !== 'answered' && f !== 'all', maxRating: f === 'attention' ? 3 : 5, limit: 4000 })
    .filter((r) => (f === 'answered' ? r.answer : f === 'all' ? true : !r.answer)).slice(0, 25);
  const ruleSel = (stars) => `<label class="inline">${'★'.repeat(stars)}
    <select data-rule="${stars}">${[['auto', 'ответить сразу'], ['draft', 'черновик, подтверждает человек'], ['escalate', 'только человек']].map(([v, l]) => `<option value="${v}"${settings.rules[stars] === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`;
  const card = (r) => {
    const mode = decide(r, settings);
    return `<div class="review">
      <div class="review-head"><b>${'★'.repeat(r.rating)}<span class="muted">${'★'.repeat(5 - r.rating)}</span></b> ${esc(r.product)} · ${esc(r.marketplace)} · ${day(r.date)}
        ${r.answer ? chip(r.answered_by === 'auto' ? 'автоответ' : r.answered_by === 'ai' ? 'ответ ИИ' : 'ответ вручную', 'good') : chip(mode === 'auto' ? 'уйдёт автоответом' : mode === 'draft' ? 'нужно подтвердить' : 'нужен человек', mode === 'escalate' ? 'bad' : 'warn')}</div>
      <p>${esc(r.text)}</p>
      ${r.answer ? `<p class="answer">↳ ${esc(r.answer)}</p>` : `<textarea id="reply-${r.id}" rows="2" placeholder="Ответ покупателю">${esc(templateFor(r))}</textarea>
        <div class="actions"><button data-act="review-send" data-id="${r.id}">Отправить</button>
        <button class="ghost" data-act="review-ai" data-id="${r.id}">Черновик от ИИ</button></div><div class="err" id="reply-err-${r.id}"></div>`}
    </div>`;
  };
  return `
    <div class="grid kpis">
      <div class="kpi static"><div class="label">Отзывов за период</div><div class="value">${num(total)}</div></div>
      <div class="kpi static"><div class="label">Средняя оценка</div><div class="value">${avg === null ? '—' : num(avg, 2)}</div></div>
      <div class="kpi static"><div class="label">Негативные (1–2★)</div><div class="value ${neg ? 'neg' : ''}">${num(neg)}</div></div>
      <div class="kpi static"><div class="label">Без ответа</div><div class="value">${num(un)}</div></div>
    </div>
    <div class="grid two">
      <section class="card"><h2>Автоответы</h2>
        <p class="muted">Правила решают, что делать с новым отзывом по оценке. Негатив автоматически не отправляется: его видит человек, а ИИ готовит черновик.</p>
        <label class="inline"><input type="checkbox" id="auto-enabled"${settings.enabled ? ' checked' : ''}> Автоответы включены</label>
        <div class="rules">${[5, 4, 3, 2, 1].map(ruleSel).join('')}</div>
        <div class="actions" style="margin-top:12px"><button data-act="run-auto">Обработать отзывы периода по правилам</button></div>
        <p class="muted">В демо ответ сохраняется в базе. На боевом сервере сервис сам опрашивает API площадки и отправляет ответ обратно.</p></section>
      <section class="card"><h2>По товарам</h2>${table(['Товар', 'Площадка', 'Отзывов', 'Оценка', '1–2★', 'Без ответа'],
        stats.map((s) => [esc(s.product), esc(s.marketplace), num(s.n), `<b class="${s.avg < 4 ? 'neg' : s.avg < 4.5 ? 'warn-t' : 'pos'}">${num(s.avg, 2)}</b>`, s.negative || 0, s.unanswered || 0]))}</section>
    </div>
    <section class="card" style="margin-top:14px"><div class="card-head"><h2>Отзывы</h2>
      <div class="seg">${[['attention', 'Требуют внимания (≤3★)'], ['unanswered', 'Без ответа'], ['answered', 'С ответом'], ['all', 'Все']].map(([k, l]) => `<button class="${f === k ? 'on' : ''}" data-act="review-filter" data-v="${k}">${l}</button>`).join('')}</div></div>
      ${list.length ? list.map(card).join('') : '<p class="muted">Нет отзывов по фильтру.</p>'}
      ${list.length === 25 ? '<p class="muted">Показаны первые 25.</p>' : ''}</section>`;
}

// ───────────── Операции ─────────────
export function ops(ctx) {
  const { store, state } = ctx;
  const prods = store.products(), mps = store.marketplaces();
  const today = state.to;
  const sales = store.listSales();
  const recent = sales.slice(-150);
  const REASONS = ['Передумал', 'Брак', 'Не соответствует описанию', 'Повреждена упаковка', 'Долгая доставка', 'Не подошёл размер/объём'];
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
        <label>Продажа (последние 150)<select name="sale">${options([...recent].reverse(), (s) => `${day(s.date)} · ${s.marketplace} · ${s.product} · ${s.qty} шт.`)}</select></label>
        <div class="row"><label>Дата<input type="date" name="date" value="${today}" required></label>
          <label>Кол-во<input type="number" name="qty" min="1" step="1" value="1" required></label>
          <label>Причина<select name="reason">${REASONS.map((r) => `<option>${r}</option>`).join('')}</select></label></div>
        <div class="err"></div><button>Оформить возврат</button></form></section>
    </div>
    <div class="grid two" style="margin-top:14px">
      <section class="card"><h2>Поступления</h2>${table(['Дата', 'Товар', 'Шт.', 'Цена', 'Источник'],
        store.listPurchases().slice(-40).reverse().map((p) => [day(p.date), esc(p.product), p.qty, money(p.unit_cost), esc(p.source)]))}<p class="muted">Последние 40.</p></section>
      <section class="card"><h2>Продажи</h2>${table(['Дата', 'Площадка', 'Товар', 'Шт.', 'Цена', 'Возвр.', 'Расходы'],
        recent.slice(-40).reverse().map((s) => [day(s.date), esc(s.marketplace), esc(s.product), s.qty, money(s.unit_price), s.returned || '', money(s.expenses)]))}<p class="muted">Последние 40.</p></section>
    </div>`;
}

// ───────────── API и подключения ─────────────
// Журнал запросов к WB и Ozon: что отправлено, что ответили, сколько ждали.
function reqLogCard(state) {
  const log = (state.reqLog ?? []).slice(-60).reverse();
  const cls = (s) => (s >= 200 && s < 300 ? 'good' : s === 429 ? 'warn' : 'bad');
  const rows = log.map((e) => [new Date(e.t).toLocaleTimeString('ru-RU'), esc(e.method), `<small>${esc(e.host)}</small><br>${esc(e.path.length > 90 ? e.path.slice(0, 90) + '…' : e.path)}`,
    chip(e.status ? String(e.status) : 'нет ответа', cls(e.status)), `${num(e.ms)} мс`, e.retry ? `${esc(e.retry)} с` : '', esc(e.info ?? '')]);
  return `<section class="card" style="margin-bottom:14px"><div class="card-head"><div><h2 style="margin:0">Журнал запросов к API</h2>
    <p class="muted" style="margin:4px 0 0">Каждое обращение к WB и Ozon из этой страницы: время, адрес, статус, длительность, сколько просит подождать площадка и текст её ошибки. Токены в журнал не попадают. Хранятся последние 100.</p></div>
    <div class="actions"><button class="ghost" data-act="log-refresh">Обновить</button><button class="ghost" data-act="log-copy">Копировать</button><button class="danger" data-act="log-clear">Очистить</button></div></div>
    ${rows.length ? table(['Время', 'Метод', 'Адрес', 'Статус', 'Ответ за', 'Ждать', 'Сообщение площадки'], rows) : '<p class="muted">Запросов пока не было.</p>'}</section>`;
}

export function api(ctx) {
  const { store, state } = ctx;
  const cursor = store.getSetting('api_cursor', null);
  const r = state.syncResult;
  const result = r ? `<div class="card" style="margin-bottom:14px"><h2>Результат: ${esc(r.scenario)}</h2>
      <p>Получено <b>${num(r.received)}</b> операций: новых <b>${num(r.inserted)}</b>, обновлено <b>${num(r.updated)}</b>, без изменений <b>${num(r.unchanged)}</b>,
      не сопоставлено с товаром <b>${num(r.unmapped)}</b>${r.errors.length ? `, ошибок <b class="neg">${r.errors.length}</b>` : ''}.
      Полнота: ${r.inserted + r.updated + r.unchanged + r.unmapped + r.errors.length === r.received ? '<b class="pos">все операции учтены</b>' : '<b class="neg">есть расхождение</b>'}.</p>
      ${r.before ? `<p>Прибыль за всё время: ${money(r.before.profit)} → <b>${money(r.after.profit)}</b>; выручка: ${money(r.before.revenue)} → <b>${money(r.after.revenue)}</b>.</p>` : ''}
      ${r.errors.length ? `<ul>${r.errors.slice(0, 10).map((e) => `<li class="neg">${esc(e)}</li>`).join('')}</ul>` : ''}</div>` : '';
  const syncBlock = state.dataset === 'year' ? `
    <p class="muted">Демо-данные подтягиваются «из API» окном дат: с курсора минус две недели (площадки правят данные задним числом) до выбранной даты. Повтор того же окна ничего не дублирует.
    Курсор сейчас: <b>${cursor ? day(cursor) : 'не задан'}</b>. Последняя дата в данных площадок: ${day(state.worldEnd)}.</p>
    <div class="actions"><label class="inline">Подтянуть по дату <input type="date" id="sync-to" value="${state.worldEnd}" max="${state.worldEnd}"></label>
      <button data-act="sync-api">Подтянуть из API</button>
      <button class="ghost" data-act="sync-api-repeat">Повторить то же окно</button></div>` : `
    <p class="muted">Имитация API Ozon и Wildberries для набора из задания: новые заказы, повтор и правка задним числом с возвратом.</p>
    <div class="actions"><button data-sync="new">Загрузить новые заказы</button>
      <button data-sync="repeat" class="ghost">Повторить загрузку (те же данные)</button>
      <button data-sync="backdated" class="ghost">Правка задним числом + возврат</button></div>`;

  const live = state.live;
  const liveCard = live ? `<section class="card" id="live-results" style="margin-bottom:14px"><h2>Ответы боевого API: ${esc(live.name)}</h2>
      <p class="muted">Только чтение. Если ответ не тот, что ожидается (другой статус или формат), он виден здесь целиком, по нему можно быстро поправить интеграцию.</p>
      ${Object.entries(live.results).map(([k, v]) => `<details open><summary><b>${esc(k)}</b> · ${v.ok ? '<span class="pos">ок</span>' : `<span class="neg">ошибка ${v.status || esc(v.error ?? '')}</span>`} · ${esc(v.summary ?? '')}</summary>
        <pre class="sql">${esc(v.raw ?? '')}</pre></details>`).join('')}</section>` : '';
  const mine = state.conns;
  const connRow = (c) => [c.marketplace === 'ozon' ? 'Ozon' : 'Wildberries', chip('боевой · чтение', 'good'), esc(maskToken(c.token)),
    c.syncing ? chip('загружаю…', 'warn') : c.check ? chip(c.check.ok ? `ок · ${c.check.at}` : `ошибка ${c.check.status || ''} · ${c.check.at}`, c.check.ok ? 'good' : 'bad') : chip('не проверялось', ''),
    `<div class="actions" style="margin:0"><button data-act="conn-sync" data-id="${c.id}">Обновить всё</button> <button class="ghost" data-act="conn-run" data-what="ping" data-id="${c.id}">Проверить</button>
      <button class="ghost" data-act="conn-run" data-what="catalog" data-id="${c.id}">${c.marketplace === 'ozon' ? 'Товары' : 'Карточки и комиссии'}</button>
      ${c.marketplace === 'wb' ? `<button class="ghost" data-act="conn-run" data-what="sales" data-id="${c.id}">Продажи</button>
      <button class="ghost" data-act="conn-run" data-what="feedbacks" data-id="${c.id}">Отзывы</button>
      <button class="ghost" data-act="conn-run" data-what="claims" data-id="${c.id}">Заявки на возврат</button>` : ''}
      <button class="danger" data-act="conn-delete" data-id="${c.id}">Удалить</button></div>`];
  const cabCard = (cab) => {
    const own = mine.filter((c) => c.cabinetId === cab.id);
    const demo = cab.id === 1 ? [['Ozon', chip('демо', 'warn'), 'имитация API', chip('активно', 'good'), '<small class="muted">данные подтягиваются кнопкой ниже</small>'],
      ['Wildberries', chip('демо', 'warn'), 'имитация API', chip('активно', 'good'), '<small class="muted">данные подтягиваются кнопкой ниже</small>']] : [];
    const rows = [...demo, ...own.map(connRow)];
    return `<div class="cab-card"><div class="card-head"><h3 style="margin:0">${esc(cab.name)}${String(store.mpScope) === String(cab.id) ? ' <span class="chip good">выбран</span>' : ''}</h3>
        <div class="actions" style="margin:0">${cab.id !== 1 ? `<button class="danger" data-act="cabinet-delete" data-id="${cab.id}">Удалить кабинет</button>` : ''}</div></div>
      ${own.some((c) => c.marketplace === 'wb') ? '<p class="muted" style="margin:6px 0">После добавления подключения всё загружается само (и затем каждые 30 минут, пока страница открыта; логистика и реклама раз в 6 часов). Глубина продаж WB: <select id="wb-days" style="width:auto"><option value="30">30 дней</option><option value="90" selected>90 дней</option><option value="180">180 дней</option><option value="365">365 дней</option></select> (нужна категория токена «Статистика», WB отдаёт не чаще раза в минуту)</p>' : ''}
      ${rows.length ? table(['Площадка', 'Режим', 'Ключ', 'Статус', 'Действия'], rows) : '<p class="muted">Подключений нет. Добавьте Wildberries или Ozon.</p>'}
      ${own.some((c) => c.marketplace === 'wb') ? `<p class="muted" style="margin:8px 0">Если продажи упираются в лимит WB: выгрузите их скриптом <code>node scripts/wb-pull.mjs 90</code> (он сам ждёт, сколько просит WB) и загрузите файл: <input type="file" accept=".json" data-wbfile data-cab="${cab.id}" aria-label="Файл продаж WB"></p>` : ''}
      <form class="f f-conn" id="f-conn" data-cab="${cab.id}">
        <input type="hidden" name="cabinetId" value="${cab.id}">
        <div class="row" style="grid-template-columns:1fr 1fr 2fr">
          <label>Площадка<select name="marketplace"><option value="wb">Wildberries</option><option value="ozon">Ozon</option></select></label>
          <label>Client-Id (только Ozon)<input name="clientId" autocomplete="off" placeholder="для Ozon"></label>
          <label>Токен / Api-Key (только чтение)<input type="password" name="token" autocomplete="off" required placeholder="вставьте ключ из личного кабинета"></label></div>
        <button>Добавить подключение в «${esc(cab.name)}»</button></form></div>`;
  };

  return `
    <div class="banner info">🔐 <b>Про ключи API.</b> На боевом сервере все ключи (Ozon, Wildberries, модель ИИ) <b>вшиты в сам сервис</b>: лежат в переменных окружения или менеджере секретов,
    в браузер и в репозиторий не попадают, а запросы к площадкам и к ИИ делает сервер (автоматически по расписанию, с журналом и повторами).
    Здесь, в демо, ключ можно ввести самому для проверки: он сохраняется только в этом браузере (<code>localStorage</code>) и уходит только на домены площадок.
    Используйте ключи <b>только на чтение</b>; записывающих запросов (ответ на отзыв, решение по возврату) в демо нет намеренно.</div>
    ${state.dataset !== 'live' ? '<div class="banner info">Реальные кабинеты (токены WB и Ozon) работают в наборе данных <b>«Мои данные»</b>. Сейчас открыт демонстрационный набор. <button data-act="goto-live">Перейти к моим данным</button></div>' : `
    <section class="card" style="margin-bottom:14px"><h2>Кабинеты магазинов</h2>
      <p class="muted">Кабинет объединяет подключения одного магазина к разным площадкам. Выбранный справа вверху кабинет определяет, чьи продажи, возвраты и отзывы показаны. Из боевых подключений WB в кабинет загружаются карточки, тарифы, отзывы, продажи и возвраты; логистика и реклама тоже приходят по API; себестоимость задаётся на вкладке «Товары» (калькулятор или файл) либо закупками на вкладке «Операции».</p>
      ${store.cabinets().map(cabCard).join('')}
      <form class="f" id="f-cabinet" style="margin-top:14px"><div class="row" style="grid-template-columns:2fr 1fr"><label>Новый кабинет<input name="name" required placeholder="Например, ИП Иванов"></label><button>Создать кабинет</button></div></form></section>
    ${liveCard}${reqLogCard(state)}`}
    ${state.dataset !== 'live' ? `<h2>Загрузка демо-данных</h2>
    ${syncBlock}
    ${result}` : ''}
    <div class="grid two">
      <section class="card"><h2>Ключ ИИ (необязательно)</h2>
        <form class="f" id="f-key"><label>Ключ Anthropic API<input type="password" name="key" placeholder="${state.aiKey ? '••••' + state.aiKey.slice(-4) : 'sk-ant-…'}" autocomplete="off"></label>
        <div class="actions"><button>Сохранить в браузере</button><button type="button" class="ghost" data-act="key-clear">Удалить ключ</button></div>
        <p class="muted">${state.aiKey ? `Ключ сохранён (••••${esc(state.aiKey.slice(-4))}).` : 'Ключа нет: вкладка «ИИ-разбор» работает в режиме правил без модели.'}</p></form>
        <h3 style="margin-top:14px">Что настраивается на боевом сервере</h3>
        ${table(['Переменная окружения', 'Для чего'], [['OZON_CLIENT_ID, OZON_API_KEY', 'Seller API Ozon'], ['WB_TOKEN', 'API продавца Wildberries (статистика, отзывы, возвраты)'],
          ['ANTHROPIC_API_KEY', 'Модель для разборов и черновиков ответов'], ['DATABASE_URL', 'PostgreSQL'], ['SYNC_INTERVAL_MIN', 'Период опроса площадок']].map((x) => x.map(esc)))}</section>
      <section class="card"><h2>Откуда берутся данные (на боевом сервере)</h2>
        <p class="muted">Ориентиры по методам; точные пути и права токена сверяются с документацией площадок.</p>
        ${table(['Данные', 'Ozon Seller API', 'Wildberries API'], [
          ['Заказы и продажи', 'отправления: /v3/posting/fbs/list', 'отчёт реализации / статистика продаж'],
          ['Расходы (комиссия, логистика)', 'финансовые операции: /v3/finance/transaction/list', 'детализация отчёта реализации'],
          ['Тарифы комиссий', 'категории и комиссии в карточке товара', '/api/v1/tariffs/commission'],
          ['Заявки на возврат и решения', 'возвраты rFBS: список, одобрить / отклонить', 'заявки покупателей: список и решение'],
          ['Отзывы и ответы', 'отзывы: /v1/review/list, ответ: /v1/review/comment/create', 'feedbacks-api: список и ответ'],
          ['Карточки и остатки', '/v3/product/list, /v4/product/info/stocks', '/content/v2/get/cards/list, остатки'],
        ].map((x) => x.map(esc)))}</section>
    </div>
    <div class="grid two" style="margin-top:14px">
      <section class="card"><h2>Журнал загрузок</h2>${table(['Время', 'Сценарий', 'Получено', 'Новых', 'Обновл.', 'Без изм.', 'Не сопост.'],
        store.syncLog().map((l) => [esc(l.at), esc(l.scenario), num(l.received), num(l.inserted), num(l.updated), num(l.unchanged), num(l.unmapped)]))}</section>
      <section class="card"><h2>Идентификаторы товаров на площадках</h2>${table(['Товар', 'Площадка', 'ID на площадке'], store.listingsInfo().map((l) => [esc(l.product), esc(l.marketplace), esc(l.external_id)]))}</section>
    </div>
    <div class="actions" style="margin-top:14px"><button id="dl-db" class="ghost">Скачать SQLite</button><button id="reset-db" class="danger">Сбросить набор к исходному</button><button id="wipe-all" class="danger">Стереть все данные сайта (токены, кабинеты, базы)</button></div>`;
}

// ───────────── ИИ-разбор ─────────────
export const AI_PROMPTS = [
  'Сделай разбор периода: что с прибылью и маржой, что изменилось к сравниваемому периоду и почему',
  'Что и когда нужно дозаказать? Дай приоритеты и сумму вложений',
  'Какие товары окупаются медленнее всего и стоит ли в них вкладываться',
  'Где мы теряем деньги на возвратах и что с этим делать',
  'Какие отзывы требуют реакции в первую очередь и какие у них общие причины',
  'Сравни последние 30 дней с предыдущими 30 и найди причины изменений',
];
export function ai(ctx) {
  const { state } = ctx;
  return `
    <div class="card chat-card">
      <div class="card-head"><h2>ИИ-разбор данных</h2>
        <span class="chip ${state.aiKey ? 'good' : 'warn'}">${state.aiKey ? 'модель подключена' : 'без ключа: режим правил'}</span></div>
      <p class="muted">${state.aiKey ? 'ИИ сам запрашивает данные (SQL только на чтение, сравнение периодов, план дозаказа, окупаемость, возвраты, отзывы) и объясняет причины. Каждый запрос виден под ответом.'
        : 'Ключ Anthropic вводится на вкладке «API». Без него доступен «Авторазбор»: те же цифры, но выводы по готовым правилам, без модели.'}</p>
      <div class="chips">${AI_PROMPTS.map((p, i) => `<button class="chipbtn" data-act="ai-prompt" data-i="${i}">${esc(p)}</button>`).join('')}</div>
      <div id="chat-log" class="chat-log" aria-live="polite"></div>
      <form class="chat-form" id="f-chat"><textarea name="q" rows="2" placeholder="Спросите про прибыль, закупки, возвраты, отзывы…" required></textarea>
        <div class="actions"><button id="chat-send">Спросить</button><button type="button" class="ghost" data-act="auto-review">Авторазбор (без ИИ)</button>
        <button type="button" class="ghost" data-act="chat-clear">Очистить</button></div></form>
    </div>`;
}

export { PRESETS, COMPARE };


