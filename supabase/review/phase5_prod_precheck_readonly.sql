-- ============================================================================
-- 태명산업개발 ERP 5차 운영 반영 전 읽기 전용 사전점검 및 기존 데이터 이상 확인 SQL
-- 파일 위치: supabase/review/phase5_prod_precheck_readonly.sql
--
-- [주의]
-- 1. 이 파일은 100% 읽기 전용(SELECT 전용) 점검 스크립트입니다.
-- 2. 자동 실행되는 supabase/migrations 폴더에 넣지 마세요.
-- 3. 테이블 목록은 restore_erp_backup_atomic_review.sql의 v_allowed_tables 34개와
--    정확히 일치하도록 통일되었습니다.
-- 4. deleted_records의 JSON 컬럼은 실제 운영 스키마에 맞춰 data 컬럼을 사용합니다.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- [점검 1] restore_erp_backup_atomic 기준 34개 업무 테이블 존재·RLS·예상 행 수
-- ----------------------------------------------------------------------------
SELECT
  t.table_name,
  (c.oid IS NOT NULL) AS table_exists,
  COALESCE(c.relrowsecurity, false) AS rls_enabled,
  COALESCE(c.relforcerowsecurity, false) AS rls_forced,
  COALESCE(s.n_live_tup, 0) AS approx_row_count
FROM (
  VALUES
    ('vendors'),
    ('warehouse_groups'),
    ('warehouses'),
    ('items'),
    ('layout_hotspots'),
    ('maintenance_equipment_items'),
    ('maintenance_equipment_history'),
    ('maintenance_equipment_settings'),
    ('purchases'),
    ('maints'),
    ('maintenance_purchase_links'),
    ('card_uses'),
    ('permit_renewals'),
    ('vendor_accounts'),
    ('receipt_photos'),
    ('maintenance_photos'),
    ('maintenance_schedules'),
    ('update_notices'),
    ('site_notices'),
    ('user_permissions'),
    ('activity_logs'),
    ('deleted_records'),
    ('fuel_master_options'),
    ('fuel_records'),
    ('dispatch_customers'),
    ('dispatch_locations'),
    ('dispatch_items'),
    ('dispatch_vehicles'),
    ('dispatch_drivers'),
    ('dispatch_orders'),
    ('dispatch_order_vehicles'),
    ('dispatch_trips'),
    ('dispatch_trip_locations'),
    ('dispatch_trip_corrections')
) AS t(table_name)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = t.table_name AND c.relkind = 'r'
LEFT JOIN pg_stat_user_tables s ON s.schemaname = 'public' AND s.relname = t.table_name
ORDER BY t.table_name;

-- ----------------------------------------------------------------------------
-- [점검 2] 기존 3차 SQL 객체(컬럼·함수) 사전 존재 여부 확인
-- ----------------------------------------------------------------------------
SELECT
  table_name,
  column_name,
  data_type,
  column_default,
  is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('purchases', 'maints')
  AND column_name = 'row_version';

SELECT
  n.nspname AS schema_name,
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS args,
  p.prosecdef AS security_definer
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'private')
  AND p.proname IN (
    'save_purchase_safe',
    'save_maintenance_with_links',
    'move_record_to_trash_atomic',
    'restore_deleted_record_atomic',
    'restore_erp_backup_atomic',
    'erp_check_idempotency',
    'erp_store_idempotency'
  )
ORDER BY n.nspname, p.proname;

-- ----------------------------------------------------------------------------
-- [점검 3] 핵심 테이블 운영 RLS 정책 전수 조회 (원문 확인용)
-- ----------------------------------------------------------------------------
SELECT
  schemaname,
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'purchases',
    'maints',
    'maintenance_purchase_links',
    'deleted_records',
    'user_permissions',
    'activity_logs',
    'layout_hotspots',
    'dispatch_orders',
    'dispatch_order_vehicles',
    'dispatch_trips'
  )
ORDER BY tablename, cmd, policyname;

-- ----------------------------------------------------------------------------
-- [점검 4] 기존 배차 푸시/알림 및 핵심 테이블 트리거 목록 확인
-- ----------------------------------------------------------------------------
SELECT
  c.relname AS table_name,
  tg.tgname AS trigger_name,
  tg.tgenabled AS enabled_mode,
  pg_get_triggerdef(tg.oid) AS trigger_definition
FROM pg_trigger tg
JOIN pg_class c ON c.oid = tg.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND NOT tg.tgisinternal
  AND c.relname IN (
    'dispatch_orders',
    'dispatch_order_vehicles',
    'dispatch_trips',
    'purchases',
    'maints',
    'maintenance_purchase_links'
  )
ORDER BY c.relname, tg.tgname;

-- ----------------------------------------------------------------------------
-- [점검 5] 기존 데이터 이상: purchases.rows 행 ID 누락·중복·비정상 수량 점검
-- ----------------------------------------------------------------------------
WITH p_rows AS (
  SELECT
    p.id AS purchase_id,
    p.date,
    p.vendor,
    elem->>'id' AS row_id,
    elem->>'item' AS item_name,
    elem->>'qty' AS qty_raw
  FROM public.purchases p
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(p.rows) = 'array' THEN p.rows ELSE '[]'::jsonb END
  ) AS elem
)
SELECT
  'purchase_row_missing_id' AS issue_type,
  purchase_id,
  date,
  vendor,
  row_id,
  item_name,
  qty_raw
FROM p_rows
WHERE COALESCE(BTRIM(row_id), '') = ''
UNION ALL
SELECT
  'purchase_row_duplicate_id' AS issue_type,
  purchase_id,
  MAX(date) AS date,
  MAX(vendor) AS vendor,
  row_id,
  STRING_AGG(COALESCE(item_name, ''), ', ') AS item_name,
  COUNT(*)::text AS qty_raw
FROM p_rows
WHERE COALESCE(BTRIM(row_id), '') <> ''
GROUP BY purchase_id, row_id
HAVING COUNT(*) > 1
UNION ALL
SELECT
  'purchase_row_negative_or_invalid_qty' AS issue_type,
  purchase_id,
  date,
  vendor,
  row_id,
  item_name,
  qty_raw
FROM p_rows
WHERE qty_raw IS NOT NULL
  AND BTRIM(qty_raw) <> ''
  AND (
    qty_raw !~ '^-?[0-9]+(\.[0-9]+)?$'
    OR (qty_raw ~ '^-?[0-9]+(\.[0-9]+)?$' AND qty_raw::numeric < 0)
  )
LIMIT 100;

-- ----------------------------------------------------------------------------
-- [점검 6] 기존 데이터 이상: maints.items 행 ID 누락·중복 점검
-- ----------------------------------------------------------------------------
WITH m_rows AS (
  SELECT
    m.id AS maint_id,
    m.date,
    m.title,
    elem->>'id' AS row_id,
    elem->>'item' AS item_name,
    elem->>'qty' AS qty_raw
  FROM public.maints m
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(m.items) = 'array' THEN m.items ELSE '[]'::jsonb END
  ) AS elem
)
SELECT
  'maint_item_missing_id' AS issue_type,
  maint_id,
  date,
  title,
  row_id,
  item_name,
  qty_raw
FROM m_rows
WHERE COALESCE(BTRIM(row_id), '') = ''
UNION ALL
SELECT
  'maint_item_duplicate_id' AS issue_type,
  maint_id,
  MAX(date) AS date,
  MAX(title) AS title,
  row_id,
  STRING_AGG(COALESCE(item_name, ''), ', ') AS item_name,
  COUNT(*)::text AS qty_raw
FROM m_rows
WHERE COALESCE(BTRIM(row_id), '') <> ''
GROUP BY maint_id, row_id
HAVING COUNT(*) > 1
LIMIT 100;

-- ----------------------------------------------------------------------------
-- [점검 7] 기존 데이터 이상: maintenance_purchase_links 고아 연결 및 수량 초과 점검
-- ----------------------------------------------------------------------------
WITH purchase_qty AS (
  SELECT
    p.id AS purchase_id,
    elem->>'id' AS purchase_row_id,
    CASE
      WHEN COALESCE(elem->>'qty', '') ~ '^[0-9]+(\.[0-9]+)?$' THEN ROUND((elem->>'qty')::numeric, 3)
      ELSE 0::numeric
    END AS purchase_qty
  FROM public.purchases p
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(p.rows) = 'array' THEN p.rows ELSE '[]'::jsonb END
  ) AS elem
),
maint_qty AS (
  SELECT
    m.id AS maintenance_id,
    elem->>'id' AS maintenance_row_id,
    CASE
      WHEN COALESCE(elem->>'qty', '') ~ '^[0-9]+(\.[0-9]+)?$' THEN ROUND((elem->>'qty')::numeric, 3)
      ELSE 0::numeric
    END AS maint_qty
  FROM public.maints m
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(m.items) = 'array' THEN m.items ELSE '[]'::jsonb END
  ) AS elem
),
purchase_usage AS (
  SELECT
    l.purchase_id,
    l.purchase_row_id,
    ROUND(SUM(l.used_qty::numeric), 3) AS total_used_qty,
    COALESCE(pq.purchase_qty, -1) AS purchase_qty
  FROM public.maintenance_purchase_links l
  LEFT JOIN purchase_qty pq
    ON pq.purchase_id = l.purchase_id AND pq.purchase_row_id = l.purchase_row_id
  GROUP BY l.purchase_id, l.purchase_row_id, pq.purchase_qty
),
maint_usage AS (
  SELECT
    l.maintenance_id,
    l.maintenance_row_id,
    ROUND(SUM(l.used_qty::numeric), 3) AS total_linked_qty,
    COALESCE(mq.maint_qty, -1) AS maint_qty
  FROM public.maintenance_purchase_links l
  LEFT JOIN maint_qty mq
    ON mq.maintenance_id = l.maintenance_id AND mq.maintenance_row_id = l.maintenance_row_id
  GROUP BY l.maintenance_id, l.maintenance_row_id, mq.maint_qty
)
SELECT
  'orphan_or_over_purchase_link' AS issue_type,
  purchase_id AS target_id,
  purchase_row_id AS target_row_id,
  total_used_qty,
  purchase_qty AS limit_qty
FROM purchase_usage
WHERE purchase_qty < 0 OR total_used_qty > purchase_qty
UNION ALL
SELECT
  'orphan_or_over_maint_link' AS issue_type,
  maintenance_id AS target_id,
  maintenance_row_id AS target_row_id,
  total_linked_qty AS total_used_qty,
  maint_qty AS limit_qty
FROM maint_usage
WHERE maint_qty < 0 OR total_linked_qty > maint_qty
LIMIT 100;

-- ----------------------------------------------------------------------------
-- [점검 8] deleted_records source_table 분포 및 NULL/비표준 data 레코드 확인
-- ----------------------------------------------------------------------------
SELECT
  COALESCE(source_table, '(NULL)') AS source_table,
  COUNT(*) AS row_count,
  COUNT(*) FILTER (WHERE data IS NULL) AS null_data_count
FROM public.deleted_records
GROUP BY COALESCE(source_table, '(NULL)')
ORDER BY row_count DESC;

-- ----------------------------------------------------------------------------
-- [점검 9] layout_hotspots 시퀀스 현재 값 vs MAX(id) 정합성 점검
-- ----------------------------------------------------------------------------
SELECT
  pg_get_serial_sequence('public.layout_hotspots', 'id') AS seq_name,
  (SELECT COALESCE(MAX(id), 0) FROM public.layout_hotspots) AS max_table_id,
  (
    SELECT last_value
    FROM pg_sequences
    WHERE schemaname = 'public'
      AND sequencename = SPLIT_PART(pg_get_serial_sequence('public.layout_hotspots', 'id'), '.', 2)
  ) AS seq_last_value;

-- ----------------------------------------------------------------------------
-- [점검 10] user_permissions 관리자 계정 및 역할 분포 확인
-- ----------------------------------------------------------------------------
SELECT
  COALESCE(role, '(NULL)') AS role,
  COUNT(*) AS user_count
FROM public.user_permissions
GROUP BY COALESCE(role, '(NULL)')
ORDER BY user_count DESC;
