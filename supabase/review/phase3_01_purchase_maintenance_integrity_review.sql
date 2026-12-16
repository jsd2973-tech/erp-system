-- ============================================================================
-- [검토 전용 SQL — 자동 마이그레이션 아님 / 운영 DB 미적용]
-- 파일 경로: supabase/review/phase3_01_purchase_maintenance_integrity_review.sql
-- 목적: 3차 개선 (1) 구매·정비 저장 일관성, 동시성 잠금, 버전 충돌, JSONB 행 검증
--
-- 설계 원칙:
-- 1. purchases.rows / maints.items JSONB 내부 행 ID 존재·중복·수량(numeric(14,3))·단위 검증
-- 2. 모든 경로(신규 통합 RPC, 기존 replace_maintenance_purchase_links, 직접 쓰기,
--    엑셀 반영, 휴지통 복원, 백업 복구)에서 동일한 잠금 순서 및 수량 검증 적용
--    - 잠금 순서 통일: (1) 구매 ID 오름차순 잠금 → (2) 정비 ID 오름차순 잠금
-- 3. purchases / maints 서버 관리 버전(row_version)으로 동시 수정 충돌 차단
--    (purchases: supplytotal/vattotal 소문자, maints: "supplyTotal"/"vatTotal" 카멜케이스 보존)
-- 4. 현장직원 maint_new 신규 등록 권한 보존 및 수정/삭제 권한과 엄격 분리
-- 5. 무관한 과거 고아 연결 때문에 다른 정상 정비 저장이 차단되지 않도록 영향 범위만 검증
-- ============================================================================

create schema if not exists private;

-- ----------------------------------------------------------------------------
-- 1. 서버 관리 버전 컬럼 (purchases / maints에는 updated_at이 없음)
-- ----------------------------------------------------------------------------
alter table public.purchases
  add column if not exists row_version bigint not null default 1;

alter table public.maints
  add column if not exists row_version bigint not null default 1;

create or replace function private.erp_bump_row_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- 백업 복구 트랜잭션 내부에서 명시적으로 버전을 복원하는 경우는 유지, 그 외에는 +1
  if current_setting('erp.in_atomic_restore', true) = 'on' then
    new.row_version := coalesce(new.row_version, old.row_version, 1);
  else
    new.row_version := coalesce(old.row_version, 0) + 1;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_purchases_bump_row_version on public.purchases;
create trigger trg_purchases_bump_row_version
  before update on public.purchases
  for each row execute function private.erp_bump_row_version();

drop trigger if exists trg_maints_bump_row_version on public.maints;
create trigger trg_maints_bump_row_version
  before update on public.maints
  for each row execute function private.erp_bump_row_version();

-- ----------------------------------------------------------------------------
-- 2. 서버 측 권한 판정 헬퍼 (클라이언트 플래그 불신)
-- ----------------------------------------------------------------------------
create or replace function private.erp_caller_role_info()
returns table(caller_uid uuid, caller_email text, role text, permissions jsonb, is_admin boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with me as (
    select
      auth.uid() as uid,
      lower(trim(coalesce(auth.jwt() ->> 'email', ''))) as email
  )
  select
    me.uid,
    me.email,
    coalesce(up.role, '') as role,
    coalesce(up.permissions, '{}'::jsonb) as permissions,
    (
      me.uid is not null and (
        exists (select 1 from public.dispatch_admin_users a where a.user_id = me.uid)
        or lower(coalesce(up.role, '')) = 'admin'
      )
    ) as is_admin
  from me
  left join public.user_permissions up
    on lower(trim(up.email)) = me.email
  limit 1;
$$;

grant usage on schema private to authenticated;
revoke all on function private.erp_caller_role_info() from public, anon;
grant execute on function private.erp_caller_role_info() to authenticated;

create or replace function private.erp_can_create_maint()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from private.erp_caller_role_info() r
    where r.caller_uid is not null
      and (
        r.is_admin
        or r.role = 'office'
        or (r.role = 'field' and coalesce((r.permissions ->> 'maint_new')::boolean, false))
      )
  );
$$;

create or replace function private.erp_can_edit_maint()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from private.erp_caller_role_info() r
    where r.caller_uid is not null
      and (r.is_admin or r.role = 'office')
  );
$$;

revoke all on function private.erp_can_create_maint() from public, anon;
grant execute on function private.erp_can_create_maint() to authenticated;
revoke all on function private.erp_can_edit_maint() from public, anon;
grant execute on function private.erp_can_edit_maint() to authenticated;

-- ----------------------------------------------------------------------------
-- 3. JSONB 문서 행 검증 (rows / items): 행 ID 존재·중복, 수량(numeric(14,3)), 단위
-- ----------------------------------------------------------------------------
create or replace function private.erp_validate_json_doc_rows(
  p_doc_type text,
  p_rows jsonb
)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_elem jsonb;
  v_idx integer := 0;
  v_row_id text;
  v_qty_text text;
  v_qty numeric;
  v_seen_ids text[] := array[]::text[];
begin
  if p_rows is null then
    return;
  end if;

  if jsonb_typeof(p_rows) <> 'array' then
    raise exception '% 품목 목록은 JSON 배열이어야 합니다.', p_doc_type using errcode = '22023';
  end if;

  for v_elem in select value from pg_catalog.jsonb_array_elements(p_rows) loop
    v_idx := v_idx + 1;
    if jsonb_typeof(v_elem) <> 'object' then
      raise exception '% %번째 품목 행이 객체 형식이 아닙니다.', p_doc_type, v_idx using errcode = '22023';
    end if;

    v_row_id := btrim(coalesce(v_elem ->> 'id', ''));
    if v_row_id = '' then
      raise exception '% %번째 품목 행에 유효한 id가 없습니다.', p_doc_type, v_idx using errcode = '22023';
    end if;

    if v_row_id = any(v_seen_ids) then
      raise exception '% 내부에 중복된 품목 행 ID(%)가 존재합니다.', p_doc_type, v_row_id using errcode = '23505';
    end if;
    v_seen_ids := array_append(v_seen_ids, v_row_id);

    v_qty_text := nullif(btrim(replace(coalesce(v_elem ->> 'qty', ''), ',', '')), '');
    if v_qty_text is null then
      v_qty := 0;
    else
      begin
        v_qty := v_qty_text::numeric;
      exception when invalid_text_representation then
        raise exception '% 품목 행(%)의 수량(%)이 숫자가 아닙니다.', p_doc_type, v_row_id, v_qty_text using errcode = '22P02';
      end;
    end if;

    if v_qty < 0 then
      raise exception '% 품목 행(%)의 수량은 0 이상이어야 합니다.', p_doc_type, v_row_id using errcode = '22023';
    end if;

    if v_qty <> round(v_qty, 3) then
      raise exception '% 품목 행(%)의 수량(%)은 소수점 3자리(numeric(14,3))까지만 허용됩니다.', p_doc_type, v_row_id, v_qty using errcode = '22023';
    end if;

    if v_qty > 99999999999.999 then
      raise exception '% 품목 행(%)의 수량이 허용 범위(numeric(14,3))를 초과했습니다.', p_doc_type, v_row_id using errcode = '22003';
    end if;

    if (v_elem ? 'unit') and jsonb_typeof(v_elem -> 'unit') not in ('string', 'null') then
      raise exception '% 품목 행(%)의 단위(unit) 형식이 올바르지 않습니다.', p_doc_type, v_row_id using errcode = '22023';
    end if;
  end loop;
end;
$$;

revoke all on function private.erp_validate_json_doc_rows(text, jsonb) from public, anon;
grant execute on function private.erp_validate_json_doc_rows(text, jsonb) to authenticated;

-- ----------------------------------------------------------------------------
-- 4. 일관된 잠금 순서 및 영향 범위(구매·정비) 연결 수량 검증
--    잠금 순서: (1) 구매 ID 오름차순 → (2) 정비 ID 오름차순
-- ----------------------------------------------------------------------------
create or replace function private.erp_lock_purchase_maint_scope(
  p_purchase_ids text[],
  p_maint_ids text[]
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_pid text;
  v_mid text;
begin
  -- (1) 구매 ID 오름차순 advisory lock + FOR UPDATE
  for v_pid in
    select distinct btrim(x)
    from unnest(coalesce(p_purchase_ids, array[]::text[])) as x
    where btrim(coalesce(x, '')) <> ''
    order by 1 asc
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('erp:purchase:' || v_pid, 0));
    perform 1 from public.purchases p where p.id = v_pid for update;
  end loop;

  -- (2) 정비 ID 오름차순 advisory lock + FOR UPDATE
  for v_mid in
    select distinct btrim(x)
    from unnest(coalesce(p_maint_ids, array[]::text[])) as x
    where btrim(coalesce(x, '')) <> ''
    order by 1 asc
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('erp:maint:' || v_mid, 0));
    perform 1 from public.maints m where m.id = v_mid for update;
  end loop;
end;
$$;

revoke all on function private.erp_lock_purchase_maint_scope(text[], text[]) from public, anon;
grant execute on function private.erp_lock_purchase_maint_scope(text[], text[]) to authenticated;

create or replace function private.erp_validate_scoped_links(
  p_purchase_ids text[],
  p_maint_ids text[]
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_bad record;
begin
  -- A. 영향 범위 내 연결 행의 used_qty 소수 3자리 및 양수 검사
  select l.id, l.used_qty
  into v_bad
  from public.maintenance_purchase_links l
  where (l.purchase_id = any(coalesce(p_purchase_ids, array[]::text[]))
         or l.maintenance_id = any(coalesce(p_maint_ids, array[]::text[])))
    and (l.used_qty is null or l.used_qty <= 0 or l.used_qty <> round(l.used_qty, 3))
  limit 1;

  if found then
    raise exception '구매-정비연결(%)의 사용수량(%)은 0보다 큰 소수 3자리 이내여야 합니다.', v_bad.id, v_bad.used_qty
      using errcode = '22023';
  end if;

  -- B. 구매 문서 내부 purchase_row_id 존재 여부 및 구매 행별 SUM(used_qty) <= row.qty 검사
  if coalesce(array_length(p_purchase_ids, 1), 0) > 0 then
    with target_links as (
      select
        l.purchase_id,
        l.purchase_row_id,
        sum(l.used_qty)::numeric(14,3) as total_used
      from public.maintenance_purchase_links l
      where l.purchase_id = any(p_purchase_ids)
      group by l.purchase_id, l.purchase_row_id
    ),
    purchase_rows as (
      select
        p.id as purchase_id,
        btrim(coalesce(elem ->> 'id', '')) as row_id,
        coalesce(nullif(btrim(replace(coalesce(elem ->> 'qty', ''), ',', '')), '')::numeric(14,3), 0::numeric(14,3)) as row_qty
      from public.purchases p
      cross join lateral pg_catalog.jsonb_array_elements(coalesce(p.rows, '[]'::jsonb)) as elem
      where p.id = any(p_purchase_ids)
    )
    select
      tl.purchase_id,
      tl.purchase_row_id,
      tl.total_used,
      pr.row_qty
    into v_bad
    from target_links tl
    left join purchase_rows pr
      on pr.purchase_id = tl.purchase_id
     and pr.row_id = tl.purchase_row_id
    where pr.row_id is null
       or tl.total_used > pr.row_qty
    limit 1;

    if found then
      if v_bad.row_qty is null then
        raise exception '구매(%) 내부 품목 행(%)이 존재하지 않아 연결을 저장할 수 없습니다.',
          v_bad.purchase_id, v_bad.purchase_row_id using errcode = '23503';
      else
        raise exception '구매(%) 품목 행(%)의 누적 사용수량(%)이 구매수량(%)을 초과했습니다.',
          v_bad.purchase_id, v_bad.purchase_row_id, v_bad.total_used, v_bad.row_qty using errcode = '23514';
      end if;
    end if;
  end if;

  -- C. 정비 문서 내부 maintenance_row_id 존재 여부 및 정비 행별 SUM(used_qty) <= item.qty 검사
  if coalesce(array_length(p_maint_ids, 1), 0) > 0 then
    with target_links as (
      select
        l.maintenance_id,
        l.maintenance_row_id,
        sum(l.used_qty)::numeric(14,3) as total_used
      from public.maintenance_purchase_links l
      where l.maintenance_id = any(p_maint_ids)
      group by l.maintenance_id, l.maintenance_row_id
    ),
    maint_rows as (
      select
        m.id as maintenance_id,
        btrim(coalesce(elem ->> 'id', '')) as row_id,
        coalesce(nullif(btrim(replace(coalesce(elem ->> 'qty', ''), ',', '')), '')::numeric(14,3), 0::numeric(14,3)) as row_qty
      from public.maints m
      cross join lateral pg_catalog.jsonb_array_elements(coalesce(m.items, '[]'::jsonb)) as elem
      where m.id = any(p_maint_ids)
    )
    select
      tl.maintenance_id,
      tl.maintenance_row_id,
      tl.total_used,
      mr.row_qty
    into v_bad
    from target_links tl
    left join maint_rows mr
      on mr.maintenance_id = tl.maintenance_id
     and mr.row_id = tl.maintenance_row_id
    where mr.row_id is null
       or tl.total_used > mr.row_qty
    limit 1;

    if found then
      if v_bad.row_qty is null then
        raise exception '정비(%) 내부 품목 행(%)이 존재하지 않아 연결을 저장할 수 없습니다.',
          v_bad.maintenance_id, v_bad.maintenance_row_id using errcode = '23503';
      else
        raise exception '정비(%) 품목 행(%)의 연결 수량 합계(%)가 정비수량(%)을 초과했습니다.',
          v_bad.maintenance_id, v_bad.maintenance_row_id, v_bad.total_used, v_bad.row_qty using errcode = '23514';
      end if;
    end if;
  end if;
end;
$$;

revoke all on function private.erp_validate_scoped_links(text[], text[]) from public, anon;
grant execute on function private.erp_validate_scoped_links(text[], text[]) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. 직접 쓰기·엑셀 반영·복구까지 보호하는 트리거
--    - BEFORE INSERT/UPDATE: JSONB 행 검증 + 스케일 검증
--    - CONSTRAINT TRIGGER (DEFERRABLE INITIALLY DEFERRED): 커밋 직전 잠금 및 SUM/행ID 검증
-- ----------------------------------------------------------------------------
create or replace function private.trg_validate_purchase_rows_before()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform private.erp_validate_json_doc_rows('구매(purchases)', new.rows);
  return new;
end;
$$;

create or replace function private.trg_validate_maint_items_before()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform private.erp_validate_json_doc_rows('정비(maints)', new.items);
  return new;
end;
$$;

create or replace function private.trg_validate_link_scale_before()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.used_qty is null or new.used_qty <= 0 or new.used_qty <> round(new.used_qty, 3) then
    raise exception '구매-정비연결 사용수량(%)은 0보다 큰 소수 3자리(numeric(14,3))까지만 허용됩니다.', new.used_qty
      using errcode = '22023';
  end if;
  return new;
end;
$$;

create or replace function private.trg_enforce_purchase_link_integrity_deferred()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_table_name = 'purchases' then
    perform private.erp_lock_purchase_maint_scope(array[new.id], array[]::text[]);
    perform private.erp_validate_scoped_links(array[new.id], array[]::text[]);
  elsif tg_table_name = 'maints' then
    perform private.erp_lock_purchase_maint_scope(array[]::text[], array[new.id]);
    perform private.erp_validate_scoped_links(array[]::text[], array[new.id]);
  elsif tg_table_name = 'maintenance_purchase_links' then
    if tg_op = 'INSERT' then
      perform private.erp_lock_purchase_maint_scope(array[new.purchase_id], array[new.maintenance_id]);
      perform private.erp_validate_scoped_links(array[new.purchase_id], array[new.maintenance_id]);
    elsif tg_op = 'UPDATE' then
      perform private.erp_lock_purchase_maint_scope(
        array[old.purchase_id, new.purchase_id],
        array[old.maintenance_id, new.maintenance_id]
      );
      perform private.erp_validate_scoped_links(
        array[old.purchase_id, new.purchase_id],
        array[old.maintenance_id, new.maintenance_id]
      );
    end if;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_purchases_validate_rows_before on public.purchases;
create trigger trg_purchases_validate_rows_before
  before insert or update on public.purchases
  for each row execute function private.trg_validate_purchase_rows_before();

drop trigger if exists trg_maints_validate_items_before on public.maints;
create trigger trg_maints_validate_items_before
  before insert or update on public.maints
  for each row execute function private.trg_validate_maint_items_before();

drop trigger if exists trg_links_validate_scale_before on public.maintenance_purchase_links;
create trigger trg_links_validate_scale_before
  before insert or update on public.maintenance_purchase_links
  for each row execute function private.trg_validate_link_scale_before();

drop trigger if exists trg_purchases_link_integrity_deferred on public.purchases;
create constraint trigger trg_purchases_link_integrity_deferred
  after update of rows on public.purchases
  deferrable initially deferred
  for each row execute function private.trg_enforce_purchase_link_integrity_deferred();

drop trigger if exists trg_maints_link_integrity_deferred on public.maints;
create constraint trigger trg_maints_link_integrity_deferred
  after update of items on public.maints
  deferrable initially deferred
  for each row execute function private.trg_enforce_purchase_link_integrity_deferred();

drop trigger if exists trg_links_integrity_deferred on public.maintenance_purchase_links;
create constraint trigger trg_links_integrity_deferred
  after insert or update on public.maintenance_purchase_links
  deferrable initially deferred
  for each row execute function private.trg_enforce_purchase_link_integrity_deferred();

-- ----------------------------------------------------------------------------
-- 6. 기존 replace_maintenance_purchase_links(text, jsonb) 호환 강화
--    (기존 클라이언트 호환 유지 + 잠금 순서 통일 + 소수 3자리·행 ID·SUM 검증)
-- ----------------------------------------------------------------------------
create or replace function public.replace_maintenance_purchase_links(
  p_maintenance_id text,
  p_links jsonb default '[]'::jsonb
)
returns setof public.maintenance_purchase_links
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_purchase_ids text[];
  v_bad_qty text;
begin
  if p_maintenance_id is null or btrim(p_maintenance_id) = '' then
    raise exception 'maintenance id is required' using errcode = '22023';
  end if;

  if p_links is null then
    p_links := '[]'::jsonb;
  end if;

  if jsonb_typeof(p_links) <> 'array' then
    raise exception 'p_links must be a json array' using errcode = '22023';
  end if;

  -- 소수점 3자리 초과 사전 차단 (numeric(14,3) 캐스팅 반올림 방지)
  select elem ->> 'used_qty'
  into v_bad_qty
  from pg_catalog.jsonb_array_elements(p_links) as elem
  where nullif(btrim(coalesce(elem ->> 'used_qty', '')), '') is null
     or (elem ->> 'used_qty')::numeric <= 0
     or (elem ->> 'used_qty')::numeric <> round((elem ->> 'used_qty')::numeric, 3)
  limit 1;

  if found then
    raise exception '사용수량(%)은 0보다 큰 소수 3자리까지만 허용됩니다.', v_bad_qty using errcode = '22023';
  end if;

  -- 이전 연결과 새 연결의 구매 ID 합집합 + 정비 ID를 일관된 순서로 잠금
  select array_agg(distinct pid order by pid asc)
  into v_purchase_ids
  from (
    select l.purchase_id as pid
    from public.maintenance_purchase_links l
    where l.maintenance_id = p_maintenance_id
    union
    select btrim(coalesce(elem ->> 'purchase_id', '')) as pid
    from pg_catalog.jsonb_array_elements(p_links) as elem
  ) u
  where pid <> '';

  perform private.erp_lock_purchase_maint_scope(v_purchase_ids, array[p_maintenance_id]);

  delete from public.maintenance_purchase_links
  where maintenance_id = p_maintenance_id;

  if jsonb_array_length(p_links) > 0 then
    insert into public.maintenance_purchase_links (
      id,
      maintenance_id,
      maintenance_row_id,
      purchase_id,
      purchase_row_id,
      item_name,
      spec,
      used_qty,
      unit_price_snapshot,
      purchase_date_snapshot,
      vendor_snapshot,
      maintenance_date_snapshot,
      maintenance_equipment_snapshot,
      maintenance_title_snapshot,
      created_by,
      created_at
    )
    select
      coalesce(nullif(link ->> 'id', '')::uuid, gen_random_uuid()),
      p_maintenance_id,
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
      coalesce(nullif(link ->> 'created_by', '')::uuid, auth.uid()),
      coalesce(nullif(link ->> 'created_at', '')::timestamptz, now())
    from pg_catalog.jsonb_array_elements(p_links) as link;
  end if;

  -- 교체 직후 영향 범위 내 구매·정비 수량 합계 및 행 ID 존재 즉시 검증
  perform private.erp_validate_scoped_links(v_purchase_ids, array[p_maintenance_id]);

  return query
  select l.*
  from public.maintenance_purchase_links l
  where l.maintenance_id = p_maintenance_id
  order by l.created_at asc, l.id asc;
end;
$$;

revoke all on function public.replace_maintenance_purchase_links(text, jsonb) from public, anon;
grant execute on function public.replace_maintenance_purchase_links(text, jsonb) to authenticated;

-- ----------------------------------------------------------------------------
-- 6-B. 저장 재시도 및 중복 요청 방지용 멱등성 저장소 (private 스키마, 직접 접근 차단)
--      - 응답 유실 후 동일 p_request_id + 동일 payload 재전송 시 중복 생성 없이 기존 결과 반환
--      - 동일 p_request_id에 다른 payload/대상이 전달되면 idempotency_conflict(23505)로 차단
-- ----------------------------------------------------------------------------
create table if not exists private.erp_save_idempotency (
  request_id text primary key,
  target_table text not null,
  target_id text not null,
  payload_hash text not null,
  response jsonb not null,
  created_by uuid,
  created_at timestamptz not null default now()
);

revoke all on table private.erp_save_idempotency from public, anon, authenticated;

create or replace function private.erp_check_idempotency(
  p_request_id text,
  p_target_table text,
  p_target_id text,
  p_payload_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_uid uuid := auth.uid();
  v_rec private.erp_save_idempotency;
begin
  if v_caller_uid is null then
    raise exception 'unauthorized: authentication required for idempotency check' using errcode = '42501';
  end if;
  if p_target_table not in ('purchases', 'maints') then
    raise exception 'invalid idempotency target table: %', coalesce(p_target_table, 'null') using errcode = '22023';
  end if;
  if nullif(btrim(coalesce(p_request_id, '')), '') is null then
    return null;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('erp:req:' || btrim(p_request_id), 0));

  select * into v_rec
  from private.erp_save_idempotency
  where request_id = btrim(p_request_id);

  if not found then
    return null;
  end if;

  -- 요청자의 auth.uid()와 created_by가 다르면 다른 사용자의 저장 결과를 절대 반환하지 않음
  if v_rec.created_by is distinct from v_caller_uid then
    raise exception 'idempotency_forbidden: 다른 사용자의 요청 식별자(%)에는 접근할 수 없습니다.',
      btrim(p_request_id) using errcode = '42501';
  end if;

  if v_rec.target_table <> p_target_table
     or v_rec.target_id <> p_target_id
     or v_rec.payload_hash <> p_payload_hash then
    raise exception 'idempotency_conflict: 동일한 요청 식별자(%)에 서로 다른 대상 또는 내용이 전달되어 차단했습니다.',
      btrim(p_request_id) using errcode = '23505';
  end if;

  return v_rec.response || jsonb_build_object('idempotent_replay', true);
end;
$$;

create or replace function private.erp_store_idempotency(
  p_request_id text,
  p_target_table text,
  p_target_id text,
  p_payload_hash text,
  p_response jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_uid uuid := auth.uid();
begin
  if v_caller_uid is null then
    raise exception 'unauthorized: authentication required for idempotency store' using errcode = '42501';
  end if;
  if p_target_table not in ('purchases', 'maints') then
    raise exception 'invalid idempotency target table: %', coalesce(p_target_table, 'null') using errcode = '22023';
  end if;
  if nullif(btrim(coalesce(p_request_id, '')), '') is null then
    return;
  end if;

  -- 실제 저장 대상 행이 존재하는지 확인 후 기록
  if p_target_table = 'purchases' and not exists (select 1 from public.purchases where id = p_target_id) then
    raise exception 'idempotency store target purchase(%) does not exist', p_target_id using errcode = '23503';
  end if;
  if p_target_table = 'maints' and not exists (select 1 from public.maints where id = p_target_id) then
    raise exception 'idempotency store target maintenance(%) does not exist', p_target_id using errcode = '23503';
  end if;

  insert into private.erp_save_idempotency (
    request_id, target_table, target_id, payload_hash, response, created_by
  ) values (
    btrim(p_request_id), p_target_table, p_target_id, p_payload_hash, p_response, v_caller_uid
  );
end;
$$;

-- private.erp_save_idempotency 테이블 자체는 비공개 유지, authenticated에는 auth.uid() 검증된 함수만 허용
revoke all on function private.erp_check_idempotency(text, text, text, text) from public, anon;
grant execute on function private.erp_check_idempotency(text, text, text, text) to authenticated;
revoke all on function private.erp_store_idempotency(text, text, text, text, jsonb) from public, anon;
grant execute on function private.erp_store_idempotency(text, text, text, text, jsonb) to authenticated;

-- ----------------------------------------------------------------------------
-- 7. 정비 본문 + 구매 연결 단일 트랜잭션 저장 RPC
--    - p_is_new IS NULL 즉시 차단, 명시적 TRUE(AND p_expected_version IS NULL)만 INSERT 허용
--    - 삭제된 정비에 대한 오래된 화면 수정 요청 시 재생성 금지(deleted_conflict 40001)
--    - p_request_id 기반 응답 유실 재시도 멱등성 보장 / 타 사용자 접근 및 상이 내용 차단
--    - 현장직원 maint_new 신규 등록 보존 / 기존 수정 권한 분리
--    - maints의 "supplyTotal" / "vatTotal" 카멜케이스 컬럼명 정확히 사용
-- ----------------------------------------------------------------------------
drop function if exists public.save_maintenance_with_links(jsonb, jsonb, bigint, boolean);

create or replace function public.save_maintenance_with_links(
  p_maint jsonb,
  p_links jsonb default '[]'::jsonb,
  p_expected_version bigint default null,
  p_is_new boolean default false,
  p_request_id text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_maint_id text := btrim(coalesce(p_maint ->> 'id', ''));
  v_req_id text := nullif(btrim(coalesce(p_request_id, '')), '');
  v_payload_hash text;
  v_replay jsonb;
  v_existing record;
  v_purchase_ids text[];
  v_saved_maint public.maints;
  v_saved_links jsonb;
  v_bad_qty text;
  v_response jsonb;
begin
  if p_maint is null or jsonb_typeof(p_maint) <> 'object' then
    raise exception '정비 본문 데이터가 올바르지 않습니다.' using errcode = '22023';
  end if;
  if v_maint_id = '' then
    raise exception '정비 ID는 필수입니다.' using errcode = '22023';
  end if;
  if p_is_new is null then
    raise exception 'p_is_new(신규/수정 구분)는 NULL일 수 없습니다.' using errcode = '22023';
  end if;
  if p_is_new is true and p_expected_version is not null then
    raise exception '신규 정비 등록 요청에는 p_expected_version을 전달할 수 없습니다.' using errcode = '22023';
  end if;
  if p_links is null then
    p_links := '[]'::jsonb;
  end if;
  if jsonb_typeof(p_links) <> 'array' then
    raise exception '구매 연결 목록은 배열이어야 합니다.' using errcode = '22023';
  end if;

  if v_req_id is not null then
    v_payload_hash := pg_catalog.md5(
      jsonb_build_object(
        'maint', p_maint,
        'links', p_links,
        'expected_version', p_expected_version,
        'is_new', p_is_new
      )::text
    );
    v_replay := private.erp_check_idempotency(v_req_id, 'maints', v_maint_id, v_payload_hash);
    if v_replay is not null then
      return v_replay;
    end if;
  end if;

  -- 소수점 3자리 초과 사전 차단
  select elem ->> 'used_qty'
  into v_bad_qty
  from pg_catalog.jsonb_array_elements(p_links) as elem
  where nullif(btrim(coalesce(elem ->> 'used_qty', '')), '') is null
     or (elem ->> 'used_qty')::numeric <= 0
     or (elem ->> 'used_qty')::numeric <> round((elem ->> 'used_qty')::numeric, 3)
  limit 1;

  if found then
    raise exception '사용수량(%)은 0보다 큰 소수 3자리까지만 허용됩니다.', v_bad_qty using errcode = '22023';
  end if;

  -- 잠금 순서 통일: (1) 이전+새 구매 ID 합집합 오름차순 → (2) 정비 ID
  select array_agg(distinct pid order by pid asc)
  into v_purchase_ids
  from (
    select l.purchase_id as pid
    from public.maintenance_purchase_links l
    where l.maintenance_id = v_maint_id
    union
    select btrim(coalesce(elem ->> 'purchase_id', '')) as pid
    from pg_catalog.jsonb_array_elements(p_links) as elem
  ) u
  where pid <> '';

  perform private.erp_lock_purchase_maint_scope(v_purchase_ids, array[v_maint_id]);

  select m.id, m.row_version into v_existing
  from public.maints m
  where m.id = v_maint_id;

  if not found then
    -- 수정 요청(p_is_new=false) 또는 기존 버전 전달 요청인데 대상이 삭제된 경우 재생성 차단
    if not p_is_new or p_expected_version is not null then
      raise exception 'deleted_conflict: 수정 대상 정비(%)가 이미 삭제되어 저장할 수 없습니다. 삭제된 데이터 재생성을 차단했습니다.',
        v_maint_id using errcode = '40001';
    end if;

    -- 명시적 신규 등록만 INSERT 허용 (현장직원 maint_new 권한 보존)
    if not private.erp_can_create_maint() then
      raise exception '정비 신규 등록 권한이 없습니다.' using errcode = '42501';
    end if;

    insert into public.maints (
      id, date, warehouse, manager, title, detail, cost, items,
      "supplyTotal", "vatTotal", total, image_url, image_urls,
      equipment_item_id, equipment_work_type, equipment_vendor, equipment_cycle_included
    ) values (
      v_maint_id,
      p_maint ->> 'date',
      p_maint ->> 'warehouse',
      p_maint ->> 'manager',
      p_maint ->> 'title',
      p_maint ->> 'detail',
      nullif(p_maint ->> 'cost', '')::numeric,
      coalesce(p_maint -> 'items', '[]'::jsonb),
      coalesce(nullif(coalesce(p_maint ->> 'supplyTotal', p_maint ->> 'supplytotal'), '')::numeric, 0),
      coalesce(nullif(coalesce(p_maint ->> 'vatTotal', p_maint ->> 'vattotal'), '')::numeric, 0),
      coalesce(nullif(p_maint ->> 'total', '')::numeric, 0),
      p_maint ->> 'image_url',
      case when p_maint ? 'image_urls' and jsonb_typeof(p_maint -> 'image_urls') = 'array'
        then array(select jsonb_array_elements_text(p_maint -> 'image_urls'))
        else null end,
      nullif(btrim(coalesce(p_maint ->> 'equipment_item_id', '')), ''),
      nullif(btrim(coalesce(p_maint ->> 'equipment_work_type', '')), ''),
      coalesce(p_maint ->> 'equipment_vendor', ''),
      coalesce((p_maint ->> 'equipment_cycle_included')::boolean, false)
    )
    returning * into v_saved_maint;
  else
    -- 기존 수정: 신규 ID 중복 차단, 현장직원의 임의 수정 차단, 버전 충돌 검사
    if p_is_new then
      raise exception '이미 등록된 정비 ID(%)입니다. 저장 결과를 먼저 확인하세요.', v_maint_id using errcode = '23505';
    end if;
    if not private.erp_can_edit_maint() then
      raise exception '기존 정비내역 수정 권한이 없습니다.' using errcode = '42501';
    end if;
    if p_expected_version is null or v_existing.row_version <> p_expected_version then
      raise exception 'version_conflict: 다른 사용자가 먼저 정비(%)를 수정했습니다(예상 버전 %, 현재 버전 %). 최신 내용을 불러온 뒤 다시 시도하세요.',
        v_maint_id, coalesce(p_expected_version::text, 'null'), v_existing.row_version
        using errcode = '40001';
    end if;

    update public.maints set
      date = p_maint ->> 'date',
      warehouse = p_maint ->> 'warehouse',
      manager = p_maint ->> 'manager',
      title = p_maint ->> 'title',
      detail = p_maint ->> 'detail',
      cost = nullif(p_maint ->> 'cost', '')::numeric,
      items = coalesce(p_maint -> 'items', '[]'::jsonb),
      "supplyTotal" = coalesce(nullif(coalesce(p_maint ->> 'supplyTotal', p_maint ->> 'supplytotal'), '')::numeric, 0),
      "vatTotal" = coalesce(nullif(coalesce(p_maint ->> 'vatTotal', p_maint ->> 'vattotal'), '')::numeric, 0),
      total = coalesce(nullif(p_maint ->> 'total', '')::numeric, 0),
      image_url = p_maint ->> 'image_url',
      image_urls = case when p_maint ? 'image_urls' and jsonb_typeof(p_maint -> 'image_urls') = 'array'
        then array(select jsonb_array_elements_text(p_maint -> 'image_urls'))
        else image_urls end,
      equipment_item_id = nullif(btrim(coalesce(p_maint ->> 'equipment_item_id', '')), ''),
      equipment_work_type = nullif(btrim(coalesce(p_maint ->> 'equipment_work_type', '')), ''),
      equipment_vendor = coalesce(p_maint ->> 'equipment_vendor', ''),
      equipment_cycle_included = coalesce((p_maint ->> 'equipment_cycle_included')::boolean, false)
    where id = v_maint_id
    returning * into v_saved_maint;
  end if;

  -- 동일 트랜잭션 내에서 구매 연결 교체 및 수량 검증
  delete from public.maintenance_purchase_links
  where maintenance_id = v_maint_id;

  if jsonb_array_length(p_links) > 0 then
    insert into public.maintenance_purchase_links (
      id, maintenance_id, maintenance_row_id, purchase_id, purchase_row_id,
      item_name, spec, used_qty, unit_price_snapshot,
      purchase_date_snapshot, vendor_snapshot,
      maintenance_date_snapshot, maintenance_equipment_snapshot, maintenance_title_snapshot,
      created_by, created_at
    )
    select
      coalesce(nullif(link ->> 'id', '')::uuid, gen_random_uuid()),
      v_maint_id,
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
      coalesce(nullif(link ->> 'created_by', '')::uuid, auth.uid()),
      coalesce(nullif(link ->> 'created_at', '')::timestamptz, now())
    from pg_catalog.jsonb_array_elements(p_links) as link;
  end if;

  perform private.erp_validate_scoped_links(v_purchase_ids, array[v_maint_id]);

  select coalesce(jsonb_agg(to_jsonb(l) order by l.created_at asc, l.id asc), '[]'::jsonb)
  into v_saved_links
  from public.maintenance_purchase_links l
  where l.maintenance_id = v_maint_id;

  v_response := jsonb_build_object(
    'ok', true,
    'id', v_saved_maint.id,
    'row_version', v_saved_maint.row_version,
    'maintenance', to_jsonb(v_saved_maint),
    'links', v_saved_links
  );

  if v_req_id is not null then
    perform private.erp_store_idempotency(v_req_id, 'maints', v_maint_id, v_payload_hash, v_response);
  end if;

  return v_response;
end;
$$;

revoke all on function public.save_maintenance_with_links(jsonb, jsonb, bigint, boolean, text) from public, anon;
grant execute on function public.save_maintenance_with_links(jsonb, jsonb, bigint, boolean, text) to authenticated;

-- ----------------------------------------------------------------------------
-- 8. 구매 안전 저장 RPC (삭제 재생성 방지 + 멱등성 + 지급·수취·세금계산서 상태 보존 + row_version 충돌 차단)
--    - purchases의 supplytotal / vattotal / itemsummary 소문자 컬럼명 정확히 사용
-- ----------------------------------------------------------------------------
drop function if exists public.save_purchase_safe(jsonb, bigint, boolean);

create or replace function public.save_purchase_safe(
  p_purchase jsonb,
  p_expected_version bigint default null,
  p_is_new boolean default false,
  p_request_id text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_purchase_id text := btrim(coalesce(p_purchase ->> 'id', ''));
  v_req_id text := nullif(btrim(coalesce(p_request_id, '')), '');
  v_payload_hash text;
  v_replay jsonb;
  v_existing record;
  v_saved public.purchases;
  v_response jsonb;
begin
  if p_purchase is null or jsonb_typeof(p_purchase) <> 'object' then
    raise exception '구매 본문 데이터가 올바르지 않습니다.' using errcode = '22023';
  end if;
  if v_purchase_id = '' then
    raise exception '구매 ID는 필수입니다.' using errcode = '22023';
  end if;
  if p_is_new is null then
    raise exception 'p_is_new(신규/수정 구분)는 NULL일 수 없습니다.' using errcode = '22023';
  end if;
  if p_is_new is true and p_expected_version is not null then
    raise exception '신규 구매 등록 요청에는 p_expected_version을 전달할 수 없습니다.' using errcode = '22023';
  end if;

  if v_req_id is not null then
    v_payload_hash := pg_catalog.md5(
      jsonb_build_object(
        'purchase', p_purchase,
        'expected_version', p_expected_version,
        'is_new', p_is_new
      )::text
    );
    v_replay := private.erp_check_idempotency(v_req_id, 'purchases', v_purchase_id, v_payload_hash);
    if v_replay is not null then
      return v_replay;
    end if;
  end if;

  perform private.erp_lock_purchase_maint_scope(array[v_purchase_id], array[]::text[]);

  select p.id, p.row_version into v_existing
  from public.purchases p
  where p.id = v_purchase_id;

  if not found then
    -- 수정 요청(p_is_new=false) 또는 기존 버전 전달 요청인데 대상이 삭제된 경우 재생성 차단
    if p_is_new is not true or p_expected_version is not null then
      raise exception 'deleted_conflict: 수정 대상 구매(%)가 이미 삭제되어 저장할 수 없습니다. 삭제된 데이터 재생성을 차단했습니다.',
        v_purchase_id using errcode = '40001';
    end if;

    insert into public.purchases (
      id, date, vendor, warehouse, rows,
      supplytotal, vattotal, total, itemsummary,
      image_url, image_urls,
      tax_invoice_received, payment_status, paid_date, receipt_status, received_date
    ) values (
      v_purchase_id,
      p_purchase ->> 'date',
      p_purchase ->> 'vendor',
      p_purchase ->> 'warehouse',
      coalesce(p_purchase -> 'rows', '[]'::jsonb),
      coalesce(nullif(coalesce(p_purchase ->> 'supplytotal', p_purchase ->> 'supplyTotal'), '')::numeric, 0),
      coalesce(nullif(coalesce(p_purchase ->> 'vattotal', p_purchase ->> 'vatTotal'), '')::numeric, 0),
      coalesce(nullif(p_purchase ->> 'total', '')::numeric, 0),
      coalesce(p_purchase ->> 'itemsummary', p_purchase ->> 'itemSummary', ''),
      p_purchase ->> 'image_url',
      case when p_purchase ? 'image_urls' and jsonb_typeof(p_purchase -> 'image_urls') = 'array'
        then array(select jsonb_array_elements_text(p_purchase -> 'image_urls'))
        else array[]::text[] end,
      coalesce((p_purchase ->> 'tax_invoice_received')::boolean, false),
      coalesce(nullif(p_purchase ->> 'payment_status', ''), 'unpaid'),
      nullif(p_purchase ->> 'paid_date', '')::date,
      coalesce(nullif(p_purchase ->> 'receipt_status', ''), 'unreceived'),
      nullif(p_purchase ->> 'received_date', '')::date
    )
    returning * into v_saved;
  else
    if p_is_new then
      raise exception '이미 등록된 구매 ID(%)입니다. 저장 결과를 먼저 확인하세요.', v_purchase_id using errcode = '23505';
    end if;
    if p_expected_version is null or v_existing.row_version <> p_expected_version then
      raise exception 'version_conflict: 다른 사용자가 먼저 구매(%)를 수정했습니다(예상 버전 %, 현재 버전 %).',
        v_purchase_id, coalesce(p_expected_version::text, 'null'), v_existing.row_version
        using errcode = '40001';
    end if;

    -- 일반 수정 시 payment_status, paid_date, receipt_status, received_date, tax_invoice_received 절대 덮어쓰지 않음
    update public.purchases set
      date = p_purchase ->> 'date',
      vendor = p_purchase ->> 'vendor',
      warehouse = p_purchase ->> 'warehouse',
      rows = coalesce(p_purchase -> 'rows', '[]'::jsonb),
      supplytotal = coalesce(nullif(coalesce(p_purchase ->> 'supplytotal', p_purchase ->> 'supplyTotal'), '')::numeric, 0),
      vattotal = coalesce(nullif(coalesce(p_purchase ->> 'vattotal', p_purchase ->> 'vatTotal'), '')::numeric, 0),
      total = coalesce(nullif(p_purchase ->> 'total', '')::numeric, 0),
      itemsummary = coalesce(p_purchase ->> 'itemsummary', p_purchase ->> 'itemSummary', ''),
      image_url = p_purchase ->> 'image_url',
      image_urls = case when p_purchase ? 'image_urls' and jsonb_typeof(p_purchase -> 'image_urls') = 'array'
        then array(select jsonb_array_elements_text(p_purchase -> 'image_urls'))
        else image_urls end
    where id = v_purchase_id
    returning * into v_saved;

    perform private.erp_validate_scoped_links(array[v_purchase_id], array[]::text[]);
  end if;

  v_response := jsonb_build_object(
    'ok', true,
    'id', v_saved.id,
    'row_version', v_saved.row_version,
    'purchase', to_jsonb(v_saved)
  );

  if v_req_id is not null then
    perform private.erp_store_idempotency(v_req_id, 'purchases', v_purchase_id, v_payload_hash, v_response);
  end if;

  return v_response;
end;
$$;

revoke all on function public.save_purchase_safe(jsonb, bigint, boolean, text) from public, anon;
grant execute on function public.save_purchase_safe(jsonb, bigint, boolean, text) to authenticated;
