// Имитация API: ERP (закупки), Ozon (отправления, возвраты, отзывы), Wildberries (продажи, возвраты, отзывы).
// Ответы построены на детерминированном "мире" из datagen.js и отдаются по окну дат [from, to],
// как это делают реальные методы с параметрами периода. Формы ответов упрощены.
import { generateWorld, CATALOG } from './datagen.js';

let world;
const W = () => (world ??= generateWorld());
const within = (from, to) => (x) => x.date >= from && x.date <= to;

export function erpPurchases({ from, to }) {
  return { items: W().purchases.filter(within(from, to)).map((p) => ({ doc: p.externalId, sku: p.sku, date: p.date, qty: p.qty, price: p.unitCost })) };
}

// Заказы поставщикам, которые размещены к дате asOf, но ещё не пришли.
export function erpOpenOrders({ asOf }) {
  return { items: W().pos.filter((p) => p.placed <= asOf && p.arrive > asOf) };
}

// Каталог и тарифы: на реальных площадках цены берутся из методов цен, комиссии из тарифов категории.
export function catalogApi() {
  const price = (c) => Math.round((c.price * 1.04) / 10) * 10;
  return {
    ozon: CATALOG.map((c) => ({ offer_id: c.ozon, name: c.name, price: price(c), commission_pct: c.comm.ozon })),
    wb: CATALOG.map((c) => ({ nmId: c.wb, name: c.name, price: price(c), commission_pct: c.comm.wb })),
  };
}

export function ozonApi({ from, to }) {
  const w = W();
  const postings = w.orders.filter((o) => o.marketplace === 'ozon' && within(from, to)(o)).map((o) => ({
    posting_number: o.externalId, in_process_at: o.date,
    products: [{ offer_id: o.listingId, quantity: o.qty, price: o.price }],
    financial: { commission: o.fees.commission, delivery: o.fees.logistics, ads: o.fees.ads },
  }));
  const returns = w.returns.filter((r) => r.marketplace === 'ozon' && within(from, to)(r)).map((r) => ({
    return_id: r.externalId, posting_number: r.saleExternalId, returned_at: r.date, quantity: r.qty, reason: r.reason }));
  const reviews = w.reviews.filter((r) => r.marketplace === 'ozon' && within(from, to)(r)).map((r) => ({
    id: r.externalId, offer_id: r.listingId, published_at: r.date, rating: r.rating, text: r.text }));
  return { postings: { result: { postings } }, returns: { returns }, reviews: { reviews } };
}

export function wbApi({ from, to }) {
  const w = W();
  const sales = w.orders.filter((o) => o.marketplace === 'wb' && within(from, to)(o)).map((o) => ({
    srid: o.externalId, date: o.date, nmId: o.listingId, quantity: o.qty, priceWithDisc: o.price,
    commissionAmount: o.fees.commission, deliveryRub: o.fees.logistics, adSpend: o.fees.ads }));
  const returns = w.returns.filter((r) => r.marketplace === 'wb' && within(from, to)(r)).map((r) => ({
    returnId: r.externalId, srid: r.saleExternalId, date: r.date, quantity: r.qty, reason: r.reason }));
  const feedbacks = w.reviews.filter((r) => r.marketplace === 'wb' && within(from, to)(r)).map((r) => ({
    id: r.externalId, nmId: r.listingId, createdDate: r.date, productValuation: r.rating, text: r.text }));
  return { sales: { sales, returns }, feedbacks: { feedbacks } };
}
