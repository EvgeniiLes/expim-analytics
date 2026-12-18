// Слой данных: SQLite (sql.js) + идемпотентный приём операций + пересчёт FIFO.
// Работает одинаково в браузере и в Node: sql.js и тексты SQL передаются снаружи.
import { allocateFifo } from './fifo.js';

export const METRICS = ['revenue', 'cogs', 'commission', 'logistics', 'ads'];

export class Store {
  constructor(SQL, sql, bytes) {
    this.SQL = SQL;
    this.sql = sql; // {schema, report, stock}
    this.mpScope = null; // активный кабинет магазина: id или null (все)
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

  // Транзакция с вложенностью: вложенный вызов просто выполняется внутри внешней.
  tx(fn) {
    if (this._depth) return fn();
    this._depth = 1;
    this.db.run('BEGIN');
    try { const r = fn(); this.db.run('COMMIT'); return r; }
    catch (e) { this.db.run('ROLLBACK'); throw e; }
    finally { this._depth = 0; }
  }

  // Пакетная загрузка: пересчёт FIFO откладывается и выполняется один раз на каждый затронутый товар.
  batch(fn) {
    return this.tx(() => {
      this._pending = new Set();
      try { return fn(); }
      finally {
        const pending = this._pending;
        this._pending = null;
        for (const id of pending) this.recompute(id);
      }
    });
  }
  touch(productId) {
    if (this._pending) this._pending.add(productId);
    else this.recompute(productId);
  }

  // ── справочники ──
  ensureMarketplace(code, name, cabinetId = 1) {
    this.run('INSERT OR IGNORE INTO marketplaces(cabinet_id, code, name) VALUES (:cab, :code, :name)', { cab: cabinetId, code, name });
    return this.one('SELECT id FROM marketplaces WHERE cabinet_id = :cab AND code = :code', { cab: cabinetId, code }).id;
  }
  // ── кабинеты магазинов ──
  // В наборе «Мои данные» демо-кабинет (id 1) скрыт: там только то, что пришло из ваших API.
  cabinets() { return this.all('SELECT id, name FROM cabinets WHERE (:live = 0 OR id != 1) ORDER BY id', { live: this.live ? 1 : 0 }); }
  addCabinet(name) {
    const n = String(name ?? '').trim();
    if (!n) throw new Error('Укажите название кабинета');
    if (this.one('SELECT id FROM cabinets WHERE name = :n', { n })) throw new Error('Кабинет с таким названием уже есть');
    this.run('INSERT INTO cabinets(name) VALUES (:n)', { n });
    return this.one('SELECT id FROM cabinets WHERE name = :n', { n }).id;
  }
  // Удалить можно только кабинет без операций: данные учёта не теряем.
  deleteCabinet(id) {
    if (id === 1) throw new Error('Демо-кабинет удалить нельзя');
    const used = this.one(`SELECT (SELECT COUNT(*) FROM sales WHERE marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c))
                              + (SELECT COUNT(*) FROM reviews WHERE marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c)) AS n`, { c: id }).n;
    if (used > 0) throw new Error('В кабинете уже есть продажи или отзывы, удалять нельзя');
    this.tx(() => {
      this.run('DELETE FROM listings WHERE marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c)', { c: id });
      this.run('DELETE FROM marketplaces WHERE cabinet_id = :c', { c: id });
      this.run('DELETE FROM cabinets WHERE id = :c', { c: id });
    });
  }
  ensureProduct(sku, name) {
    this.run('INSERT OR IGNORE INTO products(sku, name) VALUES (:sku, :name)', { sku, name });
    const id = this.one('SELECT id FROM products WHERE sku = :sku', { sku }).id;
    this.run('INSERT OR IGNORE INTO product_params(product_id) VALUES (:id)', { id });
    return id;
  }
  linkListing(productId, marketplaceId, externalId) {
    this.run('INSERT OR IGNORE INTO listings(product_id, marketplace_id, external_id) VALUES (:p, :m, :e)',
      { p: productId, m: marketplaceId, e: externalId });
  }
  resolveListing(marketplaceCode, externalId) {
    return this.one(
      `SELECT l.product_id, l.marketplace_id FROM listings l JOIN marketplaces m ON m.id = l.marketplace_id
        WHERE m.code = :c AND l.external_id = :e ORDER BY m.cabinet_id LIMIT 1`, { c: marketplaceCode, e: externalId });
  }
  products() { return this.all('SELECT id, sku, name FROM products ORDER BY name'); }
  marketplaces() { return this.all('SELECT id, cabinet_id, code, name FROM marketplaces ORDER BY name'); }

  // ── приём операций (идемпотентный upsert по source + external_id) ──
  // Возвращает 'inserted' | 'updated' | 'unchanged'. После изменения пересчитывает FIFO товара.
  upsertPurchase({ source, externalId, productId, date, qty, unitCost, cabinetId = 1 }) {
    check(date, qty, unitCost);
    const cur = this.one('SELECT * FROM purchase_lots WHERE source = :s AND external_id = :e', { s: source, e: externalId });
    if (cur && cur.product_id === productId && cur.date === date && cur.qty === qty && cur.unit_cost === unitCost) return 'unchanged';
    return this.tx(() => {
      if (cur) {
        this.run('UPDATE purchase_lots SET product_id=:p, date=:d, qty=:q, unit_cost=:c WHERE id=:id',
          { p: productId, d: date, q: qty, c: unitCost, id: cur.id });
        if (cur.product_id !== productId) this.touch(cur.product_id);
      } else {
        this.run('INSERT INTO purchase_lots(product_id,cabinet_id,date,qty,unit_cost,source,external_id) VALUES (:p,:cab,:d,:q,:c,:s,:e)',
          { p: productId, cab: cabinetId, d: date, q: qty, c: unitCost, s: source, e: externalId });
      }
      this.touch(productId);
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
        if (cur.product_id !== productId) this.touch(cur.product_id);
      } else {
        this.run('INSERT INTO sales(product_id,marketplace_id,date,qty,unit_price,source,external_id) VALUES (:p,:m,:d,:q,:u,:s,:e)',
          { p: productId, m: marketplaceId, d: date, q: qty, u: unitPrice, s: source, e: externalId });
        id = this.one('SELECT id FROM sales WHERE source=:s AND external_id=:e', { s: source, e: externalId }).id;
      }
      if (fees) this.setFees(id, fees);
      this.touch(productId);
      return cur ? 'updated' : 'inserted';
    });
  }

  upsertReturn({ source, externalId, saleId, date, qty, reason = null }) {
    check(date, qty, 0);
    const sale = this.one('SELECT id, product_id, qty FROM sales WHERE id = :id', { id: saleId });
    if (!sale) throw new Error('Продажа не найдена');
    const cur = this.one('SELECT * FROM returns WHERE source=:s AND external_id=:e', { s: source, e: externalId });
    const already = this.one('SELECT COALESCE(SUM(qty),0) AS q FROM returns WHERE sale_id=:id AND id != :self',
      { id: saleId, self: cur ? cur.id : -1 }).q;
    if (already + qty > sale.qty) throw new Error(`Нельзя вернуть больше, чем продано (продано ${sale.qty}, уже возвращено ${already})`);
    if (cur && cur.sale_id === saleId && cur.date === date && cur.qty === qty && (cur.reason ?? null) === reason) return 'unchanged';
    return this.tx(() => {
      if (cur) this.run('UPDATE returns SET sale_id=:sid, date=:d, qty=:q, reason=:r WHERE id=:id', { sid: saleId, d: date, q: qty, r: reason, id: cur.id });
      else this.run('INSERT INTO returns(sale_id,date,qty,reason,source,external_id) VALUES (:sid,:d,:q,:r,:s,:e)',
        { sid: saleId, d: date, q: qty, r: reason, s: source, e: externalId });
      this.touch(sale.product_id);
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
    // FIFO считается отдельно по складу каждого кабинета: продажа кабинета списывает только его партии.
    const lots = this.all('SELECT id, cabinet_id AS cab, date, qty, unit_cost AS unitCost FROM purchase_lots WHERE product_id = :p', { p: productId });
    const sales = this.all(`SELECT s.id, s.date, s.qty, m.cabinet_id AS cab FROM sales s JOIN marketplaces m ON m.id = s.marketplace_id WHERE s.product_id = :p`, { p: productId });
    const returns = this.all(
      `SELECT r.id, r.sale_id AS saleId, r.date, r.qty, m.cabinet_id AS cab FROM returns r JOIN sales s ON s.id = r.sale_id
         JOIN marketplaces m ON m.id = s.marketplace_id WHERE s.product_id = :p`,
      { p: productId });
    const allocations = [];
    for (const cab of new Set([...lots, ...sales].map((x) => x.cab))) {
      const mine = (x) => x.cab === cab;
      allocations.push(...allocateFifo({ lots: lots.filter(mine), sales: sales.filter(mine), returns: returns.filter(mine) }).allocations);
    }
    this.run('DELETE FROM fifo_allocations WHERE sale_id IN (SELECT id FROM sales WHERE product_id = :p)', { p: productId });
    for (const a of allocations) {
      this.run(`INSERT INTO fifo_allocations(sale_id, return_id, lot_id, date, qty, unit_cost)
                VALUES (:s, :r, :l, :d, :q, :c)`, { s: a.saleId, r: a.returnId, l: a.lotId, d: a.date, q: a.qty, c: a.unitCost });
    }
  }

  // ── отчёты ──
  report(from, to, m = this.mpScope) {
    return this.all(this.sql.report, { from, to, c: m }).map(withProfit);
  }
  stock(to, c = this.mpScope) {
    return this.all(this.sql.stock, { to, c }).map((r) => ({ ...r, value: r.remaining * r.unit_cost }));
  }
  dateBounds() {
    return this.one(`SELECT MIN(d) AS min, MAX(d) AS max FROM (
        SELECT date AS d FROM purchase_lots UNION ALL SELECT date FROM sales UNION ALL SELECT date FROM returns)`);
  }
  // ── Реклама и логистика, распределённые на продажи ──
  // Правило: сумма за период по выбранным товарам делится между их продажами пропорционально выручке или штукам.
  allocations() { return this.getSetting('allocations', []); }
  saveAllocations(list) { this.setSetting('allocations', list); return this.applyAllocations(); }
  allocShares(a) {
    const ids = a.productIds ?? [];
    if (!ids.length) return [];
    const marks = ids.map((_, i) => `:p${i}`).join(',');
    const params = { from: a.from, to: a.to, c: a.cabinetId ?? null };
    ids.forEach((x, i) => (params[`p${i}`] = x));
    const sales = this.all(`SELECT s.id, s.qty, s.unit_price * s.qty AS rev FROM sales s JOIN marketplaces m ON m.id = s.marketplace_id
        WHERE s.date BETWEEN :from AND :to AND s.product_id IN (${marks}) AND (:c IS NULL OR m.cabinet_id = :c) ORDER BY s.id`, params);
    const w = (s) => (a.basis === 'units' ? s.qty : s.rev);
    const sum = sales.reduce((t, s) => t + w(s), 0);
    if (!sales.length || !sum) return [];
    let left = Math.round(a.amount * 100);
    return sales.map((s, i) => {
      const cents = i === sales.length - 1 ? left : Math.round((a.amount * w(s) / sum) * 100);
      left -= cents;
      return { id: s.id, amount: cents / 100 };
    });
  }
  applyAllocations() {
    const list = this.allocations();
    const target = { ads: new Map(), logistics: new Map() };
    for (const a of list) for (const s of this.allocShares(a)) target[a.type].set(s.id, (target[a.type].get(s.id) ?? 0) + s.amount);
    // Итог по продаже = то, что было до распределения («база», например данные площадки) + распределённая сумма.
    // База запоминается, поэтому удаление распределения возвращает прежнее значение, а повторный запуск не копит суммы.
    const applied = this.getSetting('alloc_applied', {});
    const next = {};
    const set = (id, type, amount) => this.run(`INSERT INTO expenses(sale_id, type, amount) VALUES (:s, :t, :a)
        ON CONFLICT(sale_id, type) DO UPDATE SET amount = excluded.amount`, { s: id, t: type, a: Math.max(0, Math.round(amount * 100) / 100) });
    for (const type of ['ads', 'logistics']) {
      for (const [id, amount] of target[type]) {
        const key = `${type}:${id}`;
        const base = applied[key] ?? this.feesOf(id)[type];
        next[key] = base;
        set(id, type, base + amount);
      }
    }
    for (const [key, base] of Object.entries(applied)) {
      if (key in next) continue;
      const [type, id] = key.split(':');
      if (this.one('SELECT 1 AS x FROM sales WHERE id = :i', { i: +id })) set(+id, type, base);
    }
    this.setSetting('alloc_applied', next);
    return { ads: target.ads.size, logistics: target.logistics.size };
  }
  // Товары выбранного кабинета для таблицы себестоимости: сколько продано, есть ли настоящие закупки, какая стартовая цена.
  costRows() {
    return this.all(`SELECT p.id AS product_id, p.name, p.sku,
        COALESCE((SELECT SUM(s.qty) FROM sales s JOIN marketplaces m ON m.id = s.marketplace_id WHERE s.product_id = p.id AND (:c IS NULL OR m.cabinet_id = :c)), 0) AS sold,
        (SELECT COUNT(*) FROM purchase_lots l WHERE l.product_id = p.id AND l.source <> 'start-cost' AND (:c IS NULL OR l.cabinet_id = :c)) AS real_lots,
        (SELECT unit_cost FROM purchase_lots l WHERE l.product_id = p.id AND l.source = 'start-cost' AND (:c IS NULL OR l.cabinet_id = :c) ORDER BY l.id LIMIT 1) AS start_cost
      FROM products p
      WHERE p.id IN (SELECT li.product_id FROM listings li JOIN marketplaces m ON m.id = li.marketplace_id WHERE (:c IS NULL OR m.cabinet_id = :c)) OR sold > 0
      ORDER BY (real_lots = 0 AND start_cost IS NULL AND sold > 0) DESC, p.name`, { c: this.mpScope });
  }
  // Стартовая партия по цене себестоимости: на проданное количество; пересчитывается, когда приходят новые продажи.
  setStartCost(productId, unitCost) {
    const per = this.all('SELECT m.cabinet_id AS cab, SUM(s.qty) AS q, MIN(s.date) AS d FROM sales s JOIN marketplaces m ON m.id = s.marketplace_id WHERE s.product_id = :p GROUP BY m.cabinet_id', { p: productId });
    for (const s of per) this.upsertPurchase({ source: 'start-cost', externalId: `start-${productId}-${s.cab}`, productId, date: s.d, qty: s.q, unitCost, cabinetId: s.cab });
    return per.length;
  }
  refreshStartLots() {
    for (const l of this.all("SELECT product_id, unit_cost FROM purchase_lots WHERE source = 'start-cost' GROUP BY product_id")) this.setStartCost(l.product_id, l.unit_cost);
  }
  // Продажи, на которые не хватило товара: себестоимость по ним занижена.
  shortages() {
    return this.all(
      `SELECT s.id AS sale_id, s.product_id, s.date, p.name AS product, m.name AS marketplace, s.qty,
              s.qty - COALESCE((SELECT SUM(a.qty) FROM fifo_allocations a WHERE a.sale_id = s.id AND a.return_id IS NULL), 0) AS missing
         FROM sales s JOIN products p ON p.id = s.product_id JOIN marketplaces m ON m.id = s.marketplace_id
        WHERE missing > 0 AND (:c IS NULL OR s.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c)) ORDER BY s.date`, { c: this.mpScope });
  }

  // Детализация показателя: строки леджера, из которых сложилась цифра.
  drill({ metric, from, to, productId = null, marketplaceId = null }) {
    const types = metric === 'expenses' ? ['commission', 'logistics', 'ads']
      : metric === 'profit' ? METRICS : [metric];
    const marks = types.map((_, i) => `:t${i}`).join(',');
    const params = { from, to, p: productId, m: marketplaceId, c: this.mpScope };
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
          AND (:p IS NULL OR l.product_id = :p) AND (:m IS NULL OR l.marketplace_id = :m) AND (:c IS NULL OR l.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c))
        ORDER BY l.date, l.sale_id, CASE l.metric WHEN 'revenue' THEN 0 WHEN 'cogs' THEN 1 ELSE 2 END, l.lot_id, l.metric`, params);
  }

  listPurchases() {
    return this.all(`SELECT l.id, l.date, p.name AS product, l.qty, l.unit_cost, l.source, l.external_id
                       FROM purchase_lots l JOIN products p ON p.id = l.product_id WHERE (:c IS NULL OR l.cabinet_id = :c) ORDER BY l.date, l.id`, { c: this.mpScope });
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

  // ── отзывы и настройки ──
  upsertReview({ source, externalId, productId, marketplaceId, date, rating, text }) {
    if (!(rating >= 1 && rating <= 5)) throw new Error('Оценка должна быть от 1 до 5');
    const cur = this.one('SELECT * FROM reviews WHERE source=:s AND external_id=:e', { s: source, e: externalId });
    if (cur && cur.rating === rating && cur.text === text && cur.date === date) return 'unchanged';
    // Наш ответ не перезаписывается повторной загрузкой.
    if (cur) {
      this.run('UPDATE reviews SET rating=:r, text=:t, date=:d WHERE id=:id', { r: rating, t: text, d: date, id: cur.id });
      return 'updated';
    }
    this.run(`INSERT INTO reviews(marketplace_id, product_id, date, rating, text, source, external_id)
              VALUES (:m, :p, :d, :r, :t, :s, :e)`, { m: marketplaceId, p: productId, d: date, r: rating, t: text, s: source, e: externalId });
    return 'inserted';
  }
  setReviewAnswer(id, answer, by) {
    this.run('UPDATE reviews SET answer=:a, answered_at=:t, answered_by=:b WHERE id=:id',
      { a: answer, t: new Date().toISOString().slice(0, 10), b: by, id });
  }
  listReviews({ from, to, onlyUnanswered = false, maxRating = 5, productId = null, marketplaceId = null, limit = 200 }) {
    return this.all(
      `SELECT r.id, r.date, r.rating, r.text, r.answer, r.answered_by, r.product_id, r.marketplace_id,
              p.name AS product, m.name AS marketplace
         FROM reviews r JOIN products p ON p.id = r.product_id JOIN marketplaces m ON m.id = r.marketplace_id
        WHERE r.date BETWEEN :from AND :to AND r.rating <= :max
          AND (:un = 0 OR r.answer IS NULL) AND (:p IS NULL OR r.product_id = :p) AND (:m IS NULL OR r.marketplace_id = :m) AND (:c IS NULL OR r.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c))
        ORDER BY r.date DESC, r.id DESC LIMIT :limit`,
      { from, to, max: maxRating, un: onlyUnanswered ? 1 : 0, p: productId, m: marketplaceId, c: this.mpScope, limit });
  }
  reviewStats(from, to) {
    return this.all(
      `SELECT p.id AS product_id, p.name AS product, m.name AS marketplace, COUNT(*) AS n, AVG(r.rating) AS avg,
              SUM(r.rating <= 2) AS negative, SUM(r.answer IS NULL) AS unanswered
         FROM reviews r JOIN products p ON p.id = r.product_id JOIN marketplaces m ON m.id = r.marketplace_id
        WHERE r.date BETWEEN :from AND :to AND (:c IS NULL OR r.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c)) GROUP BY p.id, m.id ORDER BY p.name, m.name`, { from, to, c: this.mpScope });
  }
  getSetting(key, fallback) {
    const r = this.one('SELECT value FROM settings WHERE key = :k', { k: key });
    return r ? JSON.parse(r.value) : fallback;
  }
  setSetting(key, value) {
    this.run('INSERT INTO settings(key, value) VALUES (:k, :v) ON CONFLICT(key) DO UPDATE SET value = excluded.value', { k: key, v: JSON.stringify(value) });
  }
  productParams() {
    return this.all(`SELECT p.id AS product_id, p.name AS product, q.lead_days, q.safety_days, q.cover_days, q.incoming_qty, q.incoming_date
                       FROM products p JOIN product_params q ON q.product_id = p.id ORDER BY p.name`);
  }
  setIncoming(productId, qty, date) {
    this.run('UPDATE product_params SET incoming_qty=:q, incoming_date=:d WHERE product_id=:p', { q: qty, d: qty > 0 ? date : null, p: productId });
  }
  setProductParams(productId, { lead_days, safety_days, cover_days }) {
    for (const v of [lead_days, safety_days, cover_days]) if (!Number.isInteger(v) || v < 0) throw new Error('Сроки задаются целым числом дней');
    if (cover_days < 1) throw new Error('Горизонт заказа должен быть не меньше 1 дня');
    this.run('UPDATE product_params SET lead_days=:l, safety_days=:s, cover_days=:c WHERE product_id=:p',
      { l: lead_days, s: safety_days, c: cover_days, p: productId });
  }

  // ── динамика, возвраты, деньги ──
  // Показатели по корзинам времени; bucket: 'day' | 'week' (понедельник) | 'month'.
  series({ from, to, bucket = 'month', productId = null, marketplaceId = null }) {
    const expr = { day: 'l.date', week: "date(l.date, 'weekday 0', '-6 days')", month: "strftime('%Y-%m', l.date)" }[bucket];
    if (!expr) throw new Error('bucket');
    return this.all(
      `SELECT ${expr} AS key,
              SUM(CASE WHEN l.metric='revenue' THEN l.amount ELSE 0 END) AS revenue,
              SUM(CASE WHEN l.metric='cogs' THEN l.amount ELSE 0 END) AS cogs,
              SUM(CASE WHEN l.metric IN ('commission','logistics','ads') THEN l.amount ELSE 0 END) AS expenses,
              SUM(CASE WHEN l.metric='revenue' THEN l.qty ELSE 0 END) AS units
         FROM v_ledger l
        WHERE l.date BETWEEN :from AND :to AND (:p IS NULL OR l.product_id = :p) AND (:m IS NULL OR l.marketplace_id = :m) AND (:c IS NULL OR l.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c))
        GROUP BY key ORDER BY key`, { from, to, p: productId, m: marketplaceId, c: this.mpScope })
      .map((r) => ({ ...r, profit: r.revenue - r.cogs - r.expenses }));
  }
  // Возвраты по когорте продаж: сколько из проданного в периоде вернули (в любую дату).
  returnsBySale(from, to) {
    return this.all(
      `SELECT p.id AS product_id, p.name AS product, m.id AS marketplace_id, m.name AS marketplace,
              SUM(s.qty) AS sold,
              SUM(COALESCE(rt.q, 0)) AS returned,
              SUM(s.qty * s.unit_price) AS revenue,
              SUM(COALESCE(rt.q, 0) * s.unit_price) AS refunded,
              SUM(COALESCE(rt.q, 0) * 1.0 / s.qty * COALESCE(fe.f, 0)) AS sunk_expenses
         FROM sales s
         JOIN products p ON p.id = s.product_id JOIN marketplaces m ON m.id = s.marketplace_id
         LEFT JOIN (SELECT sale_id, SUM(qty) AS q FROM returns GROUP BY sale_id) rt ON rt.sale_id = s.id
         LEFT JOIN (SELECT sale_id, SUM(amount) AS f FROM expenses GROUP BY sale_id) fe ON fe.sale_id = s.id
        WHERE s.date BETWEEN :from AND :to AND (:c IS NULL OR s.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c)) GROUP BY p.id, m.id ORDER BY p.name, m.name`, { from, to, c: this.mpScope });
  }
  returnReasons(from, to) {
    return this.all(
      `SELECT COALESCE(r.reason, 'не указана') AS reason, SUM(r.qty) AS qty, SUM(r.qty * s.unit_price) AS amount
         FROM returns r JOIN sales s ON s.id = r.sale_id WHERE s.date BETWEEN :from AND :to AND (:c IS NULL OR s.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c))
        GROUP BY reason ORDER BY qty DESC`, { from, to, c: this.mpScope });
  }
  returnsMonthly(from, to) {
    return this.all(
      `SELECT strftime('%Y-%m', s.date) AS key, SUM(s.qty) AS sold, SUM(COALESCE(rt.q, 0)) AS returned
         FROM sales s LEFT JOIN (SELECT sale_id, SUM(qty) AS q FROM returns GROUP BY sale_id) rt ON rt.sale_id = s.id
        WHERE s.date BETWEEN :from AND :to AND (:c IS NULL OR s.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c)) GROUP BY key ORDER BY key`, { from, to, c: this.mpScope });
  }
  // Денежные потоки: закупки (−) и чистые поступления от продаж без себестоимости (+): выручка − расходы площадок.
  cashFlows(from, to, productId = null) {
    return this.all(
      `SELECT date, SUM(flow) AS flow FROM (
         SELECT date, -qty * unit_cost AS flow FROM purchase_lots WHERE (:p IS NULL OR product_id = :p) AND (:c IS NULL OR cabinet_id = :c)
         UNION ALL
         SELECT date, CASE WHEN metric = 'revenue' THEN amount ELSE -amount END
           FROM v_ledger WHERE metric IN ('revenue','commission','logistics','ads') AND (:p IS NULL OR product_id = :p) AND (:c IS NULL OR marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c)))
        WHERE date BETWEEN :from AND :to GROUP BY date ORDER BY date`, { from, to, p: productId, c: this.mpScope });
  }
  // Данные для окупаемости партий: что и когда списано из партии и сколько чистых денег это принесло на единицу.
  lotProceeds() {
    return this.all(
      `SELECT a.lot_id, a.date, a.qty,
              s.unit_price - COALESCE((SELECT SUM(e.amount) FROM expenses e WHERE e.sale_id = s.id), 0) * 1.0 / s.qty AS net_unit
         FROM fifo_allocations a JOIN sales s ON s.id = a.sale_id JOIN purchase_lots pl ON pl.id = a.lot_id
        WHERE (:c IS NULL OR pl.cabinet_id = :c) ORDER BY a.lot_id, a.date, a.id`, { c: this.mpScope });
  }
  lots() {
    return this.all(`SELECT l.id, l.product_id, p.name AS product, l.date, l.qty, l.unit_cost
                       FROM purchase_lots l JOIN products p ON p.id = l.product_id ORDER BY l.date, l.id`);
  }
  netUnits(from, to) {
    return this.all(
      `SELECT product_id, SUM(qty) AS units FROM v_ledger WHERE metric = 'revenue' AND date BETWEEN :from AND :to AND (:c IS NULL OR marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c)) GROUP BY product_id`,
      { from, to, c: this.mpScope });
  }

  // ── заявки на возврат: ждут решения продавца, в учёт попадают только после одобрения ──
  upsertReturnRequest({ source, externalId, saleId, date, qty, reason = null }) {
    check(date, qty, 0);
    const sale = this.one('SELECT id, marketplace_id FROM sales WHERE id = :id', { id: saleId });
    if (!sale) throw new Error('Продажа не найдена');
    const cur = this.one('SELECT id FROM return_requests WHERE source=:s AND external_id=:e', { s: source, e: externalId });
    if (cur) return 'unchanged'; // решение по заявке не перезаписывается повторной загрузкой
    this.run(`INSERT INTO return_requests(marketplace_id, sale_id, date, qty, reason, source, external_id)
              VALUES (:m, :s, :d, :q, :r, :src, :e)`, { m: sale.marketplace_id, s: saleId, d: date, q: qty, r: reason, src: source, e: externalId });
    return 'inserted';
  }
  listReturnRequests({ status = null, marketplaceId = null } = {}) {
    return this.all(
      `SELECT q.id, q.date, q.qty, q.reason, q.status, q.decided_at, q.comment, q.sale_id,
              p.name AS product, m.name AS marketplace, s.unit_price, s.external_id AS sale_ref,
              q.qty * s.unit_price AS amount,
              (SELECT COALESCE(SUM(r.qty), 0) FROM returns r WHERE r.sale_id = s.id) AS already_returned, s.qty AS sale_qty
         FROM return_requests q JOIN sales s ON s.id = q.sale_id
         JOIN products p ON p.id = s.product_id JOIN marketplaces m ON m.id = q.marketplace_id
        WHERE (:st IS NULL OR q.status = :st) AND (:m IS NULL OR q.marketplace_id = :m) AND (:c IS NULL OR q.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c))
        ORDER BY q.status = 'pending' DESC, q.date DESC, q.id DESC`, { st: status, m: marketplaceId, c: this.mpScope });
  }
  // Решение по заявке. Одобрение создаёт возврат (товар и деньги), отказ только фиксируется.
  decideReturnRequest(id, decision, comment = '') {
    const q = this.one('SELECT * FROM return_requests WHERE id = :id', { id });
    if (!q) throw new Error('Заявка не найдена');
    if (q.status !== 'pending') throw new Error('Решение по заявке уже принято');
    if (!['approved', 'rejected'].includes(decision)) throw new Error('decision');
    return this.tx(() => {
      if (decision === 'approved') {
        this.upsertReturn({ source: q.source, externalId: q.external_id, saleId: q.sale_id, date: q.date, qty: q.qty, reason: q.reason });
      }
      this.run('UPDATE return_requests SET status=:s, decided_at=:t, comment=:c WHERE id=:id',
        { s: decision, t: new Date().toISOString().slice(0, 10), c: comment, id });
    });
  }

  // ── тарифы и цены из каталога площадки ──
  setListingInfo(marketplaceId, externalId, { commissionPct, price }) {
    this.run(`UPDATE listings SET commission_pct=:c, price=:p, synced_at=:t WHERE marketplace_id=:m AND external_id=:e`,
      { c: commissionPct, p: price, t: new Date().toISOString().slice(0, 10), m: marketplaceId, e: externalId });
  }
  listingsInfo() {
    return this.all(`SELECT l.id, l.product_id, p.sku, p.name AS product, m.id AS marketplace_id, m.cabinet_id, m.code, m.name AS marketplace,
                            l.external_id, l.commission_pct, l.price, l.synced_at,
                            (SELECT s.unit_price FROM sales s WHERE s.product_id = l.product_id AND s.marketplace_id = l.marketplace_id ORDER BY s.date DESC, s.id DESC LIMIT 1) AS sale_price
                       FROM listings l JOIN products p ON p.id = l.product_id JOIN marketplaces m ON m.id = l.marketplace_id
                      ORDER BY p.name, m.name`);
  }
  // Отчёт без учёта выбранного кабинета (для разделов, которые считаются по складу целиком).
  reportAll(from, to) { return this.report(from, to, null); }

  // Безопасное чтение для ИИ: только один SELECT/WITH, режим query_only, лимит строк.
  readonlySql(query, limit = 200) {
    const q = String(query).trim().replace(/;+\s*$/, '');
    if (!/^(select|with)\b/i.test(q)) throw new Error('Разрешены только запросы SELECT/WITH');
    if (q.includes(';')) throw new Error('Разрешён только один запрос');
    if (/\b(insert|update|delete|drop|alter|create|attach|detach|pragma|replace|vacuum)\b/i.test(q)) throw new Error('Запрещённое слово в запросе');
    this.db.run('PRAGMA query_only = ON');
    try {
      const st = this.db.prepare(q);
      const columns = st.getColumnNames();
      const rows = [];
      while (st.step() && rows.length < limit) rows.push(st.get());
      st.free();
      return { columns, rows, truncated: rows.length >= limit };
    } finally { this.db.run('PRAGMA query_only = OFF'); }
  }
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

