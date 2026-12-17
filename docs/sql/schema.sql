-- Схема БД прототипа управленческой аналитики (SQLite).
-- Даты хранятся как ISO-текст YYYY-MM-DD, деньги - целые рубли с копейками в REAL
-- (для прототипа; в боевой системе - INTEGER в копейках или NUMERIC).

PRAGMA foreign_keys = ON;

-- ───────────── Справочники ─────────────

CREATE TABLE products (               -- наш внутренний товар (единый для всех площадок)
  id    INTEGER PRIMARY KEY,
  sku   TEXT NOT NULL UNIQUE,
  name  TEXT NOT NULL
);

CREATE TABLE cabinets (               -- кабинет магазина: объединяет подключения к площадкам (Ozon, WB)
  id    INTEGER PRIMARY KEY,
  name  TEXT NOT NULL UNIQUE
);
INSERT INTO cabinets(id, name) VALUES (1, 'Демо-магазин');

CREATE TABLE marketplaces (           -- аккаунт площадки внутри кабинета: Ozon магазина А, WB магазина А...
  id         INTEGER PRIMARY KEY,
  cabinet_id INTEGER NOT NULL DEFAULT 1 REFERENCES cabinets(id),
  code       TEXT NOT NULL,           -- 'ozon' | 'wb'
  name       TEXT NOT NULL,
  UNIQUE (cabinet_id, code)
);

CREATE TABLE listings (               -- как наш товар называется на конкретной площадке
  id             INTEGER PRIMARY KEY,
  product_id     INTEGER NOT NULL REFERENCES products(id),
  marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
  external_id    TEXT NOT NULL,       -- Ozon offer_id / WB nmId или баркод
  commission_pct REAL,                -- комиссия по тарифу площадки (из API каталога)
  price          REAL,                -- текущая цена на площадке (из API каталога)
  synced_at      TEXT,
  UNIQUE (marketplace_id, external_id)
);

-- ───────────── Операции ─────────────
-- source + external_id = ключ идемпотентности: повторная загрузка той же операции
-- обновляет строку, а не создаёт дубль; изменённая задним числом операция
-- перезаписывается, после чего пересчитывается FIFO по затронутому товару.

CREATE TABLE purchase_lots (          -- поступления = партии FIFO
  id          INTEGER PRIMARY KEY,
  product_id  INTEGER NOT NULL REFERENCES products(id),
  cabinet_id  INTEGER NOT NULL DEFAULT 1 REFERENCES cabinets(id),  -- склад кабинета: FIFO считается внутри кабинета
  date        TEXT    NOT NULL,
  qty         INTEGER NOT NULL CHECK (qty > 0),
  unit_cost   REAL    NOT NULL CHECK (unit_cost >= 0),
  source      TEXT    NOT NULL,
  external_id TEXT    NOT NULL,
  UNIQUE (source, external_id)
);

CREATE TABLE sales (
  id             INTEGER PRIMARY KEY,
  product_id     INTEGER NOT NULL REFERENCES products(id),
  marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
  date           TEXT    NOT NULL,
  qty            INTEGER NOT NULL CHECK (qty > 0),
  unit_price     REAL    NOT NULL CHECK (unit_price >= 0),
  source         TEXT    NOT NULL,
  external_id    TEXT    NOT NULL,
  UNIQUE (source, external_id)
);

CREATE TABLE returns (                -- возврат покупателем (часть или вся продажа)
  id          INTEGER PRIMARY KEY,
  sale_id     INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  date        TEXT    NOT NULL,
  qty         INTEGER NOT NULL CHECK (qty > 0),
  reason      TEXT,                   -- причина возврата из API площадки
  source      TEXT    NOT NULL,
  external_id TEXT    NOT NULL,
  UNIQUE (source, external_id)
);

CREATE TABLE return_requests (       -- заявки покупателей на возврат, ожидающие решения продавца
  id             INTEGER PRIMARY KEY,
  marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
  sale_id        INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  date           TEXT    NOT NULL,
  qty            INTEGER NOT NULL CHECK (qty > 0),
  reason         TEXT,
  status         TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_at     TEXT,
  comment        TEXT,
  source         TEXT    NOT NULL,
  external_id    TEXT    NOT NULL,
  UNIQUE (source, external_id)
);

CREATE TABLE expenses (               -- расходы площадки, привязанные к продаже
  id      INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  type    TEXT    NOT NULL CHECK (type IN ('commission', 'logistics', 'ads')),
  amount  REAL    NOT NULL CHECK (amount >= 0),
  UNIQUE (sale_id, type)
);

CREATE TABLE product_params (         -- параметры планирования закупок (редактируются)
  product_id  INTEGER PRIMARY KEY REFERENCES products(id),
  lead_days   INTEGER NOT NULL DEFAULT 14 CHECK (lead_days >= 0),   -- срок поставки
  safety_days INTEGER NOT NULL DEFAULT 7  CHECK (safety_days >= 0), -- страховой запас
  cover_days  INTEGER NOT NULL DEFAULT 45 CHECK (cover_days > 0),   -- на сколько дней заказывать
  incoming_qty  INTEGER NOT NULL DEFAULT 0,                          -- заказано у поставщика и ещё в пути (из ERP)
  incoming_date TEXT                                                 -- когда ожидается поставка
);

CREATE TABLE reviews (                -- отзывы покупателей с площадок
  id             INTEGER PRIMARY KEY,
  marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
  product_id     INTEGER NOT NULL REFERENCES products(id),
  date           TEXT    NOT NULL,
  rating         INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  text           TEXT    NOT NULL,
  source         TEXT    NOT NULL,
  external_id    TEXT    NOT NULL,
  answer         TEXT,               -- наш ответ (NULL = без ответа)
  answered_at    TEXT,
  answered_by    TEXT CHECK (answered_by IN ('auto', 'ai', 'manual')),
  UNIQUE (source, external_id)
);
CREATE INDEX idx_reviews_date ON reviews(date);

CREATE TABLE settings (               -- настройки сервиса (правила автоответов и т.п.), JSON в value
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ───────────── Расчётный слой (пересобирается кодом, не вводится руками) ─────────────

CREATE TABLE fifo_allocations (       -- какие партии списаны под какую продажу
  id        INTEGER PRIMARY KEY,
  sale_id   INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  return_id INTEGER REFERENCES returns(id) ON DELETE CASCADE,  -- не NULL: возврат на склад
  lot_id    INTEGER NOT NULL REFERENCES purchase_lots(id),
  date      TEXT    NOT NULL,         -- дата продажи или возврата
  qty       INTEGER NOT NULL,         -- > 0 списание, < 0 возврат на склад
  unit_cost REAL    NOT NULL          -- цена партии на момент списания
);
CREATE INDEX idx_alloc_sale ON fifo_allocations(sale_id);
CREATE INDEX idx_alloc_lot  ON fifo_allocations(lot_id);

CREATE TABLE sync_log (               -- журнал загрузок из площадок
  id         INTEGER PRIMARY KEY,
  at         TEXT NOT NULL,
  source     TEXT NOT NULL,
  scenario   TEXT NOT NULL,
  received   INTEGER NOT NULL,
  inserted   INTEGER NOT NULL,
  updated    INTEGER NOT NULL,
  unchanged  INTEGER NOT NULL,
  unmapped   INTEGER NOT NULL DEFAULT 0   -- операции с неизвестным идентификатором товара
);

-- ───────────── Единый леджер для отчётов и детализации ─────────────
-- Одна строка = одно движение денег по показателю. Все цифры отчёта - это
-- SUM(amount) по этому представлению, поэтому "из чего сложилась цифра"
-- всегда можно показать теми же строками, из которых она посчитана.

CREATE VIEW v_ledger AS
  SELECT s.date, 'revenue' AS metric, s.product_id, s.marketplace_id,
         s.id AS sale_id, NULL AS lot_id, s.qty AS qty, s.qty * s.unit_price AS amount
    FROM sales s
  UNION ALL
  SELECT r.date, 'revenue', s.product_id, s.marketplace_id,
         s.id, NULL, -r.qty, -r.qty * s.unit_price
    FROM returns r JOIN sales s ON s.id = r.sale_id
  UNION ALL
  SELECT a.date, 'cogs', s.product_id, s.marketplace_id,
         s.id, a.lot_id, a.qty, a.qty * a.unit_cost
    FROM fifo_allocations a JOIN sales s ON s.id = a.sale_id
  UNION ALL
  SELECT s.date, e.type, s.product_id, s.marketplace_id,
         s.id, NULL, NULL, e.amount
    FROM expenses e JOIN sales s ON s.id = e.sale_id;
