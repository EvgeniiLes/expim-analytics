import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, newYearStore, ALL } from './helpers.js';
import { totals } from '../docs/js/db.js';
import { syncFromApi } from '../docs/js/sync.js';
import { forecast30 } from '../docs/js/analytics.js';

const sum = (rows, k) => rows.reduce((a, r) => a + r[k], 0);

test('фильтр кабинета: Ozon + WB дают то же, что «все»', async () => {
  const s = await newStore();
  const all = totals(s.report(...ALL));
  const parts = s.marketplaces().map((m) => { s.mpScope = m.id; return totals(s.report(...ALL)); });
  s.mpScope = null;
  assert.equal(Math.round(sum(parts, 'revenue')), all.revenue);
  assert.equal(Math.round(sum(parts, 'profit')), all.profit);
  assert.equal(all.revenue, 6900);
});

test('заявка на возврат: до одобрения в учёт не попадает, после одобрения пересчитывает', async () => {
  const s = await newStore();
  const sale = s.one("SELECT id FROM sales ORDER BY id LIMIT 1");
  const before = totals(s.report(...ALL));
  assert.equal(s.upsertReturnRequest({ source: 'ozon', externalId: 'rq1', saleId: sale.id, date: '2026-12-08', qty: 1, reason: 'брак' }), 'inserted');
  assert.equal(s.upsertReturnRequest({ source: 'ozon', externalId: 'rq1', saleId: sale.id, date: '2026-12-08', qty: 1 }), 'unchanged');
  assert.equal(totals(s.report(...ALL)).revenue, before.revenue, 'заявка не должна менять выручку');
  const q = s.listReturnRequests({ status: 'pending' });
  assert.equal(q.length, 1);
  s.decideReturnRequest(q[0].id, 'approved', 'ок');
  assert.ok(totals(s.report(...ALL)).revenue < before.revenue, 'после одобрения выручка уменьшилась');
  assert.throws(() => s.decideReturnRequest(q[0].id, 'rejected'), /уже принято/);
});

test('отказ по заявке ничего не меняет, а повторная загрузка не возвращает её в учёт', async () => {
  const s = await newStore();
  const sale = s.one("SELECT id FROM sales ORDER BY id LIMIT 1");
  const before = totals(s.report(...ALL));
  s.upsertReturnRequest({ source: 'ozon', externalId: 'rq2', saleId: sale.id, date: '2026-12-08', qty: 1 });
  s.decideReturnRequest(s.listReturnRequests()[0].id, 'rejected', 'не наш брак');
  assert.deepEqual(totals(s.report(...ALL)), before);
  assert.equal(s.upsertReturnRequest({ source: 'ozon', externalId: 'rq2', saleId: sale.id, date: '2026-12-08', qty: 1 }), 'unchanged');
  assert.equal(s.listReturnRequests({ status: 'rejected' }).length, 1);
});

test('годовые данные: свежие возвраты приходят заявками, повторная загрузка их не дублирует', async () => {
  const s = await newYearStore();
  syncFromApi(s, { to: '2026-12-17' });
  const n1 = s.listReturnRequests({ status: 'pending' }).length;
  assert.ok(n1 > 0, 'есть заявки, ждущие решения');
  const r = syncFromApi(s, { to: '2026-12-17' });
  assert.equal(r.inserted, 0);
  assert.equal(s.listReturnRequests({ status: 'pending' }).length, n1);
});

test('тарифы каталога и прогноз на 30 дней', async () => {
  const s = await newYearStore();
  syncFromApi(s, { to: '2026-12-17' });
  const info = s.listingsInfo();
  assert.ok(info.length > 0 && info.every((l) => l.commission_pct > 0 && l.price > 0));
  const f = forecast30(s, '2026-12-17');
  assert.ok(f.revenue > 0 && f.lostRevenue >= 0);
  assert.ok(f.items.every((i) => i.units <= i.demand + 1e-9));
});
