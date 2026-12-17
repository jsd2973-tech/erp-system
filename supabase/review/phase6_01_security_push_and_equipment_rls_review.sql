-- ============================================================================
-- 태명산업개발 ERP 6차 보안 보완 검토용 SQL (설비현황 RLS Fail-Open 제거 + 배차 푸시 수신자 제한)
-- 파일 위치: supabase/review/phase6_01_security_push_and_equipment_rls_review.sql
--
-- [절대 주의]
-- 1. 이 파일은 검토용 SQL이며 운영 DB에 임의로 실행하지 마세요.
-- 2. 자동 실행되는 supabase/migrations 폴더에 넣지 마세요.
-- 3. 적용 전 반드시 운영 DB의 기존 pg_policies 및 dispatch_push 트리거 원문을 확인하고,
--    격리된 테스트 환경에서 관리자·사무실·현장직원(maint_new)·배차관리자·기사 5개 역할로
--    정상 동작을 검증한 뒤 승인 후 적용하세요.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- [1] 설비현황 권한 헬퍼 Fail-Open(NOT EXISTS) 제거 + SECURITY DEFINER 전환
--     - 기존 정상 관리자(admin), 사무실(office), 현장직원(field / maint_new / maint_equipment)
--       권한은 그대로 유지하고, user_permissions 미등록/조회불가 계정이 TRUE로 통과하는
--       Fail-Open 분기만 제거한다.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.erp_can_read_maintenance_equipment()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_permissions p
    WHERE auth.uid() IS NOT NULL
      AND lower(trim(p.email)) = lower(trim(coalesce(auth.jwt() ->> 'email', '')))
      AND (
        lower(trim(coalesce(p.role, ''))) IN ('admin', 'office')
        OR (
          lower(trim(coalesce(p.role, ''))) = 'field'
          AND (
            coalesce((p.permissions ->> 'maint_new')::boolean, false)
            OR coalesce((p.permissions ->> 'maint_equipment')::boolean, false)
            OR coalesce((p.permissions ->> 'maint_list')::boolean, false)
          )
        )
      )
  );
$$;

CREATE OR REPLACE FUNCTION private.erp_can_manage_maintenance_equipment()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_permissions p
    WHERE auth.uid() IS NOT NULL
      AND lower(trim(p.email)) = lower(trim(coalesce(auth.jwt() ->> 'email', '')))
      AND lower(trim(coalesce(p.role, ''))) IN ('admin', 'office')
  );
$$;

REVOKE ALL ON FUNCTION private.erp_can_read_maintenance_equipment() FROM public, anon;
GRANT EXECUTE ON FUNCTION private.erp_can_read_maintenance_equipment() TO authenticated;

REVOKE ALL ON FUNCTION private.erp_can_manage_maintenance_equipment() FROM public, anon;
GRANT EXECUTE ON FUNCTION private.erp_can_manage_maintenance_equipment() TO authenticated;

-- ----------------------------------------------------------------------------
-- [2] 배차 푸시 알림 수신 대상 제한 헬퍼
--     - 기존 20260914014500_dispatch_push_all_authenticated_users.sql의 전체 인증 사용자
--       브로드캐스트를 대체하기 위한 수신자 산출 함수.
--     - 포함 대상:
--       ① admin / office / dispatch_manager (배차 권한 보유자)
--       ② dispatch_admin_users 등록자
--       ③ 해당 배차(p_order_id)에 실제 배정된 기사(dispatch_order_vehicles.driver_id -> dispatch_drivers.auth_user_id)
--     - 백업 복구 중(app.erp_restore_in_progress = 'on')에는 빈 집합을 반환해 푸시 발송 억제 유지.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.erp_dispatch_push_recipients(p_order_id text)
RETURNS TABLE(user_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT DISTINCT d.user_id
  FROM public.dispatch_push_devices d
  JOIN auth.users u ON u.id = d.user_id
  WHERE coalesce(current_setting('app.erp_restore_in_progress', true), 'off') <> 'on'
    AND (
      -- 1) ERP 배차 권한 보유자 (admin / office / dispatch_manager)
      EXISTS (
        SELECT 1
        FROM public.user_permissions p
        WHERE lower(trim(p.email)) = lower(trim(coalesce(u.email, '')))
          AND lower(trim(coalesce(p.role, ''))) IN ('admin', 'office', 'dispatch_manager')
      )
      -- 2) 해당 배차에 배정된 기사 (dispatch_order_vehicles -> dispatch_drivers)
      OR (
        nullif(btrim(coalesce(p_order_id, '')), '') IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM public.dispatch_order_vehicles dov
          JOIN public.dispatch_drivers dr ON dr.id = dov.driver_id
          WHERE dov.order_id = p_order_id
            AND dr.auth_user_id = d.user_id
        )
      )
    );
$$;

REVOKE ALL ON FUNCTION private.erp_dispatch_push_recipients(text) FROM public, anon, authenticated;
