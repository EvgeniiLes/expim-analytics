import test from 'node:test';
import assert from 'node:assert/strict';
import * as live from '../docs/js/live.js';

const resp = (data, status = 200) => async () => ({ ok: status < 400, status, headers: new Headers(), text: async () => (typeof data === 'string' ? data : JSON.stringify(data)) });

test('отчёт о реализации (finance-api): POST, camelCase, деньги строками, логистика по nmId', async () => {
  const rows = [
    { rrdId: 1, nmId: 111, deliveryService: '50.5', supplierOperName: 'Логистика' }, { rrdId: 2, nmId: 111, deliveryService: '30', supplierOperName: 'Логистика' },
    { rrdId: 3, nmId: 222, deliveryService: '70' }, { rrdId: 4, nmId: 111, deliveryService: '0', supplierOperName: 'Продажа' }, { deliveryService: '99' },
  ];
  let seen = null;
  const spy = async (url, opts) => { seen = { url: String(url), method: opts.method, body: JSON.parse(opts.body) }; return resp(rows)(); };
  const r = await live.wbRealization('t', { dateFrom: '2026-09-01', dateTo: '2026-12-01', fetchImpl: spy });
  assert.equal(r.ok, true);
  assert.equal(seen.method, 'POST'); assert.match(seen.url, /finance-api\.wildberries\.ru\/api\/finance\/v1\/sales-reports\/detailed$/);
  assert.equal(seen.body.dateFrom, '2026-09-01'); assert.equal(seen.body.rrdId, 0);
  assert.deepEqual(r.logByNm, { 111: 80.5, 222: 70 });
  assert.equal(r.logKey, 'deliveryService');
  const alt = await live.wbRealization('t', { dateFrom: 'a', dateTo: 'b', fetchImpl: resp([{ nmId: 5, deliveryAmount: '12,5' }]) });
  assert.deepEqual(alt.logByNm, { 5: 12.5 }, 'запасное имя поля и запятая как разделитель');
  const empty = await live.wbRealization('t', { dateFrom: 'a', dateTo: 'b', fetchImpl: resp('') });
  assert.deepEqual(empty.logByNm, {}, 'пустой ответ (нет данных) не ломает загрузку');
  const gone = await live.wbRealization('t', { dateFrom: 'a', dateTo: 'b', fetchImpl: resp({ title: 'path not found' }, 404) });
  assert.equal(gone.ok, false); assert.equal(gone.status, 404);
});

test('реклама: кампании собираются из групп, расход суммируется по артикулам и дням', async () => {
  const camps = await live.wbAdCampaigns('t', { fetchImpl: resp({ adverts: [{ type: 9, status: 9, advert_list: [{ advertId: 1 }, { advertId: 2 }] }, { type: 8, status: 11, advert_list: [{ advertId: 3 }] }], all: 3 }) });
  assert.deepEqual(camps.ids, [1, 2, 3]);
  const stats = [{ advertId: 1, days: [{ apps: [{ nm: [{ nmId: 111, sum: 100 }, { nmId: 222, sum: 40 }] }] }, { apps: [{ nm: [{ nmId: 111, sum: 25.5 }] }] }] }, { advertId: 2, days: [{ apps: [{ nm: [{ nmId: 222, sum: 10 }] }] }] }];
  const r = await live.wbAdSpend('t', { ids: [1, 2], from: '2026-12-01', to: '2026-12-10', fetchImpl: resp(stats) });
  assert.deepEqual(r.byNm, { 111: 125.5, 222: 50 });
  const denied = await live.wbAdSpend('t', { ids: [1], from: 'a', to: 'b', fetchImpl: resp({ title: 'unauthorized' }, 401) });
  assert.equal(denied.ok, false); assert.equal(denied.status, 401);
});

test('реклама: поддерживаются оба варианта вложенных полей (nm и nms, nmId и nm_id), структура ответа возвращается', async () => {
  const v1 = [{ advertId: 1, sum: 150, days: [{ apps: [{ nm: [{ nmId: 111, sum: 100 }] }] }] }];
  const v2 = [{ advertId: 1, sum: 80, days: [{ date: 'x', apps: [{ appType: 1, nms: [{ nm_id: 111, spend: 30 }, { nmId: 222, sum: 50 }] }] }] }];
  const a = await live.wbAdSpend('t', { ids: [1], from: 'a', to: 'b', fetchImpl: resp(v1) });
  assert.deepEqual(a.byNm, { 111: 100 });
  const b = await live.wbAdSpend('t', { ids: [1], from: 'a', to: 'b', fetchImpl: resp(v2) });
  assert.deepEqual(b.byNm, { 111: 30, 222: 50 });
  assert.equal(b.campSum, 80); assert.match(b.shape, /nm_id|nmId/);
  const none = await live.wbAdSpend('t', { ids: [1], from: 'a', to: 'b', fetchImpl: resp([{ advertId: 1, sum: 40, days: [{ apps: [{ views: 5 }] }] }]) });
  assert.deepEqual(none.byNm, {}); assert.equal(none.campSum, 40, 'расход кампании виден, даже если нет разбивки по товарам');
});

test('реклама: при отключении старого метода список кампаний берётся из нового', async () => {
  let n = 0;
  const f = async () => (n++ === 0 ? resp({ title: 'path not found' }, 404)() : resp({ adverts: [{ id: 5 }, { id: 6 }] })());
  const c = await live.wbAdCampaigns('t', { fetchImpl: f });
  assert.deepEqual(c.ids, [5, 6]);
});

