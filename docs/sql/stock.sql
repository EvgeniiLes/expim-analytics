-- Остатки и их стоимость на конец периода (:to).
-- Остаток партии = приход - списания по FIFO + возвраты на склад, всё по состоянию на :to.
SELECT
  p.id        AS product_id,
  p.name      AS product,
  l.id        AS lot_id,
  l.date      AS lot_date,
  l.qty       AS received,
  l.unit_cost AS unit_cost,
  l.qty - COALESCE((SELECT SUM(a.qty) FROM fifo_allocations a
                     WHERE a.lot_id = l.id AND a.date <= :to), 0) AS remaining
FROM purchase_lots l
JOIN products p ON p.id = l.product_id
WHERE l.date <= :to
ORDER BY p.name, l.date, l.id;
