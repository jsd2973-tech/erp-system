-- ============================================================================
-- 태명산업개발 ERP 6차 보안 보완 원복(Rollback) 검토용 SQL
-- 파일 위치: supabase/review/phase6_99_security_rollback_review.sql
--
-- [주의] 운영 DB에 임의 실행 금지. phase6_01 적용 후 비상 원복이 필요할 때만 검토 후 실행.
-- ============================================================================

DROP FUNCTION IF EXISTS private.erp_dispatch_push_recipients(text);

-- 설비현황 권한 헬퍼를 기존 마이그레이션(20261013232049) 상태로 원복
CREATE OR REPLACE FUNCTION private.erp_can_read_maintenance_equipment()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL AND (
    EXISTS (
      SELECT 1
      FROM public.user_permissions p
      WHERE lower(trim(p.email)) = lower(trim(coalesce(auth.jwt() ->> 'email', '')))
        AND lower(trim(coalesce(p.role, ''))) IN ('admin', 'office', 'field')
    )
  );
$$;

CREATE OR REPLACE FUNCTION private.erp_can_manage_maintenance_equipment()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL AND (
    EXISTS (
      SELECT 1
      FROM public.user_permissions p
      WHERE lower(trim(p.email)) = lower(trim(coalesce(auth.jwt() ->> 'email', '')))
        AND lower(trim(coalesce(p.role, ''))) IN ('admin', 'office')
    )
  );
$$;
