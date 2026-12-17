// Имитация API Ozon и Wildberries. Формы ответов упрощены, но различаются так же,
// как у реальных площадок: свои идентификаторы товара, свои названия полей.
// Адаптер превращает ответ площадки в единые внутренние события (см. ingest.js).
// Подключить настоящий API = заменить функции fetch*, нормализаторы остаются прежними.

const Y = '2026-';

// ── "ответы" площадок ──
export function fetchOzon(scenario) {
  const postings = [
    { posting_number: 'OZ-1001', in_process_at: `${Y}12-05`, products: [{ offer_id: 'A-OZ-001', quantity: 2, price: 1500 }],
      financial: { commission: 300, delivery: 100, ads: 150 } },
    { posting_number: 'OZ-1002', in_process_at: `${Y}12-07`, products: [{ offer_id: 'B-OZ-001', quantity: 2, price: 1200 }],
      financial: { commission: 240, delivery: 120, ads: 80 } },
  ];
  if (scenario === 'new' || scenario === 'backdated') {
    postings.push({ posting_number: 'OZ-1003', in_process_at: `${Y}12-08`, products: [{ offer_id: 'B-OZ-001', quantity: 1, price: 1200 }],
      financial: { commission: 120, delivery: 60, ads: 40 } });
  }
  if (scenario === 'backdated') {
    // Ozon пересчитал старый заказ: цена со скидкой и новая комиссия.
    postings[0].products[0].price = 1450;
    postings[0].financial = { commission: 290, delivery: 100, ads: 150 };
  }
  return { result: { postings } };
}

export function fetchWb(scenario) {
  const sales = [
    { srid: 'WB-2001', date: `${Y}12-06`, nmId: '100200301', quantity: 1, priceWithDisc: 1500,
      commissionAmount: 150, deliveryRub: 50, adSpend: 100 },
  ];
  const returns = [];
  if (scenario === 'new' || scenario === 'backdated') {
    sales.push({ srid: 'WB-2002', date: `${Y}12-09`, nmId: '100200302', quantity: 1, priceWithDisc: 1250,
      commissionAmount: 125, deliveryRub: 55, adSpend: 30 });
  }
  if (scenario === 'backdated') {
    // Покупатель вернул товар: WB присылает возврат позже самой продажи.
    returns.push({ returnId: 'WB-R-1', srid: 'WB-2001', date: `${Y}12-11`, quantity: 1 });
  }
  return { sales, returns };
}

// ── нормализация в внутренние события ──
export function normalizeOzon(resp) {
  const events = [];
  for (const p of resp.result.postings) {
    for (const [i, it] of p.products.entries()) {
      events.push({
        kind: 'sale', source: 'ozon', externalId: `${p.posting_number}#${i}`, marketplace: 'ozon',
        listingId: it.offer_id, date: p.in_process_at, qty: it.quantity, unitPrice: it.price,
        fees: { commission: p.financial.commission, logistics: p.financial.delivery, ads: p.financial.ads },
      });
    }
  }
  return events;
}

export function normalizeWb(resp) {
  const events = resp.sales.map((s) => ({
    kind: 'sale', source: 'wb', externalId: s.srid, marketplace: 'wb', listingId: s.nmId,
    date: s.date, qty: s.quantity, unitPrice: s.priceWithDisc,
    fees: { commission: s.commissionAmount, logistics: s.deliveryRub, ads: s.adSpend },
  }));
  for (const r of resp.returns) {
    events.push({ kind: 'return', source: 'wb', externalId: r.returnId, saleSource: 'wb', saleExternalId: r.srid,
      date: r.date, qty: r.quantity, reason: r.reason ?? null });
  }
  return events;
}

// Возвраты Ozon приходят отдельным методом и ссылаются на отправление.
export function normalizeOzonReturns(resp) {
  return resp.returns.map((r) => ({ kind: 'return', source: 'ozon', externalId: r.return_id, saleSource: 'ozon',
    saleExternalId: `${r.posting_number}#0`, date: r.returned_at, qty: r.quantity, reason: r.reason ?? null }));
}
export function normalizeOzonReviews(resp) {
  return resp.reviews.map((r) => ({ kind: 'review', source: 'ozon', externalId: r.id, marketplace: 'ozon',
    listingId: r.offer_id, date: r.published_at, rating: r.rating, text: r.text }));
}
export function normalizeWbReviews(resp) {
  return resp.feedbacks.map((r) => ({ kind: 'review', source: 'wb', externalId: r.id, marketplace: 'wb',
    listingId: r.nmId, date: r.createdDate, rating: r.productValuation, text: r.text }));
}

export const SCENARIOS = {
  new: 'Новые заказы',
  repeat: 'Повторная загрузка тех же данных',
  backdated: 'Правка задним числом и возврат',
};
