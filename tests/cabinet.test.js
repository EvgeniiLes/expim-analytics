import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, newYearStore, ALL } from './helpers.js';
import { totals } from '../docs/js/db.js';
import { syncFromApi } from '../docs/js/sync.js';
import { forecast30 } from '../docs/js/analytics.js';

const sum = (rows, k) => rows.reduce((a, r) => a + r[k], 0);

test('кабинеты: данные изолированы, «все» = сумма кабинетов', async () => {
  const s = await newStore();
  const all0 = totals(s.report(...ALL));
  const cab2 = s.addCabinet('Магазин 2');
  const wb2 = s.ensureMarketplace('wb', 'WB · Магазин 2', cab2);
  const prod = s.one('SELECT id FROM products ORDER BY id LIMIT 1').id;
  s.upsertPurchase({ source: 'erp', externalId: 'P-X', productId: prod, date: '2026-11-01', qty: 10, unitCost: 100, cabinetId: cab2 });
  s.upsertSale({ source: 'wb2', externalId: 'S1', productId: prod, marketplaceId: wb2, date: '2026-12-09', qty: 2, unitPrice: 500 });
  const sumAll = totals(s.report(...ALL));
  s.mpScope = cab2; const c2 = totals(s.report(...ALL));
  s.mpScope = 1; const c1 = totals(s.report(...ALL));
  s.mpScope = null;
  assert.equal(c2.revenue, 1000);
  assert.equal(c1.revenue, all0.revenue, 'в демо-кабинете ничего не изменилось');
  assert.equal(sumAll.revenue, c1.revenue + c2.revenue);
  assert.equal(all0.revenue, 6900);
  s.mpScope = cab2;
  assert.equal(s.series({ from: ALL[0], to: ALL[1], bucket: 'month' }).reduce((x, r) => x + r.revenue, 0), 1000);
  assert.equal(s.stock('2026-12-31').reduce((x, r) => x + r.remaining, 0), 8, 'склад кабинета: 10 пришло, 2 продано');
  assert.equal(s.shortages().length, 0);
  s.mpScope = 1;
  assert.ok(s.stock('2026-12-31').every((r) => r.cabinet_id === 1), 'в демо-кабинете нет партий нового кабинета');
  assert.equal(totals(s.report(...ALL)).revenue, all0.revenue);
  s.mpScope = null;
  const emptyCab = s.addCabinet('Пустой склад');
  s.mpScope = emptyCab;
  assert.equal(s.stock('2026-12-31').length, 0, 'у нового кабинета остатков нет');
  s.mpScope = null;
});

test('кабинет: создание, уникальное имя, удаление только пустого', async () => {
  const s = await newStore();
  const id = s.addCabinet('Пустой');
  assert.throws(() => s.addCabinet('Пустой'), /уже есть/);
  assert.throws(() => s.addCabinet('  '), /название/);
  assert.throws(() => s.deleteCabinet(1), /Демо/);
  s.deleteCabinet(id);
  assert.equal(s.cabinets().length, 1);
  const c2 = s.addCabinet('С продажей');
  const m = s.ensureMarketplace('wb', 'WB · С продажей', c2);
  const prod = s.one('SELECT id FROM products ORDER BY id LIMIT 1').id;
  s.upsertPurchase({ source: 'erp', externalId: 'P-Y', productId: prod, date: '2026-11-01', qty: 5, unitCost: 10 });
  s.upsertSale({ source: 'wb2', externalId: 'S2', productId: prod, marketplaceId: m, date: '2026-12-09', qty: 1, unitPrice: 100 });
  assert.throws(() => s.deleteCabinet(c2), /нельзя/);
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
