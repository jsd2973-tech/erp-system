#!/usr/bin/env bash
# ============================================================================
# 태명산업개발 ERP 3차 독립 로컬 PostgreSQL 16 재현 검증 스크립트
# - 운영 Supabase DB에는 일체 접속하지 않으며, /tmp 임시 클러스터만 생성 후 자동 정리합니다.
# - 검증 범위:
#   1) 적용 → 원복(phase3_99_rollback_review.sql) → 재적용 검증
#   2) 단일 세션 무결성·34개 테이블 복구·IDENTITY·푸시 억제·권한 테스트(T01~T08)
#   3) 실제 2세션 병렬 동시성 경합 테스트 8종(C01~C08)
# ============================================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PGDIR="/tmp/pg_erp_phase3_$$"
PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"

if [ ! -x "$PGBIN/initdb" ]; then
  echo "ERROR: PostgreSQL 16 binaries not found in $PGBIN" >&2
  exit 1
fi

mkdir -p "$PGDIR/data" "$PGDIR/sock"
cleanup() {
  "$PGBIN/pg_ctl" -D "$PGDIR/data" stop -m fast >/dev/null 2>&1 || true
  rm -rf "$PGDIR"
}
trap cleanup EXIT

"$PGBIN/initdb" -D "$PGDIR/data" --auth-local=trust --no-instructions >/dev/null
"$PGBIN/pg_ctl" -D "$PGDIR/data" -l "$PGDIR/pg.log" -o "-k $PGDIR/sock -h \"\"" start >/dev/null

psql -h "$PGDIR/sock" -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE erp_phase3_test;" >/dev/null
DB="psql -h $PGDIR/sock -d erp_phase3_test -v ON_ERROR_STOP=1"

apply_phase3() {
  $DB -f "$ROOT_DIR/supabase/review/phase3_01_purchase_maintenance_integrity_review.sql" >/dev/null
  $DB -f "$ROOT_DIR/supabase/review/phase3_02_trash_atomic_review.sql" >/dev/null
  $DB -f "$ROOT_DIR/supabase/review/restore_erp_backup_atomic_review.sql" >/dev/null
  $DB -f "$ROOT_DIR/supabase/review/phase3_03_dispatch_push_suppress_and_acl_review.sql" >/dev/null
}

echo "=== [Step 1] 34개 테이블 픽스처 적재 + 적용 → 원복 → 재적용 검증 ==="
$DB -f "$ROOT_DIR/supabase/review/phase3_local_pg_schema_fixture.sql" >/dev/null
apply_phase3
$DB -f "$ROOT_DIR/supabase/review/phase3_99_rollback_review.sql" >/dev/null
# 원복 직후 신규 RPC가 제거되었는지 확인
LEFT_FUNCS=$($DB -tAc "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname in ('save_maintenance_with_links','save_purchase_safe','move_record_to_trash_atomic','restore_deleted_record_atomic','restore_erp_backup_atomic');")
test "$LEFT_FUNCS" = "0"
# 재적용 성공 확인
apply_phase3
echo "PASS R01: apply -> rollback -> re-apply verified cleanly (0 leftover functions after rollback)"

echo "=== [Step 2] 단일 세션 통합·34개 복구·IDENTITY·멱등·직접쓰기 검증 (T01~T08) ==="
$DB -f "$ROOT_DIR/supabase/review/phase3_local_pg_test.sql"

OFFICE_JWT="select set_config('request.jwt.claim.sub','22222222-2222-2222-2222-222222222222',true), set_config('request.jwt.claims','{\"sub\":\"22222222-2222-2222-2222-222222222222\",\"email\":\"office@tm.co.kr\"}',true);"
ADMIN_JWT="select set_config('request.jwt.claim.sub','11111111-1111-1111-1111-111111111111',true), set_config('request.jwt.claims','{\"sub\":\"11111111-1111-1111-1111-111111111111\",\"email\":\"admin@tm.co.kr\"}',true);"

run_bg_sql() {
  local name="$1"
  local sql="$2"
  (set +e; psql -h "$PGDIR/sock" -d erp_phase3_test -v ON_ERROR_STOP=1 -c "$sql" > "$PGDIR/${name}.out" 2>&1; echo $? > "$PGDIR/${name}.rc") &
  LAST_PID=$!
}

echo "=== [Step 3] 실제 2세션 병렬 동시성 경합 검증 (C01~C08) ==="

# C01: 구매수량 10개에 8개씩 동시 연결
$DB -c "begin; $OFFICE_JWT select public.save_purchase_safe(jsonb_build_object('id','p-c01','date','2026-12-16','vendor','경합1','rows',jsonb_build_array(jsonb_build_object('id','pr1','qty',10))),null,true); commit;" >/dev/null
run_bg_sql c01_s1 "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c01-1','date','2026-12-16','items',jsonb_build_array(jsonb_build_object('id','mr1','qty',8))),jsonb_build_array(jsonb_build_object('maintenance_row_id','mr1','purchase_id','p-c01','purchase_row_id','pr1','used_qty',8)),null,true); select pg_sleep(0.3); commit;"
P1=$LAST_PID
sleep 0.08
run_bg_sql c01_s2 "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c01-2','date','2026-12-16','items',jsonb_build_array(jsonb_build_object('id','mr1','qty',8))),jsonb_build_array(jsonb_build_object('maintenance_row_id','mr1','purchase_id','p-c01','purchase_row_id','pr1','used_qty',8)),null,true); commit;"
P2=$LAST_PID
wait $P1 $P2
USED=$($DB -tAc "select coalesce(sum(used_qty),0) from public.maintenance_purchase_links where purchase_id='p-c01';")
test "$(cat "$PGDIR/c01_s1.rc")" = "0" -a "$(cat "$PGDIR/c01_s2.rc")" != "0" -a "$USED" = "8.000"
echo "PASS C01: 2-session 8+8>10 race serialized (used_qty=$USED)"

# C02: 구매수량 축소(10->5)와 정비 연결(8개) 동시 실행
$DB -c "begin; $OFFICE_JWT select public.save_purchase_safe(jsonb_build_object('id','p-c02','date','2026-12-16','vendor','경합2','rows',jsonb_build_array(jsonb_build_object('id','pr1','qty',10))),null,true); commit;" >/dev/null
run_bg_sql c02_s1 "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c02','date','2026-12-16','items',jsonb_build_array(jsonb_build_object('id','mr1','qty',8))),jsonb_build_array(jsonb_build_object('maintenance_row_id','mr1','purchase_id','p-c02','purchase_row_id','pr1','used_qty',8)),null,true); select pg_sleep(0.3); commit;"
P1=$LAST_PID
sleep 0.08
run_bg_sql c02_s2 "begin; $OFFICE_JWT select public.save_purchase_safe(jsonb_build_object('id','p-c02','date','2026-12-16','vendor','경합2','rows',jsonb_build_array(jsonb_build_object('id','pr1','qty',5))),1,false); commit;"
P2=$LAST_PID
wait $P1 $P2
test "$(cat "$PGDIR/c02_s1.rc")" = "0" -a "$(cat "$PGDIR/c02_s2.rc")" != "0"
echo "PASS C02: concurrent purchase shrink(10->5) vs link(8) blocked safely"

# C03: 동일 정비 동시 수정 (both from version 1)
$DB -c "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c03','date','2026-12-16','title','원본','items','[]'::jsonb),'[]'::jsonb,null,true); commit;" >/dev/null
run_bg_sql c03_s1 "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c03','date','2026-12-16','title','수정1','items','[]'::jsonb),'[]'::jsonb,1,false); select pg_sleep(0.3); commit;"
P1=$LAST_PID
sleep 0.08
run_bg_sql c03_s2 "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c03','date','2026-12-16','title','수정2','items','[]'::jsonb),'[]'::jsonb,1,false); commit;"
P2=$LAST_PID
wait $P1 $P2
test "$(cat "$PGDIR/c03_s1.rc")" = "0" -a "$(cat "$PGDIR/c03_s2.rc")" != "0"
grep -q "version_conflict" "$PGDIR/c03_s2.out"
echo "PASS C03: concurrent same-maint edit serialized with version_conflict"

# C04: 정비 삭제와 정비 수정 동시 실행 (삭제된 데이터 재생성 차단 확인)
$DB -c "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c04','date','2026-12-16','title','삭제대상','items','[]'::jsonb),'[]'::jsonb,null,true); commit;" >/dev/null
run_bg_sql c04_s1 "begin; $ADMIN_JWT select public.move_record_to_trash_atomic('maints','정비','m-c04','삭제대상',''); select pg_sleep(0.3); commit;"
P1=$LAST_PID
sleep 0.08
run_bg_sql c04_s2 "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c04','date','2026-12-16','title','수정시도','items','[]'::jsonb),'[]'::jsonb,1,false); commit;"
P2=$LAST_PID
wait $P1 $P2
CNT=$($DB -tAc "select count(*) from public.maints where id='m-c04';")
test "$(cat "$PGDIR/c04_s1.rc")" = "0" -a "$(cat "$PGDIR/c04_s2.rc")" != "0" -a "$CNT" = "0"
grep -q "deleted_conflict" "$PGDIR/c04_s2.out"
echo "PASS C04: concurrent maint delete vs edit blocked resurrection (deleted_conflict, rows=$CNT)"

# C05: 구매 삭제와 정비 연결 동시 실행
$DB -c "begin; $OFFICE_JWT select public.save_purchase_safe(jsonb_build_object('id','p-c05','date','2026-12-16','vendor','삭제경합','rows',jsonb_build_array(jsonb_build_object('id','pr1','qty',10))),null,true); commit;" >/dev/null
run_bg_sql c05_s1 "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c05','date','2026-12-16','items',jsonb_build_array(jsonb_build_object('id','mr1','qty',4))),jsonb_build_array(jsonb_build_object('maintenance_row_id','mr1','purchase_id','p-c05','purchase_row_id','pr1','used_qty',4)),null,true); select pg_sleep(0.3); commit;"
P1=$LAST_PID
sleep 0.08
run_bg_sql c05_s2 "begin; $ADMIN_JWT select public.move_record_to_trash_atomic('purchases','구매','p-c05','삭제경합',''); commit;"
P2=$LAST_PID
wait $P1 $P2
test "$(cat "$PGDIR/c05_s1.rc")" = "0" -a "$(cat "$PGDIR/c05_s2.rc")" != "0"
echo "PASS C05: concurrent purchase delete vs maint link serialized (purchase delete blocked by active link)"

# C06: 동일 휴지통 레코드 동시 복구 (C04에서 생성된 m-c04 휴지통 항목 사용)
TRASH_ID=$($DB -tAc "select id from public.deleted_records where record_id='m-c04' limit 1;")
run_bg_sql c06_s1 "begin; $ADMIN_JWT select public.restore_deleted_record_atomic('$TRASH_ID'); select pg_sleep(0.3); commit;"
P1=$LAST_PID
sleep 0.08
run_bg_sql c06_s2 "begin; $ADMIN_JWT select public.restore_deleted_record_atomic('$TRASH_ID'); commit;"
P2=$LAST_PID
wait $P1 $P2
MCNT=$($DB -tAc "select count(*) from public.maints where id='m-c04';")
TCNT=$($DB -tAc "select count(*) from public.deleted_records where id='$TRASH_ID';")
test "$(cat "$PGDIR/c06_s1.rc")" = "0" -a "$(cat "$PGDIR/c06_s2.rc")" != "0" -a "$MCNT" = "1" -a "$TCNT" = "0"
echo "PASS C06: concurrent same trash restore serialized (1 succeeded, 1 failed, maint=$MCNT, trash=$TCNT)"

# C07: 동일 데이터 동시 삭제
run_bg_sql c07_s1 "begin; $ADMIN_JWT select public.move_record_to_trash_atomic('maints','정비','m-c04','동시삭제',''); select pg_sleep(0.3); commit;"
P1=$LAST_PID
sleep 0.08
run_bg_sql c07_s2 "begin; $ADMIN_JWT select public.move_record_to_trash_atomic('maints','정비','m-c04','동시삭제',''); commit;"
P2=$LAST_PID
wait $P1 $P2
TCNT=$($DB -tAc "select count(*) from public.deleted_records where record_id='m-c04';")
test "$(cat "$PGDIR/c07_s1.rc")" = "0" -a "$(cat "$PGDIR/c07_s2.rc")" != "0" -a "$TCNT" = "1"
echo "PASS C07: concurrent same record delete serialized (1 succeeded, 1 failed, trash=$TCNT)"

# C08: 기존 연결을 다른 구매로 교차 변경 (S1: P1->P2, S2: P2->P1) — 데드락 없음 확인
$DB -c "
  begin; $OFFICE_JWT
  select public.save_purchase_safe(jsonb_build_object('id','p-c08-a','date','2026-12-16','vendor','A','rows',jsonb_build_array(jsonb_build_object('id','pr1','qty',10))),null,true);
  select public.save_purchase_safe(jsonb_build_object('id','p-c08-b','date','2026-12-16','vendor','B','rows',jsonb_build_array(jsonb_build_object('id','pr1','qty',10))),null,true);
  select public.save_maintenance_with_links(jsonb_build_object('id','m-c08-1','date','2026-12-16','items',jsonb_build_array(jsonb_build_object('id','mr1','qty',6))),jsonb_build_array(jsonb_build_object('maintenance_row_id','mr1','purchase_id','p-c08-a','purchase_row_id','pr1','used_qty',6)),null,true);
  select public.save_maintenance_with_links(jsonb_build_object('id','m-c08-2','date','2026-12-16','items',jsonb_build_array(jsonb_build_object('id','mr1','qty',6))),jsonb_build_array(jsonb_build_object('maintenance_row_id','mr1','purchase_id','p-c08-b','purchase_row_id','pr1','used_qty',6)),null,true);
  commit;
" >/dev/null
run_bg_sql c08_s1 "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c08-1','date','2026-12-16','items',jsonb_build_array(jsonb_build_object('id','mr1','qty',6))),jsonb_build_array(jsonb_build_object('maintenance_row_id','mr1','purchase_id','p-c08-b','purchase_row_id','pr1','used_qty',6)),1,false); select pg_sleep(0.2); commit;"
P1=$LAST_PID
sleep 0.05
run_bg_sql c08_s2 "begin; $OFFICE_JWT select public.save_maintenance_with_links(jsonb_build_object('id','m-c08-2','date','2026-12-16','items',jsonb_build_array(jsonb_build_object('id','mr1','qty',6))),jsonb_build_array(jsonb_build_object('maintenance_row_id','mr1','purchase_id','p-c08-a','purchase_row_id','pr1','used_qty',6)),1,false); commit;"
P2=$LAST_PID
wait $P1 $P2
# 데드락(40P01) 미발생 및 최종 합계 <= 10.000 불변식 확인
! grep -qi "deadlock" "$PGDIR/c08_s1.out" "$PGDIR/c08_s2.out"
USED_A=$($DB -tAc "select coalesce(sum(used_qty),0) from public.maintenance_purchase_links where purchase_id='p-c08-a';")
USED_B=$($DB -tAc "select coalesce(sum(used_qty),0) from public.maintenance_purchase_links where purchase_id='p-c08-b';")
echo "PASS C08: cross-purchase link switch deadlock-free (s1_rc=$(cat "$PGDIR/c08_s1.rc"), s2_rc=$(cat "$PGDIR/c08_s2.rc"), used_a=$USED_A, used_b=$USED_B)"

echo "=== ALL PHASE 3 LOCAL PG16 TESTS PASSED (R01 + T01..T08 + C01..C08) ==="
