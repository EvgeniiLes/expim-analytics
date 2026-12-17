-- Главный отчёт: прибыль по товарам и площадкам за период.
-- Параметры: :from, :to (YYYY-MM-DD, включительно), :c - id кабинета магазина или NULL для всех.
-- Выручка - за вычетом возвратов; себестоимость - по FIFO-партиям (fifo_allocations);
-- возврат уменьшает и выручку, и себестоимость на ту же партию.
SELECT
  p.id                                                         AS product_id,
  p.name                                                       AS product,
  m.id                                                         AS marketplace_id,
  m.name                                                       AS marketplace,
  COALESCE(SUM(CASE WHEN l.metric = 'revenue'    THEN l.amount END), 0) AS revenue,
  COALESCE(SUM(CASE WHEN l.metric = 'cogs'       THEN l.amount END), 0) AS cogs,
  COALESCE(SUM(CASE WHEN l.metric = 'commission' THEN l.amount END), 0) AS commission,
  COALESCE(SUM(CASE WHEN l.metric = 'logistics'  THEN l.amount END), 0) AS logistics,
  COALESCE(SUM(CASE WHEN l.metric = 'ads'        THEN l.amount END), 0) AS ads,
  COALESCE(SUM(CASE WHEN l.metric = 'revenue'    THEN l.qty END), 0)    AS units
FROM v_ledger l
JOIN products     p ON p.id = l.product_id
JOIN marketplaces m ON m.id = l.marketplace_id
WHERE l.date BETWEEN :from AND :to AND (:c IS NULL OR l.marketplace_id IN (SELECT id FROM marketplaces WHERE cabinet_id = :c))
GROUP BY p.id, m.id
ORDER BY p.name, m.name;
