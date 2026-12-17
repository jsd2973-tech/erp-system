-- ============================================================================
-- [독립 로컬 PostgreSQL 16 검증 전용 SQL 테스트 — 운영 DB 절대 실행 금지]
-- 파일 경로: supabase/review/phase3_local_pg_test.sql
-- 목적: 3차 검토용 SQL 4개 파일의 무결성·롤백·IDENTITY·푸시 억제·권한·34개 테이블 복구 검증
-- ============================================================================

\set ON_ERROR_STOP on

-- 0. 테스트 계정/권한/푸시 기기 시드
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'admin@tm.co.kr'),
  ('22222222-2222-2222-2222-222222222222', 'office@tm.co.kr'),
  ('33333333-3333-3333-3333-333333333333', 'field@tm.co.kr'),
  ('44444444-4444-4444-4444-444444444444', 'driver@tm.co.kr');

insert into public.user_permissions (id, email, role, permissions) values
  ('up-admin',  'admin@tm.co.kr',  'admin',  '{}'::jsonb),
  ('up-office', 'office@tm.co.kr', 'office', '{}'::jsonb),
  ('up-field',  'field@tm.co.kr',  'field',  '{"maint_new": true}'::jsonb);

insert into public.dispatch_admin_users (user_id) values ('11111111-1111-1111-1111-111111111111');
insert into public.dispatch_push_devices (user_id, endpoint) values ('11111111-1111-1111-1111-111111111111', 'https://push.local/admin');
insert into public.dispatch_push_preferences (user_id, trip_progress) values ('11111111-1111-1111-1111-111111111111', true);

-- Helper: set simulated authenticated JWT
create or replace function pg_temp.set_user(p_uid uuid, p_email text) returns void language plpgsql as $$
begin
  perform pg_catalog.set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), false);
  perform pg_catalog.set_config('request.jwt.claims', jsonb_build_object('sub', p_uid, 'email', p_email)::text, false);
end;
$$;

-- ============================================================================
-- T01. 소수점 0.1 + 0.2 = 0.3 정확성, 4자리(0.1234) 사전 차단, 이전 연결 교체(중복합산 방지),
--      동시 수량 축소 차단, 버전 충돌 차단, 본문 저장 후 연결 실패 전체 롤백
-- ============================================================================
do $$
declare
  v_res jsonb;
  v_ver bigint;
  v_cnt integer;
begin
  perform pg_temp.set_user('22222222-2222-2222-2222-222222222222', 'office@tm.co.kr');

  -- 구매 등록 (qty=10, qty2=0.3)
  v_res := public.save_purchase_safe(
    jsonb_build_object(
      'id', 'p-t01',
      'date', '2026-12-01',
      'vendor', '태명상사',
      'warehouse', '본사',
      'rows', jsonb_build_array(
        jsonb_build_object('id', 'pr-1', 'item', '볼트', 'qty', 10, 'unit', 'EA'),
        jsonb_build_object('id', 'pr-2', 'item', '오일', 'qty', 0.3, 'unit', 'L')
      ),
      'supplytotal', 10000, 'vattotal', 1000, 'total', 11000,
      'payment_status', 'paid', 'paid_date', '2026-12-02',
      'receipt_status', 'received', 'received_date', '2026-12-02',
      'tax_invoice_received', true
    ),
    null, true
  );
  if (v_res ->> 'ok')::boolean is not true then raise exception 'T01 purchase insert failed'; end if;

  -- 일반 구매 수정 시 지급·수취·세금계산서 상태 보존 + row_version 증가
  v_res := public.save_purchase_safe(
    jsonb_build_object(
      'id', 'p-t01', 'date', '2026-12-01', 'vendor', '태명상사(수정)', 'warehouse', '본사',
      'rows', jsonb_build_array(
        jsonb_build_object('id', 'pr-1', 'item', '볼트', 'qty', 10, 'unit', 'EA'),
        jsonb_build_object('id', 'pr-2', 'item', '오일', 'qty', 0.3, 'unit', 'L')
      ),
      'payment_status', 'unpaid', 'receipt_status', 'unreceived', 'tax_invoice_received', false
    ),
    1, false
  );
  if (v_res ->> 'row_version')::bigint <> 2 then raise exception 'T01 row_version did not increment'; end if;
  if (v_res -> 'purchase' ->> 'payment_status') <> 'paid'
     or (v_res -> 'purchase' ->> 'receipt_status') <> 'received'
     or (v_res -> 'purchase' ->> 'tax_invoice_received')::boolean is not true then
    raise exception 'T01 purchase status fields were overwritten!';
  end if;

  -- 4자리 소수(0.1234) 사전 차단
  begin
    perform public.save_maintenance_with_links(
      jsonb_build_object('id', 'm-bad-scale', 'date', '2026-12-01', 'items', jsonb_build_array(jsonb_build_object('id', 'mr1', 'qty', 1))),
      jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr1', 'purchase_id', 'p-t01', 'purchase_row_id', 'pr-1', 'used_qty', 0.1234)),
      null, true
    );
    raise exception 'T01 4-decimal should have failed';
  exception when data_exception then null;
  end;

  -- 0.1 + 0.2 = 0.3 정확 합산 (2개 정비에서 0.1, 0.2 사용)
  perform public.save_maintenance_with_links(
    jsonb_build_object('id', 'm-dec-1', 'date', '2026-12-01', 'supplyTotal', 100, 'vatTotal', 10, 'total', 110,
      'items', jsonb_build_array(jsonb_build_object('id', 'mr1', 'qty', 0.1, 'unit', 'L'))),
    jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr1', 'purchase_id', 'p-t01', 'purchase_row_id', 'pr-2', 'used_qty', 0.1)),
    null, true
  );
  perform public.save_maintenance_with_links(
    jsonb_build_object('id', 'm-dec-2', 'date', '2026-12-01',
      'items', jsonb_build_array(jsonb_build_object('id', 'mr1', 'qty', 0.2, 'unit', 'L'))),
    jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr1', 'purchase_id', 'p-t01', 'purchase_row_id', 'pr-2', 'used_qty', 0.2)),
    null, true
  );

  -- 정비 m-t01: qty 8 사용 후 → 이전 연결 교체(8 -> 9)는 중복 합산(8+9=17) 없이 성공해야 함
  v_res := public.save_maintenance_with_links(
    jsonb_build_object('id', 'm-t01', 'date', '2026-12-01', 'items', jsonb_build_array(jsonb_build_object('id', 'mr1', 'qty', 10))),
    jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr1', 'purchase_id', 'p-t01', 'purchase_row_id', 'pr-1', 'used_qty', 8)),
    null, true
  );
  v_ver := (v_res ->> 'row_version')::bigint;

  v_res := public.save_maintenance_with_links(
    jsonb_build_object('id', 'm-t01', 'date', '2026-12-01', 'items', jsonb_build_array(jsonb_build_object('id', 'mr1', 'qty', 10))),
    jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr1', 'purchase_id', 'p-t01', 'purchase_row_id', 'pr-1', 'used_qty', 9)),
    v_ver, false
  );
  if (v_res ->> 'row_version')::bigint <> v_ver + 1 then raise exception 'T01 link replace version error'; end if;

  -- 같은 정비 수정 버전 충돌 차단 (이전 v_ver 재사용 시 40001)
  begin
    perform public.save_maintenance_with_links(
      jsonb_build_object('id', 'm-t01', 'date', '2026-12-01', 'items', jsonb_build_array(jsonb_build_object('id', 'mr1', 'qty', 10))),
      jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr1', 'purchase_id', 'p-t01', 'purchase_row_id', 'pr-1', 'used_qty', 5)),
      v_ver, false
    );
    raise exception 'T01 stale version should have failed';
  exception when serialization_failure then null;
  end;

  -- 구매 수량 축소(10 -> 5, 기사용 9) 차단
  begin
    perform public.save_purchase_safe(
      jsonb_build_object('id', 'p-t01', 'date', '2026-12-01', 'vendor', '태명상사', 'warehouse', '본사',
        'rows', jsonb_build_array(
          jsonb_build_object('id', 'pr-1', 'item', '볼트', 'qty', 5, 'unit', 'EA'),
          jsonb_build_object('id', 'pr-2', 'item', '오일', 'qty', 0.3, 'unit', 'L')
        )),
      2, false
    );
    raise exception 'T01 purchase qty shrink below used should have failed';
  exception when check_violation then null;
  end;

  -- 정비 본문 저장 후 연결 실패(존재하지 않는 purchase_row_id) → 본문까지 전체 롤백
  begin
    perform public.save_maintenance_with_links(
      jsonb_build_object('id', 'm-rollback', 'date', '2026-12-01', 'items', jsonb_build_array(jsonb_build_object('id', 'mr1', 'qty', 1))),
      jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr1', 'purchase_id', 'p-t01', 'purchase_row_id', 'pr-missing', 'used_qty', 1)),
      null, true
    );
    raise exception 'T01 missing purchase_row_id should have failed';
  exception when foreign_key_violation then null;
  end;
  select count(*) into v_cnt from public.maints where id = 'm-rollback';
  if v_cnt <> 0 then raise exception 'T01 maintenance body was not rolled back!'; end if;

  raise notice 'PASS T01: purchase-maint integrity, decimal, replace, version conflict, shrink, rollback';
end $$;

-- ============================================================================
-- T02. 역할별 허용·거절 (현장직원 maint_new 신규 허용 / 수정·복구 거절, anon 차단)
-- ============================================================================
do $$
begin
  -- 현장직원(maint_new=true): 신규 정비 등록 허용
  perform pg_temp.set_user('33333333-3333-3333-3333-333333333333', 'field@tm.co.kr');
  perform public.save_maintenance_with_links(
    jsonb_build_object('id', 'm-field-new', 'date', '2026-12-02', 'title', '현장신규', 'items', '[]'::jsonb),
    '[]'::jsonb, null, true
  );

  -- 현장직원: 기존 정비 수정 거절
  begin
    perform public.save_maintenance_with_links(
      jsonb_build_object('id', 'm-field-new', 'date', '2026-12-02', 'title', '현장수정시도', 'items', '[]'::jsonb),
      '[]'::jsonb, 1, false
    );
    raise exception 'T02 field user should not edit existing maint';
  exception when insufficient_privilege then null;
  end;

  -- 현장직원: 백업 복구 거절
  begin
    perform public.restore_erp_backup_atomic('{"vendors":[{"id":"v-x","name":"X"}]}'::jsonb);
    raise exception 'T02 field user should not restore backup';
  exception when insufficient_privilege then null;
  end;

  -- 구버전 save_dispatch_order(jsonb,text[]) anon 실행 권한 회수 확인
  if pg_catalog.has_function_privilege('anon', 'public.save_dispatch_order(jsonb, text[])', 'EXECUTE') then
    raise exception 'T02 anon still has EXECUTE on save_dispatch_order!';
  end if;

  raise notice 'PASS T02: role-based allow/deny & anon revoke on save_dispatch_order';
end $$;

-- ============================================================================
-- T03. 휴지통 이동·복원 원자화 (허용 목록, 기존 ID 차단, 소진된 구매수량 차단, 원본 누락 차단)
-- ============================================================================
do $$
declare
  v_trash_id text;
  v_res jsonb;
  v_cnt integer;
begin
  perform pg_temp.set_user('11111111-1111-1111-1111-111111111111', 'admin@tm.co.kr');

  -- 허용되지 않은 source_table 차단
  begin
    perform public.move_record_to_trash_atomic('dispatch_push_config', 'push', 'x');
    raise exception 'T03 disallowed source_table should fail';
  exception when data_exception then null;
  end;

  -- 활성 연결이 남아 있는 구매 삭제 차단
  begin
    perform public.move_record_to_trash_atomic('purchases', '구매', 'p-t01');
    raise exception 'T03 linked purchase delete should fail';
  exception when foreign_key_violation then null;
  end;

  -- 정비 m-t01 (사용수량 9) 휴지통 이동 → 본문·연결 동시 제거 + 휴지통 1건 기록
  v_res := public.move_record_to_trash_atomic('maints', '정비', 'm-t01', '정비1', '상세');
  v_trash_id := v_res ->> 'trash_id';
  if (v_res ->> 'removed_links')::integer <> 1 then raise exception 'T03 expected 1 removed link'; end if;
  select count(*) into v_cnt from public.maints where id = 'm-t01';
  if v_cnt <> 0 then raise exception 'T03 maint still exists after trash'; end if;

  -- 삭제 이후 다른 정비가 같은 구매에서 5개를 사용해 잔여가 5개로 줄어듦
  perform public.save_maintenance_with_links(
    jsonb_build_object('id', 'm-other-5', 'date', '2026-12-03', 'items', jsonb_build_array(jsonb_build_object('id', 'mr1', 'qty', 5))),
    jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr1', 'purchase_id', 'p-t01', 'purchase_row_id', 'pr-1', 'used_qty', 5)),
    null, true
  );

  -- 휴지통 복원 시도 (5 + 9 = 14 > 10) → 명시적 중단 + 전체 롤백(본문·휴지통 원상태 유지)
  begin
    perform public.restore_deleted_record_atomic(v_trash_id);
    raise exception 'T03 restore exceeding remaining purchase qty should fail';
  exception when check_violation then null;
  end;
  select count(*) into v_cnt from public.maints where id = 'm-t01';
  if v_cnt <> 0 then raise exception 'T03 failed trash restore left maint row!'; end if;
  select count(*) into v_cnt from public.deleted_records where id = v_trash_id;
  if v_cnt <> 1 then raise exception 'T03 failed trash restore deleted trash row!'; end if;

  -- m-other-5 제거 후 정상 복원 → 본문·연결 복구 + 휴지통 정리 완료
  perform public.move_record_to_trash_atomic('maints', '정비', 'm-other-5', '임시', '');
  v_res := public.restore_deleted_record_atomic(v_trash_id);
  if (v_res ->> 'ok')::boolean is not true or (v_res ->> 'restored_links')::integer <> 1 then
    raise exception 'T03 normal trash restore failed';
  end if;
  select count(*) into v_cnt from public.deleted_records where id = v_trash_id;
  if v_cnt <> 0 then raise exception 'T03 trash row not removed after restore'; end if;

  raise notice 'PASS T03: atomic trash move & restore with quantity exhaustion protection';
end $$;

-- ============================================================================
-- T04. 34개 전체 테이블 원자적 백업 복구 + 중간/마지막 실패 롤백 + IDENTITY + 푸시 억제 + 권한/auth.users 정책
-- ============================================================================
do $$
declare
  v_full_payload jsonb;
  v_res jsonb;
  v_cnt integer;
  v_next_hotspot_id bigint;
  v_push_before integer;
  v_push_after_restore integer;
  v_push_after_normal integer;
begin
  perform pg_temp.set_user('11111111-1111-1111-1111-111111111111', 'admin@tm.co.kr');

  v_full_payload := jsonb_build_object(
    'vendors', jsonb_build_array(jsonb_build_object('id','v-34','code','V34','name','34거래처')),
    'warehouse_groups', jsonb_build_array(jsonb_build_object('id','wg-34','code','WG34','name','34그룹')),
    'warehouses', jsonb_build_array(jsonb_build_object('id','w-34','code','W34','group','WG34','name','34창고')),
    'items', jsonb_build_array(jsonb_build_object('id','i-34','code','I34','name','34품목','spec','S','unit','EA','price',1000)),
    'layout_hotspots', jsonb_build_array(jsonb_build_object('id',500,'page','crusher','device','pc','name','H500','left',10,'top',20,'width',30,'height',40)),
    'maintenance_equipment_items', jsonb_build_array(jsonb_build_object('id','eq-34','category','크러셔','name','1차조','warehouse_id','w-34','source_key','eq-sk-34')),
    'maintenance_equipment_history', jsonb_build_array(jsonb_build_object('id','eqh-34','equipment_item_id','eq-34','work_date','2026-12-01','work_type','repair','source_key','eqh-sk-34')),
    'maintenance_equipment_settings', jsonb_build_array(jsonb_build_object('id','crusher','title','파쇄설비','common_note','메모')),
    'purchases', jsonb_build_array(jsonb_build_object('id','p-34','date','2026-12-01','vendor','34거래처','warehouse','34창고','rows',jsonb_build_array(jsonb_build_object('id','pr34','item','34품목','qty',5)),'supplytotal',5000,'vattotal',500,'total',5500,'receipt_status','unreceived')),
    'maints', jsonb_build_array(jsonb_build_object('id','m-34','date','2026-12-01','title','34정비','items',jsonb_build_array(jsonb_build_object('id','mr34','item','34품목','qty',2)),'supplyTotal',2000,'vatTotal',200,'total',2200,'equipment_item_id','eq-34','equipment_work_type','repair')),
    'maintenance_purchase_links', jsonb_build_array(jsonb_build_object('id','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','maintenance_id','m-34','maintenance_row_id','mr34','purchase_id','p-34','purchase_row_id','pr34','item_name','34품목','used_qty',2,'created_by','11111111-1111-1111-1111-111111111111')),
    'card_uses', jsonb_build_array(jsonb_build_object('id','cu-34','date','2026-12-01','place','주유소','amount',50000)),
    'permit_renewals', jsonb_build_array(jsonb_build_object('id','prn-34','company','태명','title','인허가')),
    'vendor_accounts', jsonb_build_array(jsonb_build_object('id','va-34','vendor_name','34거래처','bank_name','농협')),
    'receipt_photos', jsonb_build_array(jsonb_build_object('id','rp-34','receipt_date','2026-12-01','vendor_name','34거래처')),
    'maintenance_photos', jsonb_build_array(jsonb_build_object('id','mp-34','maint_date','2026-12-01','equipment_name','1차조')),
    'maintenance_schedules', jsonb_build_array(jsonb_build_object('id','ms-34','schedule_date','2026-12-10','equipment_name','1차조')),
    'update_notices', jsonb_build_array(jsonb_build_object('id','un-34','notice_date','2026-12-01','content','업데이트')),
    'site_notices', jsonb_build_array(jsonb_build_object('id','sn-34','title','공지','content','내용')),
    'user_permissions', jsonb_build_array(jsonb_build_object('id','up-admin','email','admin@tm.co.kr','role','admin')),
    'activity_logs', jsonb_build_array(jsonb_build_object('id','al-34','module','백업','action','복구')),
    'deleted_records', jsonb_build_array(jsonb_build_object('id','dr-34','source_table','vendors','module','거래처','record_id','v-old','data','{}'::jsonb)),
    'fuel_master_options', jsonb_build_array(jsonb_build_object('id','bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','category','vehicle','name','충남80아3434')),
    'fuel_records', jsonb_build_array(jsonb_build_object('id','cccccccc-cccc-cccc-cccc-cccccccccccc','fuel_date','2026-12-01','vehicle_number','충남80아3434','usage_count',1,'quantity',100,'source_fingerprint','fp-34')),
    'dispatch_customers', jsonb_build_array(jsonb_build_object('id','dc-34','name','34배차거래처')),
    'dispatch_locations', jsonb_build_array(jsonb_build_object('id','dl-34','name','34현장','location_type','공용')),
    'dispatch_items', jsonb_build_array(jsonb_build_object('id','di-34','name','25mm쇄석')),
    'dispatch_vehicles', jsonb_build_array(jsonb_build_object('id','dv-34','vehicle_number','충남80아3434')),
    'dispatch_drivers', jsonb_build_array(jsonb_build_object('id','dd-34','name','김기사','assigned_vehicle_id','dv-34','auth_user_id','44444444-4444-4444-4444-444444444444')),
    'dispatch_orders', jsonb_build_array(jsonb_build_object('id','do-34','dispatch_date','2026-12-01','vendor_name','34배차거래처','loading_location','본사','unloading_location','34현장','item_name','25mm쇄석','total_volume',100,'volume_per_trip',20,'estimated_trip_count',5,'status','진행중','created_by','11111111-1111-1111-1111-111111111111')),
    'dispatch_order_vehicles', jsonb_build_array(jsonb_build_object('id','dov-34','order_id','do-34','vehicle_id','dv-34','driver_id','dd-34')),
    'dispatch_trips', jsonb_build_array(jsonb_build_object('id','dddddddd-dddd-dddd-dddd-dddddddddddd','dispatch_order_id','do-34','vehicle_id','dv-34','driver_id','dd-34','trip_no',1,'actual_volume',20,'status','완료','loading_completed_at','2026-12-01T01:00:00Z','unloading_completed_at','2026-12-01T02:00:00Z')),
    'dispatch_trip_locations', jsonb_build_array(jsonb_build_object('id','eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee','trip_id','dddddddd-dddd-dddd-dddd-dddddddddddd','event_type','loading','latitude',36.5,'longitude',127.3)),
    'dispatch_trip_corrections', jsonb_build_array(jsonb_build_object('id','ffffffff-ffff-ffff-ffff-ffffffffffff','trip_id','dddddddd-dddd-dddd-dddd-dddddddddddd','action','하차완료 취소','reason','오입력','before_status','완료','after_status','진행중','corrected_by','11111111-1111-1111-1111-111111111111','corrected_by_email','admin@tm.co.kr','corrected_at','2026-12-01T03:00:00Z'))
  );

  -- A. user_permissions 별도 확인 옵션 없이 호출 시 차단
  begin
    perform public.restore_erp_backup_atomic(v_full_payload, '{}'::jsonb);
    raise exception 'T04 user_permissions without confirmation should fail';
  exception when insufficient_privilege then null;
  end;

  -- B. 마지막(34번째) 테이블 실패 시 1~33번째 테이블 모두 자동 롤백
  begin
    perform public.restore_erp_backup_atomic(
      jsonb_set(v_full_payload, '{dispatch_trip_corrections,0,action}', '"잘못된액션"'::jsonb),
      '{"allow_user_permissions_restore": true}'::jsonb
    );
    raise exception 'T04 invalid 34th table should fail';
  exception when check_violation then null;
  end;
  select count(*) into v_cnt from public.vendors where id = 'v-34';
  if v_cnt <> 0 then raise exception 'T04 34th-table failure did NOT roll back vendors!'; end if;

  -- C. auth.users 미존재 참조 기본 정책(abort) 차단 확인
  begin
    perform public.restore_erp_backup_atomic(
      jsonb_set(v_full_payload, '{dispatch_trip_corrections,0,corrected_by}', '"99999999-9999-9999-9999-999999999999"'::jsonb),
      '{"allow_user_permissions_restore": true}'::jsonb
    );
    raise exception 'T04 missing auth.users ref should abort by default';
  exception when foreign_key_violation then null;
  end;

  -- D. 34개 전체 테이블 정상 복구 + 푸시 억제 확인
  select count(*) into v_push_before from public.dispatch_push_notices;
  v_res := public.restore_erp_backup_atomic(
    v_full_payload,
    '{"allow_user_permissions_restore": true}'::jsonb
  );
  if (v_res ->> 'ok')::boolean is not true then raise exception 'T04 34-table restore failed'; end if;
  if (select count(*) from jsonb_object_keys(v_res -> 'applied')) <> 34 then
    raise exception 'T04 expected 34 applied tables, got %', (select count(*) from jsonb_object_keys(v_res -> 'applied'));
  end if;

  select count(*) into v_push_after_restore from public.dispatch_push_notices;
  if v_push_after_restore <> v_push_before then
    raise exception 'T04 restore triggered push notices! before=% after=%', v_push_before, v_push_after_restore;
  end if;

  -- E. layout_hotspots IDENTITY 복구(500) 이후 정상 INSERT 시 501 자동 발급 (충돌 없음)
  insert into public.layout_hotspots (page, device, name) values ('crusher', 'pc', 'H-NEXT')
  returning id into v_next_hotspot_id;
  if v_next_hotspot_id <= 500 then
    raise exception 'T04 layout_hotspots sequence did not advance past 500 (got %)', v_next_hotspot_id;
  end if;

  raise notice 'PASS T04: 34-table atomic restore, rollback, IDENTITY seq, auth policy, push suppression';
end $$;

-- 복구 트랜잭션 커밋 이후 별도 트랜잭션에서 정상 배차·운행 저장 → 푸시 억제 자동 해제 및 알림 정상 생성 확인
insert into public.dispatch_orders (
  id, dispatch_date, vendor_name, loading_location, unloading_location,
  item_name, total_volume, volume_per_trip, estimated_trip_count, status
) values ('do-live', '2026-12-16', '정상거래처', '본사', '현장', '쇄석', 50, 15, 4, '대기');

insert into public.dispatch_trips (
  dispatch_order_id, vehicle_id, driver_id, trip_no, actual_volume, status,
  loading_completed_at, unloading_completed_at
) values ('do-live', 'dv-34', 'dd-34', 1, 15, '완료', now() - interval '10 min', now());

do $$
declare v_push_cnt integer;
begin
  select count(*) into v_push_cnt from public.dispatch_push_notices where order_id = 'do-live';
  if v_push_cnt < 2 then
    raise exception 'T05 normal post-restore saves did not trigger push notices (count=%)', v_push_cnt;
  end if;
  select count(*) into v_push_cnt from public.dispatch_push_notices where order_id = 'do-34';
  if v_push_cnt <> 0 then
    raise exception 'T05 restored order do-34 leaked deferred push notice (count=%)', v_push_cnt;
  end if;
  raise notice 'PASS T05: deferred capture_order suppressed on do-34 (0) & fired on normal do-live (%)', v_push_cnt;
end $$;

-- ============================================================================
-- T06. 삭제된 구매·정비 재생성 방지 + p_request_id 멱등 재시도 및 상이 내용 차단
-- ============================================================================
do $$
declare
  v_res1 jsonb;
  v_res2 jsonb;
  v_cnt integer;
begin
  perform pg_temp.set_user('22222222-2222-2222-2222-222222222222', 'office@tm.co.kr');

  -- 1) 삭제되었거나 존재하지 않는 ID에 수정 요청(p_is_new=false) → 재생성 차단(40001)
  begin
    perform public.save_purchase_safe(
      jsonb_build_object('id', 'p-deleted-ghost', 'date', '2026-12-16', 'vendor', '유령', 'rows', '[]'::jsonb),
      1, false
    );
    raise exception 'T06 deleted purchase edit should not resurrect';
  exception when serialization_failure then null;
  end;
  select count(*) into v_cnt from public.purchases where id = 'p-deleted-ghost';
  if v_cnt <> 0 then raise exception 'T06 deleted purchase was resurrected!'; end if;

  begin
    perform public.save_maintenance_with_links(
      jsonb_build_object('id', 'm-deleted-ghost', 'date', '2026-12-16', 'title', '유령정비', 'items', '[]'::jsonb),
      '[]'::jsonb, 1, false
    );
    raise exception 'T06 deleted maint edit should not resurrect';
  exception when serialization_failure then null;
  end;
  select count(*) into v_cnt from public.maints where id = 'm-deleted-ghost';
  if v_cnt <> 0 then raise exception 'T06 deleted maint was resurrected!'; end if;

  -- 2) p_request_id 기반 신규 저장 후 응답 유실 재전송 → 중복 생성 없이 동일 결과(idempotent_replay=true) 반환
  v_res1 := public.save_purchase_safe(
    jsonb_build_object('id', 'p-idem-1', 'date', '2026-12-16', 'vendor', '멱등업체', 'rows', jsonb_build_array(jsonb_build_object('id', 'pr-i1', 'qty', 5))),
    null, true, 'req-purchase-001'
  );
  v_res2 := public.save_purchase_safe(
    jsonb_build_object('id', 'p-idem-1', 'date', '2026-12-16', 'vendor', '멱등업체', 'rows', jsonb_build_array(jsonb_build_object('id', 'pr-i1', 'qty', 5))),
    null, true, 'req-purchase-001'
  );
  if (v_res2 ->> 'idempotent_replay')::boolean is not true then
    raise exception 'T06 expected idempotent_replay=true on retry';
  end if;
  select count(*) into v_cnt from public.purchases where id = 'p-idem-1';
  if v_cnt <> 1 then raise exception 'T06 duplicate purchase created on idempotent retry'; end if;

  -- 3) 동일 p_request_id에 다른 내용 전달 시 차단(23505)
  begin
    perform public.save_purchase_safe(
      jsonb_build_object('id', 'p-idem-1', 'date', '2026-12-16', 'vendor', '변조업체', 'rows', jsonb_build_array(jsonb_build_object('id', 'pr-i1', 'qty', 9))),
      null, true, 'req-purchase-001'
    );
    raise exception 'T06 different payload with same request_id should fail';
  exception when unique_violation then null;
  end;

  -- 4) 정비 신규 저장 멱등 재시도 및 상이 내용 차단
  v_res1 := public.save_maintenance_with_links(
    jsonb_build_object('id', 'm-idem-1', 'date', '2026-12-16', 'title', '멱등정비', 'items', jsonb_build_array(jsonb_build_object('id', 'mr-i1', 'qty', 2))),
    jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr-i1', 'purchase_id', 'p-idem-1', 'purchase_row_id', 'pr-i1', 'used_qty', 2)),
    null, true, 'req-maint-001'
  );
  v_res2 := public.save_maintenance_with_links(
    jsonb_build_object('id', 'm-idem-1', 'date', '2026-12-16', 'title', '멱등정비', 'items', jsonb_build_array(jsonb_build_object('id', 'mr-i1', 'qty', 2))),
    jsonb_build_array(jsonb_build_object('maintenance_row_id', 'mr-i1', 'purchase_id', 'p-idem-1', 'purchase_row_id', 'pr-i1', 'used_qty', 2)),
    null, true, 'req-maint-001'
  );
  if (v_res2 ->> 'idempotent_replay')::boolean is not true then
    raise exception 'T06 expected maint idempotent_replay=true';
  end if;

  begin
    perform public.save_maintenance_with_links(
      jsonb_build_object('id', 'm-idem-1', 'date', '2026-12-16', 'title', '다른정비', 'items', '[]'::jsonb),
      '[]'::jsonb, null, true, 'req-maint-001'
    );
    raise exception 'T06 different maint payload with same request_id should fail';
  exception when unique_violation then null;
  end;

  raise notice 'PASS T06: deleted-record resurrection blocked & request_id idempotency verified';
end $$;

-- ============================================================================
-- T07. 직접 INSERT/UPDATE 경로 정합성 검증 (트리거 기반)
-- ============================================================================
do $$
begin
  -- 1) 직접 UPDATE purchases: 연결된 수량(2) 미만(1)으로 축소 차단
  begin
    update public.purchases
    set rows = jsonb_build_array(jsonb_build_object('id', 'pr-i1', 'qty', 1))
    where id = 'p-idem-1';
    set constraints all immediate;
    raise exception 'T07 direct purchase shrink below linked qty should fail';
  exception when check_violation then null;
  end;

  -- 2) 직접 INSERT maintenance_purchase_links: 존재하지 않는 purchase_row_id 차단
  begin
    insert into public.maintenance_purchase_links (
      maintenance_id, maintenance_row_id, purchase_id, purchase_row_id, used_qty
    ) values ('m-idem-1', 'mr-i1', 'p-idem-1', 'pr-nonexistent', 1);
    set constraints all immediate;
    raise exception 'T07 direct link insert with missing row id should fail';
  exception when foreign_key_violation then null;
  end;

  -- 3) 직접 INSERT maintenance_purchase_links: 기사용 2 + 신규 4 = 6 > 구매수량 5 초과 차단
  insert into public.maints (id, date, title, items)
  values ('m-direct-over', '2026-12-16', '직접초과', jsonb_build_array(jsonb_build_object('id', 'mr-d1', 'qty', 4)));
  begin
    insert into public.maintenance_purchase_links (
      maintenance_id, maintenance_row_id, purchase_id, purchase_row_id, used_qty
    ) values ('m-direct-over', 'mr-d1', 'p-idem-1', 'pr-i1', 4);
    set constraints all immediate;
    raise exception 'T07 direct over-quantity link insert should fail';
  exception when check_violation then null;
  end;

  -- 4) 직접 UPDATE maints: 연결된 maintenance_row_id 제거 차단
  begin
    update public.maints set items = '[]'::jsonb where id = 'm-idem-1';
    set constraints all immediate;
    raise exception 'T07 direct maint item removal while linked should fail';
  exception when foreign_key_violation then null;
  end;

  raise notice 'PASS T07: direct INSERT/UPDATE trigger integrity verified';
end $$;

-- ============================================================================
-- T08. 34개 테이블 2회 반복 복구(중복 없음) + 시퀀스 하향 방지 + 누락키 vs 명시적 null + UNIQUE 충돌 롤백
-- ============================================================================
do $$
declare
  v_seq_name text := pg_catalog.pg_get_serial_sequence('public.layout_hotspots', 'id');
  v_seq_before bigint;
  v_seq_after bigint;
  v_cnt integer;
  v_active boolean;
  v_memo text;
begin
  perform pg_temp.set_user('11111111-1111-1111-1111-111111111111', 'admin@tm.co.kr');

  -- A. 기존 시퀀스를 600으로 올린 뒤, 최대 ID가 500인 백업을 복구해도 시퀀스가 600 아래로 내려가지 않음
  perform pg_catalog.setval(v_seq_name, 600, true);
  v_seq_before := pg_catalog.pg_sequence_last_value(v_seq_name::regclass);

  perform public.restore_erp_backup_atomic(
    jsonb_build_object(
      'layout_hotspots', jsonb_build_array(jsonb_build_object('id', 500, 'page', 'crusher', 'device', 'pc', 'name', 'H500', 'left', 12)),
      'vendors', jsonb_build_array(jsonb_build_object('id', 'v-34', 'code', 'V34', 'name', '34거래처')),
      'dispatch_customers', jsonb_build_array(jsonb_build_object('id', 'dc-null-test', 'name', '기본값검증거래처'))
    ),
    '{}'::jsonb
  );

  v_seq_after := pg_catalog.pg_sequence_last_value(v_seq_name::regclass);
  if v_seq_after < v_seq_before then
    raise exception 'T08 sequence lowered! before=% after=%', v_seq_before, v_seq_after;
  end if;

  -- B. 동일 백업 2회 반복 복구 시 중복 행 없음
  select count(*) into v_cnt from public.vendors where id = 'v-34';
  if v_cnt <> 1 then raise exception 'T08 repeat restore duplicated vendor row'; end if;

  -- C. 누락 키(active, memo 생략)는 기본값(true, '') 보존 확인
  select active, memo into v_active, v_memo from public.dispatch_customers where id = 'dc-null-test';
  if v_active is not true or v_memo <> '' then
    raise exception 'T08 omitted keys did not preserve defaults (active=%, memo=%)', v_active, v_memo;
  end if;

  -- D. 명시적 null 전달 시 NOT NULL 컬럼(active)은 제약조건 위반으로 차단 (누락 키와 명확히 구분)
  begin
    perform public.restore_erp_backup_atomic(
      jsonb_build_object(
        'dispatch_customers', jsonb_build_array(jsonb_build_object('id', 'dc-null-fail', 'name', '널실패', 'active', null))
      ),
      '{}'::jsonb
    );
    raise exception 'T08 explicit null on NOT NULL column should fail';
  exception when not_null_violation then null;
  end;

  -- E. 기존 DB와 다른 ID의 UNIQUE 충돌(layout_hotspots (page,device,name)) → 전체 롤백
  begin
    perform public.restore_erp_backup_atomic(
      jsonb_build_object(
        'vendors', jsonb_build_array(jsonb_build_object('id', 'v-should-rollback', 'name', '롤백대상')),
        'layout_hotspots', jsonb_build_array(jsonb_build_object('id', 505, 'page', 'crusher', 'device', 'pc', 'name', 'H500'))
      ),
      '{}'::jsonb
    );
    raise exception 'T08 layout_hotspots UNIQUE conflict should fail';
  exception when unique_violation then null;
  end;
  select count(*) into v_cnt from public.vendors where id = 'v-should-rollback';
  if v_cnt <> 0 then raise exception 'T08 UNIQUE conflict did not roll back vendors!'; end if;

  raise notice 'PASS T08: repeat restore idempotency, monotonic seq (>=600), missing-vs-null, UNIQUE conflict rollback';
end $$;

-- ============================================================================
-- T09. 실제 SET ROLE authenticated / SET ROLE anon 권한 검증 + 타 사용자 멱등성 차단 + p_is_new NULL 차단 + 5개 역할 검증
-- ============================================================================
-- 배차관리자(dispatch_admin) 및 기사(driver) 테스트 시드 추가
insert into auth.users (id, email) values
  ('55555555-5555-5555-5555-555555555555', 'dispatch_admin@tm.co.kr');
insert into public.user_permissions (id, email, role, permissions) values
  ('up-dadmin', 'dispatch_admin@tm.co.kr', 'office', '{}'::jsonb),
  ('up-driver', 'driver@tm.co.kr', 'field', '{}'::jsonb);
insert into public.dispatch_admin_users (user_id) values ('55555555-5555-5555-5555-555555555555');

-- A. SET ROLE anon: 모든 저장·휴지통·복구·구버전 배차·내부 멱등 함수 실행 차단 확인
begin;
set local role anon;
do $$
begin
  begin
    perform public.save_purchase_safe('{"id":"anon-p"}'::jsonb, null, true, 'anon-req');
    raise exception 'T09 anon should not execute save_purchase_safe';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.save_maintenance_with_links('{"id":"anon-m"}'::jsonb, '[]'::jsonb, null, true, 'anon-req');
    raise exception 'T09 anon should not execute save_maintenance_with_links';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.restore_erp_backup_atomic('{}'::jsonb);
    raise exception 'T09 anon should not execute restore_erp_backup_atomic';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.save_dispatch_order('{"id":"anon-do"}'::jsonb, array[]::text[]);
    raise exception 'T09 anon should not execute legacy save_dispatch_order';
  exception when insufficient_privilege then null;
  end;
  begin
    perform private.erp_check_idempotency('x', 'purchases', 'p1', 'h');
    raise exception 'T09 anon should not execute private.erp_check_idempotency';
  exception when insufficient_privilege then null;
  end;
  raise notice 'PASS T09-A: SET ROLE anon blocked on all RPCs and private helpers';
end $$;
commit;

-- B. SET ROLE authenticated: 실제 authenticated 역할로 SECURITY INVOKER + 멱등성 + 타 사용자 격리 + p_is_new NULL + 5개 역할 검증
begin;
set local role authenticated;
do $$
declare
  v_res jsonb;
begin
  -- private.erp_save_idempotency 테이블 직접 접근 차단 확인
  begin
    perform * from private.erp_save_idempotency;
    raise exception 'T09 authenticated must NOT read private.erp_save_idempotency directly';
  exception when insufficient_privilege then null;
  end;

  -- 사무실직원(office): authenticated 역할로 p_request_id 포함 구매·정비 신규 저장 + 멱등 재시도 성공
  perform set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', true);
  perform set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","email":"office@tm.co.kr"}', true);

  -- p_is_new IS NULL 차단 확인
  begin
    perform public.save_purchase_safe('{"id":"p-null-flag","rows":[]}'::jsonb, null, null, 'req-null-1');
    raise exception 'T09 p_is_new=NULL should fail on save_purchase_safe';
  exception when data_exception then null;
  end;
  begin
    perform public.save_maintenance_with_links('{"id":"m-null-flag","items":[]}'::jsonb, '[]'::jsonb, null, null, 'req-null-2');
    raise exception 'T09 p_is_new=NULL should fail on save_maintenance_with_links';
  exception when data_exception then null;
  end;

  v_res := public.save_purchase_safe(
    jsonb_build_object('id', 'p-auth-1', 'date', '2026-12-16', 'vendor', '권한검증', 'rows', jsonb_build_array(jsonb_build_object('id', 'pr1', 'qty', 5))),
    null, true, 'req-auth-office-1'
  );
  if (v_res ->> 'ok')::boolean is not true then raise exception 'T09 authenticated save_purchase_safe failed'; end if;

  v_res := public.save_purchase_safe(
    jsonb_build_object('id', 'p-auth-1', 'date', '2026-12-16', 'vendor', '권한검증', 'rows', jsonb_build_array(jsonb_build_object('id', 'pr1', 'qty', 5))),
    null, true, 'req-auth-office-1'
  );
  if (v_res ->> 'idempotent_replay')::boolean is not true then raise exception 'T09 authenticated idempotent replay failed'; end if;

  -- 다른 사용자(admin)가 office의 request_id로 재전송 시 타 사용자 결과 반환 금지(42501 idempotency_forbidden)
  perform set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', true);
  perform set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","email":"admin@tm.co.kr"}', true);
  begin
    perform public.save_purchase_safe(
      jsonb_build_object('id', 'p-auth-1', 'date', '2026-12-16', 'vendor', '권한검증', 'rows', jsonb_build_array(jsonb_build_object('id', 'pr1', 'qty', 5))),
      null, true, 'req-auth-office-1'
    );
    raise exception 'T09 cross-user idempotency replay must be blocked!';
  exception when insufficient_privilege then null;
  end;

  -- 현장직원(field, maint_new=true): 신규 정비 등록 허용 / 수정·휴지통·복구 차단
  perform set_config('request.jwt.claim.sub', '33333333-3333-3333-3333-333333333333', true);
  perform set_config('request.jwt.claims', '{"sub":"33333333-3333-3333-3333-333333333333","email":"field@tm.co.kr"}', true);
  v_res := public.save_maintenance_with_links(
    jsonb_build_object('id', 'm-auth-field', 'date', '2026-12-16', 'title', '현장등록', 'items', '[]'::jsonb),
    '[]'::jsonb, null, true, 'req-auth-field-1'
  );
  if (v_res ->> 'ok')::boolean is not true then raise exception 'T09 field maint_new failed under SET ROLE authenticated'; end if;
  begin
    perform public.move_record_to_trash_atomic('maints', '정비', 'm-auth-field', '', '');
    raise exception 'T09 field should not move to trash';
  exception when insufficient_privilege then null;
  end;

  -- 기사(driver, maint_new 없음): 정비 등록·복구 차단
  perform set_config('request.jwt.claim.sub', '44444444-4444-4444-4444-444444444444', true);
  perform set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-4444-444444444444","email":"driver@tm.co.kr"}', true);
  begin
    perform public.save_maintenance_with_links(
      jsonb_build_object('id', 'm-auth-driver', 'date', '2026-12-16', 'title', '기사시도', 'items', '[]'::jsonb),
      '[]'::jsonb, null, true, 'req-auth-driver-1'
    );
    raise exception 'T09 driver should not create maint';
  exception when insufficient_privilege then null;
  end;

  -- 배차관리자(dispatch_admin_users): 백업 복구 허용 확인
  perform set_config('request.jwt.claim.sub', '55555555-5555-5555-5555-555555555555', true);
  perform set_config('request.jwt.claims', '{"sub":"55555555-5555-5555-5555-555555555555","email":"dispatch_admin@tm.co.kr"}', true);
  v_res := public.restore_erp_backup_atomic(
    jsonb_build_object('vendors', jsonb_build_array(jsonb_build_object('id', 'v-dadmin', 'name', '배차관리자복구'))),
    '{}'::jsonb
  );
  if (v_res ->> 'ok')::boolean is not true then raise exception 'T09 dispatch_admin restore failed'; end if;

  raise notice 'PASS T09-B: SET ROLE authenticated verified across 5 roles + cross-user idempotency blocked + p_is_new NULL blocked';
end $$;
commit;
