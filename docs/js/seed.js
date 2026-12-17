// Тестовые данные из задания. Продажи и расходы приходят через те же адаптеры,
// что и обычная загрузка, поэтому дальнейшие "синхронизации" обновляют именно эти записи.
import { ingest } from './ingest.js';
import { fetchOzon, fetchWb, normalizeOzon, normalizeWb } from './adapters.js';
import { loadCatalog, syncFromApi } from './sync.js';
import { DEFAULT_AUTO_REPLY } from './reviews.js';

export const YEAR_SEED_TO = '2026-12-10';

// Демо на год: справочник + загрузка из имитации API по 10.12; остальное (до 17.12) подтягивается кнопкой на вкладке «API».
export function seedYear(store) {
  loadCatalog(store);
  syncFromApi(store, { to: YEAR_SEED_TO });
  store.setSetting('auto_reply', DEFAULT_AUTO_REPLY);
}

// Данные из тестового задания (3 поступления, 3 продажи) - для проверки на контрольных цифрах.
export function seed(store) {
  const ozon = store.ensureMarketplace('ozon', 'Ozon');
  const wb = store.ensureMarketplace('wb', 'WB');
  const a = store.ensureProduct('A', 'Товар А');
  const b = store.ensureProduct('B', 'Товар Б');
  // У одного товара - разные идентификаторы на разных площадках.
  store.linkListing(a, ozon, 'A-OZ-001');
  store.linkListing(a, wb, '100200301');
  store.linkListing(b, ozon, 'B-OZ-001');
  store.linkListing(b, wb, '100200302');

  const purchases = [
    ['PO-001', 'A', '2026-12-01', 1, 800],
    ['PO-002', 'A', '2026-12-03', 3, 1000],
    ['PO-003', 'B', '2026-12-04', 5, 600],
  ];
  const events = purchases.map(([externalId, sku, date, qty, unitCost]) =>
    ({ kind: 'purchase', source: 'erp', externalId, sku, date, qty, unitCost }));
  ingest(store, events);
  ingest(store, [...normalizeOzon(fetchOzon('base')), ...normalizeWb(fetchWb('base'))]);
}
