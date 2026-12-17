-- ============================================================================
-- [검토 전용 원복 SQL — 자동 마이그레이션 아님 / 운영 DB 미적용]
-- 파일 경로: supabase/review/phase3_99_rollback_review.sql
-- 목적: 3차 검토용 SQL(phase3_01, phase3_02, phase3_03, restore_erp_backup_atomic)의
--       실제 실행 가능한 안전 원복(롤백) 스크립트
--       (PostgreSQL 문법 준수: DROP TRIGGER당 1개 트리거씩 개별 제거)
--
-- 주의:
-- - 기존 업무 데이터(purchases, maints, maintenance_purchase_links, deleted_records 등)는
--   일체 삭제하지 않습니다.
-- - row_version 컬럼은 기존 앱과 충돌하지 않으므로 기본 원복에서는 보존합니다.
-- ============================================================================

-- 1. 3차 신규 트리거 개별 제거
drop trigger if exists trg_purchases_link_integrity_deferred on public.purchases;
drop trigger if exists trg_purchases_validate_rows_before on public.purchases;
drop trigger if exists trg_purchases_bump_row_version on public.purchases;

drop trigger if exists trg_maints_link_integrity_deferred on public.maints;
drop trigger if exists trg_maints_validate_items_before on public.maints;
drop trigger if exists trg_maints_bump_row_version on public.maints;

drop trigger if exists trg_links_integrity_deferred on public.maintenance_purchase_links;
drop trigger if exists trg_links_validate_scale_before on public.maintenance_purchase_links;

-- 2. 3차 신규 RPC 및 제약조건 제거
drop function if exists public.save_maintenance_with_links(jsonb, jsonb, bigint, boolean, text);
drop function if exists public.save_maintenance_with_links(jsonb, jsonb, bigint, boolean);
drop function if exists public.save_purchase_safe(jsonb, bigint, boolean, text);
drop function if exists public.save_purchase_safe(jsonb, bigint, boolean);
drop function if exists public.move_record_to_trash_atomic(text, text, text, text, text);
drop function if exists public.restore_deleted_record_atomic(text);
drop function if exists private.erp_restore_author_exists(uuid);
drop function if exists public.restore_erp_backup_atomic(jsonb, jsonb);
drop function if exists public.restore_erp_backup_atomic(jsonb);

alter table public.deleted_records
  drop constraint if exists deleted_records_source_table_allowed_chk;

-- 3. 3차 private 헬퍼 함수 및 멱등성 테이블 제거
drop function if exists private.trg_enforce_purchase_link_integrity_deferred();
drop function if exists private.trg_validate_link_scale_before();
drop function if exists private.trg_validate_maint_items_before();
drop function if exists private.trg_validate_purchase_rows_before();
drop function if exists private.erp_bump_row_version();
drop function if exists private.erp_validate_scoped_links(text[], text[]);
drop function if exists private.erp_lock_purchase_maint_scope(text[], text[]);
drop function if exists private.erp_validate_json_doc_rows(text, jsonb);
drop function if exists private.erp_can_edit_maint();
drop function if exists private.erp_can_create_maint();
drop function if exists private.erp_caller_role_info();
drop function if exists private.erp_check_idempotency(text, text, text, text);
drop function if exists private.erp_store_idempotency(text, text, text, text, jsonb);
drop function if exists private.erp_assert_allowed_row_keys(text, jsonb, text[]);
drop function if exists private.erp_resolve_auth_user_ref(text, text, text, text);
drop function if exists private.erp_json_text_array(jsonb);

drop table if exists private.erp_save_idempotency;

-- 4. 기존 replace_maintenance_purchase_links(text, jsonb) 원복 (20261002042000 본문)
create or replace function public.replace_maintenance_purchase_links(
  p_maintenance_id text,
  p_links jsonb default '[]'::jsonb
)
returns setof public.maintenance_purchase_links
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_maintenance_id is null or btrim(p_maintenance_id) = '' then
    raise exception 'maintenance id is required';
  end if;
  if p_links is null then
    p_links := '[]'::jsonb;
  end if;
  if jsonb_typeof(p_links) <> 'array' then
    raise exception 'p_links must be a json array';
  end if;

  delete from public.maintenance_purchase_links
  where maintenance_id = p_maintenance_id;

  if jsonb_array_length(p_links) = 0 then
    return;
  end if;

  return query
  insert into public.maintenance_purchase_links (
    id, maintenance_id, maintenance_row_id, purchase_id, purchase_row_id,
    item_name, spec, used_qty, unit_price_snapshot, purchase_date_snapshot,
    vendor_snapshot, maintenance_date_snapshot, maintenance_equipment_snapshot,
    maintenance_title_snapshot, created_by, created_at
  )
  select
    coalesce(nullif(link ->> 'id', '')::uuid, gen_random_uuid()),
    p_maintenance_id,
    coalesce(link ->> 'maintenance_row_id', ''),
    coalesce(link ->> 'purchase_id', ''),
    coalesce(link ->> 'purchase_row_id', ''),
    coalesce(link ->> 'item_name', ''),
    coalesce(link ->> 'spec', ''),
    coalesce(nullif(link ->> 'used_qty', '')::numeric, 0),
    coalesce(nullif(link ->> 'unit_price_snapshot', '')::numeric, 0),
    coalesce(link ->> 'purchase_date_snapshot', ''),
    coalesce(link ->> 'vendor_snapshot', ''),
    coalesce(link ->> 'maintenance_date_snapshot', ''),
    coalesce(link ->> 'maintenance_equipment_snapshot', ''),
    coalesce(link ->> 'maintenance_title_snapshot', ''),
    coalesce(nullif(link ->> 'created_by', '')::uuid, auth.uid()),
    coalesce(nullif(link ->> 'created_at', '')::timestamptz, now())
  from pg_catalog.jsonb_array_elements(p_links) as link
  returning public.maintenance_purchase_links.*;
end;
$$;

revoke all on function public.replace_maintenance_purchase_links(text, jsonb) from public, anon;
grant execute on function public.replace_maintenance_purchase_links(text, jsonb) to authenticated;

-- 5. 기존 dispatch_push_private.capture_order / capture_trip 원복 (20260914014500 본문)
create or replace function dispatch_push_private.capture_order() returns trigger
language plpgsql security definer set search_path='' as $$
declare kind text; message text; notice uuid; recipient uuid;
begin
 if tg_op='INSERT' then kind:='새 배차';
 elsif new.status='취소' and old.status is distinct from new.status then kind:='배차 취소';
 elsif new.deleted_at is not null and old.deleted_at is null then kind:='배차 취소';
 elsif new.total_volume is distinct from old.total_volume then kind:='물량 변경';
 else return null;
 end if;
 message:=new.vendor_name||' · '||new.item_name||' · '||new.total_volume::text||'루베';
 if kind='물량 변경' then message:=new.vendor_name||' · '||new.item_name||' '||old.total_volume::text||' → '||new.total_volume::text||'루베'; end if;
 for recipient in
  select distinct d.user_id from public.dispatch_push_devices d
 loop
  insert into public.dispatch_push_notices(user_id,order_id,event_key,title,body)
   values(recipient,new.id,txid_current()::text||':'||new.id||':'||kind,kind,message)
   on conflict(user_id,event_key) do nothing returning id into notice;
  if notice is not null then
   insert into public.dispatch_push_deliveries(notice_id,endpoint)
    select notice,endpoint from public.dispatch_push_devices where user_id=recipient;
  end if;
 end loop;
 return null;
exception when others then
 raise warning 'dispatch push capture failed: %',sqlstate;
 return null;
end;
$$;
revoke all on function dispatch_push_private.capture_order() from public,anon,authenticated;

create or replace function dispatch_push_private.capture_trip() returns trigger
language plpgsql security definer set search_path='' as $$
declare recipient uuid; notice uuid;
begin
 if new.status <> '완료' or new.unloading_completed_at is null then return null; end if;
 if tg_op='UPDATE' and old.status='완료' then return null; end if;
 for recipient in
  select distinct device.user_id
  from public.dispatch_push_devices device
  join public.dispatch_push_preferences prefs
    on prefs.user_id=device.user_id and prefs.trip_progress
 loop
  insert into public.dispatch_push_notices(user_id,order_id,event_key,title,body)
   values(recipient,new.dispatch_order_id,'trip-complete:'||new.id::text,'운송 잔여 물량','하차 완료 · 전송 시점의 누적·잔여 물량을 확인합니다.')
   on conflict(user_id,event_key) do nothing returning id into notice;
  if notice is not null then
   insert into public.dispatch_push_deliveries(notice_id,endpoint)
    select notice,endpoint from public.dispatch_push_devices where user_id=recipient;
  end if;
 end loop;
 return null;
exception when others then
 raise warning 'dispatch push trip capture failed: %',sqlstate;
 return null;
end;
$$;
revoke all on function dispatch_push_private.capture_trip() from public,anon,authenticated;
