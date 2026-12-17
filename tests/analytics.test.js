import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { newStore, newYearStore, ALL } from './helpers.js';
import { totals } from '../docs/js/db.js';
import { addDays, addYears, comparePeriod, bucketFor, preset, delta } from '../docs/js/periods.js';
import { reorderPlan, paybackByLot, cashCurve, compareTotals } from '../docs/js/analytics.js';
import { decide, runAutoReplies, DEFAULT_AUTO_REPLY } from '../docs/js/reviews.js';
import { chat, runTool } from '../docs/js/ai.js';
import { syncFromApi } from '../docs/js/sync.js';
import { md } from '../docs/js/format.js';
import { generateWorld } from '../docs/js/datagen.js';

// Маленький мир: товар P, площадка WB, без данных из задания.
async function tiny() {
  const s = await newStore({ withSeed: false });
  const wb = s.ensureMarketplace('wb', 'WB');
  const p = s.ensureProduct('P', 'Товар P');
  return { s, wb, p };
}
const sale = (s, wb, p, id, date, qty, price, fee = 0) =>
  s.upsertSale({ source: 't', externalId: id, productId: p, marketplaceId: wb, date, qty, unitPrice: price,
    fees: { commission: fee, logistics: 0, ads: 0 } });

test('Периоды: предыдущий месяц, смежный отрезок, год назад, пресеты', () => {
  assert.deepEqual(comparePeriod('prev', '2026-11-01', '2026-11-30'), ['2026-10-01', '2026-10-31']);
  assert.deepEqual(comparePeriod('prev', '2026-12-03', '2026-12-12'), ['2026-11-23', '2026-12-02']);
  assert.deepEqual(comparePeriod('yoy', '2026-12-01', '2026-12-17'), ['2025-12-01', '2025-12-17']);
  assert.equal(addYears('2024-02-29', 1), '2025-02-28');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(comparePeriod('custom', 'a', 'b', ['2026-01-01', '2026-01-31']).join(), '2026-01-01,2026-01-31');
  assert.equal(comparePeriod('off', '2026-01-01', '2026-01-31'), null);
  assert.deepEqual(preset('lastmonth', { min: '2025-12-01', max: '2026-12-17' }), ['2026-11-01', '2026-11-30']);
  assert.deepEqual(preset('quarter', { min: '2025-12-01', max: '2026-12-17' }), ['2026-10-01', '2026-12-17']);
  assert.equal(bucketFor('2026-01-01', '2026-12-31'), 'month');
  assert.equal(bucketFor('2026-11-01', '2026-11-30'), 'day');
  assert.equal(delta(110, 100), 0.1);
  assert.equal(delta(5, 0), null);
});

test('Дозаказ: дата заказа = окончание запаса − срок поставки − страховой запас; заказ в пути продлевает запас', async () => {
  const { s, wb, p } = await tiny();
  s.upsertPurchase({ source: 't', externalId: 'l1', productId: p, date: '2026-01-01', qty: 100, unitCost: 50 });
  sale(s, wb, p, 's1', '2026-02-20', 60, 200);
  const asOf = '2026-03-01';
  let r = reorderPlan(s, asOf)[0];
  assert.equal(r.stock, 40);
  assert.equal(r.velocity, 2);                       // 60 шт. за 30 дней
  assert.equal(r.stockoutDate, '2026-03-21');        // 40 / 2 = 20 дней
  assert.equal(r.orderBy, '2026-02-28');             // минус 14 (поставка) и 7 (запас)
  assert.equal(r.status, 'now');
  assert.equal(r.recQty, 92);                        // 2 × (14 + 7 + 45) − 40
  s.setIncoming(p, 50, '2026-03-11');
  r = reorderPlan(s, asOf)[0];
  assert.equal(r.stockoutDate, '2026-04-15');        // (40 − 2×10 + 50) / 2 + 10 = 45 дней
  assert.equal(r.orderBy, '2026-03-25');
  assert.equal(r.status, 'ok');
  assert.equal(r.recQty, 42);
  s.setIncoming(p, 50, '2026-04-30');                // заказ придёт позже, чем закончится склад
  r = reorderPlan(s, asOf)[0];
  assert.ok(r.gapDays > 0);
  assert.equal(r.status, 'now');
});

test('Окупаемость партии: дата, когда деньги от продаж сравнялись с вложенным', async () => {
  const { s, wb, p } = await tiny();
  s.upsertPurchase({ source: 't', externalId: 'l1', productId: p, date: '2026-12-01', qty: 10, unitCost: 100 }); // вложено 1000
  sale(s, wb, p, 's1', '2026-12-05', 5, 200, 250); // чистыми 5 × (200 − 50) = 750
  sale(s, wb, p, 's2', '2026-12-08', 3, 200, 150); // ещё 3 × 150 = 450, итого 1200 ≥ 1000
  const [lot] = paybackByLot(s, '2026-12-10');
  assert.equal(lot.invested, 1000);
  assert.equal(lot.recovered, 1200);
  assert.equal(lot.status, 'paid');
  assert.equal(lot.paidDate, '2026-12-08');
  assert.equal(lot.days, 7);
  assert.equal(lot.remaining, 2);
  const c = cashCurve(s, { from: '2026-12-01', to: '2026-12-10', bucket: 'day' });
  assert.equal(c.current, -1000 + 1200);
  assert.equal(c.breakEven, '2026-12-08');
});

test('Окупаемость: партия, проданная ниже себестоимости, помечается как убыточная', async () => {
  const { s, wb, p } = await tiny();
  s.upsertPurchase({ source: 't', externalId: 'l1', productId: p, date: '2026-12-01', qty: 10, unitCost: 100 });
  sale(s, wb, p, 's1', '2026-12-05', 10, 90);
  assert.equal(paybackByLot(s, '2026-12-10')[0].status, 'loss');
});

test('SQL для ИИ: только чтение, один запрос, база не меняется', async () => {
  const s = await newStore();
  assert.deepEqual(s.readonlySql('SELECT COUNT(*) AS n FROM sales;').rows, [[3]]);
  for (const bad of ['DELETE FROM sales', 'SELECT 1; DROP TABLE sales', 'UPDATE sales SET qty = 0', "PRAGMA writable_schema = 1", 'WITH x AS (SELECT 1) DELETE FROM sales']) {
    assert.throws(() => s.readonlySql(bad), undefined, bad);
  }
  assert.equal(s.one('SELECT COUNT(*) AS n FROM sales').n, 3);
});

test('ИИ-диалог: цикл с инструментами, заголовки запроса и защита от записи', async () => {
  const s = await newStore();
  const seen = [];
  const replies = [
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'run_sql', input: { query: 'SELECT COUNT(*) AS n FROM sales' } },
      { type: 'tool_use', id: 't2', name: 'run_sql', input: { query: 'DELETE FROM sales' } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Продаж: 3' }] },
  ];
  const fetchImpl = async (url, opts) => { seen.push({ url, opts, body: JSON.parse(opts.body) }); return { ok: true, json: async () => replies[seen.length - 1] }; };
  const out = await chat({ key: 'k', store: s, asOf: '2026-12-07', system: 'sys', history: [], userText: 'Сколько продаж?', fetchImpl });
  assert.equal(out.text, 'Продаж: 3');
  assert.equal(seen[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen[0].opts.headers['x-api-key'], 'k');
  assert.equal(seen[0].opts.headers['anthropic-dangerous-direct-browser-access'], 'true');
  const results = seen[1].body.messages.at(-1).content;
  assert.match(results[0].content, /"rows":\[\[3\]\]/);
  assert.equal(results[1].is_error, true);               // запись отклонена, ошибка вернулась модели
  assert.equal(s.one('SELECT COUNT(*) AS n FROM sales').n, 3);
  assert.equal(out.calls.length, 2);
});

test('Автоответы на отзывы: правила по оценке; повторная загрузка не затирает ответ', async () => {
  const { s, wb, p } = await tiny();
  for (const [i, rating] of [5, 4, 3, 1].entries()) {
    s.upsertReview({ source: 't', externalId: `r${i}`, productId: p, marketplaceId: wb, date: '2026-12-01', rating, text: `Отзыв ${rating}` });
  }
  const all = s.listReviews({ from: '2000-01-01', to: '2999-12-31' });
  assert.deepEqual(all.map((r) => decide(r, DEFAULT_AUTO_REPLY)).sort(), ['auto', 'auto', 'draft', 'escalate']);
  assert.deepEqual(runAutoReplies(s, { from: '2000-01-01', to: '2999-12-31' }), { auto: 2, draft: 1, escalate: 1 });
  assert.equal(s.listReviews({ from: '2000-01-01', to: '2999-12-31', onlyUnanswered: true }).length, 2);
  // площадка прислала отзыв повторно с правкой текста: ответ остаётся
  s.upsertReview({ source: 't', externalId: 'r0', productId: p, marketplaceId: wb, date: '2026-12-01', rating: 5, text: 'Отзыв 5 (изменён)' });
  assert.ok(s.listReviews({ from: '2000-01-01', to: '2999-12-31' }).find((r) => r.text.includes('изменён')).answer);
  assert.equal(runAutoReplies(s, { from: '2000-01-01', to: '2999-12-31' }).auto, 0);
});

test('Markdown ответов ИИ экранирует HTML и собирает таблицы и списки', () => {
  assert.ok(!md('<script>alert(1)</script>').includes('<script>'));
  assert.match(md('| a | b |\n|---|---|\n| 1 | **2** |'), /<table>.*<b>2<\/b>/s);
  assert.match(md('- раз\n- два'), /<ul><li>раз<\/li><li>два<\/li><\/ul>/);
});

// ───────────── год демо-данных ─────────────
let year;
before(async () => { year = await newYearStore(); });

test('Год данных: детерминированность, инварианты учёта, нет продаж без остатка', () => {
  const w1 = generateWorld(), w2 = generateWorld();
  assert.equal(JSON.stringify(w1), JSON.stringify(w2));
  const t = totals(year.report(...ALL));
  assert.ok(t.revenue > 1e7 && t.units > 10000);
  assert.ok(Math.abs(t.revenue - t.cogs - t.expenses - t.profit) < 1e-6);
  assert.equal(year.shortages().length, 0);
  // Остатки по партиям = приход − продано + возвращено
  const bought = year.one('SELECT SUM(qty) AS q FROM purchase_lots').q;
  const sold = year.one('SELECT SUM(qty) AS q FROM sales').q;
  const back = year.one('SELECT SUM(qty) AS q FROM returns').q;
  const remaining = year.stock('2999-12-31').reduce((a, r) => a + r.remaining, 0);
  assert.equal(remaining, bought - sold + back);
  assert.ok(year.stock('2999-12-31').every((r) => r.remaining >= 0));
  // сумма динамики по месяцам = итог отчёта
  const months = year.series({ from: ALL[0], to: ALL[1], bucket: 'month' });
  assert.ok(Math.abs(months.reduce((a, m) => a + m.profit, 0) - t.profit) < 1e-6);
  const weeks = year.series({ from: ALL[0], to: ALL[1], bucket: 'week' });
  assert.ok(Math.abs(weeks.reduce((a, m) => a + m.revenue, 0) - t.revenue) < 1e-6);
});

test('Год данных: повторная синхронизация не дублирует, новое окно добавляет только новое', () => {
  const before = JSON.stringify(totals(year.report(...ALL)));
  const again = syncFromApi(year, { to: '2026-12-10' });
  assert.equal(again.inserted + again.updated, 0);
  assert.equal(again.unchanged, again.received);
  assert.equal(JSON.stringify(totals(year.report(...ALL))), before);
  const fresh = syncFromApi(year, { to: '2026-12-17' });
  assert.ok(fresh.inserted > 0 && fresh.unmapped === 0 && fresh.errors.length === 0);
  assert.equal(fresh.inserted + fresh.updated + fresh.unchanged, fresh.received);
});

test('Сравнение периодов согласуется с отчётом, ИИ-инструменты отдают те же цифры', () => {
  const a = ['2026-11-01', '2026-11-30'], b = ['2026-10-01', '2026-10-31'];
  const c = compareTotals(year, a, b);
  assert.equal(c.a.profit, totals(year.report(...a)).profit);
  assert.equal(c.b.profit, totals(year.report(...b)).profit);
  const viaTool = runTool(year, '2026-12-17', 'compare_periods', { a_from: a[0], a_to: a[1], b_from: b[0], b_to: b[1] });
  assert.equal(viaTool.a.profit, c.a.profit);
  const plan = runTool(year, '2026-12-17', 'reorder_plan', {});
  assert.equal(plan.length, 6);
  assert.ok(year.returnsBySale(...ALL).every((r) => r.returned <= r.sold));
});
