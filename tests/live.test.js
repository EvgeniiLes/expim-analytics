import test from 'node:test';
import assert from 'node:assert/strict';
import * as live from '../docs/js/live.js';

const resp = (data, status = 200) => async () => ({ ok: status < 400, status, headers: new Headers(), text: async () => (typeof data === 'string' ? data : JSON.stringify(data)) });

test('отчёт о реализации (finance-api): POST, camelCase, деньги строками, логистика по nmId', async () => {
  const rows = [
    { rrdId: 1, nmId: 111, deliveryRub: '50.5', supplierOperName: 'Логистика' }, { rrdId: 2, nmId: 111, deliveryRub: '30', supplierOperName: 'Логистика' },
    { rrdId: 3, nmId: 222, deliveryRub: '70' }, { rrdId: 4, nmId: 111, deliveryRub: '0', supplierOperName: 'Продажа' }, { deliveryRub: '99' },
  ];
  let seen = null;
  const spy = async (url, opts) => { seen = { url: String(url), method: opts.method, body: JSON.parse(opts.body) }; return resp(rows)(); };
  const r = await live.wbRealization('t', { dateFrom: '2026-09-01', dateTo: '2026-12-01', fetchImpl: spy });
  assert.equal(r.ok, true);
  assert.equal(seen.method, 'POST'); assert.match(seen.url, /finance-api\.wildberries\.ru\/api\/finance\/v1\/sales-reports\/detailed$/);
  assert.equal(seen.body.dateFrom, '2026-09-01'); assert.equal(seen.body.rrdId, 0);
  assert.deepEqual(r.logByNm, { 111: 80.5, 222: 70 });
  assert.equal(r.logKey, 'deliveryRub');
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
