-- Read-only sales check for one tenant over a date range (MySQL 8).
-- Usage: mysql -u root -p pos < scripts/tenant-sales-check.sql
-- Change the three variables below first. Dates are UTC on sale_date, inclusive.

SET @tenant := 'ec2c7789-fcea-406c-8b77-2a3f1bb933cd';
SET @from   := '2026-10-01';
SET @to     := '2026-11-30';

SET @from_ts := CAST(@from AS DATETIME);
SET @to_ts   := DATE_ADD(CAST(@to AS DATETIME), INTERVAL 1 DAY);

-- 1. Totals
SELECT
    COUNT(*)                                                         AS sales,
    ROUND(SUM(total_amount), 2)                                      AS value,
    SUM(is_voided = 1)                                               AS voided,
    SUM(status = 'REFUNDED')                                         AS refunded,
    SUM(deleted_at IS NOT NULL)                                      AS deleted,
    SUM(is_voided = 0 AND status <> 'REFUNDED' AND deleted_at IS NULL) AS net_sales,
    ROUND(SUM(CASE WHEN is_voided = 0 AND status <> 'REFUNDED' AND deleted_at IS NULL THEN total_amount ELSE 0 END), 2) AS net_value,
    SUM(sale_number REGEXP '^SALE-[0-9]{8}-[0-9]+-')                 AS renumbered
FROM sales
WHERE tenant_id = @tenant AND sale_date >= @from_ts AND sale_date < @to_ts;

-- 2. Per terminal (every terminal of the tenant, including ones with no sales)
SELECT
    b.branch_name,
    t.terminal_code,
    t.terminal_label,
    t.activation_status,
    t.created_at              AS terminal_created,
    t.last_sync_at,
    COUNT(s.sale_id)          AS sales,
    ROUND(COALESCE(SUM(s.total_amount), 0), 2) AS value,
    MIN(s.sale_date)          AS first_sale,
    MAX(s.sale_date)          AS last_sale
FROM terminals t
LEFT JOIN branches b ON b.branch_id = t.branch_id
LEFT JOIN sales s
       ON s.terminal_id = t.terminal_id
      AND s.tenant_id = @tenant
      AND s.sale_date >= @from_ts AND s.sale_date < @to_ts
WHERE t.tenant_id = @tenant
GROUP BY b.branch_name, t.terminal_id, t.terminal_code, t.terminal_label, t.activation_status, t.created_at, t.last_sync_at
ORDER BY b.branch_name, t.terminal_code;

-- 2b. Sales with no terminal or a terminal not registered to the tenant
SELECT s.terminal_id, COUNT(*) AS sales, ROUND(SUM(s.total_amount), 2) AS value
FROM sales s
LEFT JOIN terminals t ON t.terminal_id = s.terminal_id AND t.tenant_id = @tenant
WHERE s.tenant_id = @tenant AND s.sale_date >= @from_ts AND s.sale_date < @to_ts
  AND t.terminal_id IS NULL
GROUP BY s.terminal_id;

-- 3. Per day and terminal
SELECT
    DATE(s.sale_date)          AS day,
    COALESCE(t.terminal_code, s.terminal_id, 'NO-TERMINAL') AS terminal,
    COUNT(*)                   AS sales,
    ROUND(SUM(s.total_amount), 2) AS value,
    SUM(s.status = 'REFUNDED' OR s.is_voided = 1) AS refunded_or_voided
FROM sales s
LEFT JOIN terminals t ON t.terminal_id = s.terminal_id
WHERE s.tenant_id = @tenant AND s.sale_date >= @from_ts AND s.sale_date < @to_ts
GROUP BY DATE(s.sale_date), terminal
ORDER BY day, terminal;

-- 4. Sale-number gaps: numbers a terminal issued on a day (SALE-YYYYMMDD-NNNNN)
--    that the server does not have. The last sale of a day cannot show here;
--    compare with the terminal backup for those.
WITH RECURSIVE
numbered AS (
    SELECT
        s.terminal_id,
        s.branch_id,
        SUBSTRING(s.sale_number, 6, 8) AS num_date,
        CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(s.sale_number, '-', 3), '-', -1) AS UNSIGNED) AS seq
    FROM sales s
    WHERE s.tenant_id = @tenant
      AND s.sale_date >= @from_ts AND s.sale_date < @to_ts
      AND s.sale_number REGEXP '^SALE-[0-9]{8}-[0-9]+'
),
days AS (
    SELECT terminal_id, branch_id, num_date, MAX(seq) AS highest
    FROM numbered
    GROUP BY terminal_id, branch_id, num_date
),
seqs AS (
    SELECT terminal_id, branch_id, num_date, highest, 1 AS n FROM days
    UNION ALL
    SELECT terminal_id, branch_id, num_date, highest, n + 1 FROM seqs WHERE n < highest
)
SELECT
    STR_TO_DATE(q.num_date, '%Y%m%d') AS day,
    COALESCE(t.terminal_code, q.terminal_id) AS terminal,
    q.highest,
    CONCAT('SALE-', q.num_date, '-', LPAD(q.n, 5, '0')) AS missing_sale_number,
    (SELECT o.terminal_id FROM sales o
      WHERE o.tenant_id = @tenant AND o.branch_id = q.branch_id
        AND o.sale_number = CONCAT('SALE-', q.num_date, '-', LPAD(q.n, 5, '0'))
      LIMIT 1) AS number_taken_by_terminal
FROM seqs q
LEFT JOIN numbered x ON x.terminal_id <=> q.terminal_id AND x.num_date = q.num_date AND x.seq = q.n
LEFT JOIN terminals t ON t.terminal_id = q.terminal_id
WHERE x.seq IS NULL
ORDER BY day, terminal, q.n;

-- 5. Activated terminals with no sales in the period
SELECT t.terminal_code, t.terminal_label, t.last_sync_at
FROM terminals t
WHERE t.tenant_id = @tenant
  AND t.activation_status = 'ACTIVATED'
  AND NOT EXISTS (
      SELECT 1 FROM sales s
      WHERE s.terminal_id = t.terminal_id AND s.sale_date >= @from_ts AND s.sale_date < @to_ts
  );
