# 태명산업개발 ERP 운영 반영 및 복구 런북 (Phase 5)

> **중요**: 이 문서는 운영 반영을 위한 사전 준비·적용·활성화·원복·장애 대응 절차서입니다.  
> 운영 반영 전 **반드시 스테이징(격리된 테스트 Supabase) 환경에서 전체 절차를 1회 이상 리허설**한 뒤 진행해야 합니다.

---

## 1. 운영 반영 전 사전 점검 (읽기 전용)

### 1-1. 사전 점검 SQL 실행
1. Supabase Dashboard → SQL Editor에서 [`supabase/review/phase5_prod_precheck_readonly.sql`](../supabase/review/phase5_prod_precheck_readonly.sql)을 실행합니다. (100% `SELECT` 전용, DB 변경 없음)
2. 아래 항목을 모두 확인하고 결과를 기록합니다.
   - **[점검 1]** 34개 업무 테이블이 모두 존재하며 RLS 활성화(`rls_enabled = true`) 상태인지 확인
   - **[점검 2]** `row_version` 컬럼 및 3차 RPC 함수가 아직 적용되지 않았음을 확인
   - **[점검 3]** `purchases`, `maints`, `maintenance_purchase_links`, `deleted_records`, `user_permissions`의 운영 RLS 정책 원문을 백업·검토하여 아래 권한이 보장되는지 확인:
     - `admin`: 전체 허용
     - `office`: 구매·정비·휴지통·연결 CRUD 허용, `restore_erp_backup_atomic` 차단
     - `field`: `maints` 신규 등록(`maint_new`) 허용, 구매·휴지통·백업 복구 차단
     - `dispatch_manager` / `driver`: 배차 전용, 구매·정비·백업 차단
   - **[점검 4]** `dispatch_orders` / `dispatch_order_vehicles` 배차 알림 트리거 목록 확인 (`restore_erp_backup_atomic` 실행 중 `app.erp_restore_in_progress = 'on'` 감지 여부 확인 필요)
   - **[점검 5~7]** 기존 데이터 이상 여부 확인:
     - `purchases.rows` / `maints.items` 내 `id` 누락·중복·음수 수량 건수
     - `maintenance_purchase_links` 고아 연결 또는 구매/정비 수량 초과 건수
     - **주의**: 기존에 이미 수량 초과·고아 연결이 존재하면, 3차 트리거(`erp_enforce_link_quantities`) 적용 후 해당 레코드 수정 시 차단될 수 있으므로 사전 정리 여부를 업무 담당자와 확정해야 합니다.
   - **[점검 8]** `deleted_records.source_table` 분포 확인 (미지원 테이블 레코드 존재 시 레거시 경로 동작 확인)
   - **[점검 9]** `layout_hotspots` 시퀀스 `last_value >= max_table_id` 확인
   - **[점검 10]** `user_permissions`에 최소 1명 이상의 `admin` 계정이 존재하는지 확인

### 1-2. 운영 반영 직전 전체 백업 확보
1. ERP 관리자 화면 → **기초정보 > 데이터 백업**에서 **JSON 전체 백업** 및 **첨부파일 포함 백업**을 실행합니다.
2. Supabase Dashboard → **Database > Backups**에서 수동 스냅샷(Point-in-Time Recovery 기준 시각 기록)을 확보합니다.
3. 백업 파일의 테이블별 건수가 `[점검 1]`의 행 수와 일치하는지 확인합니다.

---

## 2. 신규 SQL 적용 순서 (유지보수 시간대 권장)

> **자동 마이그레이션 금지**: `supabase/review/`의 파일은 자동 실행되지 않으므로 아래 순서대로 수동 적용합니다.

| 순서 | 적용 파일 | 주요 내용 | 비고 |
|---|---|---|---|
| 1 | `supabase/review/phase3_01_purchase_maintenance_integrity_review.sql` | `row_version` 컬럼, 멱등성 테이블(`private.erp_request_idempotency`), `private.erp_check_idempotency` / `erp_store_idempotency`(소유자 검증 포함), 수량·행 ID·소수점 검증 트리거, `save_purchase_safe`, `save_maintenance_with_links` | 단일 트랜잭션 적용 권장 |
| 2 | `supabase/review/phase3_02_trash_atomic_review.sql` | 원자적 휴지통 이동·복원 RPC(`move_record_to_trash_atomic`, `restore_deleted_record_atomic`, 영향 행 수 검증 포함) | 1번 적용 직후 적용 |
| 3 | `supabase/review/phase3_03_dispatch_push_suppress_and_acl_review.sql` | 백업 복구 중 배차 푸시 억제(`app.erp_restore_in_progress`) 및 `save_dispatch_order` anon 권한 차단 | 2번 적용 직후 적용 |
| 4 | `supabase/review/restore_erp_backup_atomic_review.sql` | 34개 업무 테이블 원자적 백업 복구 RPC(`restore_erp_backup_atomic`), `layout_hotspots` 시퀀스 단조 증가 동기화 | 3번 적용 직후 적용 |
| 5 | 적용 직후 확인 SQL | `pg_proc`에서 5개 public RPC + 2개 private 멱등성 함수 존재 및 `prosecdef` / 권한 확인 | `anon` 실행 권한 없음, `authenticated`에서 `save_*` 호출 가능 |
| 6 | 앱 배포 (플래그 **OFF** 유지) | `VITE_ENABLE_ATOMIC_ERP=false` (또는 미설정) 상태로 프론트엔드 배포 | 기존 ERP 경로와 100% 동일 동작 확인 |

---

## 3. 기능 플래그(`VITE_ENABLE_ATOMIC_ERP`) 활성화 절차

1. **사전 확인 (플래그 OFF 상태 배포 직후)**
   - 관리자·사무실·현장·배차·기사 계정으로 로그인하여 기존 화면 및 구매/정비 등록·수정·조회 정상 동작 확인.
   - `VITE_ENABLE_ATOMIC_ERP=false` 상태에서 전체 백업 복구 버튼 클릭 시 비원자적 복구로 넘어가지 않고 명시적 차단 안내가 표시되는지 확인.
2. **플래그 ON 전환**
   - Vercel 환경변수에 `VITE_ENABLE_ATOMIC_ERP=true` 설정 후 재배포합니다.
3. **활성화 직후 스모크 검증 (테스트 건 1건으로 검증 후 정리)**
   - 구매 신규 등록 → 수정 → 동시 수정 충돌 안내 확인 → 휴지통 이동 → 복원
   - 정비 신규 등록(구매품목 연결 포함) → 수량 초과 시 차단 확인 → 연결 추가/해제 작업로그 기록 확인 → 휴지통 이동 → 복원
   - 현장직원 계정으로 `maint_new` 등록 정상 동작 확인
   - 비관리자 계정으로 백업 복구 메뉴 접근/실행 차단 확인

---

## 4. 원복 SQL 및 원복 순서

### 4-1. 즉시 원복 (앱 기능 플래그만 OFF — 무중단)
1. Vercel 환경변수에서 `VITE_ENABLE_ATOMIC_ERP=false`로 변경 후 재배포합니다.
2. **효과**: 프론트엔드가 즉시 기존 저장/삭제/복원 경로로 복귀하며, 신규 RPC(`save_purchase_safe`, `save_maintenance_with_links`, `move_record_to_trash_atomic`, `restore_deleted_record_atomic`, `restore_erp_backup_atomic`) 호출이 중단됩니다.
   - 주의: DB의 `maintenance_purchase_links` 수량 검증 트리거는 남아 있으므로, 트리거까지 완전히 제거해야 한다면 아래 4-2를 실행합니다.

### 4-2. DB 객체 완전 원복
1. **먼저 4-1(플래그 OFF 배포)을 완료**하여 신규 RPC 호출을 완전히 차단합니다.
2. Supabase SQL Editor에서 [`supabase/review/phase3_99_rollback_review.sql`](../supabase/review/phase3_99_rollback_review.sql)을 실행합니다.
   - 제거 대상: 5개 public RPC, 2개 private 멱등성 함수, 수량 검증 트리거(`trg_erp_enforce_link_quantities` 등), `private.erp_request_idempotency` 테이블, `purchases.row_version` / `maints.row_version` 컬럼.
   - 보존 대상: 기존 34개 업무 테이블 데이터 및 기존 RLS 정책은 일체 삭제·변경하지 않습니다.
3. 원복 후 `[점검 2]` SQL을 재실행하여 신규 함수·컬럼이 모두 제거되었는지 확인합니다.

---

## 5. 장애 발생 시 복구 절차

| 장애 유형 | 증상 | 즉시 조치 | 후속 확인 |
|---|---|---|---|
| **A. 권한(RLS) 오류로 저장/삭제 실패** | 특정 역할(예: 현장직원, 사무실직원)에서 `permission denied` 또는 `RLS violation` 발생 | 1) 즉시 `VITE_ENABLE_ATOMIC_ERP=false` 전환<br>2) 해당 역할과 실패 RPC명 기록 | 운영 `pg_policies` 원문과 `SECURITY INVOKER` 경로 대조 후 정책/SQL 보완 |
| **B. 네트워크 응답 유실** | 저장 중 타임아웃/네트워크 끊김 발생 | **절대 레거시 경로로 우회하지 말고** 화면을 닫지 않은 채 동일 입력으로 재시도(동일 `requestId`로 멱등 재응답) | 새로고침 후에도 목록에서 1건만 저장되었는지 및 작업로그 1회 기록 여부 확인 |
| **C. 기존 데이터 이상으로 수정 차단** | 과거 고아 연결/수량 초과 데이터 수정 시 트리거 차단 | 1) 해당 구매/정비 ID 확인<br>2) 긴급 업무 차단 시 4-1 → 4-2 원복 | `[점검 7]` SQL로 이상 연결 내역 정리 후 재적용 |
| **D. 전체 백업 복구 중 네트워크 끊김** | `restore_erp_backup_atomic` 응답 미수신 (`outcomeUnknown`) | **전체 롤백됐다고 단정하지 말 것**. 1분 대기 후 실제 DB 주요 테이블 건수 및 최근 레코드 조회로 반영 여부 확인 | 미반영 확인 시에만 재실행, 반영 완료 확인 시 첨부파일 복구 단계로 진행 |

---

## 6. 운영 반영 후 업무 체크리스트

- [ ] **구매**: 신규 등록 / 수정 / 지급상태·지급일·수취상태·수취일·세금계산서 보존 / 동시 수정 충돌 안내 / 엑셀 업로드·다운로드 / 거래처별 단가 이력
- [ ] **정비**: 신규 등록(현장직원 포함) / 수정 / 구매품목 연결·잔여수량·초과 차단 / 연결 추가·해제 작업로그 / 정비사진 처리완료 연동 / 정비일정 완료(기존 내역 덮어쓰기 방지) / 설비현황 연동
- [ ] **휴지통**: 구매·정비 삭제(원자적 이동) / 복원(연결 포함) / 동시 복구 중복 차단 / 영구삭제
- [ ] **백업·복구**: 34개 테이블 JSON 전체 백업(1,000건 초과 테이블 건수 일치) / 첨부파일 포함 백업(비공개 유류 영수증 포함) / 미사용 첨부파일 검사 시 오삭제 차단
- [ ] **기타 업무 회귀 없음**: 법인카드 / 유류관리 / 배차관리·기사 모바일 / 운송실적·엑셀 출력 / 입찰공고 / 기초정보 / 사용자 권한 / 작업로그

---

## 7. 기존 데이터 백업 및 복구 검증 절차 (스테이징 리허설용)

1. 운영 DB에서 확보한 익명화/복제 스냅샷을 **별도 스테이징 프로젝트**에 복원합니다. (운영 DB에서 복구 테스트 절대 금지)
2. 스테이징에서 v1 구형 백업 JSON 및 v2 신규 백업 JSON으로 `restore_erp_backup_atomic`을 실행합니다.
   - 동일 백업 2회 반복 복구 시 중복 생성 없음 확인
   - 기존 DB와 구매수량 초과 / `source_key` / `source_fingerprint` 충돌 시 복구 사전 차단 확인
   - 강제 오류 유발 시 전체 트랜잭션 롤백(부분 반영 0건) 확인
   - `layout_hotspots` 복구 직후 신규 도면 핫스팟 INSERT 시 PK 충돌 없음 확인
3. 첨부파일 원본 복구 UI에서 미리보기 → 복구 실행 → 기존 파일 덮어쓰기 방지 → 실패 건 재시도 동작을 확인합니다.
   - **한계 명시**: DB 트랜잭션과 Storage 업로드는 별개이므로, DB 복구 성공 후 Storage 일부 실패 시 UI의 **실패 파일 재시도** 기능으로 보완합니다.
