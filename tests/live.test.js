import test from 'node:test';
import assert from 'node:assert/strict';
import * as live from '../docs/js/live.js';

const resp = (data, status = 200) => async () => ({ ok: status < 400, status, headers: new Headers(), text: async () => (typeof data === 'string' ? data : JSON.stringify(data)) });

test('отчёт о реализации: логистика суммируется по артикулу WB (nm_id)', async () => {
  const rows = [
    { nm_id: 111, delivery_rub: 50.5, supplier_oper_name: 'Логистика' }, { nm_id: 111, delivery_rub: 30, supplier_oper_name: 'Логистика' },
    { nm_id: 222, delivery_rub: 70 }, { nm_id: 111, delivery_rub: 0, supplier_oper_name: 'Продажа' }, { delivery_rub: 99 },
  ];
  const r = await live.wbRealization('t', { dateFrom: '2026-09-01', dateTo: '2026-12-01', fetchImpl: resp(rows) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.logByNm, { 111: 80.5, 222: 70 });
  const empty = await live.wbRealization('t', { dateFrom: 'a', dateTo: 'b', fetchImpl: resp('') });
  assert.deepEqual(empty.logByNm, {}, 'пустой ответ (нет данных) не ломает загрузку');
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
