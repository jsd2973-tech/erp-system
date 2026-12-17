-- ============================================================================
-- 태명산업개발 ERP 기존 정비-구매 연결 불일치 안전 복구 검토용 SQL
-- 파일 위치: supabase/review/phase5_maint_link_mismatch_repair_review.sql
--
-- [절대 주의]
-- 1. 운영 DB에 임의 실행하지 마세요.
-- 2. 반드시 먼저 phase5_maint_link_mismatch_diagnose_readonly.sql 결과를
--    업무 담당자·관리자가 눈으로 확인한 뒤, 백업 확보 후 수동 검토·승인하여 실행하세요.
-- 3. 아래 복구 로직은 품목명·규격·단가·수량·기존 스냅샷이 1:1로 완전 일치하고
--    중복 후보나 모호성이 0건일 때만 UPDATE를 수행합니다.
--    모호한 건이 1건이라도 있으면 RAISE EXCEPTION으로 전체 트랜잭션을 롤백합니다.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_broken_count integer := 0;
  v_safe_count integer := 0;
  v_ambiguous_count integer := 0;
  v_updated_count integer := 0;
BEGIN
  CREATE TEMP TABLE _erp_broken_links ON COMMIT DROP AS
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
    l.maintenance_row_id AS old_maintenance_row_id,
    l.purchase_id,
    l.purchase_row_id,
    COALESCE(BTRIM(l.item_name), '') AS link_item_name,
    COALESCE(BTRIM(l.spec), '') AS link_spec,
    ROUND(l.used_qty::numeric, 3) AS link_used_qty,
    ROUND(COALESCE(l.unit_price_snapshot, 0)::numeric, 3) AS link_unit_price
  FROM public.maintenance_purchase_links l
  JOIN public.maints m ON m.id = l.maintenance_id
  LEFT JOIN maint_items mi
    ON mi.maintenance_id = l.maintenance_id AND mi.item_row_id = l.maintenance_row_id
  WHERE mi.item_row_id IS NULL;

  SELECT COUNT(*) INTO v_broken_count FROM _erp_broken_links;
  IF v_broken_count = 0 THEN
    RAISE NOTICE 'No mismatched maintenance_purchase_links found. Nothing to update.';
    RETURN;
  END IF;

  CREATE TEMP TABLE _erp_safe_repair_map ON COMMIT DROP AS
  WITH maint_items AS (
    SELECT
      m.id AS maintenance_id,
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
    ) AS elem
  ),
  already_linked AS (
    SELECT
      l.maintenance_id,
      l.maintenance_row_id,
      ROUND(SUM(l.used_qty::numeric), 3) AS linked_qty
    FROM public.maintenance_purchase_links l
    GROUP BY l.maintenance_id, l.maintenance_row_id
  ),
  strict_pairs AS (
    SELECT
      bl.link_id,
      bl.maintenance_id,
      bl.old_maintenance_row_id,
      bl.purchase_id,
      bl.purchase_row_id,
      mi.candidate_row_id AS new_maintenance_row_id
    FROM _erp_broken_links bl
    JOIN maint_items mi
      ON mi.maintenance_id = bl.maintenance_id
     AND LOWER(mi.item_name) = LOWER(bl.link_item_name)
     AND LOWER(mi.item_spec) = LOWER(bl.link_spec)
     AND mi.item_price = bl.link_unit_price
    LEFT JOIN already_linked al
      ON al.maintenance_id = mi.maintenance_id AND al.maintenance_row_id = mi.candidate_row_id
    WHERE bl.link_used_qty <= (mi.item_qty - COALESCE(al.linked_qty, 0::numeric))
      AND NOT EXISTS (
        SELECT 1
        FROM public.maintenance_purchase_links dup
        WHERE dup.maintenance_id = bl.maintenance_id
          AND dup.maintenance_row_id = mi.candidate_row_id
          AND dup.purchase_id = bl.purchase_id
          AND dup.purchase_row_id = bl.purchase_row_id
      )
  ),
  counted AS (
    SELECT
      sp.*,
      COUNT(*) OVER (PARTITION BY sp.link_id) AS candidates_per_link,
      COUNT(*) OVER (PARTITION BY sp.maintenance_id, sp.new_maintenance_row_id) AS links_per_candidate
    FROM strict_pairs sp
  )
  SELECT
    link_id,
    maintenance_id,
    old_maintenance_row_id,
    new_maintenance_row_id
  FROM counted
  WHERE candidates_per_link = 1
    AND links_per_candidate = 1;

  SELECT COUNT(*) INTO v_safe_count FROM _erp_safe_repair_map;
  v_ambiguous_count := v_broken_count - v_safe_count;

  -- 매칭이 불명확한 건이 1건이라도 있으면 자동 복구를 전면 차단하고 롤백한다.
  IF v_ambiguous_count > 0 THEN
    RAISE EXCEPTION
      'Repair aborted: % of % mismatched links do not have an unambiguous 1:1 match (item_name + spec + unit_price + remaining qty). Manual review required.',
      v_ambiguous_count, v_broken_count
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.maintenance_purchase_links l
  SET maintenance_row_id = m.new_maintenance_row_id
  FROM _erp_safe_repair_map m
  WHERE l.id = m.link_id
    AND l.maintenance_id = m.maintenance_id
    AND l.maintenance_row_id = m.old_maintenance_row_id;

  GET DIAGNOSTICS v_updated_count = ROW_COUNT;

  IF v_updated_count <> v_safe_count THEN
    RAISE EXCEPTION 'Repair aborted: expected % updated rows, actual %', v_safe_count, v_updated_count
      USING ERRCODE = '40001';
  END IF;

  RAISE NOTICE 'Successfully repaired % unambiguous maintenance_purchase_links rows.', v_updated_count;
END;
$$;

-- [검토자 확인용] 실제 운영 반영 시에는 사전 점검 완료 후 COMMIT, 리허설 시 ROLLBACK 사용
ROLLBACK;
