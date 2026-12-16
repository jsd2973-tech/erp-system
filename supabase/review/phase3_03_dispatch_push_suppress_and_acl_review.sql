-- ============================================================================
-- [검토 전용 SQL — 자동 마이그레이션 아님 / 운영 DB 미적용]
-- 파일 경로: supabase/review/phase3_03_dispatch_push_suppress_and_acl_review.sql
-- 목적:
--   A. 백업 복구 트랜잭션에 한정된 배차 푸시 재발송 억제 설계
--      (dispatch_orders 지연 트리거 capture_order, dispatch_trips 즉시 트리거 capture_trip)
--   B. 구버전 public.save_dispatch_order(jsonb, text[]) 익명(anon) 실행 권한 제거 제안
--
-- 확인된 사실:
-- - src/ 전체 검색 결과 save_dispatch_order(jsonb, text[])의 잔존 호출처는 0건이며,
--   현재 앱(src/features/dispatch/dispatchService.ts)은 save_dispatch_order_with_assignments(jsonb, jsonb)만 호출함.
-- - 20260917154500_dispatch_company_assignments_acl.sql에서 신버전 RPC 3개는 anon 권한을 회수했으나
--   구버전 save_dispatch_order(jsonb, text[])의 anon 회수가 누락되어 운영 메타데이터에 남아 있음.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- A. 복구 트랜잭션 한정 배차 푸시 억제 (정상 저장 알림 및 권한 검사에는 영향 없음)
--    - restore_erp_backup_atomic 내부에서 set_config('erp.suppress_dispatch_push', 'on', true) 설정
--    - 트랜잭션 종료(COMMIT/ROLLBACK) 시 PostgreSQL이 자동으로 설정을 해제함
-- ----------------------------------------------------------------------------
create or replace function dispatch_push_private.capture_order() returns trigger
language plpgsql security definer set search_path='' as $$
declare kind text; message text; notice uuid; recipient uuid;
begin
 -- 백업 복구 트랜잭션 내부에서만 과거 배차 푸시 재발송을 억제한다.
 if pg_catalog.current_setting('erp.suppress_dispatch_push', true) = 'on' then
   return null;
 end if;

 if tg_op='INSERT' then kind:='새 배차';
 elsif new.status='취소' and old.status is distinct from new.status then kind:='배차 취소';
 elsif new.deleted_at is not null and old.deleted_at is null then kind:='배차 취소';
 elsif new.total_volume is distinct from old.total_volume then kind:='물량 변경';
 else return null;
 end if;
 message:=new.vendor_name||' · '||new.item_name||' · '||new.total_volume::text||'루베';
 if kind='물량 변경' then message:=new.vendor_name||' · '||new.item_name||' '||old.total_volume::text||' → '||new.total_volume::text||'루베'; end if;
 for recipient in
  select distinct d.user_id
  from public.dispatch_push_devices d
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
 -- 백업 복구 트랜잭션 내부에서만 과거 운행 완료 푸시 재발송을 억제한다.
 if pg_catalog.current_setting('erp.suppress_dispatch_push', true) = 'on' then
   return null;
 end if;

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

-- ----------------------------------------------------------------------------
-- B. 구버전 public.save_dispatch_order(jsonb, text[]) 최소 권한 조정 제안
--    - 1단계(즉시 권장): public 및 anon 실행 권한 회수
--    - 2단계(구버전 캐시 클라이언트 만료 확인 후): 함수 내부에 auth.uid() 및 deleted_at is null 검사 유지 또는 함수 폐기 검토
-- ----------------------------------------------------------------------------
revoke all on function public.save_dispatch_order(jsonb, text[]) from public, anon;
grant execute on function public.save_dispatch_order(jsonb, text[]) to authenticated;
