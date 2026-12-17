// Слой данных: SQLite (sql.js) + идемпотентный приём операций + пересчёт FIFO.
// Работает одинаково в браузере и в Node: sql.js и тексты SQL передаются снаружи.
import { allocateFifo } from './fifo.js';

export const METRICS = ['revenue', 'cogs', 'commission', 'logistics', 'ads'];

export class Store {
  constructor(SQL, sql, bytes) {
    this.SQL = SQL;
    this.sql = sql; // {schema, report, stock}
    this.db = bytes ? new SQL.Database(bytes) : new SQL.Database();
    this.db.run('PRAGMA foreign_keys = ON');
    if (!bytes) this.db.run(sql.schema);
  }

  // ── низкоуровневые помощники ──
  all(query, params = {}) {
    const st = this.db.prepare(query);
    st.bind(prefix(params));
    const rows = [];
    while (st.step()) rows.push(st.getAsObject());
    st.free();
    return rows;
  }
  one(query, params = {}) { return this.all(query, params)[0] ?? null; }
  run(query, params = {}) { this.db.run(query, prefix(params)); }
  export() { return this.db.export(); }

  tx(fn) {
    this.db.run('BEGIN');
    try { const r = fn(); this.db.run('COMMIT'); return r; }
    catch (e) { this.db.run('ROLLBACK'); throw e; }
  }

  // ── справочники ──
  ensureMarketplace(code, name) {
    this.run('INSERT OR IGNORE INTO marketplaces(code, name) VALUES (:code, :name)', { code, name });
    return this.one('SELECT id FROM marketplaces WHERE code = :code', { code }).id;
  }
  ensureProduct(sku, name) {
    this.run('INSERT OR IGNORE INTO products(sku, name) VALUES (:sku, :name)', { sku, name });
    return this.one('SELECT id FROM products WHERE sku = :sku', { sku }).id;
  }
  linkListing(productId, marketplaceId, externalId) {
    this.run('INSERT OR IGNORE INTO listings(product_id, marketplace_id, external_id) VALUES (:p, :m, :e)',
      { p: productId, m: marketplaceId, e: externalId });
  }
  resolveListing(marketplaceCode, externalId) {
    return this.one(
      `SELECT l.product_id, l.marketplace_id FROM listings l JOIN marketplaces m ON m.id = l.marketplace_id
        WHERE m.code = :c AND l.external_id = :e`, { c: marketplaceCode, e: externalId });
  }
  products() { return this.all('SELECT id, sku, name FROM products ORDER BY name'); }
  marketplaces() { return this.all('SELECT id, code, name FROM marketplaces ORDER BY name'); }

  // ── приём операций (идемпотентный upsert по source + external_id) ──
  // Возвращает 'inserted' | 'updated' | 'unchanged'. После изменения пересчитывает FIFO товара.
  upsertPurchase({ source, externalId, productId, date, qty, unitCost }) {
    check(date, qty, unitCost);
    const cur = this.one('SELECT * FROM purchase_lots WHERE source = :s AND external_id = :e', { s: source, e: externalId });
    if (cur && cur.product_id === productId && cur.date === date && cur.qty === qty && cur.unit_cost === unitCost) return 'unchanged';
    return this.tx(() => {
      if (cur) {
        this.run('UPDATE purchase_lots SET product_id=:p, date=:d, qty=:q, unit_cost=:c WHERE id=:id',
          { p: productId, d: date, q: qty, c: unitCost, id: cur.id });
        if (cur.product_id !== productId) this.recompute(cur.product_id);
      } else {
        this.run('INSERT INTO purchase_lots(product_id,date,qty,unit_cost,source,external_id) VALUES (:p,:d,:q,:c,:s,:e)',
          { p: productId, d: date, q: qty, c: unitCost, s: source, e: externalId });
      }
      this.recompute(productId);
      return cur ? 'updated' : 'inserted';
    });
  }

  upsertSale({ source, externalId, productId, marketplaceId, date, qty, unitPrice, fees = null }) {
    check(date, qty, unitPrice);
    const cur = this.one('SELECT * FROM sales WHERE source = :s AND external_id = :e', { s: source, e: externalId });
    const feesSame = !fees || !cur || sameFees(this.feesOf(cur.id), fees);
    if (cur && feesSame && cur.product_id === productId && cur.marketplace_id === marketplaceId &&
        cur.date === date && cur.qty === qty && cur.unit_price === unitPrice) return 'unchanged';
    return this.tx(() => {
      let id;
      if (cur) {
        id = cur.id;
        this.run('UPDATE sales SET product_id=:p, marketplace_id=:m, date=:d, qty=:q, unit_price=:u WHERE id=:id',
          { p: productId, m: marketplaceId, d: date, q: qty, u: unitPrice, id });
        if (cur.product_id !== productId) this.recompute(cur.product_id);
      } else {
        this.run('INSERT INTO sales(product_id,marketplace_id,date,qty,unit_price,source,external_id) VALUES (:p,:m,:d,:q,:u,:s,:e)',
          { p: productId, m: marketplaceId, d: date, q: qty, u: unitPrice, s: source, e: externalId });
        id = this.one('SELECT id FROM sales WHERE source=:s AND external_id=:e', { s: source, e: externalId }).id;
      }
      if (fees) this.setFees(id, fees);
      this.recompute(productId);
      return cur ? 'updated' : 'inserted';
    });
  }

  upsertReturn({ source, externalId, saleId, date, qty }) {
    check(date, qty, 0);
    const sale = this.one('SELECT id, product_id, qty FROM sales WHERE id = :id', { id: saleId });
    if (!sale) throw new Error('Продажа не найдена');
    const cur = this.one('SELECT * FROM returns WHERE source=:s AND external_id=:e', { s: source, e: externalId });
    const already = this.one('SELECT COALESCE(SUM(qty),0) AS q FROM returns WHERE sale_id=:id AND id != :self',
      { id: saleId, self: cur ? cur.id : -1 }).q;
    if (already + qty > sale.qty) throw new Error(`Нельзя вернуть больше, чем продано (продано ${sale.qty}, уже возвращено ${already})`);
    if (cur && cur.sale_id === saleId && cur.date === date && cur.qty === qty) return 'unchanged';
    return this.tx(() => {
      if (cur) this.run('UPDATE returns SET sale_id=:sid, date=:d, qty=:q WHERE id=:id', { sid: saleId, d: date, q: qty, id: cur.id });
      else this.run('INSERT INTO returns(sale_id,date,qty,source,external_id) VALUES (:sid,:d,:q,:s,:e)',
        { sid: saleId, d: date, q: qty, s: source, e: externalId });
      this.recompute(sale.product_id);
      return cur ? 'updated' : 'inserted';
    });
  }

  feesOf(saleId) {
    const out = { commission: 0, logistics: 0, ads: 0 };
    for (const r of this.all('SELECT type, amount FROM expenses WHERE sale_id = :id', { id: saleId })) out[r.type] = r.amount;
    return out;
  }
  setFees(saleId, fees) {
    for (const type of ['commission', 'logistics', 'ads']) {
      const amount = Number(fees[type] ?? 0);
      if (!(amount >= 0)) throw new Error(`Некорректная сумма расходов: ${type}`);
      this.run(`INSERT INTO expenses(sale_id, type, amount) VALUES (:s, :t, :a)
                ON CONFLICT(sale_id, type) DO UPDATE SET amount = excluded.amount`, { s: saleId, t: type, a: amount });
    }
  }

  // ── пересчёт FIFO по одному товару (остальные товары не затрагиваются) ──
  recompute(productId) {
    const lots = this.all('SELECT id, date, qty, unit_cost AS unitCost FROM purchase_lots WHERE product_id = :p', { p: productId });
    const sales = this.all('SELECT id, date, qty FROM sales WHERE product_id = :p', { p: productId });
    const returns = this.all(
      `SELECT r.id, r.sale_id AS saleId, r.date, r.qty FROM returns r JOIN sales s ON s.id = r.sale_id WHERE s.product_id = :p`,
      { p: productId });
    const { allocations } = allocateFifo({ lots, sales, returns });
    this.run('DELETE FROM fifo_allocations WHERE sale_id IN (SELECT id FROM sales WHERE product_id = :p)', { p: productId });
    for (const a of allocations) {
      this.run(`INSERT INTO fifo_allocations(sale_id, return_id, lot_id, date, qty, unit_cost)
                VALUES (:s, :r, :l, :d, :q, :c)`, { s: a.saleId, r: a.returnId, l: a.lotId, d: a.date, q: a.qty, c: a.unitCost });
    }
  }

  // ── отчёты ──
  report(from, to) {
    return this.all(this.sql.report, { from, to }).map(withProfit);
  }
  stock(to) {
    return this.all(this.sql.stock, { to }).map((r) => ({ ...r, value: r.remaining * r.unit_cost }));
  }
  dateBounds() {
    return this.one(`SELECT MIN(d) AS min, MAX(d) AS max FROM (
        SELECT date AS d FROM purchase_lots UNION ALL SELECT date FROM sales UNION ALL SELECT date FROM returns)`);
  }
  // Продажи, на которые не хватило товара: себестоимость по ним занижена.
  shortages() {
    return this.all(
      `SELECT s.id AS sale_id, s.date, p.name AS product, m.name AS marketplace, s.qty,
              s.qty - COALESCE((SELECT SUM(a.qty) FROM fifo_allocations a WHERE a.sale_id = s.id AND a.return_id IS NULL), 0) AS missing
         FROM sales s JOIN products p ON p.id = s.product_id JOIN marketplaces m ON m.id = s.marketplace_id
        WHERE missing > 0 ORDER BY s.date`);
  }

  // Детализация показателя: строки леджера, из которых сложилась цифра.
  drill({ metric, from, to, productId = null, marketplaceId = null }) {
    const types = metric === 'expenses' ? ['commission', 'logistics', 'ads']
      : metric === 'profit' ? METRICS : [metric];
    const marks = types.map((_, i) => `:t${i}`).join(',');
    const params = { from, to, p: productId, m: marketplaceId };
    types.forEach((t, i) => (params[`t${i}`] = t));
    return this.all(
      `SELECT l.date, l.metric, l.qty, l.amount, l.sale_id, l.lot_id,
              p.name AS product, m.name AS marketplace,
              s.qty AS sale_qty, s.unit_price, s.external_id AS sale_ref,
              pl.date AS lot_date, pl.unit_cost AS lot_cost
         FROM v_ledger l
         JOIN products p ON p.id = l.product_id
         JOIN marketplaces m ON m.id = l.marketplace_id
         JOIN sales s ON s.id = l.sale_id
         LEFT JOIN purchase_lots pl ON pl.id = l.lot_id
        WHERE l.metric IN (${marks}) AND l.date BETWEEN :from AND :to
          AND (:p IS NULL OR l.product_id = :p) AND (:m IS NULL OR l.marketplace_id = :m)
        ORDER BY l.date, l.sale_id, CASE l.metric WHEN 'revenue' THEN 0 WHEN 'cogs' THEN 1 ELSE 2 END, l.lot_id, l.metric`, params);
  }

  listPurchases() {
    return this.all(`SELECT l.id, l.date, p.name AS product, l.qty, l.unit_cost, l.source, l.external_id
                       FROM purchase_lots l JOIN products p ON p.id = l.product_id ORDER BY l.date, l.id`);
  }
  listSales() {
    return this.all(
      `SELECT s.id, s.date, m.name AS marketplace, p.name AS product, s.qty, s.unit_price, s.source, s.external_id,
              COALESCE((SELECT SUM(r.qty) FROM returns r WHERE r.sale_id = s.id), 0) AS returned,
              COALESCE((SELECT SUM(amount) FROM expenses e WHERE e.sale_id = s.id), 0) AS expenses
         FROM sales s JOIN products p ON p.id = s.product_id JOIN marketplaces m ON m.id = s.marketplace_id
        ORDER BY s.date, s.id`);
  }
  listReturns() {
    return this.all(`SELECT r.id, r.date, r.qty, s.id AS sale_id, p.name AS product, m.name AS marketplace
                       FROM returns r JOIN sales s ON s.id = r.sale_id
                       JOIN products p ON p.id = s.product_id JOIN marketplaces m ON m.id = s.marketplace_id
                      ORDER BY r.date, r.id`);
  }
  syncLog() { return this.all('SELECT * FROM sync_log ORDER BY id DESC LIMIT 20'); }
  logSync(row) {
    this.run(`INSERT INTO sync_log(at, source, scenario, received, inserted, updated, unchanged, unmapped)
              VALUES (:at, :source, :scenario, :received, :inserted, :updated, :unchanged, :unmapped)`, row);
  }
}

// ── утилиты ──
function prefix(params) {
  const out = {};
  for (const [k, v] of Object.entries(params)) out[k.startsWith(':') ? k : `:${k}`] = v === undefined ? null : v;
  return out;
}
function check(date, qty, money) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new Error('Дата должна быть в формате ГГГГ-ММ-ДД');
  if (!Number.isInteger(qty) || qty <= 0) throw new Error('Количество должно быть целым числом больше нуля');
  if (!(money >= 0) || !Number.isFinite(money)) throw new Error('Цена должна быть числом не меньше нуля');
}
function sameFees(a, b) {
  return ['commission', 'logistics', 'ads'].every((k) => Number(a[k] ?? 0) === Number(b[k] ?? 0));
}
export function withProfit(r) {
  const expenses = r.commission + r.logistics + r.ads;
  const profit = r.revenue - r.cogs - expenses;
  return { ...r, expenses, profit, margin: r.revenue ? profit / r.revenue : null };
}
export function totals(rows) {
  const t = { revenue: 0, cogs: 0, commission: 0, logistics: 0, ads: 0, units: 0 };
  for (const r of rows) for (const k of Object.keys(t)) t[k] += r[k];
  return withProfit(t);
}
