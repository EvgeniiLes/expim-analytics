// ИИ-разборы: Claude с инструментами, которые читают те же данные и считают теми же функциями, что и интерфейс.
// Ключ API здесь вводит пользователь и хранится только в его браузере. На боевом сервере запросы к модели идут
// из сервиса, ключ лежит в секретах окружения и в браузер не попадает; тогда же добавляются лимиты и журнал вызовов.
import { compareTotals, reorderPlan, paybackByProduct, paybackByLot } from './analytics.js';

export const MODEL = 'claude-sonnet-5-5';
const API_URL = 'https://api.anthropic.com/v1/messages';
const MAX_TURNS = 8;
const MAX_TOOL_CHARS = 14000;

export const TOOLS = [
  { name: 'run_sql', description: 'Выполнить один запрос SELECT к базе (SQLite). Возвращает до 200 строк. Для денежных показателей используй представление v_ledger.',
    input_schema: { type: 'object', properties: { query: { type: 'string', description: 'SQL: один SELECT или WITH' } }, required: ['query'] } },
  { name: 'compare_periods', description: 'Сравнить два периода: итоги и прибыль по товарам. Даты YYYY-MM-DD.',
    input_schema: { type: 'object', properties: { a_from: { type: 'string' }, a_to: { type: 'string' }, b_from: { type: 'string' }, b_to: { type: 'string' } }, required: ['a_from', 'a_to', 'b_from', 'b_to'] } },
  { name: 'reorder_plan', description: 'План дозаказа по товарам: остаток, скорость продаж, дата окончания, дата заказа, рекомендуемое количество.',
    input_schema: { type: 'object', properties: {} } },
  { name: 'payback', description: 'Окупаемость: по товарам (вложено, вернулось, ROI, средний срок окупаемости) и по партиям.',
    input_schema: { type: 'object', properties: {} } },
  { name: 'returns_summary', description: 'Возвраты за период: доля по товарам и площадкам (по когорте продаж) и причины.',
    input_schema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } },
  { name: 'reviews_summary', description: 'Отзывы за период: средняя оценка, число негативных и без ответа по товарам и площадкам.',
    input_schema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } },
];

export function runTool(store, asOf, name, input) {
  switch (name) {
    case 'run_sql': return store.readonlySql(input.query);
    case 'compare_periods': {
      const c = compareTotals(store, [input.a_from, input.a_to], [input.b_from, input.b_to]);
      return { a: slim(c.a), b: slim(c.b), delta: c.delta, products: c.products };
    }
    case 'reorder_plan': return reorderPlan(store, asOf).map((r) => ({ product: r.product, stock: r.stock, velocity_per_day: round(r.velocity),
      cover_days: r.coverDays === null ? null : Math.floor(r.coverDays), stockout_date: r.stockoutDate, order_by: r.orderBy, status: r.status,
      lead_days: r.lead_days, safety_days: r.safety_days, recommended_qty: r.recQty, capital_rub: Math.round(r.capital) }));
    case 'payback': return { products: paybackByProduct(store, asOf).map((p) => ({ product: p.product, invested: Math.round(p.invested), profit: Math.round(p.profit),
      roi: p.roi, avg_payback_days: p.avgDays === null ? null : Math.round(p.avgDays), open_lots: p.open, loss_lots: p.loss })),
      lots_not_paying_back: paybackByLot(store, asOf).filter((l) => l.status === 'loss').map((l) => ({ product: l.product, date: l.date, invested: Math.round(l.invested), recovered: Math.round(l.recovered), remaining: l.remaining })) };
    case 'returns_summary': return { by_product_marketplace: store.returnsBySale(input.from, input.to).map((r) => ({ ...r, return_rate: r.sold ? r.returned / r.sold : null })),
      reasons: store.returnReasons(input.from, input.to) };
    case 'reviews_summary': return store.reviewStats(input.from, input.to);
    default: throw new Error(`Неизвестный инструмент ${name}`);
  }
}
const round = (x) => Math.round(x * 100) / 100;
const slim = (t) => ({ revenue: t.revenue, cogs: t.cogs, expenses: t.expenses, profit: t.profit, margin: t.margin, units: t.units });

export function systemPrompt({ schemaSql, asOf, period, compare, dataset, cabinet = '' }) {
  return `Ты аналитик управленческой отчётности интернет-магазина на Ozon и Wildberries. Отвечай по-русски, кратко и по делу, для собственника: сначала вывод, потом цифры, потом что делать.

Правила:
- Все цифры бери из инструментов, ничего не выдумывай. Если данных не хватает, скажи об этом.
- Указывай период, к которому относится каждая цифра. Деньги в рублях.
- Прибыль = выручка − себестоимость (FIFO) − комиссия − логистика − реклама. Выручка уже за вычетом возвратов.
- Дата «сегодня» в данных: ${asOf}. Выбранный в интерфейсе период: ${period[0]} — ${period[1]}${compare ? `; период сравнения: ${compare[0]} — ${compare[1]}` : ''}.
- Активный кабинет: ${cabinet === 'ozon' ? 'только Ozon (отчёты по продажам, возвратам, отзывам отфильтрованы)' : cabinet === 'wb' ? 'только Wildberries (отчёты по продажам, возвратам, отзывам отфильтрованы)' : 'все кабинеты'}. Остатки, дозаказ и окупаемость считаются по складу целиком.
- Набор данных: ${dataset === 'year' ? 'демонстрационный, за год (данные сгенерированы, не реальные)' : 'тестовые данные из задания'}.
- Для запросов SQL используй v_ledger (metric: revenue, cogs, commission, logistics, ads; amount; qty; date; product_id; marketplace_id), products, marketplaces. Для итогов предпочитай готовые инструменты.
- Предлагай конкретные действия (что заказать и когда, где снизить расходы, какие отзывы обработать). Форматирование: короткие абзацы, списки, таблицы Markdown.

Схема базы:
${schemaSql}`;
}

async function callClaude({ key, system, messages, tools, fetchImpl = fetch, maxTokens = 2048 }) {
  const res = await fetchImpl(API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages, ...(tools ? { tools } : {}) }),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).error?.message ?? ''; } catch { /* тело не JSON */ }
    throw new Error(`API ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  return res.json();
}

// Диалог с инструментами. history - массив сообщений Anthropic API; возвращает новый history и журнал вызовов.
export async function chat({ key, store, asOf, system, history, userText, onStep, fetchImpl }) {
  const messages = [...history, { role: 'user', content: userText }];
  const calls = [];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const resp = await callClaude({ key, system, messages, tools: TOOLS, fetchImpl });
    messages.push({ role: 'assistant', content: resp.content });
    const uses = resp.content.filter((b) => b.type === 'tool_use');
    if (resp.stop_reason !== 'tool_use' || !uses.length) {
      const text = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      return { messages, text, calls };
    }
    const results = [];
    for (const u of uses) {
      let content, isError = false;
      try { content = JSON.stringify(runTool(store, asOf, u.name, u.input)); }
      catch (e) { content = `Ошибка: ${e.message}`; isError = true; }
      if (content.length > MAX_TOOL_CHARS) content = `${content.slice(0, MAX_TOOL_CHARS)}… [результат обрезан]`;
      calls.push({ name: u.name, input: u.input, error: isError ? content : null });
      onStep?.(calls.at(-1));
      results.push({ type: 'tool_result', tool_use_id: u.id, content, ...(isError ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  return { messages, text: 'Не удалось завершить разбор за допустимое число шагов. Уточните вопрос.', calls };
}

// Черновик ответа на отзыв (без инструментов).
export async function draftReply({ key, review, fetchImpl }) {
  const system = 'Ты менеджер магазина на маркетплейсе. Пиши вежливые, короткие (2–4 предложения) ответы на отзывы покупателей по-русски, без шаблонных клише. '
    + 'Не обещай того, чего не можешь выполнить; при негативе извинись, предложи решение и пригласи написать в чат. Верни только текст ответа.';
  const resp = await callClaude({ key, system, maxTokens: 400, fetchImpl,
    messages: [{ role: 'user', content: `Товар: ${review.product}\nПлощадка: ${review.marketplace}\nОценка: ${review.rating} из 5\nОтзыв: ${review.text}` }] });
  return resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
}
