// Расчёты поверх базы: дозаказ, окупаемость, денежный поток, сравнение периодов, авторазбор.
// Все функции читают БД через Store и ничего не пишут.
import { totals } from './db.js';
import { addDays, diffDays, delta } from './periods.js';
import { money, pct, day, signedPct, num } from './format.js';

// ───────────── Дозаказ ─────────────
// Скорость = чистые продажи (продажи − возвраты) за последние 30 дней / 30; если их нет - берём 90 дней.
// Дата заказа = дата, когда закончится товар, минус срок поставки и страховой запас.
export function reorderPlan(store, asOf) {
  const params = store.productParams();
  const stock = new Map();
  for (const l of store.stock(asOf)) stock.set(l.product_id, (stock.get(l.product_id) ?? 0) + l.remaining);
  const lastCost = new Map();
  for (const l of store.lots()) if (l.date <= asOf) lastCost.set(l.product_id, l.unit_cost);
  const n30 = new Map(store.netUnits(addDays(asOf, -29), asOf).map((r) => [r.product_id, r.units]));
  const n90 = new Map(store.netUnits(addDays(asOf, -89), asOf).map((r) => [r.product_id, r.units]));

  const rows = params.map((p) => {
    const qty = stock.get(p.product_id) ?? 0;
    const v30 = (n30.get(p.product_id) ?? 0) / 30;
    const v90 = (n90.get(p.product_id) ?? 0) / 90;
    const velocity = v30 > 0 ? v30 : v90;
    const trend = v90 > 0 ? v30 / v90 : null;
    const cost = lastCost.get(p.product_id) ?? 0;
    const horizon = p.lead_days + p.safety_days + p.cover_days;
    const incQty = p.incoming_qty ?? 0;
    const incIn = incQty > 0 && p.incoming_date ? Math.max(0, diffDays(asOf, p.incoming_date)) : null;
    let status = 'ok', coverDays = null, stockoutDate = null, orderBy = null, daysToOrder = null, gapDays = 0;
    if (velocity <= 0) status = 'no_sales';
    else {
      // Товар в пути: если он придёт раньше, чем закончится склад, запас продлевается; иначе будет разрыв.
      const untilArrival = incIn === null ? null : qty / velocity;
      let daysLeft = qty / velocity;
      if (incIn !== null) {
        if (daysLeft >= incIn) daysLeft = (qty - velocity * incIn + incQty) / velocity + incIn;
        else gapDays = Math.ceil(incIn - daysLeft); // склад закончится до прихода заказа
        if (gapDays) daysLeft = untilArrival;
      }
      coverDays = daysLeft;
      stockoutDate = addDays(asOf, Math.floor(coverDays));
      orderBy = addDays(stockoutDate, -(p.lead_days + p.safety_days));
      daysToOrder = diffDays(asOf, orderBy);
      status = qty === 0 ? 'out' : gapDays > 0 ? 'now' : daysToOrder <= 0 ? 'now' : daysToOrder <= 14 ? 'soon' : 'ok';
    }
    const recQty = velocity > 0 ? Math.max(0, Math.ceil(velocity * horizon - qty - incQty)) : 0;
    return { ...p, stock: qty, velocity, trend, coverDays, stockoutDate, orderBy, daysToOrder, status, gapDays,
      incomingQty: incQty, incomingDate: incQty > 0 ? p.incoming_date : null,
      recQty, unitCost: cost, capital: recQty * cost };
  });
  const rank = { out: 0, now: 1, soon: 2, ok: 3, no_sales: 4 };
  return rows.sort((a, b) => rank[a.status] - rank[b.status] || (a.daysToOrder ?? 1e9) - (b.daysToOrder ?? 1e9));
}
export const REORDER_LABEL = { out: 'Нет в наличии', now: 'Заказывать сейчас', soon: 'Скоро заказывать', ok: 'Запас в норме', no_sales: 'Нет продаж' };

// ───────────── Окупаемость ─────────────
// Партия окупилась, когда накопленные чистые деньги от проданных из неё единиц
// (цена − расходы площадки на единицу) сравнялись с вложенным (кол-во × закупочная цена).
export function paybackByLot(store, asOf) {
  const proceeds = new Map();
  for (const r of store.lotProceeds()) {
    if (r.date > asOf) continue;
    (proceeds.get(r.lot_id) ?? proceeds.set(r.lot_id, []).get(r.lot_id)).push(r);
  }
  const remainingByLot = new Map(store.stock(asOf).map((l) => [l.lot_id, l.remaining]));
  const reorder = new Map(reorderPlan(store, asOf).map((r) => [r.product_id, r]));
  // средняя чистая выручка на единицу по товару (для прогноза по открытым партиям)
  const avgNet = new Map();
  const lots = store.lots().filter((l) => l.date <= asOf);
  for (const l of lots) {
    const rows = proceeds.get(l.id) ?? [];
    const a = avgNet.get(l.product_id) ?? { sum: 0, q: 0 };
    for (const r of rows) { a.sum += r.qty * r.net_unit; a.q += r.qty; }
    avgNet.set(l.product_id, a);
  }
  return lots.map((l) => {
    const invested = l.qty * l.unit_cost;
    let cum = 0, sold = 0, paidDate = null;
    for (const r of proceeds.get(l.id) ?? []) {
      cum += r.qty * r.net_unit; sold += r.qty;
      if (paidDate === null && cum >= invested) paidDate = r.date;
    }
    const remaining = remainingByLot.get(l.id) ?? l.qty - sold;
    const base = { lotId: l.id, productId: l.product_id, product: l.product, date: l.date, qty: l.qty, unitCost: l.unit_cost,
      invested, recovered: cum, sold, remaining };
    if (paidDate) return { ...base, status: 'paid', paidDate, days: diffDays(l.date, paidDate) };
    const a = avgNet.get(l.product_id);
    const m = sold > 0 ? cum / sold : a && a.q > 0 ? a.sum / a.q : 0;
    const v = reorder.get(l.product_id)?.velocity ?? 0;
    const unitsNeeded = m > 0 ? Math.ceil((invested - cum) / m) : Infinity;
    if (!(unitsNeeded <= remaining) || m <= 0) return { ...base, status: 'loss', paidDate: null, days: null };
    if (v <= 0) return { ...base, status: 'open', paidDate: null, days: null, forecastDate: null };
    return { ...base, status: 'open', paidDate: null, days: null, forecastDate: addDays(asOf, Math.ceil(unitsNeeded / v)) };
  });
}

export function paybackByProduct(store, asOf) {
  const lots = paybackByLot(store, asOf);
  const rep = new Map(store.report('2000-01-01', asOf).reduce((m, r) => {
    const a = m.get(r.product_id) ?? { revenue: 0, cogs: 0, expenses: 0 };
    a.revenue += r.revenue; a.cogs += r.cogs; a.expenses += r.expenses; m.set(r.product_id, a); return m;
  }, new Map()));
  const byProduct = new Map();
  for (const l of lots) {
    const a = byProduct.get(l.productId) ?? { productId: l.productId, product: l.product, invested: 0, recovered: 0, paid: [], lots: 0, open: 0, loss: 0 };
    a.invested += l.invested; a.recovered += l.recovered; a.lots++;
    if (l.status === 'paid') a.paid.push(l.days); else if (l.status === 'open') a.open++; else a.loss++;
    byProduct.set(l.productId, a);
  }
  return [...byProduct.values()].map((a) => {
    const r = rep.get(a.productId) ?? { revenue: 0, cogs: 0, expenses: 0 };
    const profit = r.revenue - r.cogs - r.expenses;
    return { ...a, avgDays: a.paid.length ? a.paid.reduce((x, y) => x + y, 0) / a.paid.length : null,
      profit, roi: a.invested ? profit / a.invested : null };
  }).sort((a, b) => (b.roi ?? -1) - (a.roi ?? -1));
}

// Накопленный денежный поток: закупки уходят в минус, поступления от продаж (за вычетом расходов площадок) в плюс.
export function cashCurve(store, { from, to, productId = null, bucket = 'week' }) {
  const flows = store.cashFlows(from, to, productId);
  const key = (d) => (bucket === 'month' ? d.slice(0, 7) : bucket === 'week' ? addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7)) : d);
  const agg = new Map();
  for (const f of flows) agg.set(key(f.date), (agg.get(key(f.date)) ?? 0) + f.flow);
  let cum = 0;
  const points = [...agg.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => { cum += v; return { key: k, flow: v, cum }; });
  // дата выхода в плюс: последний переход накопленного потока через ноль снизу вверх
  let breakEven = null;
  for (let i = 1; i < points.length; i++) if (points[i - 1].cum < 0 && points[i].cum >= 0) breakEven = points[i].key;
  if (points.length && points[0].cum >= 0 && !points.some((p) => p.cum < 0)) breakEven = points[0].key;
  return { points, breakEven, current: cum, minCum: Math.min(0, ...points.map((p) => p.cum)) };
}

// ───────────── Сравнение периодов ─────────────
export function compareTotals(store, a, b) {
  const ra = store.report(...a), rb = store.report(...b);
  const ta = totals(ra), tb = totals(rb);
  const byProduct = new Map();
  const add = (rows, k) => {
    for (const r of rows) {
      const o = byProduct.get(r.product_id) ?? { id: r.product_id, product: r.product, a: 0, b: 0, revA: 0, revB: 0 };
      o[k] += r.profit; o[k === 'a' ? 'revA' : 'revB'] += r.revenue; byProduct.set(r.product_id, o);
    }
  };
  add(ra, 'a'); add(rb, 'b');
  const products = [...byProduct.values()].map((o) => ({ ...o, diff: o.a - o.b, deltaRevenue: delta(o.revA, o.revB) }))
    .sort((x, y) => y.diff - x.diff);
  return { a: ta, b: tb, products,
    delta: { revenue: delta(ta.revenue, tb.revenue), cogs: delta(ta.cogs, tb.cogs), expenses: delta(ta.expenses, tb.expenses),
      profit: delta(ta.profit, tb.profit), units: delta(ta.units, tb.units), marginPp: (ta.margin ?? 0) - (tb.margin ?? 0) } };
}

// ───────────── Авторазбор без ИИ ─────────────
// Правила, которые превращают цифры в выводы. Нужен и как запасной вариант без ключа API.
export function autoReview(store, { from, to, cmp = null, asOf }) {
  const lines = [];
  const rows = store.report(from, to);
  const t = totals(rows);
  const head = `**Период ${day(from)} — ${day(to)}.** Выручка ${money(t.revenue)}, прибыль ${money(t.profit)}, маржа ${pct(t.margin)}.`;
  lines.push(head);
  if (cmp) {
    const c = compareTotals(store, [from, to], cmp);
    const pp = c.delta.marginPp * 100;
    lines.push(`**К периоду ${day(cmp[0])} — ${day(cmp[1])}:** выручка ${signedPct(c.delta.revenue)}, прибыль ${signedPct(c.delta.profit)}, маржа ${pp >= 0 ? '+' : ''}${pp.toFixed(1).replace('.', ',')} п.п.`);
    const drivers = [];
    if (c.delta.revenue !== null && c.delta.expenses !== null && c.delta.expenses > c.delta.revenue + 0.03) drivers.push('расходы площадок растут быстрее выручки');
    if (c.delta.revenue !== null && c.delta.cogs !== null && c.delta.cogs > c.delta.revenue + 0.03) drivers.push('себестоимость растёт быстрее выручки (дорожает закупка или падает цена)');
    if (drivers.length) lines.push(`Причины просадки маржи: ${drivers.join('; ')}.`);
    const worst = c.products.filter((p) => p.diff < 0).slice(-1)[0];
    const best = c.products[0];
    if (best && best.diff > 0) lines.push(`Сильнее всего выросла прибыль: **${best.product}** (${money(best.diff)} к прошлому периоду).`);
    if (worst) lines.push(`Сильнее всего просела прибыль: **${worst.product}** (${money(worst.diff)}).`);
  }
  const prods = new Map();
  for (const r of rows) { const o = prods.get(r.product) ?? { revenue: 0, profit: 0 }; o.revenue += r.revenue; o.profit += r.profit; prods.set(r.product, o); }
  const ranked = [...prods.entries()].sort((x, y) => y[1].profit - x[1].profit);
  if (ranked.length) {
    lines.push(`**Лидер по прибыли:** ${ranked[0][0]} (${money(ranked[0][1].profit)}). **Аутсайдер:** ${ranked.at(-1)[0]} (${money(ranked.at(-1)[1].profit)}, маржа ${pct(ranked.at(-1)[1].revenue ? ranked.at(-1)[1].profit / ranked.at(-1)[1].revenue : null)}).`);
  }
  const ret = store.returnsBySale(from, to);
  const byP = new Map();
  for (const r of ret) { const o = byP.get(r.product) ?? { sold: 0, returned: 0 }; o.sold += r.sold; o.returned += r.returned; byP.set(r.product, o); }
  const highRet = [...byP.entries()].map(([n, o]) => [n, o.returned / o.sold]).filter(([, v]) => v >= 0.08).sort((x, y) => y[1] - x[1]);
  if (highRet.length) lines.push(`**Возвраты выше нормы (≥ 8%):** ${highRet.map(([n, v]) => `${n} — ${pct(v)}`).join(', ')}. Проверьте качество и описание карточки.`);
  const plan = reorderPlan(store, asOf);
  const urgent = plan.filter((p) => ['out', 'now'].includes(p.status));
  if (urgent.length) lines.push(`**Пора заказывать:** ${urgent.map((p) => `${p.product} (≈ ${num(p.recQty)} шт., остатка на ${p.coverDays === null ? 0 : Math.floor(p.coverDays)} дн.)`).join('; ')}.`);
  const soon = plan.filter((p) => p.status === 'soon');
  if (soon.length) lines.push(`**Заказ в ближайшие 2 недели:** ${soon.map((p) => `${p.product} до ${day(p.orderBy)}`).join('; ')}.`);
  const bad = store.listReviews({ from, to, onlyUnanswered: true, maxRating: 2, limit: 10000 });
  if (bad.length) lines.push(`**Негативные отзывы без ответа:** ${bad.length}. Они снижают конверсию карточек, ответить нужно в первую очередь.`);
  const loss = paybackByLot(store, asOf).filter((l) => l.status === 'loss');
  if (loss.length) lines.push(`**Партии, которые не окупаются при текущих ценах:** ${loss.length} (${[...new Set(loss.map((l) => l.product))].join(', ')}).`);
  return lines;
}

// ───────────── Прогноз на 30 дней ─────────────
// Продажи = скорость × 30, но не больше, чем есть на складе и придёт за этот срок. Деньги на единицу
// берутся из последних 30 дней. Это оценка по текущей скорости, без сезонности и акций.
export function forecast30(store, asOf) {
  const plan = reorderPlan(store, asOf);
  const per = new Map();
  for (const r of store.reportAll(addDays(asOf, -29), asOf)) {
    const o = per.get(r.product_id) ?? { units: 0, revenue: 0, profit: 0 };
    o.units += r.units; o.revenue += r.revenue; o.profit += r.profit; per.set(r.product_id, o);
  }
  const items = plan.map((p) => {
    const a = per.get(p.product_id) ?? { units: 0, revenue: 0, profit: 0 };
    const unitRev = a.units > 0 ? a.revenue / a.units : 0, unitProfit = a.units > 0 ? a.profit / a.units : 0;
    const demand = p.velocity * 30;
    const arrives = p.incomingDate ? diffDays(asOf, p.incomingDate) : null;
    const capacity = p.stock + (p.incomingQty && arrives !== null && arrives <= 30 ? p.incomingQty : 0);
    const units = Math.min(demand, capacity);
    const lostUnits = Math.max(0, demand - capacity);
    return { ...p, demand, units, lostUnits, revenue: units * unitRev, profit: units * unitProfit, lostRevenue: lostUnits * unitRev };
  });
  const sum = (k) => items.reduce((x, i) => x + i[k], 0);
  return { items, revenue: sum('revenue'), profit: sum('profit'), lostRevenue: sum('lostRevenue'), lostUnits: sum('lostUnits'),
    urgent: items.filter((i) => ['out', 'now'].includes(i.status)).length };
}
