-- ============================================================================
-- [검토 전용 SQL — 자동 마이그레이션 아님 / 운영 DB 미적용]
-- 파일 경로: supabase/review/phase3_02_trash_atomic_review.sql
-- 목적: 3차 개선 (2-1) 휴지통 이동·복원 단일 트랜잭션 원자화 및 source_table 허용 목록 제한
--
-- 설계 원칙:
-- 1. deleted_records.source_table은 고정 허용 목록(CHECK + RPC 이중 검증)으로 제한
-- 2. 휴지통 이동(move_record_to_trash_atomic):
--    - 휴지통 기록 + 연결 제거(maints) + 본문 삭제를 한 트랜잭션으로 처리
--    - purchases는 활성 maintenance_purchase_links가 남아 있으면 삭제 차단
-- 3. 휴지통 복원(restore_deleted_record_atomic):
--    - 서버 측 관리자 권한 엄격 검증
--    - 본문 복원 + 연결 복원(maints) + 휴지통 정리 한 트랜잭션 처리
--    - 이미 존재하는 ID, 삭제 후 소진된 구매수량, 원본 없는 연결은 명시적으로 중단(전체 롤백)
-- ============================================================================

-- 1. deleted_records.source_table 고정 허용 목록 제약 (검토용, 기존 데이터 사전 확인 후 적용)
do $$
begin
  if not exists (
    select 1
    from pg_catalog.pg_constraint
    where conname = 'deleted_records_source_table_allowed_chk'
      and conrelid = 'public.deleted_records'::regclass
  ) then
    alter table public.deleted_records
      add constraint deleted_records_source_table_allowed_chk
      check (
        source_table = any (array[
          'vendors',
          'warehouse_groups',
          'warehouses',
          'items',
          'purchases',
          'maints',
          'card_uses',
          'permit_renewals',
          'vendor_accounts',
          'receipt_photos',
          'maintenance_photos',
          'maintenance_schedules',
          'update_notices',
          'site_notices',
          'fuel_records',
          'dispatch_orders'
        ])
      ) not valid;
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. 휴지통 이동 단일 트랜잭션 RPC
--    - 휴지통 기록 + 연결 제거 + 본문 삭제를 하나의 트랜잭션으로 묶는다.
-- ----------------------------------------------------------------------------
create or replace function public.move_record_to_trash_atomic(
  p_source_table text,
  p_module text,
  p_record_id text,
  p_title text default '',
  p_detail text default ''
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_allowed_tables constant text[] := array[
    'vendors', 'warehouse_groups', 'warehouses', 'items',
    'purchases', 'maints', 'card_uses', 'permit_renewals',
    'vendor_accounts', 'receipt_photos', 'maintenance_photos',
    'maintenance_schedules', 'update_notices', 'site_notices',
    'fuel_records', 'dispatch_orders'
  ];
  v_caller record;
  v_record_json jsonb;
  v_links_json jsonb := '[]'::jsonb;
  v_expected_link_count integer := 0;
  v_deleted_links integer := 0;
  v_deleted_rows integer := 0;
  v_link_count integer := 0;
  v_purchase_ids text[];
  v_trash_id text;
begin
  select * into v_caller from private.erp_caller_role_info();
  if v_caller.caller_uid is null then
    raise exception '로그인이 필요합니다.' using errcode = '42501';
  end if;
  if not (v_caller.is_admin or v_caller.role = 'office') then
    raise exception '삭제(휴지통 이동) 권한이 없습니다.' using errcode = '42501';
  end if;

  if p_source_table is null or not (p_source_table = any(v_allowed_tables)) then
    raise exception '휴지통 이동이 허용되지 않은 테이블(%)입니다.', coalesce(p_source_table, 'null') using errcode = '22023';
  end if;
  if btrim(coalesce(p_record_id, '')) = '' then
    raise exception '삭제 대상 ID가 비어 있습니다.' using errcode = '22023';
  end if;

  -- 구매·정비는 일관된 잠금 순서(구매 → 정비) 적용, 기타 테이블도 동일 ID 동시 삭제 직렬화
  if p_source_table = 'purchases' then
    perform private.erp_lock_purchase_maint_scope(array[p_record_id], array[]::text[]);
    select count(*) into v_link_count
    from public.maintenance_purchase_links l
    where l.purchase_id = p_record_id;
    if v_link_count > 0 then
      raise exception '구매(%)에 연결된 정비 내역이 %건 남아 있어 삭제할 수 없습니다.', p_record_id, v_link_count
        using errcode = '23503';
    end if;
    select to_jsonb(p) into v_record_json from public.purchases p where p.id = p_record_id for update;
  elsif p_source_table = 'maints' then
    select array_agg(distinct l.purchase_id order by l.purchase_id asc)
    into v_purchase_ids
    from public.maintenance_purchase_links l
    where l.maintenance_id = p_record_id;

    perform private.erp_lock_purchase_maint_scope(v_purchase_ids, array[p_record_id]);
    select to_jsonb(m) into v_record_json from public.maints m where m.id = p_record_id for update;
    if v_record_json is not null then
      select coalesce(jsonb_agg(to_jsonb(l) order by l.created_at asc, l.id asc), '[]'::jsonb)
      into v_links_json
      from public.maintenance_purchase_links l
      where l.maintenance_id = p_record_id;

      v_expected_link_count := jsonb_array_length(v_links_json);
      v_record_json := v_record_json || jsonb_build_object('__maintenance_purchase_links', v_links_json);

      delete from public.maintenance_purchase_links where maintenance_id = p_record_id;
      get diagnostics v_deleted_links = row_count;
      if v_deleted_links <> v_expected_link_count then
        raise exception '정비(%) 구매연결 삭제 건수 불일치(예상 %건 vs 실제 %건)로 휴지통 이동을 롤백했습니다.',
          p_record_id, v_expected_link_count, v_deleted_links using errcode = '42501';
      end if;
    end if;
  else
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('erp:trash:' || p_source_table || ':' || p_record_id, 0));
    execute format('select to_jsonb(t) from public.%I t where t.id::text = $1 for update', p_source_table)
      into v_record_json
      using p_record_id;
  end if;

  if v_record_json is null then
    raise exception '삭제할 원본 레코드(%/%)를 찾을 수 없습니다.', p_source_table, p_record_id using errcode = 'P0002';
  end if;

  v_trash_id := format('trash-%s-%s-%s', p_source_table, p_record_id, extract(epoch from clock_timestamp())::bigint);

  insert into public.deleted_records (
    id, source_table, module, record_id, title, detail, data, deleted_by, deleted_at
  ) values (
    v_trash_id,
    p_source_table,
    coalesce(nullif(btrim(p_module), ''), p_source_table),
    p_record_id,
    coalesce(p_title, ''),
    coalesce(p_detail, ''),
    v_record_json,
    coalesce(v_caller.caller_email, ''),
    now()
  );

  execute format('delete from public.%I where id::text = $1', p_source_table)
    using p_record_id;
  get diagnostics v_deleted_rows = row_count;
  if v_deleted_rows <> 1 then
    raise exception '원본 레코드(%/%) 삭제 영향 행 수가 1건이 아니어서(%건, RLS 또는 동시 삭제 의심) 전체 롤백했습니다.',
      p_source_table, p_record_id, v_deleted_rows using errcode = '42501';
  end if;

  return jsonb_build_object(
    'ok', true,
    'trash_id', v_trash_id,
    'source_table', p_source_table,
    'record_id', p_record_id,
    'removed_links', v_deleted_links
  );
end;
$$;

revoke all on function public.move_record_to_trash_atomic(text, text, text, text, text) from public, anon;
grant execute on function public.move_record_to_trash_atomic(text, text, text, text, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 3. 휴지통 역방향 복원 단일 트랜잭션 RPC
--    - 본문 복원 + 연결 복원 + 휴지통 삭제를 한 트랜잭션으로 처리
--    - 이미 존재하는 ID, 원본 구매 누락, 삭제 후 소진된 구매수량 초과 시 명시적 중단(롤백)
-- ----------------------------------------------------------------------------
create or replace function private.erp_restore_author_exists(p_id uuid) returns boolean language sql stable security definer set search_path='' as $$ select exists(select 1 from private.erp_caller_role_info() where is_admin and caller_uid is not null) and exists(select 1 from auth.users u where u.id=p_id) $$;
revoke all on function private.erp_restore_author_exists(uuid) from public,anon,authenticated;
grant execute on function private.erp_restore_author_exists(uuid) to authenticated;
create or replace function public.restore_deleted_record_atomic(
  p_trash_id text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_allowed_tables constant text[] := array[
    'vendors', 'warehouse_groups', 'warehouses', 'items',
    'purchases', 'maints', 'card_uses', 'permit_renewals',
    'vendor_accounts', 'receipt_photos', 'maintenance_photos',
    'maintenance_schedules', 'update_notices', 'site_notices',
    'fuel_records', 'dispatch_orders'
  ];
  v_caller record;
  v_trash public.deleted_records;
  v_clean_data jsonb;
  v_links jsonb := '[]'::jsonb;
  v_purchase_ids text[];
  v_exists boolean := false;
  v_missing_purchase_id text;
begin
  select * into v_caller from private.erp_caller_role_info();
  if v_caller.caller_uid is null or not v_caller.is_admin then
    raise exception '휴지통 복원은 승인된 관리자만 실행할 수 있습니다.' using errcode = '42501';
  end if;

  select * into v_trash
  from public.deleted_records
  where id = p_trash_id
  for update;

  if not found then
    raise exception '휴지통 항목(%)을 찾을 수 없습니다.', p_trash_id using errcode = 'P0002';
  end if;

  if not (v_trash.source_table = any(v_allowed_tables)) then
    raise exception '복원이 허용되지 않은 source_table(%)입니다.', v_trash.source_table using errcode = '22023';
  end if;

  v_clean_data := coalesce(v_trash.data, '{}'::jsonb) - '__maintenance_purchase_links';
  if v_trash.source_table = 'maints'
     and jsonb_typeof(coalesce(v_trash.data -> '__maintenance_purchase_links', '[]'::jsonb)) = 'array' then
    v_links := v_trash.data -> '__maintenance_purchase_links';
  end if;

  -- 이미 동일 ID가 존재하면 임의 덮어쓰기 금지 → 명시적 중단
  execute format('select exists(select 1 from public.%I where id::text = $1)', v_trash.source_table)
    into v_exists
    using v_trash.record_id;

  if v_exists then
    raise exception '이미 존재하는 ID(%/%)여서 휴지통 복원을 중단했습니다.', v_trash.source_table, v_trash.record_id
      using errcode = '23505';
  end if;

  if v_trash.source_table = 'maints' then
    select array_agg(distinct btrim(coalesce(elem ->> 'purchase_id', '')) order by btrim(coalesce(elem ->> 'purchase_id', '')) asc)
    into v_purchase_ids
    from pg_catalog.jsonb_array_elements(v_links) as elem
    where btrim(coalesce(elem ->> 'purchase_id', '')) <> '';

    -- 일관된 잠금 순서: 구매 ID 오름차순 → 정비 ID
    perform private.erp_lock_purchase_maint_scope(v_purchase_ids, array[v_trash.record_id]);

    -- 원본 구매 문서 누락 사전 검사
    select pid into v_missing_purchase_id
    from unnest(coalesce(v_purchase_ids, array[]::text[])) as pid
    where not exists (select 1 from public.purchases p where p.id = pid)
    limit 1;

    if found then
      raise exception '정비 복원에 필요한 원본 구매(%)가 존재하지 않아 복원을 중단했습니다.', v_missing_purchase_id
        using errcode = '23503';
    end if;

    insert into public.maints (
      id, date, warehouse, manager, title, detail, cost, items,
      "supplyTotal", "vatTotal", total, image_url, image_urls,
      equipment_item_id, equipment_work_type, equipment_vendor, equipment_cycle_included
    ) values (
      v_trash.record_id,
      v_clean_data ->> 'date',
      v_clean_data ->> 'warehouse',
      v_clean_data ->> 'manager',
      v_clean_data ->> 'title',
      v_clean_data ->> 'detail',
      nullif(v_clean_data ->> 'cost', '')::numeric,
      coalesce(v_clean_data -> 'items', '[]'::jsonb),
      coalesce(nullif(coalesce(v_clean_data ->> 'supplyTotal', v_clean_data ->> 'supplytotal'), '')::numeric, 0),
      coalesce(nullif(coalesce(v_clean_data ->> 'vatTotal', v_clean_data ->> 'vattotal'), '')::numeric, 0),
      coalesce(nullif(v_clean_data ->> 'total', '')::numeric, 0),
      v_clean_data ->> 'image_url',
      case when v_clean_data ? 'image_urls' and jsonb_typeof(v_clean_data -> 'image_urls') = 'array'
        then array(select jsonb_array_elements_text(v_clean_data -> 'image_urls'))
        else null end,
      nullif(btrim(coalesce(v_clean_data ->> 'equipment_item_id', '')), ''),
      nullif(btrim(coalesce(v_clean_data ->> 'equipment_work_type', '')), ''),
      coalesce(v_clean_data ->> 'equipment_vendor', ''),
      coalesce((v_clean_data ->> 'equipment_cycle_included')::boolean, false)
    );

    if jsonb_array_length(v_links) > 0 then
      insert into public.maintenance_purchase_links (
        id, maintenance_id, maintenance_row_id, purchase_id, purchase_row_id,
        item_name, spec, used_qty, unit_price_snapshot,
        purchase_date_snapshot, vendor_snapshot,
        maintenance_date_snapshot, maintenance_equipment_snapshot, maintenance_title_snapshot,
        created_by, created_at
      )
      select
        coalesce(nullif(link ->> 'id', '')::uuid, gen_random_uuid()),
        v_trash.record_id,
        btrim(coalesce(link ->> 'maintenance_row_id', '')),
        btrim(coalesce(link ->> 'purchase_id', '')),
        btrim(coalesce(link ->> 'purchase_row_id', '')),
        coalesce(link ->> 'item_name', ''),
        coalesce(link ->> 'spec', ''),
        (link ->> 'used_qty')::numeric(14,3),
        coalesce(nullif(link ->> 'unit_price_snapshot', '')::numeric(18,2), 0),
        coalesce(link ->> 'purchase_date_snapshot', ''),
        coalesce(link ->> 'vendor_snapshot', ''),
        coalesce(link ->> 'maintenance_date_snapshot', ''),
        coalesce(link ->> 'maintenance_equipment_snapshot', ''),
        coalesce(link ->> 'maintenance_title_snapshot', ''),
        case
          when nullif(link ->> 'created_by', '') is not null
               and private.erp_restore_author_exists((link ->> 'created_by')::uuid)
          then (link ->> 'created_by')::uuid
          else null
        end,
        coalesce(nullif(link ->> 'created_at', '')::timestamptz, now())
      from pg_catalog.jsonb_array_elements(v_links) as link;

      -- 삭제 이후 소진된 구매수량·행 ID 존재 여부 즉시 검증 (초과 시 전체 롤백)
      perform private.erp_validate_scoped_links(v_purchase_ids, array[v_trash.record_id]);
    end if;
  elsif v_trash.source_table = 'purchases' then
    perform private.erp_lock_purchase_maint_scope(array[v_trash.record_id], array[]::text[]);
    insert into public.purchases (
      id, date, vendor, warehouse, rows,
      supplytotal, vattotal, total, itemsummary,
      image_url, image_urls,
      tax_invoice_received, payment_status, paid_date, receipt_status, received_date
    ) values (
      v_trash.record_id,
      v_clean_data ->> 'date',
      v_clean_data ->> 'vendor',
      v_clean_data ->> 'warehouse',
      coalesce(v_clean_data -> 'rows', '[]'::jsonb),
      coalesce(nullif(coalesce(v_clean_data ->> 'supplytotal', v_clean_data ->> 'supplyTotal'), '')::numeric, 0),
      coalesce(nullif(coalesce(v_clean_data ->> 'vattotal', v_clean_data ->> 'vatTotal'), '')::numeric, 0),
      coalesce(nullif(v_clean_data ->> 'total', '')::numeric, 0),
      coalesce(v_clean_data ->> 'itemsummary', v_clean_data ->> 'itemSummary', ''),
      v_clean_data ->> 'image_url',
      case when v_clean_data ? 'image_urls' and jsonb_typeof(v_clean_data -> 'image_urls') = 'array'
        then array(select jsonb_array_elements_text(v_clean_data -> 'image_urls'))
        else array[]::text[] end,
      coalesce((v_clean_data ->> 'tax_invoice_received')::boolean, false),
      coalesce(nullif(v_clean_data ->> 'payment_status', ''), 'unpaid'),
      nullif(v_clean_data ->> 'paid_date', '')::date,
      coalesce(nullif(v_clean_data ->> 'receipt_status', ''), 'unknown'),
      nullif(v_clean_data ->> 'received_date', '')::date
    );
  else
    -- 나머지 허용 테이블: jsonb_populate_record로 명시적 타입 매핑 후 신규 삽입 (ON CONFLICT 없음 → 중복 ID 차단)
    execute format(
      'insert into public.%I select * from pg_catalog.jsonb_populate_record(null::public.%I, $1)',
      v_trash.source_table,
      v_trash.source_table
    ) using v_clean_data;
  end if;

  declare
    v_deleted_trash integer := 0;
  begin
    delete from public.deleted_records where id = v_trash.id;
    get diagnostics v_deleted_trash = row_count;
    if v_deleted_trash <> 1 then
      raise exception '휴지통 레코드(%) 정리 영향 행 수가 1건이 아니어서(%건, RLS 또는 동시 복구 의심) 복구를 전체 롤백했습니다.',
        v_trash.id, v_deleted_trash using errcode = '42501';
    end if;
  end;

  return jsonb_build_object(
    'ok', true,
    'trash_id', v_trash.id,
    'source_table', v_trash.source_table,
    'record_id', v_trash.record_id,
    'restored_links', jsonb_array_length(v_links)
  );
end;
$$;

revoke all on function public.restore_deleted_record_atomic(text) from public, anon;
grant execute on function public.restore_deleted_record_atomic(text) to authenticated;
