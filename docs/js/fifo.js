// Чистое ядро FIFO: без БД и без DOM, поэтому легко тестируется.
//
// Вход (по ОДНОМУ товару):
//   lots:    [{id, date, qty, unitCost}]          партии (поступления)
//   sales:   [{id, date, qty}]                    продажи
//   returns: [{id, saleId, date, qty}]            возвраты покупателей
// Выход:
//   allocations: [{saleId, returnId|null, lotId, date, qty, unitCost}]
//                qty > 0 - списание партии под продажу, qty < 0 - возврат на склад
//   shortages:   [{saleId, missing}]              продано больше, чем было на складе

const ORDER = { lot: 0, sale: 1, return: 2 };

export function allocateFifo({ lots, sales, returns = [] }) {
  const events = [
    ...lots.map((x) => ({ type: 'lot', date: x.date, id: x.id, x })),
    ...sales.map((x) => ({ type: 'sale', date: x.date, id: x.id, x })),
    ...returns.map((x) => ({ type: 'return', date: x.date, id: x.id, x })),
  ].sort((a, b) => a.date.localeCompare(b.date) || ORDER[a.type] - ORDER[b.type] || a.id - b.id);

  const queue = []; // партии в порядке прихода: {id, unitCost, left}
  const lotById = new Map();
  const bySale = new Map(); // saleId -> [{lotId, qty, unitCost}] что реально списано (нетто)
  const allocations = [];
  const shortages = [];

  for (const ev of events) {
    if (ev.type === 'lot') {
      const lot = { id: ev.x.id, unitCost: ev.x.unitCost, left: ev.x.qty };
      queue.push(lot);
      lotById.set(lot.id, lot);
    } else if (ev.type === 'sale') {
      let need = ev.x.qty;
      const taken = [];
      for (const lot of queue) {
        if (need === 0) break;
        if (lot.left === 0) continue;
        const q = Math.min(lot.left, need);
        lot.left -= q;
        need -= q;
        taken.push({ lotId: lot.id, qty: q, unitCost: lot.unitCost });
        allocations.push({ saleId: ev.id, returnId: null, lotId: lot.id, date: ev.date, qty: q, unitCost: lot.unitCost });
      }
      bySale.set(ev.id, taken);
      if (need > 0) shortages.push({ saleId: ev.id, missing: need });
    } else {
      // Возврат возвращает товар в те партии, из которых он был списан, начиная с последней:
      // себестоимость возвращённой единицы равна себестоимости проданной.
      let back = ev.x.qty;
      const taken = bySale.get(ev.x.saleId) ?? [];
      for (let i = taken.length - 1; i >= 0 && back > 0; i--) {
        const t = taken[i];
        if (t.qty === 0) continue;
        const q = Math.min(t.qty, back);
        t.qty -= q;
        back -= q;
        lotById.get(t.lotId).left += q;
        allocations.push({ saleId: ev.x.saleId, returnId: ev.id, lotId: t.lotId, date: ev.date, qty: -q, unitCost: t.unitCost });
      }
      // back > 0: вернули то, что продали без остатка (недопоставка); себестоимости нет, на склад не кладём.
    }
  }
  return { allocations, shortages };
}
