-- ============================================================================
-- [검토 전용 SQL — 자동 마이그레이션 아님 / 운영 DB 미적용]
-- 파일 경로: supabase/review/restore_erp_backup_atomic_review.sql
-- 목적: 태명산업개발 ERP 34개 업무 테이블 전체 단일 트랜잭션 원자적 백업 복구 RPC
--       (2026-12-16 KST 운영 DB 메타데이터 대조표 기준 34개 테이블 전체 컬럼·타입 반영)
--
-- 핵심 안전장치:
-- 1. 서버 측 관리자 검증: auth.uid() + private.erp_is_approved() + 관리자 역할 이중 확인
-- 2. 허용된 34개 업무 테이블 및 테이블별 명시적 허용 컬럼 외 임의 입력 즉시 차단
-- 3. 누락된 키(기본값 보존)와 명시적 null 구분 (raw ? 'col' 검사)
-- 4. layout_hotspots.id (bigint GENERATED ALWAYS AS IDENTITY):
--    - OVERRIDING SYSTEM VALUE로 기존 ID 복원 + (page, device, name) 충돌 사전 검사
--    - 모든 테이블 검증 완료 후 시퀀스 setval 동기화 (롤백 시 시퀀스 비롤백 특성 고려)
-- 5. user_permissions 복원 시 별도 확인 옵션(allow_user_permissions_restore=true) 및
--    호출 관리자 포함 최소 1명 이상 관리자 유지 검증(관리자 잠금·권한 상승 방지)
-- 6. auth.users 참조 누락 정책(missing_auth_user_policy: 기본 'abort' / 선택 'nullify')
-- 7. 복구 트랜잭션에 한정된 배차 푸시 재발송 억제(set_config(..., true))
-- 8. 요청 건수 vs 실제 반영 건수 1:1 교차 검증, 불일치·오류 시 전체 자동 ROLLBACK
-- ============================================================================

create schema if not exists private;

create or replace function private.erp_assert_allowed_row_keys(
  p_table text,
  p_rows jsonb,
  p_allowed_cols text[]
)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_elem jsonb;
  v_col text;
begin
  for v_elem in select value from pg_catalog.jsonb_array_elements(p_rows) loop
    if jsonb_typeof(v_elem) <> 'object' then
      raise exception 'invalid row object in table %', p_table using errcode = '22023';
    end if;
    for v_col in select jsonb_object_keys(v_elem) loop
      if not (v_col = any(p_allowed_cols)) then
        raise exception 'disallowed column % in table %', v_col, p_table using errcode = '42703';
      end if;
    end loop;
  end loop;
end;
$$;

create or replace function private.erp_resolve_auth_user_ref(
  p_table text,
  p_col text,
  p_raw_uuid text,
  p_policy text
)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uuid uuid;
begin
  if nullif(btrim(coalesce(p_raw_uuid, '')), '') is null then
    return null;
  end if;
  v_uuid := btrim(p_raw_uuid)::uuid;
  if exists (select 1 from auth.users u where u.id = v_uuid) then
    return v_uuid;
  end if;
  if lower(coalesce(p_policy, 'abort')) = 'nullify' then
    return null;
  end if;
  raise exception 'missing auth.users reference in %.%: % (set missing_auth_user_policy=nullify to map to NULL)',
    p_table, p_col, v_uuid using errcode = '23503';
end;
$$;

create or replace function private.erp_json_text_array(p_val jsonb)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select case
    when p_val is null or jsonb_typeof(p_val) = 'null' then null
    when jsonb_typeof(p_val) = 'array' then coalesce(array(select jsonb_array_elements_text(p_val)), array[]::text[])
    else null
  end;
$$;

revoke all on function private.erp_assert_allowed_row_keys(text, jsonb, text[]) from public, anon, authenticated;
revoke all on function private.erp_resolve_auth_user_ref(text, text, text, text) from public, anon, authenticated;
revoke all on function private.erp_json_text_array(jsonb) from public, anon, authenticated;

create or replace function public.restore_erp_backup_atomic(
  p_payload jsonb,
  p_options jsonb default '{}'::jsonb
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
  v_is_approved boolean := false;
  v_allow_user_perm boolean := coalesce((p_options ->> 'allow_user_permissions_restore')::boolean, false);
  v_auth_policy text := lower(coalesce(nullif(btrim(p_options ->> 'missing_auth_user_policy'), ''), 'abort'));
  v_allowed_tables constant text[] := array[
    'vendors', 'warehouse_groups', 'warehouses', 'items', 'layout_hotspots',
    'maintenance_equipment_items', 'maintenance_equipment_history', 'maintenance_equipment_settings',
    'purchases', 'maints', 'maintenance_purchase_links',
    'card_uses', 'permit_renewals', 'vendor_accounts',
    'receipt_photos', 'maintenance_photos', 'maintenance_schedules',
    'update_notices', 'site_notices', 'user_permissions',
    'activity_logs', 'deleted_records',
    'fuel_master_options', 'fuel_records',
    'dispatch_customers', 'dispatch_locations', 'dispatch_items',
    'dispatch_vehicles', 'dispatch_drivers', 'dispatch_orders',
    'dispatch_order_vehicles', 'dispatch_trips', 'dispatch_trip_locations', 'dispatch_trip_corrections'
  ];
  v_key text;
  v_rows jsonb;
  v_applied jsonb := '{}'::jsonb;
  v_count integer;
  v_expected_count integer;
  v_actual_count integer;
  v_conflict text;
  v_caller_still_admin boolean;
  v_admin_count integer;
  v_hotspot_restored boolean := false;
  v_hotspot_seq text;
begin
  -- 1. 서버 측 관리자 권한 엄격 검증
  if v_caller_uid is null then
    raise exception 'unauthorized: authentication required' using errcode = '42501';
  end if;

  if v_auth_policy not in ('abort', 'nullify') then
    raise exception 'invalid missing_auth_user_policy: % (allowed: abort, nullify)', v_auth_policy using errcode = '22023';
  end if;

  begin
    select private.erp_is_approved() into v_is_approved;
  exception when undefined_function then
    v_is_approved := true;
  end;

  select (
    v_is_approved and (
      exists (select 1 from public.dispatch_admin_users a where a.user_id = v_caller_uid)
      or exists (
        select 1 from public.user_permissions p
        where lower(trim(p.email)) = v_caller_email and lower(p.role) = 'admin'
      )
    )
  ) into v_is_admin;

  if not v_is_admin then
    raise exception 'forbidden: approved admin role required for backup restore' using errcode = '42501';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'invalid payload: json object expected' using errcode = '22023';
  end if;

  -- 2. 허용 34개 테이블 외 키(dispatch_push_*, dispatch_admin_users 등) 및 비배열 차단
  for v_key in select jsonb_object_keys(p_payload) loop
    if not (v_key = any(v_allowed_tables)) then
      raise exception 'disallowed table in backup payload: %', v_key using errcode = '42501';
    end if;
    if jsonb_typeof(p_payload -> v_key) <> 'array' then
      raise exception 'invalid table rows (array expected): %', v_key using errcode = '22023';
    end if;
  end loop;

  -- user_permissions 복원은 별도 명시 확인 옵션 필수 (권한 상승·관리자 잠금 방지)
  if jsonb_array_length(coalesce(p_payload -> 'user_permissions', '[]'::jsonb)) > 0 and not v_allow_user_perm then
    raise exception 'user_permissions restore requires explicit confirmation option (allow_user_permissions_restore=true)'
      using errcode = '42501';
  end if;

  -- 복구 트랜잭션 내부에서만 배차 푸시 재발송 억제 및 row_version 자동 증가 보류 (COMMIT/ROLLBACK 시 자동 해제)
  perform pg_catalog.set_config('erp.suppress_dispatch_push', 'on', true);
  perform pg_catalog.set_config('erp.in_atomic_restore', 'on', true);

  -- ==========================================================================
  -- 3. 34개 테이블 FK 위상 순서대로 명시적 컬럼·타입 기반 단일 트랜잭션 복구
  -- ==========================================================================

  -- [01] vendors
  v_rows := coalesce(p_payload -> 'vendors', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('vendors', v_rows, array['id','code','name','owner','phone','mobile','address','address_detail']);
    insert into public.vendors (id, code, name, owner, phone, mobile, address, address_detail)
    select r ->> 'id', r ->> 'code', r ->> 'name', r ->> 'owner', r ->> 'phone', r ->> 'mobile', r ->> 'address', r ->> 'address_detail'
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      code = excluded.code, name = excluded.name, owner = excluded.owner,
      phone = excluded.phone, mobile = excluded.mobile, address = excluded.address, address_detail = excluded.address_detail;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('vendors', v_count);
  end if;

  -- [02] warehouse_groups
  v_rows := coalesce(p_payload -> 'warehouse_groups', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('warehouse_groups', v_rows, array['id','code','name']);
    insert into public.warehouse_groups (id, code, name)
    select r ->> 'id', r ->> 'code', r ->> 'name'
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set code = excluded.code, name = excluded.name;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('warehouse_groups', v_count);
  end if;

  -- [03] warehouses ("group" 예약어 인용 필수)
  v_rows := coalesce(p_payload -> 'warehouses', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('warehouses', v_rows, array['id','code','group','name']);
    insert into public.warehouses (id, code, "group", name)
    select r ->> 'id', r ->> 'code', r ->> 'group', r ->> 'name'
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set code = excluded.code, "group" = excluded."group", name = excluded.name;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('warehouses', v_count);
  end if;

  -- [04] items
  v_rows := coalesce(p_payload -> 'items', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('items', v_rows, array['id','code','name','spec','unit','price']);
    insert into public.items (id, code, name, spec, unit, price)
    select r ->> 'id', r ->> 'code', r ->> 'name', r ->> 'spec', r ->> 'unit', nullif(r ->> 'price', '')::numeric
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      code = excluded.code, name = excluded.name, spec = excluded.spec, unit = excluded.unit, price = excluded.price;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('items', v_count);
  end if;

  -- [05] layout_hotspots (id bigint GENERATED ALWAYS AS IDENTITY → OVERRIDING SYSTEM VALUE)
  v_rows := coalesce(p_payload -> 'layout_hotspots', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('layout_hotspots', v_rows, array['id','page','device','name','left','top','width','height','updated_at']);
    -- 복구 중 동시 INSERT로 인한 IDENTITY 시퀀스 충돌 방지
    lock table public.layout_hotspots in share row exclusive mode;
    -- (page, device, name) UNIQUE 충돌 사전 검사 (다른 id와 충돌 차단)
    select format('(%s, %s, %s): existing=%s vs incoming=%s', h.page, h.device, h.name, h.id, (r ->> 'id'))
    into v_conflict
    from pg_catalog.jsonb_array_elements(v_rows) as r
    join public.layout_hotspots h
      on h.page = (r ->> 'page') and h.device = (r ->> 'device') and h.name = (r ->> 'name')
     and h.id <> (r ->> 'id')::bigint
    limit 1;
    if found then
      raise exception 'unique_conflict on layout_hotspots(page,device,name): %', v_conflict using errcode = '23505';
    end if;

    insert into public.layout_hotspots (id, page, device, name, "left", top, width, height, updated_at)
    overriding system value
    select
      (r ->> 'id')::bigint,
      r ->> 'page',
      r ->> 'device',
      r ->> 'name',
      case when r ? 'left' then (r ->> 'left')::numeric else 0 end,
      case when r ? 'top' then (r ->> 'top')::numeric else 0 end,
      case when r ? 'width' then (r ->> 'width')::numeric else 0 end,
      case when r ? 'height' then (r ->> 'height')::numeric else 0 end,
      case when r ? 'updated_at' then nullif(r ->> 'updated_at', '')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      page = excluded.page, device = excluded.device, name = excluded.name,
      "left" = excluded."left", top = excluded.top, width = excluded.width, height = excluded.height,
      updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('layout_hotspots', v_count);
    v_hotspot_restored := true;
  end if;

  -- [06] maintenance_equipment_items (운영 DB 실제 컬럼 20개 정확 반영)
  v_rows := coalesce(p_payload -> 'maintenance_equipment_items', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('maintenance_equipment_items', v_rows, array[
      'id','category','name','spec','dimensions','bearing','rollers','notes',
      'shared_note_key','warehouse_id','sort_order','cycle_method','cycle_intervals',
      'fixed_cycle_days','baseline_cycle_days','expected_override','source_key',
      'created_at','updated_at','updated_by'
    ]);
    insert into public.maintenance_equipment_items (
      id, category, name, spec, dimensions, bearing, rollers, notes,
      shared_note_key, warehouse_id, sort_order, cycle_method, cycle_intervals,
      fixed_cycle_days, baseline_cycle_days, expected_override, source_key,
      created_at, updated_at, updated_by
    )
    select
      r ->> 'id',
      r ->> 'category',
      r ->> 'name',
      case when r ? 'spec' then r ->> 'spec' else '' end,
      case when r ? 'dimensions' then r ->> 'dimensions' else '' end,
      case when r ? 'bearing' then r ->> 'bearing' else '' end,
      case when r ? 'rollers' then r ->> 'rollers' else '' end,
      case when r ? 'notes' then r ->> 'notes' else '' end,
      r ->> 'shared_note_key',
      nullif(r ->> 'warehouse_id', ''),
      case when r ? 'sort_order' then (r ->> 'sort_order')::integer else 0 end,
      case when r ? 'cycle_method' then r ->> 'cycle_method' else 'none' end,
      case when r ? 'cycle_intervals' then (r ->> 'cycle_intervals')::integer else 3 end,
      nullif(r ->> 'fixed_cycle_days', '')::numeric(12,4),
      nullif(r ->> 'baseline_cycle_days', '')::numeric(12,4),
      nullif(r ->> 'expected_override', '')::date,
      nullif(r ->> 'source_key', ''),
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end,
      private.erp_resolve_auth_user_ref('maintenance_equipment_items', 'updated_by', r ->> 'updated_by', v_auth_policy)
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      category = excluded.category, name = excluded.name, spec = excluded.spec,
      dimensions = excluded.dimensions, bearing = excluded.bearing, rollers = excluded.rollers,
      notes = excluded.notes, shared_note_key = excluded.shared_note_key, warehouse_id = excluded.warehouse_id,
      sort_order = excluded.sort_order, cycle_method = excluded.cycle_method, cycle_intervals = excluded.cycle_intervals,
      fixed_cycle_days = excluded.fixed_cycle_days, baseline_cycle_days = excluded.baseline_cycle_days,
      expected_override = excluded.expected_override, source_key = excluded.source_key,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maintenance_equipment_items', v_count);
  end if;

  -- [07] maintenance_equipment_history
  v_rows := coalesce(p_payload -> 'maintenance_equipment_history', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('maintenance_equipment_history', v_rows, array[
      'id','equipment_item_id','work_date','date_text','vendor_label','work_detail',
      'work_type','cost','cycle_included','source_rank','source_key','created_at','updated_at','updated_by'
    ]);
    insert into public.maintenance_equipment_history (
      id, equipment_item_id, work_date, date_text, vendor_label, work_detail,
      work_type, cost, cycle_included, source_rank, source_key, created_at, updated_at, updated_by
    )
    select
      r ->> 'id',
      r ->> 'equipment_item_id',
      nullif(r ->> 'work_date', '')::date,
      case when r ? 'date_text' then r ->> 'date_text' else '' end,
      case when r ? 'vendor_label' then r ->> 'vendor_label' else '' end,
      case when r ? 'work_detail' then r ->> 'work_detail' else '' end,
      case when r ? 'work_type' then r ->> 'work_type' else 'legacy' end,
      nullif(r ->> 'cost', '')::numeric(18,2),
      case when r ? 'cycle_included' then (r ->> 'cycle_included')::boolean else false end,
      case when r ? 'source_rank' then (r ->> 'source_rank')::integer else 0 end,
      nullif(r ->> 'source_key', ''),
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end,
      private.erp_resolve_auth_user_ref('maintenance_equipment_history', 'updated_by', r ->> 'updated_by', v_auth_policy)
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      equipment_item_id = excluded.equipment_item_id, work_date = excluded.work_date, date_text = excluded.date_text,
      vendor_label = excluded.vendor_label, work_detail = excluded.work_detail, work_type = excluded.work_type,
      cost = excluded.cost, cycle_included = excluded.cycle_included, source_rank = excluded.source_rank,
      source_key = excluded.source_key, updated_at = excluded.updated_at, updated_by = excluded.updated_by;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maintenance_equipment_history', v_count);
  end if;

  -- [08] maintenance_equipment_settings
  v_rows := coalesce(p_payload -> 'maintenance_equipment_settings', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('maintenance_equipment_settings', v_rows, array['id','title','common_note','updated_at','updated_by']);
    insert into public.maintenance_equipment_settings (id, title, common_note, updated_at, updated_by)
    select
      r ->> 'id',
      case when r ? 'title' then r ->> 'title' else '파쇄설비현황' end,
      case when r ? 'common_note' then r ->> 'common_note' else '' end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end,
      private.erp_resolve_auth_user_ref('maintenance_equipment_settings', 'updated_by', r ->> 'updated_by', v_auth_policy)
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      title = excluded.title, common_note = excluded.common_note, updated_at = excluded.updated_at, updated_by = excluded.updated_by;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maintenance_equipment_settings', v_count);
  end if;

  -- [09] purchases (supplytotal / vattotal / itemsummary 소문자)
  v_rows := coalesce(p_payload -> 'purchases', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('purchases', v_rows, array[
      'id','date','vendor','warehouse','rows','supplytotal','vattotal','total','itemsummary',
      'image_url','image_urls','tax_invoice_received','payment_status','paid_date','receipt_status','received_date','row_version'
    ]);
    insert into public.purchases (
      id, date, vendor, warehouse, rows, supplytotal, vattotal, total, itemsummary,
      image_url, image_urls, tax_invoice_received, payment_status, paid_date, receipt_status, received_date
    )
    select
      r ->> 'id', r ->> 'date', r ->> 'vendor', r ->> 'warehouse',
      r -> 'rows',
      nullif(r ->> 'supplytotal', '')::numeric,
      nullif(r ->> 'vattotal', '')::numeric,
      nullif(r ->> 'total', '')::numeric,
      r ->> 'itemsummary',
      r ->> 'image_url',
      case when r ? 'image_urls' then private.erp_json_text_array(r -> 'image_urls') else array[]::text[] end,
      case when r ? 'tax_invoice_received' then (r ->> 'tax_invoice_received')::boolean else false end,
      case when r ? 'payment_status' then r ->> 'payment_status' else 'unpaid' end,
      nullif(r ->> 'paid_date', '')::date,
      case when r ? 'receipt_status' then r ->> 'receipt_status' else 'unknown' end,
      nullif(r ->> 'received_date', '')::date
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      date = excluded.date, vendor = excluded.vendor, warehouse = excluded.warehouse, rows = excluded.rows,
      supplytotal = excluded.supplytotal, vattotal = excluded.vattotal, total = excluded.total, itemsummary = excluded.itemsummary,
      image_url = excluded.image_url, image_urls = excluded.image_urls,
      tax_invoice_received = excluded.tax_invoice_received, payment_status = excluded.payment_status,
      paid_date = excluded.paid_date, receipt_status = excluded.receipt_status, received_date = excluded.received_date;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('purchases', v_count);
  end if;

  -- [10] maints ("supplyTotal" / "vatTotal" 카멜케이스)
  v_rows := coalesce(p_payload -> 'maints', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('maints', v_rows, array[
      'id','date','warehouse','manager','title','detail','cost','items',
      'supplyTotal','vatTotal','total','image_url','image_urls',
      'equipment_item_id','equipment_work_type','equipment_vendor','equipment_cycle_included','row_version'
    ]);
    insert into public.maints (
      id, date, warehouse, manager, title, detail, cost, items,
      "supplyTotal", "vatTotal", total, image_url, image_urls,
      equipment_item_id, equipment_work_type, equipment_vendor, equipment_cycle_included
    )
    select
      r ->> 'id', r ->> 'date', r ->> 'warehouse', r ->> 'manager', r ->> 'title', r ->> 'detail',
      nullif(r ->> 'cost', '')::numeric,
      r -> 'items',
      case when r ? 'supplyTotal' then nullif(r ->> 'supplyTotal', '')::numeric else 0 end,
      case when r ? 'vatTotal' then nullif(r ->> 'vatTotal', '')::numeric else 0 end,
      case when r ? 'total' then nullif(r ->> 'total', '')::numeric else 0 end,
      r ->> 'image_url',
      private.erp_json_text_array(r -> 'image_urls'),
      nullif(r ->> 'equipment_item_id', ''),
      nullif(r ->> 'equipment_work_type', ''),
      case when r ? 'equipment_vendor' then r ->> 'equipment_vendor' else '' end,
      case when r ? 'equipment_cycle_included' then (r ->> 'equipment_cycle_included')::boolean else false end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      date = excluded.date, warehouse = excluded.warehouse, manager = excluded.manager,
      title = excluded.title, detail = excluded.detail, cost = excluded.cost, items = excluded.items,
      "supplyTotal" = excluded."supplyTotal", "vatTotal" = excluded."vatTotal", total = excluded.total,
      image_url = excluded.image_url, image_urls = excluded.image_urls,
      equipment_item_id = excluded.equipment_item_id, equipment_work_type = excluded.equipment_work_type,
      equipment_vendor = excluded.equipment_vendor, equipment_cycle_included = excluded.equipment_cycle_included;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maints', v_count);
  end if;

  -- [11] maintenance_purchase_links
  v_rows := coalesce(p_payload -> 'maintenance_purchase_links', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('maintenance_purchase_links', v_rows, array[
      'id','maintenance_id','maintenance_row_id','purchase_id','purchase_row_id',
      'item_name','spec','used_qty','unit_price_snapshot','purchase_date_snapshot',
      'vendor_snapshot','maintenance_date_snapshot','maintenance_equipment_snapshot',
      'maintenance_title_snapshot','created_by','created_at'
    ]);
    insert into public.maintenance_purchase_links (
      id, maintenance_id, maintenance_row_id, purchase_id, purchase_row_id,
      item_name, spec, used_qty, unit_price_snapshot, purchase_date_snapshot,
      vendor_snapshot, maintenance_date_snapshot, maintenance_equipment_snapshot,
      maintenance_title_snapshot, created_by, created_at
    )
    select
      case when r ? 'id' and nullif(r ->> 'id', '') is not null then (r ->> 'id')::uuid else gen_random_uuid() end,
      r ->> 'maintenance_id', r ->> 'maintenance_row_id', r ->> 'purchase_id', r ->> 'purchase_row_id',
      case when r ? 'item_name' then r ->> 'item_name' else '' end,
      case when r ? 'spec' then r ->> 'spec' else '' end,
      (r ->> 'used_qty')::numeric(14,3),
      case when r ? 'unit_price_snapshot' then (r ->> 'unit_price_snapshot')::numeric(18,2) else 0 end,
      case when r ? 'purchase_date_snapshot' then r ->> 'purchase_date_snapshot' else '' end,
      case when r ? 'vendor_snapshot' then r ->> 'vendor_snapshot' else '' end,
      case when r ? 'maintenance_date_snapshot' then r ->> 'maintenance_date_snapshot' else '' end,
      case when r ? 'maintenance_equipment_snapshot' then r ->> 'maintenance_equipment_snapshot' else '' end,
      case when r ? 'maintenance_title_snapshot' then r ->> 'maintenance_title_snapshot' else '' end,
      private.erp_resolve_auth_user_ref('maintenance_purchase_links', 'created_by', r ->> 'created_by', v_auth_policy),
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      maintenance_id = excluded.maintenance_id, maintenance_row_id = excluded.maintenance_row_id,
      purchase_id = excluded.purchase_id, purchase_row_id = excluded.purchase_row_id,
      item_name = excluded.item_name, spec = excluded.spec, used_qty = excluded.used_qty,
      unit_price_snapshot = excluded.unit_price_snapshot, purchase_date_snapshot = excluded.purchase_date_snapshot,
      vendor_snapshot = excluded.vendor_snapshot, maintenance_date_snapshot = excluded.maintenance_date_snapshot,
      maintenance_equipment_snapshot = excluded.maintenance_equipment_snapshot,
      maintenance_title_snapshot = excluded.maintenance_title_snapshot;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maintenance_purchase_links', v_count);
  end if;

  -- [12] card_uses
  v_rows := coalesce(p_payload -> 'card_uses', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('card_uses', v_rows, array['id','date','user_name','place','amount','memo','image_url','created_at','image_urls']);
    insert into public.card_uses (id, date, user_name, place, amount, memo, image_url, created_at, image_urls)
    select
      r ->> 'id', r ->> 'date', r ->> 'user_name', r ->> 'place',
      case when r ? 'amount' then nullif(r ->> 'amount', '')::numeric else 0 end,
      r ->> 'memo', r ->> 'image_url',
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end,
      private.erp_json_text_array(r -> 'image_urls')
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      date = excluded.date, user_name = excluded.user_name, place = excluded.place,
      amount = excluded.amount, memo = excluded.memo, image_url = excluded.image_url, image_urls = excluded.image_urls;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('card_uses', v_count);
  end if;

  -- [13] permit_renewals
  v_rows := coalesce(p_payload -> 'permit_renewals', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('permit_renewals', v_rows, array['id','company','title','agency','contact','expiry_date','check_note','memo','cycle','status','document_urls','created_at','updated_at']);
    insert into public.permit_renewals (id, company, title, agency, contact, expiry_date, check_note, memo, cycle, status, document_urls, created_at, updated_at)
    select
      r ->> 'id', r ->> 'company', r ->> 'title', r ->> 'agency', r ->> 'contact',
      nullif(r ->> 'expiry_date', '')::date, r ->> 'check_note', r ->> 'memo', r ->> 'cycle',
      case when r ? 'status' then r ->> 'status' else '유효' end,
      private.erp_json_text_array(r -> 'document_urls'),
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end,
      case when r ? 'updated_at' then nullif(r ->> 'updated_at', '')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      company = excluded.company, title = excluded.title, agency = excluded.agency, contact = excluded.contact,
      expiry_date = excluded.expiry_date, check_note = excluded.check_note, memo = excluded.memo,
      cycle = excluded.cycle, status = excluded.status, document_urls = excluded.document_urls, updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('permit_renewals', v_count);
  end if;

  -- [14] vendor_accounts
  v_rows := coalesce(p_payload -> 'vendor_accounts', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('vendor_accounts', v_rows, array['id','vendor_name','bank_code','bank_name','account_name','account_number','memo','created_at','updated_at','customer_display_name']);
    insert into public.vendor_accounts (id, vendor_name, bank_code, bank_name, account_name, account_number, memo, created_at, updated_at, customer_display_name)
    select
      r ->> 'id', r ->> 'vendor_name', r ->> 'bank_code', r ->> 'bank_name', r ->> 'account_name',
      r ->> 'account_number', r ->> 'memo',
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end,
      case when r ? 'updated_at' then nullif(r ->> 'updated_at', '')::timestamptz else now() end,
      r ->> 'customer_display_name'
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      vendor_name = excluded.vendor_name, bank_code = excluded.bank_code, bank_name = excluded.bank_name,
      account_name = excluded.account_name, account_number = excluded.account_number, memo = excluded.memo,
      updated_at = excluded.updated_at, customer_display_name = excluded.customer_display_name;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('vendor_accounts', v_count);
  end if;

  -- [15] receipt_photos
  v_rows := coalesce(p_payload -> 'receipt_photos', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('receipt_photos', v_rows, array['id','receipt_date','vendor_name','memo','image_urls','created_by','is_processed','created_at']);
    insert into public.receipt_photos (id, receipt_date, vendor_name, memo, image_urls, created_by, is_processed, created_at)
    select
      r ->> 'id', (r ->> 'receipt_date')::date, r ->> 'vendor_name', r ->> 'memo',
      case when r ? 'image_urls' then private.erp_json_text_array(r -> 'image_urls') else array[]::text[] end,
      r ->> 'created_by',
      case when r ? 'is_processed' then (r ->> 'is_processed')::boolean else false end,
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      receipt_date = excluded.receipt_date, vendor_name = excluded.vendor_name, memo = excluded.memo,
      image_urls = excluded.image_urls, created_by = excluded.created_by, is_processed = excluded.is_processed;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('receipt_photos', v_count);
  end if;

  -- [16] maintenance_photos
  v_rows := coalesce(p_payload -> 'maintenance_photos', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('maintenance_photos', v_rows, array['id','maint_date','equipment_name','memo','image_urls','created_by','is_processed','is_urgent','created_at']);
    insert into public.maintenance_photos (id, maint_date, equipment_name, memo, image_urls, created_by, is_processed, is_urgent, created_at)
    select
      r ->> 'id', (r ->> 'maint_date')::date, r ->> 'equipment_name', r ->> 'memo',
      case when r ? 'image_urls' then private.erp_json_text_array(r -> 'image_urls') else array[]::text[] end,
      r ->> 'created_by',
      case when r ? 'is_processed' then (r ->> 'is_processed')::boolean else false end,
      case when r ? 'is_urgent' then (r ->> 'is_urgent')::boolean else false end,
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      maint_date = excluded.maint_date, equipment_name = excluded.equipment_name, memo = excluded.memo,
      image_urls = excluded.image_urls, created_by = excluded.created_by,
      is_processed = excluded.is_processed, is_urgent = excluded.is_urgent;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maintenance_photos', v_count);
  end if;

  -- [17] maintenance_schedules
  v_rows := coalesce(p_payload -> 'maintenance_schedules', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('maintenance_schedules', v_rows, array['id','schedule_date','equipment_name','work_detail','worker_name','priority','status','memo','created_at','updated_at']);
    insert into public.maintenance_schedules (id, schedule_date, equipment_name, work_detail, worker_name, priority, status, memo, created_at, updated_at)
    select
      r ->> 'id', (r ->> 'schedule_date')::date, r ->> 'equipment_name', r ->> 'work_detail', r ->> 'worker_name',
      case when r ? 'priority' then r ->> 'priority' else '보통' end,
      case when r ? 'status' then r ->> 'status' else '예정' end,
      r ->> 'memo',
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end,
      case when r ? 'updated_at' then nullif(r ->> 'updated_at', '')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      schedule_date = excluded.schedule_date, equipment_name = excluded.equipment_name, work_detail = excluded.work_detail,
      worker_name = excluded.worker_name, priority = excluded.priority, status = excluded.status, memo = excluded.memo,
      updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('maintenance_schedules', v_count);
  end if;

  -- [18] update_notices
  v_rows := coalesce(p_payload -> 'update_notices', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('update_notices', v_rows, array['id','notice_date','content','is_active','created_at','updated_at']);
    insert into public.update_notices (id, notice_date, content, is_active, created_at, updated_at)
    select
      r ->> 'id', (r ->> 'notice_date')::date, r ->> 'content',
      case when r ? 'is_active' then (r ->> 'is_active')::boolean else true end,
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end,
      case when r ? 'updated_at' then nullif(r ->> 'updated_at', '')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      notice_date = excluded.notice_date, content = excluded.content, is_active = excluded.is_active, updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('update_notices', v_count);
  end if;

  -- [19] site_notices
  v_rows := coalesce(p_payload -> 'site_notices', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('site_notices', v_rows, array['id','notice_date','title','content','priority','is_active','created_at','updated_at','target_roles','target_emails']);
    insert into public.site_notices (id, notice_date, title, content, priority, is_active, created_at, updated_at, target_roles, target_emails)
    select
      r ->> 'id',
      case when r ? 'notice_date' then nullif(r ->> 'notice_date', '')::date else current_date end,
      r ->> 'title', r ->> 'content',
      case when r ? 'priority' then r ->> 'priority' else 'normal' end,
      case when r ? 'is_active' then (r ->> 'is_active')::boolean else true end,
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end,
      case when r ? 'updated_at' then nullif(r ->> 'updated_at', '')::timestamptz else now() end,
      case when r ? 'target_roles' then private.erp_json_text_array(r -> 'target_roles') else array[]::text[] end,
      case when r ? 'target_emails' then private.erp_json_text_array(r -> 'target_emails') else array[]::text[] end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      notice_date = excluded.notice_date, title = excluded.title, content = excluded.content,
      priority = excluded.priority, is_active = excluded.is_active, updated_at = excluded.updated_at,
      target_roles = excluded.target_roles, target_emails = excluded.target_emails;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('site_notices', v_count);
  end if;

  -- [20] user_permissions (관리자 잠금 방지 검증 포함)
  v_rows := coalesce(p_payload -> 'user_permissions', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('user_permissions', v_rows, array['id','email','role','permissions','created_at','updated_at']);
    insert into public.user_permissions (id, email, role, permissions, created_at, updated_at)
    select
      r ->> 'id', r ->> 'email',
      case when r ? 'role' then r ->> 'role' else 'field' end,
      case when r ? 'permissions' then r -> 'permissions' else '{}'::jsonb end,
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end,
      case when r ? 'updated_at' then nullif(r ->> 'updated_at', '')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      email = excluded.email, role = excluded.role, permissions = excluded.permissions, updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('user_permissions', v_count);

    -- 복원 후 관리자 잠금 방지 검증
    select count(*) into v_admin_count from public.user_permissions where lower(role) = 'admin';
    select (
      exists (select 1 from public.dispatch_admin_users a where a.user_id = v_caller_uid)
      or exists (select 1 from public.user_permissions p where lower(trim(p.email)) = v_caller_email and lower(p.role) = 'admin')
    ) into v_caller_still_admin;
    if v_admin_count = 0 or not v_caller_still_admin then
      raise exception 'admin_lockout_blocked: user_permissions 복원 결과 관리자 계정이 잠겨 전체 복구를 롤백했습니다.'
        using errcode = '42501';
    end if;
  end if;

  -- [21] activity_logs
  v_rows := coalesce(p_payload -> 'activity_logs', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('activity_logs', v_rows, array['id','module','action','target_id','target_title','detail','user_email','user_role','created_at']);
    insert into public.activity_logs (id, module, action, target_id, target_title, detail, user_email, user_role, created_at)
    select
      r ->> 'id', r ->> 'module', r ->> 'action', r ->> 'target_id', r ->> 'target_title',
      r ->> 'detail', r ->> 'user_email', r ->> 'user_role',
      case when r ? 'created_at' then nullif(r ->> 'created_at', '')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      module = excluded.module, action = excluded.action, target_id = excluded.target_id,
      target_title = excluded.target_title, detail = excluded.detail,
      user_email = excluded.user_email, user_role = excluded.user_role;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('activity_logs', v_count);
  end if;

  -- [22] deleted_records
  v_rows := coalesce(p_payload -> 'deleted_records', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('deleted_records', v_rows, array['id','source_table','module','record_id','title','detail','data','deleted_by','deleted_at']);
    insert into public.deleted_records (id, source_table, module, record_id, title, detail, data, deleted_by, deleted_at)
    select
      r ->> 'id', r ->> 'source_table', r ->> 'module', r ->> 'record_id',
      r ->> 'title', r ->> 'detail', r -> 'data', r ->> 'deleted_by',
      case when r ? 'deleted_at' then nullif(r ->> 'deleted_at', '')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      source_table = excluded.source_table, module = excluded.module, record_id = excluded.record_id,
      title = excluded.title, detail = excluded.detail, data = excluded.data,
      deleted_by = excluded.deleted_by, deleted_at = excluded.deleted_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('deleted_records', v_count);
  end if;

  -- [23] fuel_master_options
  v_rows := coalesce(p_payload -> 'fuel_master_options', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('fuel_master_options', v_rows, array['id','category','name','is_active','created_at','updated_at']);
    insert into public.fuel_master_options (id, category, name, is_active, created_at, updated_at)
    select
      case when r ? 'id' and nullif(r ->> 'id', '') is not null then (r ->> 'id')::uuid else gen_random_uuid() end,
      r ->> 'category', r ->> 'name',
      case when r ? 'is_active' then (r ->> 'is_active')::boolean else true end,
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      category = excluded.category, name = excluded.name, is_active = excluded.is_active, updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('fuel_master_options', v_count);
  end if;

  -- [24] fuel_records
  v_rows := coalesce(p_payload -> 'fuel_records', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('fuel_records', v_rows, array[
      'id','fuel_date','site_name','product_name','vehicle_number','usage_count','quantity',
      'line_amount','unit_price','supply_amount','vat_amount','total_amount','station_name',
      'source_file','source_fingerprint','memo','created_at','updated_at',
      'receipt_path','receipt_name','receipt_mime_type','receipt_uploaded_at'
    ]);
    insert into public.fuel_records (
      id, fuel_date, site_name, product_name, vehicle_number, usage_count, quantity,
      line_amount, unit_price, supply_amount, vat_amount, total_amount, station_name,
      source_file, source_fingerprint, memo, created_at, updated_at,
      receipt_path, receipt_name, receipt_mime_type, receipt_uploaded_at
    )
    select
      case when r ? 'id' and nullif(r ->> 'id', '') is not null then (r ->> 'id')::uuid else gen_random_uuid() end,
      (r ->> 'fuel_date')::date,
      case when r ? 'site_name' then r ->> 'site_name' else '' end,
      case when r ? 'product_name' then r ->> 'product_name' else '' end,
      r ->> 'vehicle_number',
      case when r ? 'usage_count' then (r ->> 'usage_count')::integer else 1 end,
      case when r ? 'quantity' then (r ->> 'quantity')::numeric(14,3) else 0 end,
      case when r ? 'line_amount' then (r ->> 'line_amount')::numeric(16,2) else 0 end,
      case when r ? 'unit_price' then (r ->> 'unit_price')::numeric(16,3) else 0 end,
      case when r ? 'supply_amount' then (r ->> 'supply_amount')::numeric(16,2) else 0 end,
      case when r ? 'vat_amount' then (r ->> 'vat_amount')::numeric(16,2) else 0 end,
      case when r ? 'total_amount' then (r ->> 'total_amount')::numeric(16,2) else 0 end,
      case when r ? 'station_name' then r ->> 'station_name' else '' end,
      r ->> 'source_file',
      nullif(r ->> 'source_fingerprint', ''),
      case when r ? 'memo' then r ->> 'memo' else '' end,
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end,
      r ->> 'receipt_path', r ->> 'receipt_name', r ->> 'receipt_mime_type',
      nullif(r ->> 'receipt_uploaded_at', '')::timestamptz
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      fuel_date = excluded.fuel_date, site_name = excluded.site_name, product_name = excluded.product_name,
      vehicle_number = excluded.vehicle_number, usage_count = excluded.usage_count, quantity = excluded.quantity,
      line_amount = excluded.line_amount, unit_price = excluded.unit_price, supply_amount = excluded.supply_amount,
      vat_amount = excluded.vat_amount, total_amount = excluded.total_amount, station_name = excluded.station_name,
      source_file = excluded.source_file, source_fingerprint = excluded.source_fingerprint, memo = excluded.memo,
      updated_at = excluded.updated_at, receipt_path = excluded.receipt_path, receipt_name = excluded.receipt_name,
      receipt_mime_type = excluded.receipt_mime_type, receipt_uploaded_at = excluded.receipt_uploaded_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('fuel_records', v_count);
  end if;

  -- [25] dispatch_customers
  v_rows := coalesce(p_payload -> 'dispatch_customers', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_customers', v_rows, array['id','name','active','memo','created_at','updated_at']);
    insert into public.dispatch_customers (id, name, active, memo, created_at, updated_at)
    select
      r ->> 'id', r ->> 'name',
      case when r ? 'active' then (r ->> 'active')::boolean else true end,
      case when r ? 'memo' then r ->> 'memo' else '' end,
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set name = excluded.name, active = excluded.active, memo = excluded.memo, updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_customers', v_count);
  end if;

  -- [26] dispatch_locations
  v_rows := coalesce(p_payload -> 'dispatch_locations', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_locations', v_rows, array['id','name','location_type','active','memo','created_at','updated_at']);
    insert into public.dispatch_locations (id, name, location_type, active, memo, created_at, updated_at)
    select
      r ->> 'id', r ->> 'name',
      case when r ? 'location_type' then r ->> 'location_type' else '공용' end,
      case when r ? 'active' then (r ->> 'active')::boolean else true end,
      case when r ? 'memo' then r ->> 'memo' else '' end,
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      name = excluded.name, location_type = excluded.location_type, active = excluded.active,
      memo = excluded.memo, updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_locations', v_count);
  end if;

  -- [27] dispatch_items
  v_rows := coalesce(p_payload -> 'dispatch_items', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_items', v_rows, array['id','name','active','memo','created_at','updated_at']);
    insert into public.dispatch_items (id, name, active, memo, created_at, updated_at)
    select
      r ->> 'id', r ->> 'name',
      case when r ? 'active' then (r ->> 'active')::boolean else true end,
      case when r ? 'memo' then r ->> 'memo' else '' end,
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set name = excluded.name, active = excluded.active, memo = excluded.memo, updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_items', v_count);
  end if;

  -- [28] dispatch_vehicles
  v_rows := coalesce(p_payload -> 'dispatch_vehicles', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_vehicles', v_rows, array['id','vehicle_number','active','memo','created_at','updated_at','company_name']);
    insert into public.dispatch_vehicles (id, vehicle_number, active, memo, created_at, updated_at, company_name)
    select
      r ->> 'id', r ->> 'vehicle_number',
      case when r ? 'active' then (r ->> 'active')::boolean else true end,
      case when r ? 'memo' then r ->> 'memo' else '' end,
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end,
      case when r ? 'company_name' then r ->> 'company_name' else '' end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      vehicle_number = excluded.vehicle_number, active = excluded.active, memo = excluded.memo,
      updated_at = excluded.updated_at, company_name = excluded.company_name;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_vehicles', v_count);
  end if;

  -- [29] dispatch_drivers
  v_rows := coalesce(p_payload -> 'dispatch_drivers', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_drivers', v_rows, array['id','name','phone','assigned_vehicle_id','active','memo','created_at','updated_at','auth_user_id','company_name']);
    insert into public.dispatch_drivers (id, name, phone, assigned_vehicle_id, active, memo, created_at, updated_at, auth_user_id, company_name)
    select
      r ->> 'id', r ->> 'name',
      case when r ? 'phone' then r ->> 'phone' else '' end,
      nullif(r ->> 'assigned_vehicle_id', ''),
      case when r ? 'active' then (r ->> 'active')::boolean else true end,
      case when r ? 'memo' then r ->> 'memo' else '' end,
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end,
      private.erp_resolve_auth_user_ref('dispatch_drivers', 'auth_user_id', r ->> 'auth_user_id', v_auth_policy),
      case when r ? 'company_name' then r ->> 'company_name' else '' end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      name = excluded.name, phone = excluded.phone, assigned_vehicle_id = excluded.assigned_vehicle_id,
      active = excluded.active, memo = excluded.memo, updated_at = excluded.updated_at,
      auth_user_id = excluded.auth_user_id, company_name = excluded.company_name;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_drivers', v_count);
  end if;

  -- [30] dispatch_orders (capture_order 지연 트리거는 erp.suppress_dispatch_push='on'으로 복구 중 억제)
  v_rows := coalesce(p_payload -> 'dispatch_orders', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_orders', v_rows, array[
      'id','dispatch_date','vendor_id','vendor_name','loading_location','unloading_location',
      'item_id','item_name','total_volume','volume_per_trip','estimated_trip_count','status','memo',
      'created_by','created_at','updated_at','deleted_at','deleted_by','deleted_previous_status'
    ]);
    insert into public.dispatch_orders (
      id, dispatch_date, vendor_id, vendor_name, loading_location, unloading_location,
      item_id, item_name, total_volume, volume_per_trip, estimated_trip_count, status, memo,
      created_by, created_at, updated_at, deleted_at, deleted_by, deleted_previous_status
    )
    select
      r ->> 'id', (r ->> 'dispatch_date')::date, nullif(r ->> 'vendor_id', ''), r ->> 'vendor_name',
      r ->> 'loading_location', r ->> 'unloading_location', nullif(r ->> 'item_id', ''), r ->> 'item_name',
      (r ->> 'total_volume')::numeric(12,2),
      case when r ? 'volume_per_trip' then (r ->> 'volume_per_trip')::numeric(12,2) else 15 end,
      (r ->> 'estimated_trip_count')::integer,
      case when r ? 'status' then r ->> 'status' else '대기' end,
      case when r ? 'memo' then r ->> 'memo' else '' end,
      private.erp_resolve_auth_user_ref('dispatch_orders', 'created_by', r ->> 'created_by', v_auth_policy),
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end,
      nullif(r ->> 'deleted_at', '')::timestamptz,
      private.erp_resolve_auth_user_ref('dispatch_orders', 'deleted_by', r ->> 'deleted_by', v_auth_policy),
      r ->> 'deleted_previous_status'
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      dispatch_date = excluded.dispatch_date, vendor_id = excluded.vendor_id, vendor_name = excluded.vendor_name,
      loading_location = excluded.loading_location, unloading_location = excluded.unloading_location,
      item_id = excluded.item_id, item_name = excluded.item_name, total_volume = excluded.total_volume,
      volume_per_trip = excluded.volume_per_trip, estimated_trip_count = excluded.estimated_trip_count,
      status = excluded.status, memo = excluded.memo, updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at, deleted_by = excluded.deleted_by, deleted_previous_status = excluded.deleted_previous_status;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_orders', v_count);
  end if;

  -- [31] dispatch_order_vehicles
  v_rows := coalesce(p_payload -> 'dispatch_order_vehicles', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_order_vehicles', v_rows, array['id','order_id','vehicle_id','created_at','driver_id']);
    insert into public.dispatch_order_vehicles (id, order_id, vehicle_id, created_at, driver_id)
    select
      case when r ? 'id' and nullif(r ->> 'id', '') is not null then r ->> 'id' else gen_random_uuid()::text end,
      r ->> 'order_id', r ->> 'vehicle_id',
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      nullif(r ->> 'driver_id', '')
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      order_id = excluded.order_id, vehicle_id = excluded.vehicle_id, driver_id = excluded.driver_id;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_order_vehicles', v_count);
  end if;

  -- [32] dispatch_trips (capture_trip 즉시 트리거는 erp.suppress_dispatch_push='on'으로 복구 중 억제)
  v_rows := coalesce(p_payload -> 'dispatch_trips', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_trips', v_rows, array[
      'id','dispatch_order_id','vehicle_id','driver_id','trip_no','actual_volume','status',
      'loading_completed_at','unloading_completed_at','created_at','updated_at'
    ]);
    insert into public.dispatch_trips (
      id, dispatch_order_id, vehicle_id, driver_id, trip_no, actual_volume, status,
      loading_completed_at, unloading_completed_at, created_at, updated_at
    )
    select
      case when r ? 'id' and nullif(r ->> 'id', '') is not null then (r ->> 'id')::uuid else gen_random_uuid() end,
      r ->> 'dispatch_order_id', r ->> 'vehicle_id', r ->> 'driver_id',
      (r ->> 'trip_no')::integer, (r ->> 'actual_volume')::numeric(12,2),
      case when r ? 'status' then r ->> 'status' else '상차대기' end,
      nullif(r ->> 'loading_completed_at', '')::timestamptz,
      nullif(r ->> 'unloading_completed_at', '')::timestamptz,
      case when r ? 'created_at' then (r ->> 'created_at')::timestamptz else now() end,
      case when r ? 'updated_at' then (r ->> 'updated_at')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      dispatch_order_id = excluded.dispatch_order_id, vehicle_id = excluded.vehicle_id, driver_id = excluded.driver_id,
      trip_no = excluded.trip_no, actual_volume = excluded.actual_volume, status = excluded.status,
      loading_completed_at = excluded.loading_completed_at, unloading_completed_at = excluded.unloading_completed_at,
      updated_at = excluded.updated_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_trips', v_count);
  end if;

  -- [33] dispatch_trip_locations
  v_rows := coalesce(p_payload -> 'dispatch_trip_locations', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_trip_locations', v_rows, array['id','trip_id','event_type','latitude','longitude','accuracy_m','address','captured_at']);
    insert into public.dispatch_trip_locations (id, trip_id, event_type, latitude, longitude, accuracy_m, address, captured_at)
    select
      case when r ? 'id' and nullif(r ->> 'id', '') is not null then (r ->> 'id')::uuid else gen_random_uuid() end,
      (r ->> 'trip_id')::uuid, r ->> 'event_type',
      (r ->> 'latitude')::double precision, (r ->> 'longitude')::double precision,
      nullif(r ->> 'accuracy_m', '')::double precision, r ->> 'address',
      case when r ? 'captured_at' then (r ->> 'captured_at')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      trip_id = excluded.trip_id, event_type = excluded.event_type, latitude = excluded.latitude,
      longitude = excluded.longitude, accuracy_m = excluded.accuracy_m, address = excluded.address,
      captured_at = excluded.captured_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_trip_locations', v_count);
  end if;

  -- [34] dispatch_trip_corrections (정렬 기준: corrected_at)
  v_rows := coalesce(p_payload -> 'dispatch_trip_corrections', '[]'::jsonb);
  if jsonb_array_length(v_rows) > 0 then
    perform private.erp_assert_allowed_row_keys('dispatch_trip_corrections', v_rows, array['id','trip_id','action','reason','before_status','after_status','corrected_by','corrected_by_email','corrected_at']);
    insert into public.dispatch_trip_corrections (id, trip_id, action, reason, before_status, after_status, corrected_by, corrected_by_email, corrected_at)
    select
      case when r ? 'id' and nullif(r ->> 'id', '') is not null then (r ->> 'id')::uuid else gen_random_uuid() end,
      (r ->> 'trip_id')::uuid, r ->> 'action',
      case when r ? 'reason' then r ->> 'reason' else '' end,
      r ->> 'before_status', r ->> 'after_status',
      private.erp_resolve_auth_user_ref('dispatch_trip_corrections', 'corrected_by', r ->> 'corrected_by', v_auth_policy),
      case when r ? 'corrected_by_email' then r ->> 'corrected_by_email' else '' end,
      case when r ? 'corrected_at' then (r ->> 'corrected_at')::timestamptz else now() end
    from pg_catalog.jsonb_array_elements(v_rows) as r
    on conflict (id) do update set
      trip_id = excluded.trip_id, action = excluded.action, reason = excluded.reason,
      before_status = excluded.before_status, after_status = excluded.after_status,
      corrected_by = excluded.corrected_by, corrected_by_email = excluded.corrected_by_email,
      corrected_at = excluded.corrected_at;
    get diagnostics v_count = row_count;
    v_applied := v_applied || jsonb_build_object('dispatch_trip_corrections', v_count);
  end if;

  -- 4. 요청 건수와 실제 반영 건수 1:1 교차 검증 (불일치 시 전체 트랜잭션 ROLLBACK)
  for v_key in select jsonb_object_keys(p_payload) loop
    v_expected_count := jsonb_array_length(p_payload -> v_key);
    if v_expected_count > 0 then
      v_actual_count := coalesce((v_applied ->> v_key)::integer, -1);
      if v_actual_count <> v_expected_count then
        raise exception 'restored row count mismatch for table %: expected %, actual %',
          v_key, v_expected_count, v_actual_count using errcode = 'P0001';
      end if;
    end if;
  end loop;

  -- 4-B. 지연 제약조건(DEFERRABLE FK/CONSTRAINT TRIGGER)을 setval 이전에 즉시 검증하여
  --      setval(비롤백) 이후 지연 제약조건 실패로 롤백되는 가능성을 최소화한다.
  set constraints all immediate;

  -- 5. layout_hotspots IDENTITY 시퀀스 동기화 (기존 시퀀스 값보다 절대 낮추지 않음 + 동시 INSERT 차단)
  if v_hotspot_restored then
    v_hotspot_seq := pg_catalog.pg_get_serial_sequence('public.layout_hotspots', 'id');
    if v_hotspot_seq is not null then
      declare
        v_current_seq bigint := 0;
        v_max_id bigint := 0;
        v_target_seq bigint := 1;
      begin
        v_current_seq := coalesce(pg_catalog.pg_sequence_last_value(v_hotspot_seq::regclass), 0);
        select coalesce(max(id), 0) into v_max_id from public.layout_hotspots;
        v_target_seq := greatest(v_current_seq, v_max_id, 1);
        if v_target_seq > v_current_seq then
          perform pg_catalog.setval(v_hotspot_seq, v_target_seq, true);
        end if;
      end;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'applied', v_applied,
    'restored_by', v_caller_uid,
    'restored_at', now()
  );
end;
$$;

revoke all on function public.restore_erp_backup_atomic(jsonb, jsonb) from public, anon;
grant execute on function public.restore_erp_backup_atomic(jsonb, jsonb) to authenticated;
