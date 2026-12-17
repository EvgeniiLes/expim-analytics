import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, ALL } from './helpers.js';
import { totals } from '../docs/js/db.js';
import { importWbSales } from '../docs/js/wbsales.js';

const row = (o) => ({ date: '2026-11-20T10:00:00', nmId: 111, supplierArticle: 'ART-1', subject: 'Кружка', priceWithDisc: 1000, forPay: 800, isCancel: false, ...o });

test('продажи WB: товар создаётся сам, выручка и комиссия считаются, кабинет изолирован', async () => {
  const s = await newStore();
  const cab = s.addCabinet('Мой WB');
  const rows = [row({ saleID: 'S1', srid: 'a1' }), row({ saleID: 'S2', srid: 'a2', priceWithDisc: 500, forPay: 400 }), row({ saleID: 'S3', srid: 'a3', isCancel: true })];
  const r = importWbSales(s, rows, { cabinetId: cab, marketplaceName: 'WB · Мой WB', today: '2026-12-17' });
  assert.equal(r.sales, 2); assert.equal(r.skipped, 1); assert.equal(r.products, 1);
  s.mpScope = cab;
  const t = totals(s.report(...ALL));
  assert.equal(t.revenue, 1500);
  assert.equal(t.commission, 300);
  s.mpScope = 1;
  assert.equal(totals(s.report(...ALL)).revenue, 6900, 'демо-кабинет не изменился');
});

test('повторная загрузка ничего не дублирует, возвраты: старый учитывается, свежий ждёт решения', async () => {
  const s = await newStore();
  const cab = s.addCabinet('К');
  const rows = [
    row({ saleID: 'S1', srid: 'a1', date: '2026-11-01T10:00:00' }), row({ saleID: 'S2', srid: 'a2', date: '2026-12-15T10:00:00' }),
    row({ saleID: 'R1', srid: 'a1', date: '2026-11-05T10:00:00', priceWithDisc: 0, forPay: -800 }),
    row({ saleID: 'R2', srid: 'a2', date: '2026-12-16T10:00:00', priceWithDisc: 0, forPay: -800 }),
  ];
  const opt = { cabinetId: cab, marketplaceName: 'WB · К', today: '2026-12-17' };
  const r1 = importWbSales(s, rows, opt);
  assert.equal(r1.sales, 2); assert.equal(r1.returns, 1); assert.equal(r1.requests, 1);
  s.mpScope = cab;
  assert.equal(totals(s.report(...ALL)).revenue, 1000 + 1000 - 1000, 'учтён только старый возврат');
  const r2 = importWbSales(s, rows, opt);
  assert.equal(r2.sales, 0); assert.equal(r2.returns, 0); assert.equal(r2.requests, 0);
  assert.equal(s.listReturnRequests({ status: 'pending' }).length, 1);
  s.decideReturnRequest(s.listReturnRequests({ status: 'pending' })[0].id, 'approved');
  assert.equal(totals(s.report(...ALL)).revenue, 0);
});

test('стартовая себестоимость: итог = закупка + логистика + прочее, новые продажи подхватываются', async () => {
  const s = await newStore();
  const cab = s.addCabinet('С');
  importWbSales(s, [row({ saleID: 'S1', srid: 'a1' }), row({ saleID: 'S2', srid: 'a2' })], { cabinetId: cab, marketplaceName: 'WB · С', today: '2026-12-17' });
  s.mpScope = cab;
  const pid = s.costRows()[0].product_id;
  assert.equal(s.shortages().length, 2, 'без себестоимости обе продажи без остатка');
  s.setStartCost(pid, 300 + 50 + 20);
  assert.equal(s.shortages().length, 0);
  assert.equal(totals(s.report(...ALL)).cogs, 740, '2 шт. по 370');
  importWbSales(s, [row({ saleID: 'S3', srid: 'a3', date: '2026-11-25T10:00:00' })], { cabinetId: cab, marketplaceName: 'WB · С', today: '2026-12-17' });
  assert.equal(s.shortages().length, 1, 'новая продажа сначала без партии');
  s.refreshStartLots();
  assert.equal(s.shortages().length, 0);
  assert.equal(totals(s.report(...ALL)).cogs, 1110, '3 шт. по 370');
});

test('реклама и логистика распределяются на продажи выбранных товаров и снимаются при удалении', async () => {
  const s = await newStore();
  const cab = s.addCabinet('Р');
  importWbSales(s, [row({ saleID: 'S1', srid: 'a1', priceWithDisc: 1000, forPay: 800 }), row({ saleID: 'S2', srid: 'a2', priceWithDisc: 3000, forPay: 2400 }),
    row({ saleID: 'S3', srid: 'a3', nmId: 222, supplierArticle: 'ART-2', priceWithDisc: 500, forPay: 400 })], { cabinetId: cab, marketplaceName: 'WB · Р', today: '2026-12-17' });
  s.mpScope = cab;
  const [p1] = s.costRows().filter((r) => r.sku === 'ART-1').map((r) => r.product_id);
  const a = { id: 'x1', type: 'ads', productIds: [p1], from: '2026-11-01', to: '2026-11-30', amount: 400, basis: 'revenue', cabinetId: cab };
  s.saveAllocations([a]);
  let t = totals(s.report(...ALL));
  assert.equal(t.ads, 400, 'вся сумма легла на продажи ART-1, ART-2 не затронут');
  const rows = s.report(...ALL);
  assert.equal(rows.find((r) => r.product === rows[0].product && r.ads === 100) !== undefined || rows.some((r) => r.ads === 400), true);
  s.saveAllocations([{ ...a, id: 'x2', type: 'logistics', amount: 90, basis: 'units' }]);
  t = totals(s.report(...ALL));
  assert.equal(t.ads, 0, 'реклама снята, когда распределения нет');
  assert.equal(t.logistics, 90);
  s.saveAllocations([]);
  assert.equal(totals(s.report(...ALL)).logistics, 0);
});

test('распределение добавляется к данным площадки, а не затирает их, и снимается без потерь', async () => {
  const s = await newStore();
  const cab = s.addCabinet('Б');
  importWbSales(s, [row({ saleID: 'S1', srid: 'a1' })], { cabinetId: cab, marketplaceName: 'WB · Б', today: '2026-12-17' });
  s.mpScope = cab;
  const sale = s.one('SELECT s.id, s.product_id FROM sales s JOIN marketplaces m ON m.id = s.marketplace_id WHERE m.cabinet_id = :c', { c: cab });
  s.setFees(sale.id, { commission: 200, logistics: 0, ads: 50 });
  const a = { id: 'y1', type: 'ads', productIds: [sale.product_id], from: '2026-11-01', to: '2026-11-30', amount: 100, basis: 'units', cabinetId: cab };
  s.saveAllocations([a]);
  assert.equal(totals(s.report(...ALL)).ads, 150, '50 от площадки + 100 распределённых');
  s.applyAllocations();
  assert.equal(totals(s.report(...ALL)).ads, 150, 'повторный пересчёт не копит сумму');
  s.saveAllocations([]);
  assert.equal(totals(s.report(...ALL)).ads, 50, 'после удаления вернулось значение площадки');
});

