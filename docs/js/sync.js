// Загрузка данных "из API" в базу: справочник товаров и инкрементальная синхронизация с курсором.
import { CATALOG, WORLD_START } from './datagen.js';
import { erpPurchases, erpOpenOrders, ozonApi, wbApi } from './mockapi.js';
import { normalizeOzon, normalizeOzonReturns, normalizeOzonReviews, normalizeWb, normalizeWbReviews } from './adapters.js';
import { ingest } from './ingest.js';
import { addDays } from './periods.js';

const OVERLAP_DAYS = 7; // каждый раз захватываем неделю назад: площадки правят данные задним числом

export function loadCatalog(store) {
  const ozon = store.ensureMarketplace('ozon', 'Ozon');
  const wb = store.ensureMarketplace('wb', 'WB');
  for (const c of CATALOG) {
    const id = store.ensureProduct(c.sku, c.name);
    store.linkListing(id, ozon, c.ozon);
    store.linkListing(id, wb, c.wb);
    store.setProductParams(id, { lead_days: c.lead, safety_days: c.safety, cover_days: c.cover });
  }
}

// Подтянуть всё по дату `to` включительно. Первый запуск берёт весь период, следующие - с курсора минус нахлёст.
export function syncFromApi(store, { to, fromOverride = null }) {
  const cursor = store.getSetting('api_cursor', null);
  const from = fromOverride ?? (cursor ? addDays(cursor, -OVERLAP_DAYS) : WORLD_START);
  const win = { from, to };
  const oz = ozonApi(win);
  const wbr = wbApi(win);
  const events = [
    ...erpPurchases(win).items.map((p) => ({ kind: 'purchase', source: 'erp', externalId: p.doc, sku: p.sku, date: p.date, qty: p.qty, unitCost: p.price })),
    ...normalizeOzon(oz.postings), ...normalizeOzonReturns(oz.returns), ...normalizeOzonReviews(oz.reviews),
    ...normalizeWb(wbr.sales), ...normalizeWbReviews(wbr.feedbacks),
  ];
  const res = ingest(store, events);
  applyOpenOrders(store, to);
  if (!cursor || to > cursor) store.setSetting('api_cursor', to);
  store.logSync({ at: new Date().toLocaleString('ru-RU'), source: 'ozon+wb+erp', scenario: `API ${from} — ${to}`, ...pickCounts(res) });
  return { ...res, from, to };
}
const pickCounts = ({ received, inserted, updated, unchanged, unmapped }) => ({ received, inserted, updated, unchanged, unmapped });

// Заказы поставщикам "в пути" учитываются в плане дозаказа: иначе система просила бы заказать то, что уже заказано.
function applyOpenOrders(store, asOf) {
  const byProduct = new Map();
  for (const o of erpOpenOrders({ asOf }).items) {
    const id = store.one('SELECT id FROM products WHERE sku = :s', { s: o.sku })?.id;
    if (!id) continue;
    const cur = byProduct.get(id) ?? { qty: 0, date: o.arrive };
    cur.qty += o.qty; if (o.arrive < cur.date) cur.date = o.arrive;
    byProduct.set(id, cur);
  }
  for (const p of store.products()) {
    const o = byProduct.get(p.id);
    store.setIncoming(p.id, o?.qty ?? 0, o?.date ?? null);
  }
}
