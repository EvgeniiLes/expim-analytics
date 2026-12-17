// Приём нормализованных событий (из адаптеров площадок или ERP) в БД.
// Событие:
//   {kind:'purchase', source, externalId, sku, date, qty, unitCost}
//   {kind:'sale',     source, externalId, marketplace:'ozon'|'wb', listingId, date, qty, unitPrice, fees?}
//   {kind:'return',   source, externalId, saleSource, saleExternalId, date, qty}
// Любая повторная доставка того же события идемпотентна (ключ source + externalId).

export function ingest(store, events) {
  const res = { received: events.length, inserted: 0, updated: 0, unchanged: 0, unmapped: 0, errors: [] };
  const order = { purchase: 0, sale: 1, return: 2, review: 3 };
  const sorted = [...events].sort((a, b) => order[a.kind] - order[b.kind]);
  // Одна транзакция и один пересчёт FIFO на товар в конце: загрузка года операций занимает секунды.
  store.batch(() => {
    for (const ev of sorted) {
      try {
        const r = apply(store, ev);
        if (r === 'unmapped') res.unmapped++;
        else res[r]++;
      } catch (e) {
        res.errors.push(`${ev.kind} ${ev.externalId}: ${e.message}`);
      }
    }
  });
  return res;
}

function apply(store, ev) {
  if (ev.kind === 'purchase') {
    const p = store.one('SELECT id FROM products WHERE sku = :s', { s: ev.sku });
    if (!p) return 'unmapped';
    return store.upsertPurchase({ source: ev.source, externalId: ev.externalId, productId: p.id,
      date: ev.date, qty: ev.qty, unitCost: ev.unitCost });
  }
  if (ev.kind === 'sale') {
    const l = store.resolveListing(ev.marketplace, ev.listingId);
    if (!l) return 'unmapped'; // товар площадки не сопоставлен с нашим: не теряем молча, а считаем
    return store.upsertSale({ source: ev.source, externalId: ev.externalId, productId: l.product_id,
      marketplaceId: l.marketplace_id, date: ev.date, qty: ev.qty, unitPrice: ev.unitPrice, fees: ev.fees });
  }
  if (ev.kind === 'return') {
    const s = store.one('SELECT id FROM sales WHERE source = :s AND external_id = :e',
      { s: ev.saleSource, e: ev.saleExternalId });
    if (!s) return 'unmapped';
    const args = { source: ev.source, externalId: ev.externalId, saleId: s.id, date: ev.date, qty: ev.qty, reason: ev.reason ?? null };
    // Свежие возвраты - это заявки: они ждут решения продавца и в учёт пока не попадают.
    if (ev.pending) return store.upsertReturnRequest(args);
    const req = store.one('SELECT id, status FROM return_requests WHERE source = :s AND external_id = :e', { s: ev.source, e: ev.externalId });
    if (req?.status === 'rejected') return 'unchanged'; // мы отказали: площадка не должна вернуть это в учёт
    if (req?.status === 'pending') {
      store.run("UPDATE return_requests SET status = 'approved', decided_at = :t, comment = 'Обработан площадкой' WHERE id = :id",
        { t: new Date().toISOString().slice(0, 10), id: req.id });
    }
    return store.upsertReturn(args);
  }
  if (ev.kind === 'review') {
    const l = store.resolveListing(ev.marketplace, ev.listingId);
    if (!l) return 'unmapped';
    return store.upsertReview({ source: ev.source, externalId: ev.externalId, productId: l.product_id,
      marketplaceId: l.marketplace_id, date: ev.date, rating: ev.rating, text: ev.text });
  }
  throw new Error(`неизвестный тип события ${ev.kind}`);
}
