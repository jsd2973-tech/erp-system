-- ============================================================================
-- 태명산업개발 ERP 기존 정비-구매 연결 불일치 읽기 전용 진단 SQL
-- 파일 위치: supabase/review/phase5_maint_link_mismatch_diagnose_readonly.sql
--
-- [목적]
-- maintenance_purchase_links.maintenance_row_id가 현재 maints.items[*].id와
-- 일치하지 않는 기존 불일치 건을 읽기 전용으로 정밀 진단하고,
-- 품목명·규격·수량·단가·스냅샷 교차 비교를 통해 1:1 안전한 매칭 가능 여부를 판정합니다.
--
-- [주의] 100% 읽기 전용(SELECT 전용). 데이터를 변경하지 않습니다.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- [진단 1] 불일치 연결 상세 + 원본 정비 기본정보 + 휴지통 여부
-- ----------------------------------------------------------------------------
WITH maint_items AS (
  SELECT
    m.id AS maintenance_id,
    elem->>'id' AS item_row_id,
    COALESCE(BTRIM(elem->>'item'), '') AS item_name,
    COALESCE(BTRIM(elem->>'spec'), '') AS item_spec,
    CASE
      WHEN COALESCE(elem->>'qty', '') ~ '^[0-9]+(\.[0-9]+)?$' THEN ROUND((elem->>'qty')::numeric, 3)
      ELSE 0::numeric
    END AS item_qty,
    CASE
      WHEN COALESCE(elem->>'price', '') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN ROUND((elem->>'price')::numeric, 3)
      ELSE 0::numeric
    END AS item_price
  FROM public.maints m
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(m.items) = 'array' THEN m.items ELSE '[]'::jsonb END
  ) AS elem
)
SELECT
  l.id AS link_id,
  l.maintenance_id,
  (m.id IS NOT NULL) AS maint_exists,
  EXISTS (
    SELECT 1 FROM public.deleted_records dr
    WHERE dr.source_table = 'maints' AND dr.record_id = l.maintenance_id
  ) AS in_trash,
  m.date AS maint_date,
  m.warehouse AS maint_warehouse,
  m.title AS maint_title,
  l.maintenance_row_id AS broken_maint_row_id,
  l.purchase_id,
  l.purchase_row_id,
  l.item_name AS link_item_name,
  l.spec AS link_spec,
  l.used_qty AS link_used_qty,
  l.unit_price_snapshot AS link_unit_price,
  l.vendor_snapshot,
  l.purchase_date_snapshot,
  l.maintenance_date_snapshot,
  l.maintenance_equipment_snapshot,
  l.maintenance_title_snapshot
FROM public.maintenance_purchase_links l
LEFT JOIN public.maints m ON m.id = l.maintenance_id
LEFT JOIN maint_items mi
  ON mi.maintenance_id = l.maintenance_id AND mi.item_row_id = l.maintenance_row_id
WHERE mi.item_row_id IS NULL
ORDER BY l.maintenance_id, l.id;

-- ----------------------------------------------------------------------------
-- [진단 2] 불일치 연결별 현재 정비 품목 후보 교차 매칭표 (1:1 안전성 판정)
-- ----------------------------------------------------------------------------
WITH maint_items AS (
  SELECT
    m.id AS maintenance_id,
    ord::int AS item_index,
    elem->>'id' AS candidate_row_id,
    COALESCE(BTRIM(elem->>'item'), '') AS item_name,
    COALESCE(BTRIM(elem->>'spec'), '') AS item_spec,
    CASE
      WHEN COALESCE(elem->>'qty', '') ~ '^[0-9]+(\.[0-9]+)?$' THEN ROUND((elem->>'qty')::numeric, 3)
      ELSE 0::numeric
    END AS item_qty,
    CASE
      WHEN COALESCE(elem->>'price', '') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN ROUND((elem->>'price')::numeric, 3)
      ELSE 0::numeric
    END AS item_price
  FROM public.maints m
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(m.items) = 'array' THEN m.items ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS t(elem, ord)
),
broken_links AS (
  SELECT l.*
  FROM public.maintenance_purchase_links l
  JOIN public.maints m ON m.id = l.maintenance_id
  LEFT JOIN maint_items mi
    ON mi.maintenance_id = l.maintenance_id AND mi.candidate_row_id = l.maintenance_row_id
  WHERE mi.candidate_row_id IS NULL
),
already_linked_qty AS (
  SELECT
    l.maintenance_id,
    l.maintenance_row_id,
    ROUND(SUM(l.used_qty::numeric), 3) AS linked_qty
  FROM public.maintenance_purchase_links l
  GROUP BY l.maintenance_id, l.maintenance_row_id
),
candidate_matches AS (
  SELECT
    bl.id AS link_id,
    bl.maintenance_id,
    bl.maintenance_row_id AS broken_maint_row_id,
    bl.purchase_id,
    bl.purchase_row_id,
    bl.item_name AS link_item_name,
    bl.spec AS link_spec,
    ROUND(bl.used_qty::numeric, 3) AS link_used_qty,
    ROUND(COALESCE(bl.unit_price_snapshot, 0)::numeric, 3) AS link_unit_price,
    mi.item_index,
    mi.candidate_row_id,
    mi.item_name AS maint_item_name,
    mi.item_spec AS maint_item_spec,
    mi.item_qty AS maint_item_qty,
    mi.item_price AS maint_item_price,
    COALESCE(alq.linked_qty, 0::numeric) AS existing_linked_qty_on_candidate,
    (LOWER(COALESCE(BTRIM(bl.item_name), '')) = LOWER(mi.item_name)) AS exact_item_match,
    (LOWER(COALESCE(BTRIM(bl.spec), '')) = LOWER(mi.item_spec)) AS exact_spec_match,
    (ROUND(bl.used_qty::numeric, 3) <= (mi.item_qty - COALESCE(alq.linked_qty, 0::numeric))) AS qty_fits,
    (ROUND(COALESCE(bl.unit_price_snapshot, 0)::numeric, 3) = mi.item_price) AS exact_price_match
  FROM broken_links bl
  JOIN maint_items mi ON mi.maintenance_id = bl.maintenance_id
  LEFT JOIN already_linked_qty alq
    ON alq.maintenance_id = mi.maintenance_id AND alq.maintenance_row_id = mi.candidate_row_id
),
exact_candidates AS (
  SELECT
    cm.*,
    (cm.exact_item_match AND cm.exact_spec_match AND cm.qty_fits AND cm.exact_price_match) AS is_strict_match
  FROM candidate_matches cm
)
SELECT
  ec.link_id,
  ec.maintenance_id,
  ec.broken_maint_row_id,
  ec.candidate_row_id,
  ec.item_index,
  ec.link_item_name,
  ec.maint_item_name,
  ec.link_spec,
  ec.maint_item_spec,
  ec.link_used_qty,
  ec.maint_item_qty,
  ec.link_unit_price,
  ec.maint_item_price,
  ec.exact_item_match,
  ec.exact_spec_match,
  ec.qty_fits,
  ec.exact_price_match,
  ec.is_strict_match,
  COUNT(*) FILTER (WHERE ec.is_strict_match) OVER (PARTITION BY ec.link_id) AS strict_matches_for_link,
  COUNT(*) FILTER (WHERE ec.is_strict_match) OVER (PARTITION BY ec.maintenance_id, ec.candidate_row_id) AS strict_links_for_item,
  CASE
    WHEN ec.is_strict_match
      AND COUNT(*) FILTER (WHERE ec.is_strict_match) OVER (PARTITION BY ec.link_id) = 1
      AND COUNT(*) FILTER (WHERE ec.is_strict_match) OVER (PARTITION BY ec.maintenance_id, ec.candidate_row_id) = 1
    THEN 'SAFE_1_TO_1_CANDIDATE'
    ELSE 'MANUAL_REVIEW_REQUIRED'
  END AS match_verdict
FROM exact_candidates ec
ORDER BY ec.maintenance_id, ec.link_id, ec.item_index;
