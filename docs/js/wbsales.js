// Загрузка продаж и возвратов Wildberries (метод статистики /api/v1/supplier/sales) в кабинет.
// Одна строка WB = одна проданная единица. Выручка = цена продавца после скидки (priceWithDisc),
// комиссия WB = priceWithDisc - forPay (приближение: туда входят и эквайринг, и другие удержания WB).
// Логистика и реклама в этом методе не приходят: их отдельно берёт app.js из отчёта о реализации и рекламного кабинета и раскладывает на продажи (db.js, allocShares).
// Себестоимости тут нет: она считается по партиям закупки кабинета (FIFO), пока их нет, остаётся 0.
import { addDays } from './periods.js';

const PENDING_DAYS = 10; // возвраты свежее этого срока приходят заявкой и ждут решения продавца

export function importWbSales(store, rows, { cabinetId, marketplaceName = 'WB', today }) {
  const res = { received: rows.length, sales: 0, updated: 0, unchanged: 0, returns: 0, requests: 0, products: 0, skipped: 0, unmapped: 0 };
  const mid = store.ensureMarketplace('wb', marketplaceName, cabinetId);
  const cut = addDays(today, -PENDING_DAYS);
  const listing = (row) => {
    const nm = String(row.nmId ?? '');
    if (!nm) return null;
    const cur = store.one('SELECT product_id FROM listings WHERE marketplace_id = :m AND external_id = :e', { m: mid, e: nm });
    if (cur) return cur.product_id;
    const sku = String(row.supplierArticle || `WB-${nm}`);
    const name = [row.subject, row.supplierArticle].filter(Boolean).join(' · ') || sku;
    const id = store.ensureProduct(sku, name);
    store.linkListing(id, mid, nm);
    res.products++;
    return id;
  };
  const day = (row) => String(row.date ?? '').slice(0, 10);

  store.batch(() => {
    for (const row of rows) {
      const id = String(row.saleID ?? '');
      if (!id.startsWith('S') && !id.startsWith('D')) continue; // продажи; возвраты ниже
      if (row.isCancel || !day(row) || !row.nmId) { res.skipped++; continue; }
      const price = Number(row.priceWithDisc ?? 0), forPay = Number(row.forPay ?? 0);
      if (!(price > 0)) { res.skipped++; continue; }
      const pid = listing(row);
      const r = store.upsertSale({ source: 'wb-live', externalId: String(row.srid || id), productId: pid, marketplaceId: mid,
        date: day(row), qty: 1, unitPrice: price, fees: { commission: Math.max(0, price - forPay), logistics: 0, ads: 0 } });
      if (r === 'inserted') res.sales++; else if (r === 'updated') res.updated++; else res.unchanged++;
    }
    for (const row of rows) {
      const id = String(row.saleID ?? '');
      if (!id.startsWith('R')) continue;
      if (!day(row)) { res.skipped++; continue; }
      const sale = store.one('SELECT id FROM sales WHERE source = :s AND external_id = :e', { s: 'wb-live', e: String(row.srid || '') });
      if (!sale) { res.unmapped++; continue; }
      const args = { source: 'wb-live', externalId: id, saleId: sale.id, date: day(row), qty: 1, reason: null };
      const req = store.one("SELECT id, status FROM return_requests WHERE source = 'wb-live' AND external_id = :e", { e: id });
      if (req?.status === 'rejected') { res.unchanged++; continue; }
      if (day(row) > cut && !req) { if (store.upsertReturnRequest(args) === 'inserted') res.requests++; continue; }
      if (req?.status === 'pending' && day(row) > cut) { res.unchanged++; continue; }
      if (req?.status === 'pending') {
        store.run("UPDATE return_requests SET status = 'approved', decided_at = :t, comment = 'Обработан площадкой' WHERE id = :id", { t: today, id: req.id });
      }
      try { if (store.upsertReturn(args) === 'inserted') res.returns++; else res.unchanged++; } catch { res.skipped++; }
    }
  });
  return res;
}

