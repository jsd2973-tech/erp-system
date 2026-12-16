-- ============================================================================
-- [검토 전용 SQL — 자동 마이그레이션 아님 / 운영 DB 미적용]
-- 파일 경로: supabase/review/restore_erp_backup_atomic_review.sql
-- 목적: 태명산업개발 ERP 34개 업무 테이블의 단일 트랜잭션 원자적 백업 복구 RPC 설계안
--
-- 주의사항:
-- 1. 이 파일은 supabase/migrations/ 외부에 위치하며 자동 적용되지 않습니다.
-- 2. 운영 DB 적용 전 반드시 docs/backup-restore-schema-and-prod-check.md의
--    읽기 전용 점검 SQL로 실제 운영 테이블의 컬럼명·PK·UNIQUE·FK를 먼저 대조하세요.
-- 3. 민감/인증/푸시 인프라 테이블(dispatch_push_*, dispatch_admin_users)은
--    복구 허용 목록에서 명시적으로 제외합니다.
-- ============================================================================

create or replace function public.restore_erp_backup_atomic(
  p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_uid uuid := (select auth.uid());
  v_caller_email text := lower(trim(coalesce((select auth.jwt() ->> 'email'), '')));
  v_is_admin boolean := false;
  v_allowed_tables constant text[] := array[
    'vendors',
    'warehouse_groups',
    'warehouses',
    'items',
    'layout_hotspots',
    'maintenance_equipment_items',
    'maintenance_equipment_history',
    'maintenance_equipment_settings',
    'purchases',
    'maints',
    'maintenance_purchase_links',
    'card_uses',
    'permit_renewals',
    'vendor_accounts',
    'receipt_photos',
    'maintenance_photos',
    'maintenance_schedules',
    'update_notices',
    'site_notices',
    'user_permissions',
    'activity_logs',
    'deleted_records',
    'fuel_master_options',
    'fuel_records',
    'dispatch_customers',
    'dispatch_locations',
    'dispatch_items',
    'dispatch_vehicles',
    'dispatch_drivers',
    'dispatch_orders',
    'dispatch_order_vehicles',
    'dispatch_trips',
    'dispatch_trip_locations',
    'dispatch_trip_corrections'
  ];
  v_implemented_tables constant text[] := array[
    'maintenance_equipment_items',
    'maintenance_equipment_settings',
    'maintenance_purchase_links'
  ];
  v_key text;
  v_rows jsonb;
  v_applied jsonb := '{}'::jsonb;
  v_count integer;
  v_expected_count integer;
  v_actual_count integer;
begin
  -- 1. 서버 측 관리자 권한 엄격 검증 (일반 사용자·미인증 호출 차단)
  if v_caller_uid is null then
    raise exception 'unauthorized: authentication required' using errcode = '42501';
  end if;

  select (
    exists (
      select 1 from public.dispatch_admin_users a where a.user_id = v_caller_uid
    )
    or exists (
      select 1
      from public.user_permissions p
      where lower(trim(p.email)) = v_caller_email
        and p.role = 'admin'
    )
  ) into v_is_admin;

  if not v_is_admin then
    raise exception 'forbidden: admin role required for backup restore' using errcode = '42501';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'invalid payload: json object expected' using errcode = '22023';
  end if;

  -- 2. 허용된 34개 업무 테이블 외 키 차단 + 미구현 테이블 조용한 성공(누락) 차단
  for v_key in select jsonb_object_keys(p_payload) loop
    if not (v_key = any(v_allowed_tables)) then
      raise exception 'disallowed table in backup payload: %', v_key using errcode = '42501';
    end if;
    if jsonb_typeof(p_payload -> v_key) <> 'array' then
      raise exception 'invalid table rows (array expected): %', v_key using errcode = '22023';
    end if;
    -- 검토용 초안에서 아직 UPSERT 블록이 구현되지 않은 테이블에 데이터가 있으면
    -- 조용히 건너뛰고 ok=true를 반환하지 않도록 즉시 예외로 전체 트랜잭션을 차단한다.
    if jsonb_array_length(p_payload -> v_key) > 0 and not (v_key = any(v_implemented_tables)) then
      raise exception 'unimplemented table in atomic restore review draft: % (blocked to prevent silent skip)', v_key
        using errcode = '0A000';
    end if;
  end loop;

  -- 3. FK 위상 순서대로 단일 트랜잭션 UPSERT (어느 한 테이블이라도 실패 시 전체 자동 ROLLBACK)
  --    기존 데이터 임의 DELETE 없음 (ON CONFLICT (id) DO UPDATE)
  --    운영 DB 확인 결과 34개 업무 테이블 모두 존재·PK id·RLS 활성화 확인 완료.
  --    나머지 31개 테이블의 명시적 컬럼 목록을 확정·추가한 뒤 v_implemented_tables에 등록한다.

  -- [3-1] maintenance_equipment_items
  v_rows := coalesce(p_payload -> 'maintenance_equipment_items', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    insert into public.maintenance_equipment_items (
      id, sort_order, group_name, equipment_no, name, spec, unit,
      warehouse_id, location_note, inspect_cycle, replace_cycle,
      status, memo, source_key, updated_at, updated_by
    )
    select
      r.id, r.sort_order, r.group_name, r.equipment_no, r.name, r.spec, r.unit,
      r.warehouse_id, r.location_note, r.inspect_cycle, r.replace_cycle,
      r.status, r.memo, r.source_key, coalesce(r.updated_at, now()), v_caller_uid
    from jsonb_populate_recordset(null::public.maintenance_equipment_items, v_rows) as r
    on conflict (id) do update set
      sort_order = excluded.sort_order,
      group_name = excluded.group_name,
      equipment_no = excluded.equipment_no,
      name = excluded.name,
      spec = excluded.spec,
      unit = excluded.unit,
      warehouse_id = excluded.warehouse_id,
      location_note = excluded.location_note,
      inspect_cycle = excluded.inspect_cycle,
      replace_cycle = excluded.replace_cycle,
      status = excluded.status,
      memo = excluded.memo,
      source_key = excluded.source_key,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maintenance_equipment_items', v_count);
  end if;

  -- [3-2] maintenance_equipment_settings (id = 'crusher' 단일 행)
  v_rows := coalesce(p_payload -> 'maintenance_equipment_settings', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    insert into public.maintenance_equipment_settings (id, title, common_note, updated_at, updated_by)
    select r.id, r.title, r.common_note, coalesce(r.updated_at, now()), v_caller_uid
    from jsonb_populate_recordset(null::public.maintenance_equipment_settings, v_rows) as r
    on conflict (id) do update set
      title = excluded.title,
      common_note = excluded.common_note,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maintenance_equipment_settings', v_count);
  end if;

  -- [3-3] maintenance_purchase_links (created_by 타 환경 UUID 안전 보정)
  v_rows := coalesce(p_payload -> 'maintenance_purchase_links', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    insert into public.maintenance_purchase_links (
      id, maintenance_id, maintenance_row_id, purchase_id, purchase_row_id,
      item_name, spec, used_qty, unit_price_snapshot,
      purchase_date_snapshot, vendor_snapshot,
      maintenance_date_snapshot, maintenance_equipment_snapshot, maintenance_title_snapshot,
      created_by, created_at
    )
    select
      r.id, r.maintenance_id, r.maintenance_row_id, r.purchase_id, r.purchase_row_id,
      r.item_name, r.spec, r.used_qty, r.unit_price_snapshot,
      r.purchase_date_snapshot, r.vendor_snapshot,
      r.maintenance_date_snapshot, r.maintenance_equipment_snapshot, r.maintenance_title_snapshot,
      case when exists (select 1 from auth.users u where u.id = r.created_by) then r.created_by else v_caller_uid end,
      coalesce(r.created_at, now())
    from jsonb_populate_recordset(null::public.maintenance_purchase_links, v_rows) as r
    on conflict (id) do update set
      maintenance_id = excluded.maintenance_id,
      maintenance_row_id = excluded.maintenance_row_id,
      purchase_id = excluded.purchase_id,
      purchase_row_id = excluded.purchase_row_id,
      item_name = excluded.item_name,
      spec = excluded.spec,
      used_qty = excluded.used_qty,
      unit_price_snapshot = excluded.unit_price_snapshot,
      purchase_date_snapshot = excluded.purchase_date_snapshot,
      vendor_snapshot = excluded.vendor_snapshot,
      maintenance_date_snapshot = excluded.maintenance_date_snapshot,
      maintenance_equipment_snapshot = excluded.maintenance_equipment_snapshot,
      maintenance_title_snapshot = excluded.maintenance_title_snapshot;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maintenance_purchase_links', v_count);
  end if;

  -- 4. 요청 건수와 실제 반영 건수 교차 검증 (불일치 시 예외 발생 → 전체 트랜잭션 자동 ROLLBACK)
  for v_key in select jsonb_object_keys(p_payload) loop
    v_expected_count := jsonb_array_length(p_payload -> v_key);
    if v_expected_count > 0 then
      v_actual_count := coalesce((v_applied ->> v_key)::integer, -1);
      if v_actual_count <> v_expected_count then
        raise exception 'restored row count mismatch for table %: expected %, actual %',
          v_key, v_expected_count, v_actual_count
          using errcode = 'P0001';
      end if;
    end if;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'applied', v_applied,
    'restored_by', v_caller_uid,
    'restored_at', now()
  );
end;
$$;

revoke all on function public.restore_erp_backup_atomic(jsonb) from public, anon;
grant execute on function public.restore_erp_backup_atomic(jsonb) to authenticated;
