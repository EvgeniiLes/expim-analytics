import { Store, totals } from './db.js';
import { seed, seedYear } from './seed.js';
import { ingest } from './ingest.js';
import { fetchOzon, fetchWb, normalizeOzon, normalizeWb, SCENARIOS } from './adapters.js';
import { syncFromApi, syncCatalog } from './sync.js';
import * as live from './live.js';
import { importWbSales } from './wbsales.js';
import { WORLD_END } from './datagen.js';
import { PRESETS, COMPARE, preset, comparePeriod, addDays } from './periods.js';
import { autoReview } from './analytics.js';
import { runAutoReplies, DEFAULT_AUTO_REPLY } from './reviews.js';
import * as ai from './ai.js';
import { esc, money, day, signCls, md } from './format.js';
import * as V from './views.js';

const KEY_AI = 'expim-anthropic-key';
const BUILD = '2026-12-18.13';
const KEY_DATASET = 'expim-dataset';
const KEY_CAB = 'expim-cabinet';
const AUTO_EVERY_MS = 15 * 60 * 1000;
const STEP_GAP_MS = 10000; // пауза между отчётами WB при общей загрузке
const KEY_CONNS = 'expim-connections';
const dbKey = (ds) => `expim-analytics-db-v5-${ds}`;
const $ = (s) => document.querySelector(s);

let store;
let SQLMOD;
let sqlTexts;
const state = {
  dataset: (() => {
    const s = localStorage.getItem(KEY_DATASET);
    const hasConns = (localStorage.getItem('expim-connections') || '[]') !== '[]';
    if (hasConns && !localStorage.getItem('expim-live-default')) { localStorage.setItem('expim-live-default', '1'); return 'live'; }
    return ['live', 'task', 'year'].includes(s) ? s : 'task';
  })(),
  tab: 'overview', preset: 'all', from: '', to: '', asOf: '', worldEnd: WORLD_END,
  cmpMode: 'off', cmpCustom: ['', ''], cmpPeriod: null,
  chartMetric: 'profit', paybackProduct: null, reviewFilter: 'attention',
  lastScenario: null, syncResult: null, lastWindow: null,
  aiKey: localStorage.getItem(KEY_AI) || '',
  cabinet: localStorage.getItem(KEY_CAB) || '',
  conns: (() => { try { return JSON.parse(localStorage.getItem(KEY_CONNS) || '[]'); } catch { return []; } })(),
  live: null,
};
const chat = { history: [], log: [], busy: false };

// ───────────── запуск и данные ─────────────
setInterval(() => { if (store) autoSyncAll(); }, AUTO_EVERY_MS);

async function boot() {
  try { const v = localStorage.getItem('expim-wb-tariffs'); if (v && v.length > 100000) localStorage.removeItem('expim-wb-tariffs'); } catch { /* пусто */ }
  const [schema, report, stock] = await Promise.all(['schema', 'report', 'stock'].map((n) =>
    fetch(`sql/${n}.sql`).then((r) => { if (!r.ok) throw new Error(`sql/${n}.sql: ${r.status}`); return r.text(); })));
  SQLMOD = await window.initSqlJs({ locateFile: () => 'vendor/sql-wasm.wasm' });
  sqlTexts = { schema, report, stock };
  fillControls();
  bind();
  await loadDataset();
}

async function loadDataset() {
  const saved = localStorage.getItem(dbKey(state.dataset));
  let loaded = false;
  if (saved) {
    try { store = new Store(SQLMOD, sqlTexts, b64ToBytes(saved)); store.live = state.dataset === 'live'; store.dateBounds(); store.productParams(); loaded = true; } catch { loaded = false; }
  }
  if (!loaded) {
    $('#app').innerHTML = `<p class="muted pad">${state.dataset === 'year' ? 'Загружаю год операций из имитации API и считаю FIFO… (несколько секунд)' : 'Готовлю данные…'}</p>`;
    await new Promise((r) => setTimeout(r, 30));
    store = new Store(SQLMOD, sqlTexts);
    store.live = state.dataset === 'live';
    if (state.dataset === 'year') seedYear(store);
    else if (state.dataset === 'live') store.setSetting('auto_reply', DEFAULT_AUTO_REPLY);
    else { seed(store); store.setSetting('auto_reply', DEFAULT_AUTO_REPLY); }
    persist();
  }
  state.syncResult = null; state.lastScenario = null; state.lastWindow = null;
  state.paybackProduct = null;
  chat.history = []; chat.log = [];
  state.preset = 'all'; state.cmpMode = 'off';
  initReqLog();
  migrateConns();
  applyCabinet();
  refreshBounds();
  applyPreset();
  fillControls();
  render();
  autoSyncAll();
}

function persist() {
  let data;
  try { data = bytesToB64(store.export()); } catch { return; }
  try { localStorage.setItem(dbKey(state.dataset), data); return; } catch { /* нет места: освободим */ }
  // Демо-наборы пересоздаются сами, поэтому сначала убираем их и кэш тарифов, ваши данные не трогаем.
  try { localStorage.removeItem('expim-wb-tariffs'); } catch { /* пусто */ }
  for (const ds of ['year', 'task']) if (ds !== state.dataset) { try { localStorage.removeItem(dbKey(ds)); } catch { /* пусто */ } }
  try { localStorage.setItem(dbKey(state.dataset), data); }
  catch { if (!persist.warned) { persist.warned = true; toast('В браузере не хватает места: изменения не сохранятся после закрытия страницы.'); } }
}
function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBytes(b64) { return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); }

function refreshBounds() {
  const b = store.dateBounds();
  const today = new Date().toISOString().slice(0, 10);
  state.min = b.min ?? (state.dataset === 'live' ? addDays(today, -90) : '2026-12-01');
  state.asOf = b.max ?? (state.dataset === 'live' ? today : '2026-12-31');
}
function applyPreset() {
  if (state.preset !== 'custom') [state.from, state.to] = preset(state.preset, { min: state.min, max: state.asOf });
  state.cmpPeriod = comparePeriod(state.cmpMode, state.from, state.to, state.cmpCustom);
}

// ───────────── панель периода ─────────────
function fillControls() {
  $('#dataset').value = state.dataset;
  $('#cabinet').innerHTML = `<option value="">Все кабинеты</option>${(store?.cabinets() ?? []).map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}`;
  $('#cabinet').value = state.cabinet;
  $('#preset').innerHTML = [...Object.entries(PRESETS), ['custom', 'Свой период']].map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  $('#cmp-mode').innerHTML = Object.entries(COMPARE).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  $('#preset').value = state.preset;
  $('#cmp-mode').value = state.cmpMode;
  $('#from').value = state.from; $('#to').value = state.to;
  $('#cmp-custom').hidden = state.cmpMode !== 'custom';
  $('#cmp-from').value = state.cmpCustom[0] || ''; $('#cmp-to').value = state.cmpCustom[1] || '';
  $('#cmp-note').textContent = state.cmpPeriod ? `сравниваем с ${day(state.cmpPeriod[0])} — ${day(state.cmpPeriod[1])}` : '';
}
function onPeriodChange(source) {
  if (source === 'preset') state.preset = $('#preset').value;
  if (source === 'dates') {
    if (!$('#from').value || !$('#to').value || $('#from').value > $('#to').value) { toast('Начало периода должно быть не позже конца'); fillControls(); return; }
    state.from = $('#from').value; state.to = $('#to').value; state.preset = 'custom';
  }
  if (source === 'cmp') {
    state.cmpMode = $('#cmp-mode').value;
    if (state.cmpMode === 'custom' && !state.cmpCustom[0]) {
      const p = comparePeriod('prev', state.from, state.to);
      state.cmpCustom = [p[0], p[1]];
    }
  }
  if (source === 'cmp-dates') state.cmpCustom = [$('#cmp-from').value, $('#cmp-to').value];
  applyPreset();
  fillControls();
  render();
}

// ───────────── события ─────────────
function bind() {
  $('#tabs').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tab]');
    if (!t) return;
    state.tab = t.dataset.tab; render();
  });
  $('#preset').addEventListener('change', () => onPeriodChange('preset'));
  $('#from').addEventListener('change', () => onPeriodChange('dates'));
  $('#to').addEventListener('change', () => onPeriodChange('dates'));
  $('#cmp-mode').addEventListener('change', () => onPeriodChange('cmp'));
  $('#cmp-from').addEventListener('change', () => onPeriodChange('cmp-dates'));
  $('#cmp-to').addEventListener('change', () => onPeriodChange('cmp-dates'));
  $('#dataset').addEventListener('change', async () => {
    state.dataset = $('#dataset').value; localStorage.setItem(KEY_DATASET, state.dataset);
    await loadDataset();
  });

  $('#cabinet').addEventListener('change', () => {
    state.cabinet = $('#cabinet').value; localStorage.setItem(KEY_CAB, state.cabinet);
    applyCabinet(); render();
  });

  const app = $('#app');
  app.addEventListener('click', onAppClick);
  app.addEventListener('change', onWbFile);
  app.addEventListener('input', (e) => {
    const tr = e.target.closest?.('tr[data-costrow]');
    if (!tr) return;
    const n = (name) => Math.max(0, Number(String(tr.querySelector(`[name=${name}]`)?.value ?? '').replace(',', '.')) || 0);
    tr.querySelector('[data-total]').textContent = money(n('purchase') + n('logistics') + n('other'));
  });
  app.addEventListener('submit', onAppSubmit);
  app.addEventListener('change', onAppChange);
  $('#drill').addEventListener('click', (e) => { if (e.target.id === 'drill') e.target.close(); });
  document.addEventListener('keydown', (e) => {
    const el = e.target.closest?.('[data-drill][tabindex]');
    if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); el.click(); }
  });
}

const ctx = () => ({ store, state });

async function onAppClick(e) {
  const d = e.target.closest('[data-drill]');
  if (d) {
    const a = d.dataset;
    openDrill({ metric: a.drill, productId: a.p ? +a.p : null, marketplaceId: a.m ? +a.m : null, title: a.title });
    return;
  }
  const g = e.target.closest('[data-goto]');
  if (g) { e.preventDefault(); state.tab = g.dataset.goto; render(); window.scrollTo(0, 0); return; }
  const sc = e.target.closest('[data-sync]');
  if (sc) return runScenario(sc.dataset.sync);
  const btn = e.target.closest('[data-act]');
  if (btn) return act(btn);
  if (e.target.closest('#wipe-all')) {
    if (!confirm('Стереть ВСЕ данные этого сайта в браузере: базы, кабинеты, токены и ключи? Это нельзя отменить, токены придётся ввести заново.')) return;
    try { localStorage.clear(); sessionStorage.clear(); } catch { /* пусто */ }
    location.reload();
    return;
  }
  if (e.target.closest('#reset-db')) {
    if (!confirm('Вернуть исходный набор данных? Введённые вручную операции и ответы на отзывы будут удалены.')) return;
    localStorage.removeItem(dbKey(state.dataset));
    await loadDataset(); toast('Данные сброшены к исходным');
    return;
  }
  if (e.target.closest('#dl-db')) {
    const url = URL.createObjectURL(new Blob([store.export()], { type: 'application/x-sqlite3' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'analytics.sqlite' });
    a.click(); URL.revokeObjectURL(url);
  }
}

async function act(btn) {
  const v = btn.dataset;
  switch (v.act) {
    case 'chart-metric': state.chartMetric = v.v; render(); break;
    case 'review-filter': state.reviewFilter = v.v; render(); break;
    case 'sync-api': runApiSync(false); break;
    case 'sync-api-repeat': runApiSync(true); break;
    case 'key-clear': state.aiKey = ''; localStorage.removeItem(KEY_AI); render(); toast('Ключ удалён'); break;
    case 'run-auto': {
      const r = runAutoReplies(store, { from: state.from, to: state.to });
      persist(); render();
      toast(`Автоответов отправлено: ${r.auto}; черновиков на подтверждение: ${r.draft}; требуют человека: ${r.escalate}`);
      break;
    }
    case 'review-send': {
      const id = +v.id, ta = $(`#reply-${id}`);
      if (!ta.value.trim()) { $(`#reply-err-${id}`).textContent = 'Ответ пустой'; break; }
      store.setReviewAnswer(id, ta.value.trim(), ta.dataset.ai ? 'ai' : 'manual');
      persist(); render(); toast('Ответ сохранён (на боевом сервере уходит в API площадки)');
      break;
    }
    case 'review-ai': {
      const id = +v.id, err = $(`#reply-err-${id}`), ta = $(`#reply-${id}`);
      if (!state.aiKey) { err.textContent = 'Нужен ключ ИИ: вкладка «API».'; break; }
      const review = store.listReviews({ from: '2000-01-01', to: '2999-12-31', limit: 100000 }).find((r) => r.id === id);
      btn.disabled = true; btn.textContent = 'Пишу…'; err.textContent = '';
      try { ta.value = await ai.draftReply({ key: state.aiKey, review }); ta.dataset.ai = '1'; }
      catch (ex) { err.textContent = `Не удалось получить черновик: ${ex.message}`; }
      btn.disabled = false; btn.textContent = 'Черновик от ИИ';
      break;
    }
    case 'sync-catalog': await syncProducts(); break;
    case 'return-approve': case 'return-reject': decideReturn(+v.id, v.act === 'return-approve' ? 'approved' : 'rejected'); break;
    case 'return-approve-all': {
      const list = store.listReturnRequests({ status: 'pending' });
      if (!confirm(`Одобрить все заявки (${list.length})? Возвраты попадут в учёт.`)) break;
      let failed = 0;
      for (const r of list) { try { store.decideReturnRequest(r.id, 'approved', ''); } catch { failed++; } }
      afterDataChange(); toast(failed ? `Одобрено ${list.length - failed}, не удалось ${failed}` : `Одобрено заявок: ${list.length}`); break;
    }
    case 'conn-run': await connRun(v.id, v.what); break;
    case 'conn-sync': await syncConnection(v.id, { force: true }); break;
    case 'diag': state.diag = diagnostics(); try { await navigator.clipboard.writeText(state.diag); toast('Диагностика скопирована, её можно вставить в чат'); } catch { toast('Диагностика показана на странице'); } render(); break;
    case 'api-exp': {
      const from = $('#api-from')?.value, to = $('#api-to')?.value;
      if (!from || !to || from > to) { toast('Укажите период: «с» не позже «по»'); break; }
      const cab = store.mpScope;
      const c = state.conns.find((x) => x.marketplace === 'wb' && (!cab || x.cabinetId === cab));
      if (!c) { toast('Нет подключения WB в выбранном кабинете: добавьте токен на вкладке «API»'); break; }
      const types = v.type === 'all' ? ['sales', 'logistics', 'ads'] : [v.type];
      const NAME = { sales: 'Продажи', logistics: 'Логистика', ads: 'Реклама' };
      const out = [];
      state.expLog = { at: new Date().toLocaleTimeString('ru-RU'), lines: [], busy: true }; render();
      for (const t of types) {
        c.steps ||= {};
        const s = (c.steps[t] ||= { tries: 0, nextAt: 0, rateUntil: 0 });
        if (s.rateUntil > Date.now()) { out.push({ name: NAME[t], ok: false, text: `пауза после лимита WB до ${new Date(s.rateUntil).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}: запрос не отправлялся, чтобы не продлевать ограничение` }); continue; }
        if (out.length) await new Promise((res) => setTimeout(res, STEP_GAP_MS));
        await connRun(c.id, t, { quiet: true, period: { from, to } });
        let r = state.live?.results?.[t];
        // Короткий лимит (до 2 минут, как у отчёта о реализации): ждём, сколько просит WB, и повторяем один раз.
        let told = live.lastRetryAfter();
        if (r?.status === 429 && told > 0 && told <= 120) {
          state.expLog = { at: new Date().toLocaleTimeString('ru-RU'), lines: [...out, { name: NAME[t], ok: false, text: `WB просит подождать ${told} с, жду и повторяю…` }], busy: true }; render();
          await new Promise((res) => setTimeout(res, (told + 3) * 1000));
          await connRun(c.id, t, { quiet: true, period: { from, to } });
          r = state.live?.results?.[t]; told = live.lastRetryAfter();
        }
        if (r?.status === 429) { s.tries++; const wait = told > 0 ? (told + 10) * 1000 : (t === 'sales' ? 15 : 5) * 60e3 * Math.min(s.tries, 4); s.rateUntil = s.nextAt = Date.now() + wait; }
        else if (r?.ok) { s.tries = 0; s.rateUntil = 0; }
        out.push({ name: NAME[t], ok: !!r?.ok, text: r ? (r.ok ? r.summary : `${r.status === 429 ? 'WB ограничил частоту запросов (429). Повторите позже.' : r.summary}`) : 'нет ответа' });
        if (t === 'sales' && r?.ok) { store.refreshStartLots(); store.applyAllocations(); }
      }
      state.expLog = { at: new Date().toLocaleTimeString('ru-RU'), lines: out, busy: false };
      saveConns(); afterDataChange();
      toast(out.every((x) => x.ok) ? 'Всё загружено, итог под кнопками' : 'Загрузка завершена, часть данных не пришла: причина под кнопками');
      break;
    }
    case 'log-refresh': render(); break;
    case 'log-clear': state.reqLog.length = 0; try { localStorage.removeItem('expim-req-log'); } catch { /* пусто */ } render(); break;
    case 'log-copy': try { await navigator.clipboard.writeText(state.reqLog.slice(-60).map(logLine).join('\n')); toast('Журнал скопирован'); } catch { toast('Не удалось скопировать: выделите текст в таблице'); } break;
    case 'alloc-del': store.saveAllocations(store.allocations().filter((a) => a.id !== v.id)); afterDataChange(); toast('Распределение удалено'); break;
    case 'cost-template': {
      const rows = store.costRows().map((r) => { const s = store.getSetting(`cost:${r.product_id}`, null) ?? {}; return `${r.sku};${s.purchase ?? r.start_cost ?? ''};${s.logistics ?? ''};${s.other ?? ''}`; });
      const blob = new Blob(['\uFEFFартикул;закупка;логистика;прочее\n' + rows.join('\n')], { type: 'text/csv;charset=utf-8' });
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: 'себестоимость.csv' });
      a.click(); URL.revokeObjectURL(a.href); break;
    }
    case 'conn-sync-all': for (const c of state.conns) await syncConnection(c.id, { force: true }); break;
    case 'goto-live': $('#dataset').value = 'live'; $('#dataset').dispatchEvent(new Event('change')); break;
    case 'cabinet-delete': {
      if (!confirm('Удалить кабинет и его подключения (токены удалятся из этого браузера)?')) break;
      try { store.deleteCabinet(+v.id); } catch (e) { toast(e.message); break; }
      state.conns = state.conns.filter((c) => c.cabinetId !== +v.id); saveConns();
      if (state.live?.cabinetId === +v.id) state.live = null;
      if (String(state.cabinet) === String(v.id)) { state.cabinet = ''; localStorage.setItem(KEY_CAB, ''); }
      applyCabinet(); persist(); fillControls(); render(); break;
    }
    case 'conn-delete':
      if (!confirm('Удалить кабинет и сохранённый токен из этого браузера?')) break;
      state.conns = state.conns.filter((c) => c.id !== v.id); if (state.live?.connId === v.id) state.live = null;
      saveConns(); render(); break;
    case 'card-add': addCard(v.nm); break;
    case 'ai-prompt': sendChat(V.AI_PROMPTS[+v.i]); break;
    case 'auto-review': {
      const lines = autoReview(store, { from: state.from, to: state.to, cmp: state.cmpPeriod, asOf: state.asOf });
      chat.log.push({ role: 'assistant', text: `${lines.map((l) => `- ${l}`).join('\n')}\n\n*Это автоматический разбор по правилам, без модели.*` });
      renderChat(); break;
    }
    case 'chat-clear': chat.history = []; chat.log = []; renderChat(); break;
    default: break;
  }
}

function onAppChange(e) {
  const t = e.target;
  if (t.id === 'payback-product') { state.paybackProduct = t.value ? +t.value : null; render(); return; }
  if (t.dataset.param) {
    const p = +t.dataset.p;
    const val = (k) => Number(document.querySelector(`[data-param="${k}"][data-p="${p}"]`).value);
    try { store.setProductParams(p, { lead_days: val('lead_days'), safety_days: val('safety_days'), cover_days: val('cover_days') }); persist(); }
    catch (ex) { toast(ex.message); }
    render(); return;
  }
  if (t.dataset.rule || t.id === 'auto-enabled') {
    const s = store.getSetting('auto_reply', DEFAULT_AUTO_REPLY);
    if (t.id === 'auto-enabled') s.enabled = t.checked; else s.rules[t.dataset.rule] = t.value;
    store.setSetting('auto_reply', s); persist(); render();
  }
}

function onAppSubmit(e) {
  e.preventDefault();
  const f = e.target;
  const v = Object.fromEntries(new FormData(f));
  if (f.id === 'f-key') {
    if (!v.key?.trim()) return;
    state.aiKey = v.key.trim(); localStorage.setItem(KEY_AI, state.aiKey); render(); toast('Ключ сохранён в этом браузере');
    return;
  }
  if (f.id === 'f-chat') {
    const q = v.q?.trim();
    if (q) { f.reset(); sendChat(q); }
    return;
  }
  if (f.id === 'f-cabinet') {
    try { const id = store.addCabinet(v.name); persist(); state.cabinet = String(id); localStorage.setItem(KEY_CAB, state.cabinet); applyCabinet(); fillControls(); render(); toast('Кабинет создан и выбран. Добавьте в него подключения к площадкам.'); }
    catch (e) { toast(e.message); }
    return;
  }
  if (f.id === 'f-conn') {
    const token = v.token?.trim(), clientId = v.clientId?.trim();
    if (!token || (v.marketplace === 'ozon' && !clientId)) { toast(v.marketplace === 'ozon' ? 'Для Ozon нужны Client-Id и Api-Key' : 'Вставьте токен'); return; }
    if (state.conns.some((c) => c.cabinetId === +v.cabinetId && c.marketplace === v.marketplace && c.token === token)) { toast('Такое подключение в этом кабинете уже есть'); return; }
    state.conns.push({ id: `c${Date.now()}`, cabinet: store.cabinets().find((x) => x.id === +v.cabinetId)?.name, cabinetId: +v.cabinetId, marketplace: v.marketplace, token, clientId: clientId || null, addedAt: new Date().toISOString().slice(0, 10), check: null });
    saveConns(); render();
    syncConnection(state.conns[state.conns.length - 1].id);
    return;
  }
  if (f.id === 'f-alloc') {
    const ids = new FormData(f).getAll('products').map(Number);
    const amount = Number(String(v.amount ?? '').replace(',', '.'));
    if (!ids.length) { toast('Выберите хотя бы один товар (Ctrl или Shift для нескольких)'); return; }
    if (!(amount > 0)) { toast('Введите сумму больше нуля'); return; }
    if (!v.from || !v.to || v.from > v.to) { toast('Проверьте период'); return; }
    const a = { id: `a${Date.now()}`, type: v.type, productIds: ids, from: v.from, to: v.to, amount, basis: v.basis, cabinetId: store.mpScope ?? null, note: (v.note ?? '').trim() };
    const n = store.allocShares(a).length;
    if (!n) { toast('В этом периоде у выбранных товаров нет продаж: распределять не на что'); return; }
    store.saveAllocations([...store.allocations(), a]);
    afterDataChange();
    toast(`Распределено ${money(amount)} на ${n} продаж, показатели пересчитаны`);
    return;
  }
  if (f.dataset.cost) {
    const n = (x) => Math.max(0, Number(String(x ?? '').replace(',', '.')) || 0);
    const parts = { purchase: n(v.purchase), logistics: n(v.logistics), other: n(v.other) };
    const total = parts.purchase + parts.logistics + parts.other;
    if (!(total > 0)) { toast('Введите закупку, логистику или прочие расходы: итог должен быть больше нуля'); return; }
    if (!store.setStartCost(+v.product, total)) { toast('По этому товару ещё нет продаж'); return; }
    store.setSetting(`cost:${v.product}`, parts);
    afterDataChange();
    toast(`Себестоимость ${money(total)} за штуку сохранена, прибыль пересчитана.`);
    return;
  }
  const err = f.querySelector('.err');
  err.textContent = '';
  const before = totals(store.report(state.from, state.to)).profit;
  try {
    const id = `manual-${Date.now()}`;
    if (f.id === 'f-purchase') {
      store.upsertPurchase({ source: 'manual', externalId: id, productId: +v.product, date: v.date, qty: +v.qty, unitCost: +v.price, cabinetId: store.mpScope ?? 1 });
    } else if (f.id === 'f-sale') {
      store.upsertSale({ source: 'manual', externalId: id, productId: +v.product, marketplaceId: +v.marketplace, date: v.date,
        qty: +v.qty, unitPrice: +v.price, fees: { commission: +v.commission || 0, logistics: +v.logistics || 0, ads: +v.ads || 0 } });
    } else if (f.id === 'f-return') {
      store.upsertReturn({ source: 'manual', externalId: id, saleId: +v.sale, date: v.date, qty: +v.qty, reason: v.reason });
    }
  } catch (ex) { err.textContent = ex.message; return; }
  afterDataChange();
  const after = totals(store.report(state.from, state.to)).profit;
  toast(`Пересчитано. Прибыль за период: ${money(before)} → ${money(after)}`);
}

// После изменения данных: сохранить, обновить границы и (для «Весь период») период.
function afterDataChange() {
  persist();
  const prevAsOf = state.asOf;
  refreshBounds(); // с запасными датами, если операций ещё нет
  if (state.preset === 'custom') { if (state.asOf > state.to && state.to === prevAsOf) state.to = state.asOf; }
  applyPreset();
  if (state.preset === 'custom') { if (state.min < state.from) state.from = state.min; if (state.asOf > state.to) state.to = state.asOf; }
  fillControls();
  render();
}

function runScenario(scenario) {
  const sc = scenario === 'repeat' ? (state.lastScenario ?? 'base') : scenario;
  const events = [...normalizeOzon(fetchOzon(sc)), ...normalizeWb(fetchWb(sc))];
  const before = totals(store.report('2000-01-01', '2999-12-31'));
  const res = ingest(store, events);
  const after = totals(store.report('2000-01-01', '2999-12-31'));
  store.logSync({ at: new Date().toLocaleString('ru-RU'), source: 'ozon+wb', scenario: SCENARIOS[scenario], ...counts(res) });
  if (scenario !== 'repeat') state.lastScenario = sc;
  state.syncResult = { ...res, scenario: SCENARIOS[scenario], before, after };
  afterDataChange();
}
function runApiSync(repeat) {
  const to = repeat && state.lastWindow ? state.lastWindow.to : $('#sync-to').value;
  if (!to) return;
  const before = totals(store.report('2000-01-01', '2999-12-31'));
  const t0 = performance.now();
  const res = syncFromApi(store, repeat && state.lastWindow ? { to, fromOverride: state.lastWindow.from } : { to });
  const after = totals(store.report('2000-01-01', '2999-12-31'));
  state.lastWindow = { from: res.from, to: res.to };
  state.syncResult = { ...res, scenario: `API ${day(res.from)} — ${day(res.to)} (${Math.round(performance.now() - t0)} мс)`, before, after };
  afterDataChange();
}
const counts = ({ received, inserted, updated, unchanged, unmapped }) => ({ received, inserted, updated, unchanged, unmapped });

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, 6000);
}

// ───────────── отрисовка ─────────────
function render() {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === state.tab));
  const views = { overview: V.overview, products: V.products, breakdown: V.breakdown, stock: V.stock, payback: V.payback, returns: V.returns, reviews: V.reviews, ai: V.ai, ops: V.ops, api: V.api };
  try {
    $('#app').innerHTML = views[state.tab](ctx());
  } catch (e) {
    console.error(e);
    const where = String(e.stack ?? '').split('\n').slice(1, 4).map((l) => l.replace(/https?:\/\/[^/]+\/[^/]+\//, '').trim()).join('<br>');
    $('#app').innerHTML = `<div class="pad"><p class="neg">Ошибка отрисовки вкладки «${esc(state.tab)}»: ${esc(e.message)}</p><p class="muted">Где: <code>${where}</code></p><p class="muted">Версия: ${BUILD}. Если версия не последняя, нажмите Ctrl+F5.</p><button data-act="conn-sync-all">Загрузить из API заново</button></div>`;
  }
  if (state.tab === 'ai') renderChat();
}

// ───────────── кабинет, возвраты, боевые подключения ─────────────
// Загрузка файла продаж WB, выгруженного скриптом scripts/wb-pull.mjs.
// Файл себестоимости: артикул; закупка; логистика; прочее (или одна колонка «себестоимость»).
function parseCostFile(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('в файле нет строк с товарами');
  const sep = [';', '\t', ','].reduce((a, b) => (lines[0].split(b).length > lines[0].split(a).length ? b : a));
  const num = (x) => Number(String(x ?? '').replace(/\s/g, '').replace(',', '.')) || 0;
  const head = lines[0].split(sep).map((h) => h.trim().toLowerCase());
  const col = (re) => head.findIndex((h) => re.test(h));
  const ix = { key: col(/артикул|sku|код|nm|id|назван|товар/), buy: col(/закуп|цена/), log: col(/логист|достав/), other: col(/проч|упаков|расход|друг/), total: col(/себестоим|итог/) };
  if (ix.key < 0 || (ix.buy < 0 && ix.total < 0)) throw new Error('нужны колонки «артикул» и «закупка» (или «себестоимость»)');
  return lines.slice(1).map((l) => {
    const c = l.split(sep);
    const total = ix.total >= 0 ? num(c[ix.total]) : 0;
    const parts = { purchase: ix.buy >= 0 ? num(c[ix.buy]) : total, logistics: ix.log >= 0 ? num(c[ix.log]) : 0, other: ix.other >= 0 ? num(c[ix.other]) : 0 };
    if (ix.buy < 0 || (total && !parts.purchase)) parts.purchase = Math.max(0, total - parts.logistics - parts.other);
    return { key: String(c[ix.key] ?? '').trim(), parts };
  }).filter((r) => r.key);
}
function applyCostFile(text) {
  const rows = parseCostFile(text);
  const prods = store.all('SELECT p.id, p.sku, p.name, GROUP_CONCAT(li.external_id) AS ext FROM products p LEFT JOIN listings li ON li.product_id = p.id GROUP BY p.id');
  const find = (k) => { const q = k.toLowerCase(); return prods.find((p) => p.sku?.toLowerCase() === q) ?? prods.find((p) => String(p.ext ?? '').split(',').includes(k)) ?? prods.find((p) => p.name?.toLowerCase() === q); };
  let ok = 0; const miss = [];
  for (const r of rows) {
    const p = find(r.key), total = r.parts.purchase + r.parts.logistics + r.parts.other;
    if (!p || !(total > 0) || !store.setStartCost(p.id, total)) { miss.push(r.key); continue; }
    store.setSetting(`cost:${p.id}`, r.parts); ok++;
  }
  return { ok, miss };
}
async function onWbFile(e) {
  const af = e.target.closest?.('input[data-allocfile]');
  if (af?.files?.[0]) {
    try {
      const form = $('#f-alloc'); const fd = new FormData(form);
      const type = fd.get('type'), from = fd.get('from'), to = fd.get('to'), basis = fd.get('basis');
      if (!from || !to || from > to) throw new Error('сначала укажите период в форме выше');
      const text = (await af.files[0].text()).replace(/^\uFEFF/, '');
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      const sep = [';', '\t', ','].reduce((a, b) => (lines[0].split(b).length > lines[0].split(a).length ? b : a));
      const head = lines[0].split(sep).map((h) => h.trim().toLowerCase());
      const ik = head.findIndex((h) => /артикул|sku|код|nm|id|назван|товар/.test(h)), ia = head.findIndex((h) => /сумма|расход|затрат|реклам|логист|итог/.test(h));
      if (ik < 0 || ia < 0) throw new Error('нужны колонки «артикул» и «сумма»');
      const prods = store.all('SELECT p.id, p.sku, p.name, GROUP_CONCAT(li.external_id) AS ext FROM products p LEFT JOIN listings li ON li.product_id = p.id GROUP BY p.id');
      const list = store.allocations(); let ok = 0, nosales = 0; const miss = [];
      for (const l of lines.slice(1)) {
        const c = l.split(sep), key = String(c[ik] ?? '').trim(), amount = Number(String(c[ia] ?? '').replace(/\s/g, '').replace(',', '.'));
        const q = key.toLowerCase();
        const p = prods.find((x) => x.sku?.toLowerCase() === q) ?? prods.find((x) => String(x.ext ?? '').split(',').includes(key)) ?? prods.find((x) => x.name?.toLowerCase() === q);
        if (!p || !(amount > 0)) { miss.push(key); continue; }
        const a = { id: `a${Date.now()}${ok}`, type, productIds: [p.id], from, to, amount, basis, cabinetId: store.mpScope ?? null, note: af.files[0].name };
        if (!store.allocShares(a).length) { nosales++; continue; }
        list.push(a); ok++;
      }
      store.saveAllocations(list); afterDataChange();
      toast(`Распределено по товарам: ${ok}${nosales ? `; без продаж в периоде: ${nosales}` : ''}${miss.length ? `; не найдено: ${miss.length} (${miss.slice(0, 4).join(', ')})` : ''}`);
    } catch (err) { toast(`Файл не загружен: ${err.message}`); }
    af.value = '';
    return;
  }
  const cf = e.target.closest?.('input[data-costfile]');
  if (cf?.files?.[0]) {
    try {
      const r = applyCostFile(await cf.files[0].text());
      afterDataChange();
      toast(`Себестоимость загружена: товаров ${r.ok}${r.miss.length ? `; не найдено или без продаж: ${r.miss.length} (${r.miss.slice(0, 5).join(', ')}${r.miss.length > 5 ? '…' : ''})` : ''}`);
    } catch (err) { toast(`Файл не загружен: ${err.message}`); }
    cf.value = '';
    return;
  }
  const el = e.target.closest?.('input[data-wbfile]');
  if (!el || !el.files?.[0]) return;
  const cab = +el.dataset.cab;
  try {
    const rows = JSON.parse(await el.files[0].text());
    if (!Array.isArray(rows)) throw new Error('в файле нет списка продаж');
    const today = new Date().toISOString().slice(0, 10);
    const imp = importWbSales(store, rows, { cabinetId: cab, marketplaceName: mpName('WB', cab), today });
    store.refreshStartLots(); store.applyAllocations();
    persist();
    state.cabinet = String(cab); localStorage.setItem(KEY_CAB, state.cabinet); applyCabinet();
    state.preset = 'all'; state.tab = 'overview';
    afterDataChange();
    toast(`Из файла: строк ${imp.received}, новых продаж ${imp.sales}, обновлено ${imp.updated}, возвратов ${imp.returns}, заявок на возврат ${imp.requests}, создано товаров ${imp.products}`);
  } catch (err) { toast(`Файл не загружен: ${err.message}`); }
  el.value = '';
}

function applyCabinet() {
  const c = store.cabinets().find((x) => String(x.id) === String(state.cabinet));
  if (!c) state.cabinet = '';
  store.mpScope = c ? c.id : null;
}

// Подключения общие для обоих наборов данных: привязаны к кабинету по названию.
// В каждой базе кабинет с таким названием создаётся, если его ещё нет.
function migrateConns() {
  if (state.dataset !== 'live') return;
  let changed = false;
  for (const c of state.conns) {
    c.marketplace = (c.marketplace || 'wb').toLowerCase();
    if (!c.cabinet) {
      c.cabinet = (c.dataset === state.dataset && store.cabinets().find((x) => x.id === c.cabinetId)?.name) || c.name || 'Кабинет';
      changed = true;
    }
    const before = store.cabinets().length;
    c.cabinetId = store.cabinets().find((x) => x.name === c.cabinet)?.id ?? store.addCabinet(c.cabinet);
    if (store.cabinets().length !== before) changed = true;
  }
  if (changed) { saveConns(); persist(); }
}

function decideReturn(id, decision) {
  const comment = $(`#rc-${id}`)?.value?.trim() ?? '';
  try { store.decideReturnRequest(id, decision, comment); }
  catch (e) { toast(e.message); return; }
  afterDataChange();
  toast(decision === 'approved' ? 'Возврат одобрен и учтён (выручка и остатки пересчитаны)' : 'В возврате отказано, учёт не менялся');
}

// Освободить место в браузере: кэш тарифов и демо-наборы (они пересоздаются сами).
function freeSpace() {
  for (const k of ['expim-wb-tariffs', dbKey('year'), dbKey('task')]) { if (k.endsWith(state.dataset)) continue; try { localStorage.removeItem(k); } catch { /* пусто */ } }
}
function saveConns() {
  const json = JSON.stringify(state.conns.map(({ syncing, ...c }) => c));
  try { localStorage.setItem(KEY_CONNS, json); return; } catch { /* нет места */ }
  freeSpace();
  try { localStorage.setItem(KEY_CONNS, json); } catch { toast('В браузере не хватает места: подключения не сохранятся после закрытия страницы.'); }
}

// Понятное описание ошибки площадки: статус, текст от WB и подсказка по правам.
function errText(r) {
  const d = typeof r.data === 'object' && r.data ? (r.data.detail || r.data.title || r.data.message || r.data.errorText || '') : String(r.data ?? '').slice(0, 160);
  const hint = r.status === 401 ? ' Токен не принят или нет права на эту категорию.' : r.status === 403 ? ' У токена нет доступа к этой категории: выдайте её в кабинете WB.' : r.status === 429 ? ' WB ограничил частоту запросов, приложение повторит само, когда пауза закончится.' : r.status === 0 ? ' Нет ответа: сеть, VPN или блокировщик.' : '';
  return `${r.status || 'нет ответа'}${d ? ' · ' + d : ''}.${hint}`;
}

async function connRun(id, what, { quiet = false, part = null, period = null } = {}) {
  const c = state.conns.find((x) => x.id === id);
  if (!c) return;
  const cab = store.cabinets().find((x) => x.id === c.cabinetId);
  if (!state.live || state.live.connId !== id) state.live = { connId: id, name: `${cab?.name ?? ''} · ${c.marketplace === 'ozon' ? 'Ozon' : 'WB'}`, cabinetId: c.cabinetId, marketplace: c.marketplace, results: {}, tariffs: null, cards: null };
  const L = state.live;
  if (c.marketplace === 'ozon') return ozonRun(c, L, what, quiet);
  const stamp = () => new Date().toLocaleString('ru-RU');
  const raw = (x) => JSON.stringify(x, null, 1).slice(0, 1800);
  toast('Запрос к WB…');
  if (what === 'ping') {
    const r = await live.wbPing(c.token);
    c.check = { ok: r.ok, status: r.status, at: stamp() };
    L.results.ping = { ok: r.ok, status: r.status, error: r.error, summary: r.ok ? 'WB отвечает, токен принят' : errText(r), raw: raw(r.data ?? r.error) };
  } else if (what === 'catalog') {
    // Тарифы меняются редко: кэш на сутки, при лимите WB берём устаревший кэш.
    let t = null, k = null;
    if (!part || part === 'tariffs') {
      // Справочник WB огромный, поэтому в браузере храним только предметы наших карточек.
      const need = new Set((L.cards ?? []).map((x) => x.subjectName).filter(Boolean));
      let cache = null;
      try { cache = JSON.parse(localStorage.getItem('expim-wb-tariffs') || 'null'); } catch { /* пусто */ }
      const have = new Set((cache?.items ?? []).map((x) => x.subjectName));
      const fresh = cache && Date.now() - cache.at < 24 * 3600 * 1000 && [...need].every((s) => have.has(s));
      if (fresh) t = { ok: true, status: 200, items: cache.items, cached: true };
      else {
        t = await live.wbTariffs(c.token);
        if (t.ok && need.size) {
          try { localStorage.setItem('expim-wb-tariffs', JSON.stringify({ at: Date.now(), items: t.items.filter((x) => need.has(x.subjectName)) })); }
          catch { try { localStorage.removeItem('expim-wb-tariffs'); } catch { /* нет места: работаем без кэша */ } }
        } else if (!t.ok && cache && t.status === 429) t = { ok: true, status: 200, items: cache.items, cached: true };
      }
      L.tariffs = t.ok ? t.items : L.tariffs;
      L.results.tariffs = { ok: t.ok, status: t.status, error: t.error, summary: t.ok ? `тарифов по предметам: ${t.items.length}${t.cached ? ' (из кэша)' : ''}` : errText(t), raw: raw(t.ok ? t.items.slice(0, 3) : t.data ?? t.error) };
    }
    if (!part || part === 'cards') {
      k = await live.wbCards(c.token);
      L.cards = k.ok ? k.items : L.cards;
      L.results.cards = { ok: k.ok, status: k.status, error: k.error, summary: k.ok ? `карточек: ${k.items.length}${k.items.length ? '' : ' (в кабинете нет карточек или токен видит другой кабинет)'}` : errText(k), raw: raw(k.ok ? k.items.slice(0, 2) : k.data ?? k.error) };
    }
    c.check = { ok: !!(t?.ok || k?.ok), status: k?.status || t?.status, at: stamp() };
    if (k && !k.ok && !quiet) toast(`Карточки не загружены: ${errText(k)}`);
    if (k?.ok && !quiet) { importAllCards(L); state.tab = 'products'; toast(`Загружено карточек: ${k.items.length}, добавлены в учёт кабинета.`); saveConns(); render(); return; }
    if (quiet) { saveConns(); return; }
  } else if (what === 'feedbacks') {
    const r = await live.wbFeedbacks(c.token);
    let imp = '';
    if (r.ok) {
      const mid = store.ensureMarketplace('wb', mpName('WB', c.cabinetId), c.cabinetId);
      let added = 0, skipped = 0, made = 0;
      store.batch(() => {
        for (const f of r.items) {
          let l = store.one('SELECT product_id FROM listings WHERE marketplace_id = :m AND external_id = :e', { m: mid, e: String(f.nmId) });
          if (!l && f.nmId && f.date && f.rating) {
            const pid = store.ensureProduct(f.article || `WB-${f.nmId}`, f.product || f.article || `WB ${f.nmId}`);
            store.linkListing(pid, mid, String(f.nmId));
            l = { product_id: pid }; made++;
          }
          if (!l || !f.date || !f.rating) { skipped++; continue; }
          store.upsertReview({ source: 'wb-live', externalId: String(f.id), productId: l.product_id, marketplaceId: mid, date: f.date, rating: f.rating, text: f.text || '' });
          added++;
        }
      });
      if (added) { persist(); }
      imp = `, в кабинет загружено ${added}${made ? `, из них товаров создано по отзывам: ${made}` : ''}${skipped ? `, пропущено без товара или оценки: ${skipped}` : ''}`;
    }
    L.results.feedbacks = { ok: r.ok, status: r.status, error: r.error, summary: r.ok ? `отзывов без ответа: ${r.items.length}${imp}` : errText(r), raw: raw(r.ok ? r.items.slice(0, 3) : r.data ?? r.error) };
  } else if (what === 'sales') {
    const days = +($('#wb-days')?.value || c.days || 90);
    if (quiet && !period && c.lastSales && Date.now() - c.lastSales < 65000) { L.results.sales = { ok: true, status: 200, summary: 'пропущено: WB отдаёт продажи не чаще раза в минуту', raw: '' }; return; }
    const today = new Date().toISOString().slice(0, 10);
    const r = await live.wbSales(c.token, { dateFrom: period?.from ?? addDays(today, -days) });
    let sum = '';
    if (r.ok) {
      const imp = importWbSales(store, r.items, { cabinetId: c.cabinetId, marketplaceName: mpName('WB', c.cabinetId), today });
      store.refreshStartLots(); store.applyAllocations();
      persist();
      sum = `получено строк ${imp.received}: новых продаж ${imp.sales}, обновлено ${imp.updated}, без изменений ${imp.unchanged}, возвратов ${imp.returns}, заявок на возврат ${imp.requests}, создано товаров ${imp.products}, пропущено ${imp.skipped}, возврат без продажи в периоде ${imp.unmapped}`;
      L.results.sales = { ok: true, status: r.status, summary: sum, raw: raw(r.items.slice(0, 2)) };
      c.check = { ok: true, status: r.status, at: stamp() }; c.lastSales = Date.now();
      if (quiet) { saveConns(); return; }
      state.cabinet = String(c.cabinetId); localStorage.setItem(KEY_CAB, state.cabinet); applyCabinet();
      state.preset = 'all'; state.tab = imp.sales + imp.updated + imp.unchanged ? 'overview' : state.tab;
      saveConns(); afterDataChange();
      toast(imp.received ? 'Продажи загружены в кабинет. Задайте себестоимость на вкладке «Товары»: без неё прибыль завышена.' : 'WB не вернул продаж за выбранный период');
      return;
    }
    L.results.sales = { ok: false, status: r.status, error: r.error, summary: errText(r) + (r.status === 401 || r.status === 403 ? ' Для продаж нужна категория токена «Статистика».' : ''), raw: raw(r.data ?? r.error) };
  } else if (what === 'logistics' || what === 'ads') {
    const label = what === 'ads' ? 'реклама' : 'логистика';
    // Расходы раскладываются на продажи кабинета: нужны сами продажи в базе, а не успех последней загрузки.
    const have = store.one('SELECT COUNT(*) AS n FROM sales s JOIN marketplaces m ON m.id = s.marketplace_id WHERE m.cabinet_id = :c', { c: c.cabinetId }).n;
    if (!have) { L.results[what] = { ok: false, status: 0, summary: 'ждёт загрузки продаж: расходы раскладываются на продажи', raw: '' }; saveConns(); return; }
    const today = new Date().toISOString().slice(0, 10), days = +(c.days || 90);
    const to = period?.to ?? today, from = period?.from ?? addDays(today, -days + 1);
    const span = Math.round((new Date(to) - new Date(from)) / 864e5) + 1;
    const need = what === 'ads' ? 'Продвижение' : 'Статистика';
    const fail = (r) => { L.results[what] = { ok: false, status: r.status, error: r.error, summary: errText(r) + (r.status === 401 || r.status === 403 ? (what === 'logistics' ? ' Новый отчёт о реализации WB принимает только токен типа «Персональный» или «Сервисный» (обычный «Базовый» не подходит) с категорией «Финансы»: создайте такой токен в личном кабинете WB.' : ` Нужна категория токена «${need}».`) : ''), raw: raw(r.data ?? r.error) }; };
    let byNm = {}, rows = 0, sample = '', shape = '', campTotal = 0;
    if (what === 'logistics') {
      const r = await live.wbRealization(c.token, { dateFrom: from, dateTo: to });
      if (!r.ok) { fail(r); saveConns(); return; }
      byNm = r.logByNm; rows = r.items.length;
      // Для диагностики: какие поля реально прислал WB (без персональных данных), и сколько строк с логистикой.
      const withLog = Object.keys(r.logByNm).length ? r.items.filter((x) => live.logisticsKey(x) && Number(String(x[live.logisticsKey(x)]).replace(',', '.')) > 0).length : 0;
      if (!withLog) { L.results[what] = { ok: true, status: 200, summary: `в отчёте о реализации за ${from} — ${to} ${r.items.length ? `${r.items.length} строк, но ни в одной нет логистики` : 'нет строк: отчёт за этот период ещё не сформирован WB (выходит с задержкой в несколько дней) или токену не хватает категории «Статистика»'}`, raw: `поле логистики: ${r.logKey ?? 'НЕ НАЙДЕНО'}; поля первой строки: ${Object.keys(r.items[0] ?? {}).join(', ') || 'нет строк'}` }; saveConns(); return; }
      sample = `поле логистики: ${r.logKey ?? 'НЕ НАЙДЕНО'}; строк с логистикой: ${withLog}; поля первой строки: ${Object.keys(r.items[0] ?? {}).join(', ') || 'нет строк'}; операции: ${[...new Set(r.items.map((x) => x.supplier_oper_name))].slice(0, 8).join(' | ')}`;
    } else {
      const camps = await live.wbAdCampaigns(c.token);
      if (!camps.ok) { fail(camps); saveConns(); return; }
      rows = camps.ids.length;
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      let first = true;
      // WB отдаёт статистику рекламы окнами до 31 дня и до 50 кампаний за запрос
      for (let w = 0; w < span; w += 31) {
        const wFrom = addDays(to, -Math.min(span - 1, w + 30)), wTo = addDays(to, -w);
        for (let i = 0; i < camps.ids.length; i += 50) {
          if (!first) { lockTake(); await sleep(22000); }
          first = false;
          const r = await live.wbAdSpend(c.token, { ids: camps.ids.slice(i, i + 50), from: wFrom, to: wTo });
          if (!r.ok) { fail(r); saveConns(); return; }
          for (const [nm, s] of Object.entries(r.byNm)) byNm[nm] = (byNm[nm] ?? 0) + s;
          shape ||= r.shape; campTotal += r.campSum;
        }
      }
    }
    if (what === 'ads') sample = `кампаний: ${rows}; расход кампаний всего ${money(campTotal)}; по артикулам найдено ${Object.keys(byNm).length}; структура ответа: ${shape || 'ответ без данных'}`;
    if (what === 'ads' && !Object.keys(byNm).length) { L.results[what] = { ok: true, status: 200, summary: `кампаний: ${rows}, но расход по артикулам не найден${campTotal ? ` (расход кампаний ${money(campTotal)} без разбивки по товарам)` : ': за период нет затрат или нет статистики'}`, raw: sample }; saveConns(); return; }
    const res = applyApiAllocation(c, what, byNm, from, to);
    L.results[what] = { ok: true, status: 200, summary: `${what === 'ads' ? `кампаний: ${rows}` : `строк отчёта: ${rows}`}, ${label} ${money(res.total)} разложена на ${res.sales} продаж по ${res.products} товарам${res.skipped ? `, без товара или продаж в кабинете: ${res.skipped}` : ''}`, raw: sample || raw(Object.entries(byNm).slice(0, 5)) };
    afterDataChange();
  } else if (what === 'claims') {
    const r = await live.wbClaims(c.token);
    L.results.claims = { ok: r.ok, status: r.status, error: r.error, summary: r.ok ? `заявок на возврат: ${r.items.length}` : errText(r), raw: raw(r.ok ? r.items.slice(0, 2) : r.data ?? r.error) };
  }
  saveConns();
  if (quiet) return;
  render(); toast('Готово');
  document.querySelector('#live-results')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// Реклама и логистика из API раскладываются на продажи по артикулу: те же распределения, что и вручную, только с пометкой «API».
function applyApiAllocation(c, type, byNm, from, to) {
  const mid = store.ensureMarketplace('wb', mpName('WB', c.cabinetId), c.cabinetId);
  const tag = `${type}:${c.id}`;
  // Свежая загрузка заменяет прежние API-распределения этого типа только внутри своего периода.
  const list = store.allocations().filter((a) => !(a.api === tag && a.from <= to && a.to >= from));
  let products = 0, skipped = 0, sales = 0, total = 0;
  for (const [nm, raw] of Object.entries(byNm)) {
    const l = store.one('SELECT product_id FROM listings WHERE marketplace_id = :m AND external_id = :e', { m: mid, e: String(nm) });
    const amount = Math.round(raw * 100) / 100;
    const a = { id: `api-${type}-${c.id}-${nm}`, api: tag, type, productIds: l ? [l.product_id] : [], from, to, amount, basis: type === 'ads' ? 'revenue' : 'units', cabinetId: c.cabinetId, note: 'API WB' };
    const n = l ? store.allocShares(a).length : 0;
    if (!n) { skipped++; continue; }
    list.push(a); products++; sales += n; total += amount;
  }
  store.saveAllocations(list); persist();
  return { products, skipped, sales, total };
}

const mpName = (label, cabinetId) => (cabinetId === 1 ? label : `${label} · ${store.cabinets().find((c) => c.id === cabinetId)?.name ?? cabinetId}`);

async function ozonRun(c, L, what, quiet = false) {
  const stamp = () => new Date().toLocaleString('ru-RU');
  const raw = (x) => JSON.stringify(x, null, 1).slice(0, 1800);
  toast('Запрос к Ozon…');
  if (what === 'ping' || what === 'catalog') {
    const r = await live.ozonProducts(c.clientId, c.token, { maxItems: what === 'ping' ? 1 : 500 });
    c.check = { ok: r.ok, status: r.status, at: stamp() };
    L.results[what === 'ping' ? 'ping' : 'products'] = { ok: r.ok, status: r.status, error: r.error,
      summary: r.ok ? (what === 'ping' ? 'Ozon отвечает, ключ принят' : `товаров: ${r.items.length}`) : r.status === 401 || r.status === 403 ? `ключ или Client-Id не приняты (${r.status})` : r.status === 0 ? 'нет ответа от Ozon (сеть/блокировка)' : `ответ ${r.status}`,
      raw: raw(r.ok ? r.items.slice(0, 3) : r.data ?? r.error) };
    if (what === 'catalog' && r.ok) { L.cards = r.items; saveConns(); if (quiet) return; importAllCards(L); state.tab = 'products'; render(); toast(`Загружено товаров Ozon: ${r.items.length}, добавлены в учёт кабинета.`); return; }
    if (quiet) { saveConns(); return; }
  } else {
    L.results[what] = { ok: false, status: 0, summary: 'для Ozon в демо доступны проверка ключа и список товаров', raw: '' };
  }
  saveConns(); render(); toast('Готово');
}

// Карточка из боевого API становится товаром кабинета: товар, привязка к площадке, комиссия по тарифу.
function importCard(card, L) {
  const code = L.marketplace === 'ozon' ? 'ozon' : 'wb';
  const mid = store.ensureMarketplace(code, mpName(code === 'ozon' ? 'Ozon' : 'WB', L.cabinetId), L.cabinetId);
  const id = store.ensureProduct(card.vendorCode || `${code.toUpperCase()}-${card.nmId}`, card.title || card.vendorCode || `${code} ${card.nmId}`);
  const ext = String(code === 'ozon' ? card.vendorCode : card.nmId);
  store.linkListing(id, mid, ext);
  const tr = (L.tariffs ?? []).find((x) => x.subjectName === card.subjectName);
  if (tr?.fbs !== undefined && tr.fbs !== null) store.setListingInfo(mid, ext, { commissionPct: tr.fbs / 100, price: null });
}
function importAllCards(L) {
  let n = 0;
  store.batch(() => { for (const c of L.cards ?? []) { importCard(c, L); n++; } });
  persist();
  return n;
}
function addCard(nm) {
  const card = state.live?.cards?.find((x) => String(x.nmId) === String(nm));
  if (!card) return;
  importCard(card, state.live);
  persist(); render(); toast('Товар добавлен в учёт');
}

// Полная загрузка по подключению. У каждого метода своё расписание: после успеха следующий запуск
// по сроку, после 429 пауза растёт (65 с, 130 с, 260 с… до 20 минут, либо сколько просит WB).
const WB_STEPS = [
  { name: 'cards', every: 30 * 60e3, run: 'catalog', part: 'cards' },
  { name: 'sales', every: 30 * 60e3, run: 'sales' },
  { name: 'feedbacks', every: 30 * 60e3, run: 'feedbacks' },
  { name: 'logistics', every: 6 * 3600e3, run: 'logistics' },
  { name: 'ads', every: 6 * 3600e3, run: 'ads' },
  { name: 'tariffs', every: 24 * 3600e3, run: 'catalog', part: 'tariffs' },
];
const OZON_STEPS = [{ name: 'products', every: 15 * 60e3, run: 'catalog' }];
const timers = new Map();
// Журнал запросов к площадкам (последние 100 хранятся в браузере, токенов в нём нет).
function initReqLog() {
  try { state.reqLog = JSON.parse(localStorage.getItem('expim-req-log') || '[]'); } catch { state.reqLog = []; }
  live.onRequest((e) => {
    state.reqLog.push(e);
    if (state.reqLog.length > 150) state.reqLog.splice(0, state.reqLog.length - 150);
    try { localStorage.setItem('expim-req-log', JSON.stringify(state.reqLog.slice(-100))); } catch { /* нет места: журнал остаётся в памяти */ }
  });
}
const logLine = (e) => `${new Date(e.t).toLocaleTimeString('ru-RU')} ${e.method} ${e.host}${e.path} → ${e.status || 'нет ответа'} ${e.ms} мс${e.retry ? ` · ждать ${e.retry} с` : ''}${e.info ? ` · ${e.info}` : ''}`;
const TAB_ID = Math.random().toString(36).slice(2);
const lockHeld = () => { try { const l = JSON.parse(localStorage.getItem('expim-sync-lock') || 'null'); return !!l && l.tab !== TAB_ID && l.until > Date.now(); } catch { return false; } };
const lockTake = () => { try { localStorage.setItem('expim-sync-lock', JSON.stringify({ tab: TAB_ID, until: Date.now() + 120000 })); } catch { /* пусто */ } };
const lockFree = () => { try { const l = JSON.parse(localStorage.getItem('expim-sync-lock') || 'null'); if (l?.tab === TAB_ID) localStorage.removeItem('expim-sync-lock'); } catch { /* пусто */ } };

// Текст для диагностики: версия, расписание методов, ответы площадки, что лежит в базе. Токенов в нём нет.
function diagnostics() {
  const n = (sql) => { try { return store.one(sql).n; } catch { return '?'; } };
  const lines = [`версия ${BUILD}, набор «${state.dataset}», ${new Date().toLocaleString('ru-RU')}`];
  for (const c of state.conns) {
    lines.push(`подключение ${c.marketplace}, кабинет «${c.cabinet}», длина токена ${(c.token ?? '').length}`);
    for (const [k, s] of Object.entries(c.steps ?? {})) lines.push(`  ${k}: попыток подряд ${s.tries}, следующий запуск через ${Math.round((s.nextAt - Date.now()) / 1000)} с, пауза после лимита ${s.rateUntil > Date.now() ? 'есть' : 'нет'}`);
    for (const [k, r] of Object.entries(c.report?.map ?? {})) lines.push(`  итог ${k}: ${r.ok ? 'ок' : 'ошибка'} · ${r.text}`);
  }
  lines.push(`в базе: товаров ${n('SELECT COUNT(*) n FROM products')}, привязок к площадкам ${n('SELECT COUNT(*) n FROM listings')}, продаж ${n('SELECT COUNT(*) n FROM sales')}, возвратов ${n('SELECT COUNT(*) n FROM returns')}, отзывов ${n('SELECT COUNT(*) n FROM reviews')}`);
  for (const [k, r] of Object.entries(state.live?.results ?? {})) lines.push(`ответ ${k}: статус ${r.status}, ${r.summary}\n    ${String(r.raw ?? '').slice(0, 1200).replace(/\n/g, ' ')}`);
  lines.push(`журнал запросов (последние 25):\n${(state.reqLog ?? []).slice(-25).map((e) => '  ' + logLine(e)).join('\n') || '  пусто'}`);
  lines.push(`другая вкладка держит загрузку: ${lockHeld() ? 'да' : 'нет'}`);
  return lines.join('\n');
}

async function syncConnection(id, { silent = false, force = false } = {}) {
  const c = state.conns.find((x) => x.id === id);
  if (!c || c.syncing) return;
  if (lockHeld()) { if (!silent) toast('Загрузку уже ведёт другая вкладка с этим сайтом. Закройте лишние вкладки.'); return; }
  lockTake();
  c.syncing = true;
  if (state.tab === 'overview') render();
  if (!silent) toast('Загружаю данные из API: товары, продажи, возвраты, отзывы…');
  try {
    c.steps ||= {}; c.report ||= { at: '', map: {} }; c.report.map ||= {};
    const steps = c.marketplace === 'ozon' ? OZON_STEPS : WB_STEPS;
    let ran = 0;
    for (const step of steps) {
      const s = (c.steps[step.name] ||= { tries: 0, nextAt: 0, rateUntil: 0 });
      if (s.rateUntil > Date.now() || (!force && s.nextAt > Date.now())) continue;
      if (ran > 0) await new Promise((res) => setTimeout(res, STEP_GAP_MS)); // пауза между разными отчётами: WB считает лимиты по кабинету
      ran++;
      await connRun(id, step.run, { quiet: true, part: step.part ?? null });
      const L = state.live?.connId === id ? state.live : null;
      const r = L?.results[step.name];
      if (!r) continue;
      c.report.map[step.name] = { ok: !!r.ok, status: r.status ?? 0, text: String(r.summary ?? '').slice(0, 260) };
      if (r.ok) { s.tries = 0; s.rateUntil = 0; s.nextAt = Date.now() + step.every; }
      else if (r.status === 429) {
        s.tries++;
        // Продажи (статистика WB): лимит 1 запрос и окно до часа (заголовок скрыт от браузера), поэтому ждём час, а не минуты.
        const base = step.name === 'sales' ? 15 * 60e3 : 65e3;
        const told = live.lastRetryAfter(); // секунды, которые назвал сам WB (если браузеру виден заголовок)
        const wait = told > 0 ? (told + 10) * 1000 : Math.min(2 * 3600e3, base * 2 ** (s.tries - 1));
        s.rateUntil = s.nextAt = Date.now() + wait;
        c.report.map[step.name].text += told > 0 ? ` · WB назвал время ожидания: ${Math.ceil(told / 60)} мин` : ' · WB не отдал время ожидания браузеру, ждём по запасному расчёту';
      } else s.nextAt = Date.now() + 10 * 60e3;
      if (r.ok && L.cards && (step.name === 'cards' || step.name === 'products' || step.name === 'tariffs')) importAllCards(L);
    }
    c.report.at = new Date().toLocaleString('ru-RU');
    saveConns(); persist();
    if (!silent) { state.cabinet = String(c.cabinetId); localStorage.setItem(KEY_CAB, state.cabinet); applyCabinet(); state.preset = 'all'; }
    afterDataChange();
    const bad = Object.entries(c.report.map).filter(([, r]) => !r.ok);
    if (!silent || bad.length) toast(!ran ? 'Все методы уже обновлены, ждут своего срока или паузы после лимита WB' : bad.length ? `Загрузка с ошибками: ${bad.map(([k, r]) => k + ' — ' + r.text).join('; ').slice(0, 300)}` : 'Данные загружены из API');
    // повтор только тех методов, что упали, когда истечёт пауза
    const due = steps.filter((st) => c.report.map[st.name] && !c.report.map[st.name].ok).map((st) => c.steps[st.name].nextAt);
    clearTimeout(timers.get(id));
    if (due.length) timers.set(id, setTimeout(() => syncConnection(id, { silent: true }), Math.max(5000, Math.min(...due) - Date.now() + 1500)));
  } catch (e) {
    c.report = { at: new Date().toLocaleString('ru-RU'), map: { ошибка: { ok: false, text: e.message } } };
    saveConns(); render(); toast(`Загрузка не удалась: ${e.message}`);
  } finally { c.syncing = false; lockFree(); if (state.tab === 'overview') render(); }
}
async function autoSyncAll() {
  if (state.dataset !== 'live') return;
  for (const c of state.conns) await syncConnection(c.id, { silent: true }); // методы сами решают, пора ли им
}

// Кнопка «Подтянуть из API» на вкладке «Товары» работает с выбранным кабинетом.
async function syncProducts() {
  const cab = store.mpScope;
  if (store.live && !cab) {
    const all = state.conns;
    if (!all.length) { toast('Нет подключений: добавьте токен на вкладке «API»'); state.tab = 'api'; render(); return; }
    for (const c of all) await syncConnection(c.id, { force: true });
    return;
  }
  if (!store.live && (!cab || cab === 1)) {
    const n = syncCatalog(store); persist(); render();
    toast(`Демо-кабинет: каталог и тарифы обновлены (имитация API), ${n} позиций`);
    return;
  }
  const conns = state.conns.filter((c) => c.cabinetId === cab);
  if (!conns.length) { toast('В этом кабинете нет подключений: добавьте токен на вкладке «API»'); state.tab = 'api'; render(); return; }
  let total = 0;
  for (const c of conns) {
    await connRun(c.id, 'catalog', { quiet: true });
    if (state.live?.connId === c.id && state.live.cards) total += importAllCards(state.live);
  }
  state.tab = 'products'; render();
  const bad = Object.values(state.live?.results ?? {}).find((r) => !r.ok);
  toast(total ? `Загружено и добавлено в учёт товаров: ${total}` : `Товары не загружены${bad ? ': ' + bad.summary : ''}`);
}

// ───────────── ИИ-диалог ─────────────
function renderChat() {
  const el = $('#chat-log');
  if (!el) return;
  const items = chat.log.map((m) => m.role === 'user'
    ? `<div class="msg user">${esc(m.text)}</div>`
    : `<div class="msg bot">${md(m.text)}${m.calls?.length ? `<details class="calls"><summary>Запросы к данным (${m.calls.length})</summary>${m.calls.map((c) =>
      `<div class="call"><b>${esc(c.name)}</b>${c.input?.query ? `<pre class="sql">${esc(c.input.query)}</pre>` : `<code>${esc(JSON.stringify(c.input))}</code>`}${c.error ? `<div class="err">${esc(c.error)}</div>` : ''}</div>`).join('')}</details>` : ''}</div>`);
  if (chat.busy) items.push(`<div class="msg bot muted">Думаю… ${chat.pending?.length ? `(запросов к данным: ${chat.pending.length})` : ''}</div>`);
  el.innerHTML = items.join('') || '<p class="muted">Выберите готовый вопрос или напишите свой.</p>';
  el.scrollTop = el.scrollHeight;
  const send = $('#chat-send');
  if (send) send.disabled = chat.busy;
}

async function sendChat(text) {
  if (chat.busy) return;
  chat.log.push({ role: 'user', text });
  if (!state.aiKey) {
    const lines = autoReview(store, { from: state.from, to: state.to, cmp: state.cmpPeriod, asOf: state.asOf });
    chat.log.push({ role: 'assistant', text: `Ключ ИИ не задан (вкладка «API»), поэтому отвечаю по правилам, без модели. Вот что видно в данных:\n\n${lines.map((l) => `- ${l}`).join('\n')}` });
    renderChat(); return;
  }
  chat.busy = true; chat.pending = [];
  renderChat();
  try {
    const system = ai.systemPrompt({ schemaSql: sqlTexts.schema, asOf: state.asOf, period: [state.from, state.to], compare: state.cmpPeriod, dataset: state.dataset, cabinet: state.cabinet });
    const out = await ai.chat({ key: state.aiKey, store, asOf: state.asOf, system, history: chat.history, userText: text,
      onStep: (c) => { chat.pending.push(c); renderChat(); } });
    chat.history = out.messages;
    chat.log.push({ role: 'assistant', text: out.text, calls: out.calls });
  } catch (e) {
    chat.log.push({ role: 'assistant', text: `Не удалось получить ответ: ${e.message}. Проверьте ключ и доступ к api.anthropic.com. Пока доступен «Авторазбор (без ИИ)».` });
  }
  chat.busy = false; chat.pending = null;
  renderChat();
}

// ───────────── детализация ─────────────
function openDrill({ metric, productId, marketplaceId, title }) {
  const rows = store.drill({ metric, from: state.from, to: state.to, productId, marketplaceId });
  const sign = (r) => (metric === 'profit' && r.metric !== 'revenue' ? -1 : 1);
  const total = rows.reduce((a, r) => a + sign(r) * r.amount, 0);
  const shown = rows.slice(0, 400);
  const basis = (r) => {
    if (r.metric === 'revenue') return r.qty >= 0 ? `Продажа ${r.sale_ref}: ${r.sale_qty} × ${money(r.unit_price)}` : `Возврат по продаже ${r.sale_ref}: ${-r.qty} × ${money(r.unit_price)}`;
    if (r.metric === 'cogs') return `${r.qty >= 0 ? 'Списание' : 'Возврат на склад'} партии от ${day(r.lot_date)} (${money(r.lot_cost)}), продажа ${r.sale_ref}`;
    return `${V.LABEL[r.metric]}, продажа ${r.sale_ref}`;
  };
  $('#drill-title').textContent = title || V.LABEL[metric];
  $('#drill-sub').textContent = `Период ${day(state.from)} — ${day(state.to)}${metric === 'profit' ? '. Выручка со знаком «+», себестоимость и расходы со знаком «−».' : ''}${rows.length > shown.length ? `. Показаны первые ${shown.length} из ${rows.length} строк, итог посчитан по всем.` : ''}`;
  $('#drill-body').innerHTML = rows.length ? `<table><thead><tr><th>Дата</th><th class="l">Площадка</th><th class="l">Товар</th><th class="l">Основание</th><th>Кол-во</th><th>Сумма</th></tr></thead>
    <tbody>${shown.map((r) => `<tr><td>${day(r.date)}</td><td class="l">${esc(r.marketplace)}</td><td class="l">${esc(r.product)}</td><td class="l">${esc(basis(r))}</td>
      <td>${r.qty ?? ''}</td><td class="${sign(r) * r.amount < 0 ? 'neg' : ''}">${money(sign(r) * r.amount)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td colspan="5">Итого</td><td>${money(total)}</td></tr></tfoot></table>` : '<p class="muted">Операций нет.</p>';
  $('#drill').showModal();
}

boot().catch((e) => {
  $('#app').innerHTML = `<p class="pad neg">Не удалось запустить: ${esc(e.message)}. Откройте страницу через сервер (npm start), а не как файл.</p>`;
  console.error(e);
});







