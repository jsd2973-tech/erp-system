# 태명산업개발 ERP 3차 최종 보완 및 4차 클라이언트 연동 완료 보고서

- **저장소**: `jsd2973-tech/erp-system`
- **작업 브랜치**: `fix/erp-phase4-integration` (`main` 미수정·미병합, 운영 Supabase 미접속·미변경, 운영 배포 미수행, 자동 마이그레이션 미추가)
- **기준 커밋**: `26ddfee8798a4b5a80496bfc0b4fb0ea5de75724` (`fix/erp-phase3-integrity`)
- **민감정보 검증**: 본 보고서 및 커밋 전체에 운영 업무 데이터·환경변수·API 키·비밀번호·토큰 미포함

---

## 1. 실제 변경 파일 목록 (총 10개)

### 3차 잔여 문제 보완 (SQL 및 PG16 검증)
1. `supabase/review/phase3_01_purchase_maintenance_integrity_review.sql` — `private` 스키마 `USAGE` 및 `SECURITY INVOKER` RPC가 호출하는 최소 내부 헬퍼에만 `authenticated` `EXECUTE` 부여(`public`/`anon` 및 `private.erp_save_idempotency` 테이블 자체는 계속 전면 차단), `erp_check_idempotency`의 `auth.uid() = created_by` 소유자 검증 추가(타 사용자 저장 결과 반환 차단), `p_is_new IS NULL` 명시 차단(`22023`)
2. `supabase/review/phase3_local_pg_test.sql` — `T09-A`(실제 `SET ROLE anon` 전면 차단) 및 `T09-B`(실제 `SET ROLE authenticated`로 5개 역할 `admin`/`office`/`field`/`dispatch_admin`/`driver`, 타 사용자 멱등성 차단, `p_is_new=NULL` 차단, `private.erp_save_idempotency` 테이블 직접 접근 차단 검증) 추가
3. `scripts/run-phase3-local-pg-tests.sh` — `C01`~`C08-A/B` 전체를 `SET LOCAL ROLE authenticated`로 실행하고, 단순 실패(`rc!=0`)가 아니라 **종료 코드·예상 SQLSTATE(`23514`/`40001`/`23503`/`P0002`)·데드락(`40P01`) 부재·최종 DB 연결 상태**를 자동 검증하도록 강화

### 4차 클라이언트 연동 (기능 플래그 `VITE_ENABLE_ATOMIC_ERP=false` 기본 OFF 보호)
4. `src/features/integrity/atomicErpClient.ts` (신규) — `isAtomicErpEnabled`(기본 `false`), `createAtomicRequestId`, `formatAtomicRpcError`, `executeAtomicPurchaseSave`, `executeAtomicMaintenanceSaveRpc`, `executeAtomicMoveToTrash`, `executeAtomicRestoreFromTrash` 구현 (플래그 ON 실패·응답 유실 시 기존 저장 방식 자동 폴백 금지)
5. `src/features/purchase/purchaseTypes.ts`, `src/features/purchase/purchaseModel.ts` — `Purchase.row_version?: number` 추가 및 `toPurchase` 호환 매핑(운영 DB에 `row_version` 미존재 시에도 정상 동작)
6. `src/features/maintenance/maintenanceTypes.ts` — `Maint.row_version?: number` 추가
7. `src/App.tsx` — `savePurchase` ↔ `save_purchase_safe`, `saveMaint` ↔ `save_maintenance_with_links`, `deletePurchase`/`deleteMaint` ↔ `move_record_to_trash_atomic`, `restoreDeletedRecord` ↔ `restore_deleted_record_atomic`, `restoreJsonBackup` ↔ `restore_erp_backup_atomic`(사용자 권한 포함 시 별도 확인 및 `p_options.allow_user_permissions_restore` 전달) 연동
8. `tests/phase4-integration.test.mjs` (신규) — 4차 기능 플래그 ON/OFF, 무폴백 안전장치, `row_version` 매핑, 충돌 안내 문구, SQL 권한·NULL 불변식 회귀 테스트 6건(`P4-01`~`P4-06`)
9. `docs/phase4-integration-report.md` (신규) — 본 완료 보고서

---

## 2. 3차 잔여 문제 해결 결과

1. **① 중복 저장 방지 함수 권한 문제 해결**
   - `save_purchase_safe`, `save_maintenance_with_links`는 기존 RLS와 역할 보호를 보존하기 위해 **`SECURITY INVOKER` 유지**.
   - `private.erp_save_idempotency` 테이블은 `public, anon, authenticated` 모두에서 전면 차단 유지.
   - `private.erp_check_idempotency` / `private.erp_store_idempotency`(`SECURITY DEFINER`)는 `auth.uid() IS NOT NULL` 및 `v_rec.created_by = auth.uid()`를 강제 검증해 **다른 사용자의 저장 결과가 반환되는 것을 원천 차단**(`42501 idempotency_forbidden`).
   - 실제 독립 로컬 PostgreSQL 16에서 `SET ROLE authenticated` 및 `SET ROLE anon`으로 5개 역할(`admin`, `office`, `field`, `dispatch_admin`, `driver`) 전체 검증 완료(`T09-A`, `T09-B`).
2. **② 동시성 테스트 `C01`~`C08` 엄격 자동 검증**
   - 모든 실패 기대 세션에서 `assert_failed_with_sqlstate`로 예상 SQLSTATE(`23514`, `40001`, `23503`, `P0002`)를 검증하고, 예상치 못한 오류나 데드락(`40P01`) 발생 시 즉시 테스트 실패 처리.
   - `C08-A`(허용 범위 교차 전환: qty 10, 4↔4) 양쪽 성공 + 최종 연결 일치 검증, `C08-B`(초과 교차 전환: qty 10, 6↔6) 양쪽 `23514` 차단 + 데드락 0건 + 기존 연결 보존 검증 완료.
3. **③ `p_is_new` NULL 처리 차단**
   - `save_purchase_safe` 및 `save_maintenance_with_links` 시작부에서 `if p_is_new is null`을 즉시 `22023` 예외로 차단하고, 오직 `p_is_new IS TRUE AND p_expected_version IS NULL`인 경우에만 `INSERT` 허용.

---

## 3. 신규 RPC 연동 범위 및 지원 테이블 대조

| 기능 | 연동 RPC | 플래그 OFF (기본) | 플래그 ON (`VITE_ENABLE_ATOMIC_ERP=true`) |
| --- | --- | --- | --- |
| 구매 등록·수정 | `save_purchase_safe` | 기존 `createPurchaseRecord` / `updatePurchaseDetails` | 단일 RPC + `p_request_id` 유지 + `row_version` 충돌 안내 + 지급·수취·세금계산서 상태 보존 |
| 정비 등록·수정 | `save_maintenance_with_links` | 기존 `executeMaintenanceSave` | 본문+구매연결 단일 트랜잭션 + 실패 시 전체 롤백·입력값/첨부 보존 + `maint_new` 권한·설비·정비사진·작업로그 유지 |
| 구매·정비 삭제 | `move_record_to_trash_atomic` | 기존 `moveToTrash` + 개별 `delete` | 휴지통 기록+연결 제거+본문 삭제 단일 트랜잭션(실패 시 원본 보존) |
| 휴지통 복원 | `restore_deleted_record_atomic` | 기존 `upsert` + 연결 복원 + 휴지통 삭제 | 본문+연결 복원+휴지통 정리 단일 트랜잭션(실패 시 휴지통 보존, 중복/소진 수량 차단) |
| 전체 JSON 복구 | `restore_erp_backup_atomic` | 기존과 동일(미적용 시 자동 비원자적 복구 차단) | 34개 테이블 단일 트랜잭션 + `user_permissions` 포함 시 별도 확인 후 `p_options` 전달 |

- **휴지통 지원 테이블 대조**: `phase3_02_trash_atomic_review.sql`의 허용 목록 16개(`vendors`, `warehouse_groups`, `warehouses`, `items`, `purchases`, `maints`, `card_uses`, `permit_renewals`, `vendor_accounts`, `receipt_photos`, `maintenance_photos`, `maintenance_schedules`, `update_notices`, `site_notices`, `fuel_records`, `dispatch_orders`)는 앱 내 휴지통 이동·복원 대상 전체를 포괄합니다.

---

## 4. 기능 플래그 작동 방식 및 기존 기능 보존
- **기능 플래그**: `VITE_ENABLE_ATOMIC_ERP` (기본값 `false` — 미설정/빈값/`"false"` 시 기존 ERP 100% 동일 작동).
- **자동 폴백 금지**: 플래그가 `true`일 때 RPC 미적용(`PGRST202`), 충돌(`40001`), 수량 초과(`23514`), 네트워크 응답 유실이 발생해도 **절대 기존 저장 방식으로 자동 재시도하지 않습니다**(중복 저장 방지).
- **기존 기능 보존**: PC/모바일 디자인, 메뉴 위치, 배차·유류·카드·입찰 모듈, 구매 검색·엑셀, v1/v2 백업 호환성, 첨부파일 원본 복구 UI는 변경하지 않았습니다.

---

## 5. 실제 테스트 결과

### A. 독립 로컬 PostgreSQL 16.16 실DB 검증 (`bash scripts/run-phase3-local-pg-tests.sh`)
- **R01**: 적용 → `phase3_99_rollback_review.sql` 원복(잔존 함수 0건) → 재적용 **통과**
- **T01~T09**: 소수 `0.1+0.2=0.3`, 4자리 차단, 삭제 재생성 차단, `p_request_id` 멱등/변조 차단, 직접 쓰기 트리거, 34개 테이블 2회 반복 복구, 시퀀스 하향 방지, 지연/즉시 푸시 억제, **`SET ROLE anon` 차단 및 `SET ROLE authenticated` 5개 역할·타 사용자 멱등성 차단·`p_is_new=NULL` 차단** **전부 통과**
- **C01~C08-A/B**: 실제 2세션 병렬 경합 9케이스(`SET LOCAL ROLE authenticated` + SQLSTATE `23514`/`40001`/`23503`/`P0002` + 데드락 `40P01` 0건 + 최종 데이터 일치) **전부 통과**

### B. 프로젝트 빌드·단위 테스트·타입·린트 (`26ddfee` 대비)
| 검증 항목 | 직전 기준 (`26ddfee`) | 현재 (`fix/erp-phase4-integration`) | 비교 |
| --- | --- | --- | --- |
| `npm run test:unit` | 187/187 통과 | **193/193 통과** (실패 0) | 기존 187개 전체 유지 + 신규 6개(`P4-01`~`P4-06`) 통과 |
| `npm run build` | 성공 | **성공** (`tsc -b && vite build`) | TypeScript 오류 0건 |
| `npm run test:e2e:typecheck` | 통과 | **통과** | 오류 0건 |
| `npm run lint` | 191문제 (오류 181, 경고 10) | **189문제 (오류 179, 경고 10)** | **신규 오류 0건, 기존 오류 2건 개선** (잔존 179오류·10경고는 기존 코드베이스 항목) |
| Playwright 브라우저 E2E | 미실행 | **미실행** | 격리된 테스트 Supabase 환경(`erp-dispatch-test` 등) 미가용 및 운영 DB 접속 금지 원칙에 따라 미실행 |

---

## 6. 미확인 사항 및 운영 반영 전 필요한 작업
1. **격리 스테이징 DB에서의 실사용 RLS 및 브라우저 E2E 검증**: 운영과 동일한 제한형(RESTRICTIVE) RLS 정책이 적용된 스테이징 환경에서 `admin`/`office`/`field`/`dispatch_admin`/`driver` 계정으로 Playwright E2E 및 플래그 ON/OFF 전환 테스트 수행 필요.
2. **SQL 적용 순서**:
   1) 운영 기존 데이터 사전 점검(읽기 전용: `purchases.rows`/`maints.items` 행 ID, `deleted_records.source_table`, 기존 고아 연결)
   2) `phase3_03_dispatch_push_suppress_and_acl_review.sql`
   3) `phase3_01_purchase_maintenance_integrity_review.sql`
   4) `phase3_02_trash_atomic_review.sql`
   5) `restore_erp_backup_atomic_review.sql`
   6) 앱 배포 후 `VITE_ENABLE_ATOMIC_ERP=true`로 단계적 활성화(문제 발생 시 환경변수 `false` 즉시 전환 + 필요 시 `supabase/review/phase3_99_rollback_review.sql` 실행으로 무손실 원복).
