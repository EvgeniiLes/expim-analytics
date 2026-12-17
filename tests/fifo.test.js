import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateFifo } from '../docs/js/fifo.js';
import { newStore, ALL } from './helpers.js';
import { totals } from '../docs/js/db.js';
import { ingest } from '../docs/js/ingest.js';
import { fetchOzon, fetchWb, normalizeOzon, normalizeWb } from '../docs/js/adapters.js';

const feed = (scenario) => [...normalizeOzon(fetchOzon(scenario)), ...normalizeWb(fetchWb(scenario))];
const byName = (rows, product, mp) => rows.find((r) => r.product === product && r.marketplace === mp);

test('FIFO: продажа делится между партиями по разным ценам', () => {
  const { allocations, shortages } = allocateFifo({
    lots: [{ id: 1, date: '2026-12-01', qty: 1, unitCost: 800 }, { id: 2, date: '2026-12-03', qty: 3, unitCost: 1000 }],
    sales: [{ id: 10, date: '2026-12-05', qty: 2 }, { id: 11, date: '2026-12-06', qty: 1 }],
  });
  assert.deepEqual(allocations.map((a) => [a.saleId, a.lotId, a.qty, a.unitCost]),
    [[10, 1, 1, 800], [10, 2, 1, 1000], [11, 2, 1, 1000]]);
  assert.equal(shortages.length, 0);
});

test('Тестовые данные задания: выручка, себестоимость, прибыль, остатки', async () => {
  const s = await newStore();
  const rows = s.report(...ALL);
  const t = totals(rows);
  assert.equal(t.revenue, 6900);
  assert.equal(t.cogs, 4000);
  assert.equal(t.expenses, 1290);
  assert.equal(t.profit, 1610);
  assert.ok(Math.abs(t.margin - 1610 / 6900) < 1e-9);
  // Ozon, Товар А: 2 шт. = 1 по 800 + 1 по 1000; WB, Товар А: 1 по 1000.
  assert.equal(byName(rows, 'Товар А', 'Ozon').cogs, 1800);
  assert.equal(byName(rows, 'Товар А', 'WB').cogs, 1000);
  assert.equal(byName(rows, 'Товар Б', 'Ozon').cogs, 1200);
  assert.equal(byName(rows, 'Товар А', 'Ozon').profit, 3000 - 1800 - 550);
  const stockValue = s.stock(ALL[1]).reduce((a, r) => a + r.value, 0);
  assert.equal(stockValue, 1 * 1000 + 3 * 600);
});

test('Поступление задним числом пересчитывает FIFO только по своему товару', async () => {
  const s = await newStore();
  const before = byName(s.report(...ALL), 'Товар Б', 'Ozon').cogs;
  const a = s.one("SELECT id FROM products WHERE sku = 'A'").id;
  s.upsertPurchase({ source: 'manual', externalId: 'm1', productId: a, date: '2026-12-02', qty: 2, unitCost: 500 });
  const rows = s.report(...ALL);
  // Теперь партии А: 1x800 (01.12), 2x500 (02.12), 3x1000 (03.12) -> Ozon (2 шт.) = 800 + 500.
  assert.equal(byName(rows, 'Товар А', 'Ozon').cogs, 1300);
  assert.equal(byName(rows, 'Товар А', 'WB').cogs, 500);
  assert.equal(byName(rows, 'Товар Б', 'Ozon').cogs, before);
});

test('Повторная загрузка тех же операций ничего не дублирует', async () => {
  const s = await newStore();
  const snapshot = JSON.stringify(s.report(...ALL));
  const res = ingest(s, feed('base'));
  assert.equal(res.inserted + res.updated, 0);
  assert.equal(res.unchanged, res.received);
  assert.equal(JSON.stringify(s.report(...ALL)), snapshot);
  assert.equal(s.listSales().length, 3);
});

test('Правка площадки задним числом и возврат меняют показатели; возврат кладёт товар обратно в свою партию', async () => {
  const s = await newStore();
  ingest(s, feed('new'));
  const res = ingest(s, feed('backdated'));
  assert.ok(res.updated >= 1, 'изменённая продажа обновлена, а не продублирована');
  const rows = s.report(...ALL);
  const ozonA = byName(rows, 'Товар А', 'Ozon');
  assert.equal(ozonA.revenue, 2 * 1450);
  assert.equal(ozonA.commission, 290);
  // Возврат WB-2001 (1 шт. по 1000 из партии 03.12): выручка и себестоимость по WB А обнуляются.
  const wbA = byName(rows, 'Товар А', 'WB');
  assert.equal(wbA.revenue, 0);
  assert.equal(wbA.cogs, 0);
  const lot = s.stock(ALL[1]).find((r) => r.product === 'Товар А' && r.lot_date === '2026-12-03');
  // В партии 03.12 (3 шт.): 1 ушла в Ozon, 1 в WB и вернулась обратно => осталось 2.
  assert.equal(lot.remaining, 2);
});

test('Фильтр по периоду: себестоимость берётся из глобального FIFO, а не пересчитывается на срез', async () => {
  const s = await newStore();
  const rows = s.report('2026-12-06', '2026-12-31');
  const t = totals(rows);
  // Только WB (06.12, А, себестоимость 1000) и Ozon Б (07.12).
  assert.equal(t.revenue, 1500 + 2400);
  assert.equal(byName(rows, 'Товар А', 'WB').cogs, 1000);
  // Остатки на конец среза 06.12 учитывают только то, что произошло к этой дате.
  const v = s.stock('2026-12-06').filter((r) => r.product === 'Товар А').reduce((a, r) => a + r.remaining, 0);
  assert.equal(v, 1);
});

test('Продажа сверх остатка помечается, а не прячется', async () => {
  const s = await newStore();
  const a = s.one("SELECT id FROM products WHERE sku='A'").id;
  const m = s.one("SELECT id FROM marketplaces WHERE code='wb'").id;
  s.upsertSale({ source: 'manual', externalId: 'x', productId: a, marketplaceId: m, date: '2026-12-10', qty: 5, unitPrice: 1500 });
  const sh = s.shortages();
  assert.equal(sh.length, 1);
  assert.equal(sh[0].missing, 4); // на складе А оставалась 1 шт., запросили 5
});
