// Боевой режим Wildberries: ТОЛЬКО ЧТЕНИЕ. Запросы идут из браузера напрямую на домены WB
// (WB и Ozon разрешают такие запросы по CORS, это проверено). Токен вводит сам пользователь,
// хранится он только в localStorage этого браузера. Записывающих методов (ответ на отзыв,
// решение по заявке на возврат) здесь нет намеренно: на боевом сервере их вызывает сервис.
//
// Пути и формы ответов сверены по документации по памяти: если WB ответит иначе, страница покажет
// статус и сырой ответ, чтобы можно было быстро поправить.

const HOSTS = {
  common: 'https://common-api.wildberries.ru',
  content: 'https://content-api.wildberries.ru',
  feedbacks: 'https://feedbacks-api.wildberries.ru',
  returns: 'https://returns-api.wildberries.ru',
  ozon: 'https://api-seller.ozon.ru',
  statistics: 'https://statistics-api.wildberries.ru',
  advert: 'https://advert-api.wildberries.ru',
  finance: 'https://finance-api.wildberries.ru',
};

// Пауза между запросами к одному хосту: WB режет частые обращения (429).
const lastCall = new Map();
const MIN_GAP_MS = 1200;
let lastRetry = 0; // секунды, которые WB просил подождать после последнего 429 (0, если заголовок не виден)
export const lastRetryAfter = () => lastRetry;
async function throttle(host) {
  const at = Math.max(Date.now(), (lastCall.get(host) ?? 0) + MIN_GAP_MS);
  lastCall.set(host, at);
  const wait = at - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

// Журнал всех обращений к площадкам: время, адрес, статус, длительность, текст ошибки. Токен в журнал не попадает.
const hooks = [];
export const onRequest = (fn) => hooks.push(fn);
const note = (e) => { for (const f of hooks) { try { f(e); } catch { /* журнал не должен ломать запрос */ } } };

async function call(token, host, path, { method = 'GET', query = null, body = null, headers = null, fetchImpl = fetch } = {}) {
  const url = new URL(HOSTS[host] + path);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
  const t0 = Date.now();
  const where = { host: url.host, path: url.pathname + (url.search || '') };
  try {
    if (fetchImpl === fetch) await throttle(host);
    const res = await fetchImpl(url, {
      method,
      headers: { ...(headers ?? { Authorization: token }), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    lastRetry = 0;
    if (res.status === 429) lastRetry = Number(res.headers.get('X-Ratelimit-Retry') || res.headers.get('Retry-After') || 0) || 0;
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* ответ не JSON */ }
    const info = res.ok ? '' : String(typeof data === 'object' && data ? (data.detail ?? data.title ?? data.message ?? JSON.stringify(data)) : data).slice(0, 180);
    note({ t: Date.now(), method, ...where, status: res.status, ms: Date.now() - t0, retry: res.headers.get('X-Ratelimit-Retry') ?? res.headers.get('Retry-After') ?? '', bytes: text.length, info });
    return { ok: res.ok, status: res.status, data, url: url.pathname };
  } catch (e) {
    note({ t: Date.now(), method, ...where, status: 0, ms: Date.now() - t0, retry: '', bytes: 0, info: e.message });
    return { ok: false, status: 0, error: e.message, url: url.pathname };
  }
}

export const maskToken = (t) => (t ? `${t.slice(0, 4)}…${t.slice(-4)}` : '');

export const wbPing = (token, o) => call(token, 'common', '/ping', o);

// Комиссии по предметам (категориям): у WB это отдельные ставки для FBO / FBS / DBS.
export async function wbTariffs(token, o) {
  const r = await call(token, 'common', '/api/v1/tariffs/commission', { ...o, query: { locale: 'ru' } });
  const list = r.ok ? (r.data?.report ?? []) : [];
  return { ...r, items: list.map((x) => ({ subjectName: x.subjectName, parent: x.parentName, fbo: x.paidStorageKgvp, fbs: x.kgvpMarketplace, dbs: x.kgvpSupplier })) };
}

// Карточки товаров постранично (курсор), не больше maxCards штук.
export async function wbCards(token, { maxCards = 500, fetchImpl } = {}) {
  const cards = [];
  let cursor = { limit: 100 };
  let last = null;
  for (let page = 0; page < 20 && cards.length < maxCards; page++) {
    last = await call(token, 'content', '/content/v2/get/cards/list', { method: 'POST', query: { locale: 'ru' }, fetchImpl,
      body: { settings: { cursor, filter: { withPhoto: -1 } } } });
    if (!last.ok) return { ...last, items: cards };
    const batch = last.data?.cards ?? [];
    for (const c of batch) {
      cards.push({ nmId: c.nmID, vendorCode: c.vendorCode, title: c.title, subjectName: c.subjectName, brand: c.brand,
        barcodes: (c.sizes ?? []).flatMap((s) => s.skus ?? []) });
    }
    const cur = last.data?.cursor;
    if (!cur || batch.length < cursor.limit) break;
    cursor = { limit: 100, updatedAt: cur.updatedAt, nmID: cur.nmID };
  }
  return { ...last, items: cards };
}

export async function wbFeedbacks(token, { answered = false, take = 100, fetchImpl } = {}) {
  const r = await call(token, 'feedbacks', '/api/v1/feedbacks', { fetchImpl, query: { isAnswered: answered, take, skip: 0 } });
  const list = r.ok ? (r.data?.data?.feedbacks ?? []) : [];
  return { ...r, items: list.map((f) => ({ id: f.id, nmId: f.productDetails?.nmId, product: f.productDetails?.productName, article: f.productDetails?.supplierArticle, rating: f.productValuation,
    text: [f.text, f.pros && `Плюсы: ${f.pros}`, f.cons && `Минусы: ${f.cons}`].filter(Boolean).join(' '), date: (f.createdDate ?? '').slice(0, 10), answered: !!f.answer })) };
}

// Продажи и возвраты за период (статистика WB, лимит: 1 запрос в минуту).
export async function wbSales(token, { dateFrom, fetchImpl } = {}) {
  const r = await call(token, 'statistics', '/api/v1/supplier/sales', { fetchImpl, query: { dateFrom, flag: 0 } });
  return { ...r, items: r.ok && Array.isArray(r.data) ? r.data : [] };
}

// Отчёт о реализации. Старый метод statistics-api (v5) WB отключил (ответ 404), теперь это
// POST finance-api /api/finance/v1/sales-reports/detailed: поля в camelCase, деньги строками, лимит 1 запрос в минуту.
// Рубли логистики в новом отчёте лежат в поле deliveryService (бывшее delivery_rub; deliveryAmount это количество доставок, не рубли).
// Остальные названия оставлены на случай изменений
// и в диагностику выводим список реальных полей.
const money = (v) => Number(String(v ?? '').replace(/\s/g, '').replace(',', '.')) || 0;
export const logisticsKey = (row) => {
  if (!row) return null;
  const keys = Object.keys(row);
  return ['deliveryService', 'deliveryRub', 'delivery_rub', 'logisticsAmount'].find((k) => k in row)
    ?? keys.find((k) => /deliv.*(rub|sum|cost|amount)|logist.*(rub|sum|cost|amount)/i.test(k) && !/count|qty|method|date|dt|id$/i.test(k)) ?? null;
};
export async function wbRealization(token, { dateFrom, dateTo, fetchImpl } = {}) {
  const r = await call(token, 'finance', '/api/finance/v1/sales-reports/detailed', { method: 'POST', fetchImpl, body: { dateFrom, dateTo, limit: 100000, rrdId: 0, period: 'weekly' } });
  const items = r.ok ? (Array.isArray(r.data) ? r.data : r.data?.data ?? r.data?.items ?? []) : [];
  const key = logisticsKey(items.find((x) => logisticsKey(x)));
  const logByNm = {};
  for (const x of items) {
    const d = key ? money(x[key]) : 0, nm = x.nmId ?? x.nm_id;
    if (d > 0 && nm) logByNm[nm] = (logByNm[nm] ?? 0) + d;
  }
  return { ...r, items, logByNm, logKey: key };
}

// Рекламные кампании кабинета (id) и их расход по артикулам. Нужна категория токена «Продвижение».
export async function wbAdCampaigns(token, { fetchImpl } = {}) {
  let r = await call(token, 'advert', '/adv/v1/promotion/count', { fetchImpl });
  const ids = [];
  if (r.ok) for (const g of r.data?.adverts ?? []) for (const a of g.advert_list ?? []) ids.push(a.advertId ?? a.id);
  // если WB уберёт метод со счётчиком, берём список кампаний новым методом
  if (!r.ok && (r.status === 404 || r.status === 410)) {
    const v2 = await call(token, 'advert', '/api/advert/v2/adverts', { fetchImpl, query: { statuses: '4,7,9,11' } });
    if (v2.ok) { for (const a of v2.data?.adverts ?? []) ids.push(a.id ?? a.advertId); r = v2; }
  }
  return { ...r, ids: [...new Set(ids.filter(Boolean))] };
}

// Расход по артикулам. Названия вложенных полей в источниках расходятся (nm / nms, nmId / nm_id, sum / spend),
// поэтому читаем все варианты, а структуру первого ответа возвращаем для диагностики.
export async function wbAdSpend(token, { ids, from, to, fetchImpl } = {}) {
  const r = await call(token, 'advert', '/adv/v3/fullstats', { fetchImpl, query: { ids: ids.join(','), beginDate: from, endDate: to } });
  const byNm = {};
  let shape = '';
  let campSum = 0;
  if (r.ok && Array.isArray(r.data)) {
    const first = r.data[0], d0 = first?.days?.[0], a0 = d0?.apps?.[0];
    const n0 = (a0?.nms ?? a0?.nm ?? [])[0];
    shape = `кампания: ${Object.keys(first ?? {}).join(', ')}; день: ${Object.keys(d0 ?? {}).join(', ')}; приложение: ${Object.keys(a0 ?? {}).join(', ')}; артикул: ${Object.keys(n0 ?? {}).join(', ') || 'нет вложенного списка артикулов'}`;
    for (const camp of r.data) {
      campSum += Number(camp.sum ?? camp.spend) || 0;
      for (const d of camp.days ?? []) for (const app of d.apps ?? []) for (const nm of app.nms ?? app.nm ?? []) {
        const s = Number(nm.sum ?? nm.spend) || 0, id = nm.nmId ?? nm.nm_id;
        if (s > 0 && id) byNm[id] = (byNm[id] ?? 0) + s;
      }
    }
  }
  return { ...r, byNm, shape, campSum };
}

// Заявки покупателей на возврат (только чтение).
export async function wbClaims(token, { fetchImpl } = {}) {
  const r = await call(token, 'returns', '/api/v1/claims', { fetchImpl, query: { is_archive: false } });
  const list = r.ok ? (r.data?.claims ?? []) : [];
  return { ...r, items: list };
}

// ───── Ozon Seller API (только чтение): проверка ключа и список товаров ─────
const ozonHeaders = (clientId, apiKey) => ({ 'Client-Id': String(clientId), 'Api-Key': apiKey });

export function ozonProducts(clientId, apiKey, { maxItems = 500, fetchImpl } = {}) {
  return (async () => {
    const items = [];
    let lastId = '', last = null;
    for (let page = 0; page < 10 && items.length < maxItems; page++) {
      last = await call('', 'ozon', '/v3/product/list', { method: 'POST', fetchImpl, headers: ozonHeaders(clientId, apiKey),
        body: { filter: { visibility: 'ALL' }, last_id: lastId, limit: 100 } });
      if (!last.ok) return { ...last, items };
      const batch = last.data?.result?.items ?? [];
      for (const it of batch) items.push({ nmId: it.product_id, vendorCode: it.offer_id, title: it.offer_id, subjectName: '', barcodes: [] });
      lastId = last.data?.result?.last_id ?? '';
      if (!lastId || batch.length < 100) break;
    }
    return { ...last, items };
  })();
}

