# 태명산업개발 ERP 4차 최종 보완 및 5차 통합 검증 보고서

- **작업 브랜치**: `fix/erp-phase5-validation`
- **기준 커밋**: `f9cca4d077ba02f17ccb6da01c5d5ed5e4a36437` (`fix/erp-phase4-integration`)
- **누적 비교 기준 (`main`)**: `33263bc`
- **운영 DB / 운영 배포 / `main` 병합**: **미실행 (절대 준수)**

---

## 1. 운영 반영 가능 여부 판정: **NO-GO (조건부 보류)**

> **최종 판정: `NO-GO` — 코드·단위 테스트·로컬 PostgreSQL 16 동시성/권한 검증은 모두 통과했으나, 운영 반영 전 필수 게이트 3건이 아직 완료되지 않았습니다.**

### 판정 근거
1. **충족된 항목 (완료)**
   - 1~5차 코드 안정화, 동시 수정 `row_version` 기준 고정, 해시 전용 재시도 관리자, 기능 플래그(`VITE_ENABLE_ATOMIC_ERP=false` 기본 OFF) 전수 보호 완료.
   - 격리된 로컬 PostgreSQL 16.16 환경에서 3차 SQL **적용 → 원복 → 재적용(`R01`)**, 34개 테이블 원자적 복구·5개 역할 `SET ROLE authenticated`/`anon` 권한·직접 쓰기 트리거(`T01`~`T09`), 실제 2세션 병렬 동시성 경합(`C01`~`C08-A/B`) **전체 통과**.
   - 단위 테스트 **199/199 통과** (기존 193 + 5차 신규 6), 프로덕션 빌드 성공, E2E 타입 검사 통과, ESLint 신규 오류 **0건** (기존 179 errors, 10 warnings 유지).
2. **운영 반영을 막는 필수 미충족 게이트 (NO-GO 사유)**
   - **Blocker 1 — 운영 DB 제한형 RLS 정책 원문 미검증**: 저장소에 운영 DB의 실제 `pg_policies` 원문이 없으므로, `SECURITY INVOKER` 기반 신규 RPC(`save_purchase_safe`, `save_maintenance_with_links`, `move_record_to_trash_atomic`, `restore_deleted_record_atomic`)가 운영 실제 RLS 정책 하에서 5개 역할(`admin`/`office`/`field`/`dispatch_manager`/`driver`) 모두 의도대로 동작하는지 최종 대조가 필요합니다.
   - **Blocker 2 — 운영 기존 데이터 사전점검 SQL 미실행**: 운영 DB에 과거 고아 연결·수량 초과·행 ID 누락 데이터가 남아 있는 상태에서 3차 트리거를 적용하면 기존 레코드 수정이 차단될 수 있습니다. [`supabase/review/phase5_prod_precheck_readonly.sql`](../supabase/review/phase5_prod_precheck_readonly.sql)의 읽기 전용 사전점검 실행이 필수입니다.
   - **Blocker 3 — 격리된 스테이징 환경 브라우저 E2E 및 SQL 적용/원복 리허설 미실행**: 본 VM에는 테스트용 Supabase 자격증명과 Playwright Chromium 바이너리가 없어 실제 브라우저 E2E(PC/모바일, 플래그 ON/OFF)를 실행하지 못했습니다.

**GO 전환 조건**: 위 Blocker 1~3을 격리된 스테이징 및 운영 읽기 전용 점검으로 완료하고 이상 없음이 확인되면 **GO**로 전환 가능합니다.

---

## 2. 1~5차 누적 변경사항 요약

| 단계 | 브랜치 | 핵심 내용 |
|---|---|---|
| **1차 안정화** | `fix/erp-phase1-stability` | `HomeDashboard` Hook 오류 수정, 신규 정비 중복 저장 방지, 정비일정 완료 덮어쓰기 방지, 관련 없는 고아 연결로 인한 전체 정비 차단 해소, 구매 수정 시 지급·수취·계산서 상태 보존, 구매 엑셀 재업로드 연결 ID 보호 및 부분 실패/동시성 처리, 신규 정비 진입 상태 초기화 |
| **2차 백업·복구** | `fix/erp-phase2-backup` | 34개 업무 테이블 전체 백업 및 페이지네이션 누락 방지(`actualRows` 기반 이동 + 건수 대조), 비공개 유류 영수증 포함 첨부파일 백업·원본 복구 UI, 기존 DB 포함 연결 수량·고유키(`source_key`/`source_fingerprint`) 충돌 검증, 미사용 첨부파일 오삭제 방지, `dispatch_trip_corrections.corrected_at` 정렬 수정, `restore_erp_backup_atomic` 응답 검증 및 비원자적 자동 복구 차단 |
| **3차 DB 정합성** | `fix/erp-phase3-integrity` | `supabase/review/` 검토용 SQL 4종 + 원복 SQL 1종 작성 (`row_version` 낙관적 잠금, 수량·소수점·행 ID 트리거, `save_purchase_safe`, `save_maintenance_with_links`, `move_record_to_trash_atomic`, `restore_deleted_record_atomic`, `restore_erp_backup_atomic`, `layout_hotspots` 단조 시퀀스 동기화, 배차 푸시 억제, 삭제 데이터 재생성 차단, 멱등성 테이블), 로컬 PG16 자동 검증 스크립트(`scripts/run-phase3-local-pg-tests.sh`) |
| **4차 클라이언트 연동** | `fix/erp-phase4-integration` | 3차 잔여 보완(`authenticated` 멱등성 소유자 검증, `C08` 자동 SQLSTATE 검증, `p_is_new NULL` 차단), `VITE_ENABLE_ATOMIC_ERP=false` 기능 플래그 기반 구매·정비·휴지통·백업복구 RPC 연동(`atomicErpClient.ts`), ON 실패 시 레거시 자동 폴백 금지 |
| **5차 최종 보완·검증** | `fix/erp-phase5-validation` | 편집 진입 시점 `row_version` 고정(`editingPurchaseBaseVersionRef`, `editingMaintBaseVersionRef`) 및 누락 버전 임의 `1` 대체 금지, 해시 전용 `sessionStorage` 재시도 관리자(`createAtomicRetryManager` — 평문 미저장·새로고침 재시도·입력 변경 회전·로그아웃 초기화·작업로그 누락/중복 방지), 원자적 정비 저장 시 구매품목 연결 추가/해제 작업로그 보존, `restoreJsonBackup` 기능 플래그 명시적 차단, 운영 사전점검 SQL 및 운영 반영 런북 작성 |

---

## 3. 실제 수정 파일 목록 (5차)

- [`src/features/integrity/atomicErpClient.ts`](../src/features/integrity/atomicErpClient.ts): `hashAtomicPayload`, `createAtomicRetryManager` 추가, `executeAtomicPurchaseSave` / `executeAtomicMaintenanceSaveRpc`에서 수정 시 `expectedVersion` 누락 즉시 차단
- [`src/App.tsx`](../src/App.tsx): `editPurchase`/`editMaint` 원본 `row_version` 캡처, `savePurchase`/`saveMaint` 캡처 버전·재시도 관리자·구매연결 작업로그 연동, `userEmail` 변경 시 재시도 상태 초기화, `restoreJsonBackup` `isAtomicErpEnabled()` 명시적 차단
- [`tests/phase5-validation.test.mjs`](../tests/phase5-validation.test.mjs): 5차 회귀 단위 테스트 6건(`P5-01`~`P5-06`) 추가
- [`supabase/review/phase5_prod_precheck_readonly.sql`](../supabase/review/phase5_prod_precheck_readonly.sql): 운영 반영 전 읽기 전용 사전점검 및 기존 데이터 이상 확인 SQL 10종
- [`docs/phase5-prod-rollout-runbook.md`](../docs/phase5-prod-rollout-runbook.md): SQL 적용 순서, 원복 절차, 기능 플래그 활성화, 장애 복구, 업무 체크리스트, 백업·복구 검증 런북
- [`docs/phase5-validation-report.md`](../docs/phase5-validation-report.md): 본 5차 검증 보고서

*(1~5차 누적 변경: `main(33263bc)` 대비 총 39개 파일 변경 — `supabase/migrations/` 자동 마이그레이션 추가 0건)*

---

## 4. 기존 기능 20개 영역 호환성 전수 검토 결과

`git diff --stat 33263bc..HEAD` 및 코드 경로 전수 대조 기준:

| # | 업무 영역 | 1~5차 변경 여부 | 플래그 OFF 회귀 위험 | 플래그 ON 동작 확인 |
|---|---|---|---|---|
| 1 | 구매등록·조회·수정·삭제·복구 | 수정됨 | 없음 (기존 경로 보존) | `save_purchase_safe`, `move_record_to_trash_atomic`, `restore_deleted_record_atomic` 연동 + 최초 `row_version` 고정 |
| 2 | 지급상태 및 지급일 | 보호 강화 | 없음 | 일반 수정 시 `payment_status`/`paid_date` 덮어쓰기 차단 유지 |
| 3 | 수취상태 및 수취일 | 보호 강화 | 없음 | 일반 수정 시 `receipt_status`/`received_date` 보존 및 지연 응답 보호 유지 |
| 4 | 세금계산서 상태 | 보호 강화 | 없음 | `tax_invoice_received` 보존 유지 |
| 5 | 구매 엑셀 업로드 및 다운로드 | 업로드 보완 | 없음 | 기존 `purchase_row_id` 보존, 연결 초과/삭제 차단, 부분 실패 집계 유지 |
| 6 | 거래처별 단가 이력 | 미변경 | 없음 | 기존 로직 그대로 유지 |
| 7 | 정비등록·조회·수정·삭제·복구 | 수정됨 | 없음 | `save_maintenance_with_links` 단일 트랜잭션 + 최초 `row_version` 고정 + 현장 `maint_new` 권한 유지 |
| 8 | 구매품목 연결 및 잔여수량 | 보강됨 | 없음 | 소수점 3자리 정확 계산, 구매/정비 수량 초과 차단, 연결 추가·해제 작업로그 보존 |
| 9 | 설비현황 및 정비이력 | 미변경 | 없음 | `maintenanceEquipmentFields` 연동 보존 |
| 10 | 정비일정 완료 처리 | 보강됨 | 없음 | 기존 `schedule-maint-{id}` 덮어쓰기 방지 유지 |
| 11 | 사진 및 첨부파일 | 보강됨 | 없음 | 업로드 중 정비 전환 혼입 방지, 첨부파일 백업·복구 UI 추가 |
| 12 | 법인카드 | 미변경 | 없음 | 1~5차 변경 범위 외 (백업 카탈로그 조회만 추가) |
| 13 | 유류관리 | 미변경 | 없음 | 1~5차 변경 범위 외 (백업 카탈로그·비공개 영수증 백업만 추가) |
| 14 | 배차관리 및 기사 모바일 | 미변경 | 없음 | 1~5차 UI/로직 미변경 (3차 SQL에 복구 중 푸시 억제·`anon` 차단만 검토용 작성) |
| 15 | 운송실적 및 엑셀 출력 | 미변경 | 없음 | 1~5차 변경 범위 외 |
| 16 | 입찰공고 | 미변경 | 없음 | 1~5차 변경 범위 외 |
| 17 | 기초정보 | 백업 UI 보강 | 없음 | 기존 메뉴·디자인 유지, 첨부파일 복구 버튼만 안전 추가 |
| 18 | 사용자 권한 | 보호 강화 | 없음 | `HomeDashboard` Hook 오류 수정, `user_permissions` 복구 시 관리자 2차 확인 |
| 19 | 백업·복구 | 대폭 보강 | 없음 | OFF 시 `restore_erp_backup_atomic` 명시적 차단(비원자적 자동 전환 금지), ON 시 원자적 복구 + 응답 검증 |
| 20 | 작업로그 | 보강됨 | 없음 | `activityLogged` 추적으로 재시도 시 누락·중복 방지, 구매연결 추가/해제 로그 보존 |

---

## 5. 실제 실행한 테스트 및 결과

### 5-1. 격리된 로컬 PostgreSQL 16.16 DB 통합 검증 (`bash scripts/run-phase3-local-pg-tests.sh`)
- **실행 환경**: 로컬 임시 PostgreSQL 16.16 클러스터 (`/tmp/pg_erp_phase3_*`, 운영 DB 완전 격리)
- **결과**: **전체 통과 (Exit Code 0)**
  - `PASS R01`: 3차 SQL 4종 적용 → 원복(`phase3_99_rollback_review.sql`) → 잔여 함수 0건 확인 → 재적용 검증
  - `PASS T01`: 구매·정비 정합성, 소수점 3자리(`0.1+0.2=0.3`), 연결 교체, `row_version` 충돌, 수량 축소 차단, 롤백
  - `PASS T02`: 역할별 허용/차단 및 `save_dispatch_order` `anon` 권한 제거
  - `PASS T03`: 원자적 휴지통 이동·복원 및 수량 소진 복구 차단
  - `PASS T04`: 34개 테이블 원자적 복구, 실패 시 전체 롤백, `layout_hotspots` IDENTITY 시퀀스, 권한 보호, 푸시 억제
  - `PASS T05`: 지연 트리거 배차 푸시 억제 확인
  - `PASS T06`: 삭제된 레코드 재생성 차단 및 `request_id` 멱등성 검증
  - `PASS T07`: 직접 `INSERT`/`UPDATE` 경로 트리거 정합성 검증
  - `PASS T08`: 동일 백업 반복 복구 멱등성, `layout_hotspots` 단조 시퀀스(`>= 600`), 누락 필드 vs 명시적 `null`, UNIQUE 충돌 전체 롤백
  - `PASS T09-A`: `SET ROLE anon` 모든 신규 RPC 및 `private` 함수 차단
  - `PASS T09-B`: `SET ROLE authenticated` 5개 역할 검증 + 타 사용자 멱등성 조회 차단(`created_by` 일치) + `p_is_new NULL` 차단
  - `PASS C01`~`C08-A/B`: 실제 2세션 병렬 경합 자동 SQLSTATE 검증(8+8>10 직렬화, 구매수량 축소 vs 연결, 동일 정비 동시 수정, 삭제 vs 수정 재생성 차단, 구매 삭제 vs 연결, 휴지통 동시 복구, 동시 삭제, 교차 구매 전환 데드락 없음 및 초과 차단)

### 5-2. 단위 테스트 · 빌드 · 타입 검사 · ESLint
| 검사 항목 | 명령어 | 이전 기준 (`f9cca4d`) | 이번 5차 결과 | 판정 |
|---|---|---|---|---|
| 단위 테스트 | `npm run test:unit` | 193 / 193 통과 | **199 / 199 통과** (신규 6건 포함) | **통과** |
| 프로덕션 빌드 | `npm run build` | 성공 | **성공** (`tsc -b && vite build`, 1.40s) | **통과** |
| E2E 타입 검사 | `npm run test:e2e:typecheck` | 통과 | **통과** (오류 0건) | **통과** |
| ESLint | `npm run lint` | 179 errors, 10 warnings | **179 errors, 10 warnings** (신규 0건) | **통과 (신규 오류 없음)** |

---

## 6. 미실행 테스트 및 사유

| 항목 | 상태 | 미실행 사유 |
|---|---|---|
| **Playwright 브라우저 E2E (PC/모바일, 플래그 ON/OFF)** | **미실행** | ① `playwright.config.ts`가 원격 테스트 Supabase(`erp-dispatch-test`)를 대상으로 하며 본 VM에 `E2E_SUPABASE_URL` / `E2E_ADMIN_EMAIL` 등 테스트 계정 환경변수가 미구성되어 있음. ② 본 VM에 Playwright Chromium 브라우저 바이너리(`~/.cache/ms-playwright`)가 미설치되어 있음. ③ 로컬 Supabase CLI 스택이 미설치되어 있음. |
| **운영 DB 실제 RLS 정책 원문 대조 검증** | **미실행** | 운영 Supabase 접속 금지 원칙 및 저장소 내 운영 RLS 원문 미보관으로 인해 로컬 PG16 테스트에서는 모의 정책 기반으로 검증함. |
| **운영 Storage 첨부파일 실제 복구/정리 검증** | **미실행** | 운영 Storage 접근·수정·삭제 금지 원칙에 따라 단위 테스트 모의 객체로만 검증함. |

---

## 7. 운영 반영을 막는 필수 해결사항 vs 반영 후 개선사항

### 운영 반영 전 필수 해결사항 (Blockers)
1. **운영 읽기 전용 사전점검 실행**: [`supabase/review/phase5_prod_precheck_readonly.sql`](../supabase/review/phase5_prod_precheck_readonly.sql)을 운영 DB에서 읽기 전용으로 실행하여 기존 고아 연결·수량 초과·행 ID 누락·배차 알림 트리거·실제 RLS 정책 원문을 확보하고 이상 데이터 처리 방안을 확정할 것.
2. **스테이징 환경 3차 SQL 적용·원복 및 5개 역할 실사용/E2E 검증**: 운영과 동일한 제한형 RLS를 가진 격리된 테스트 Supabase에서 3차 SQL 4종 적용 → 원복 → 재적용 및 `VITE_ENABLE_ATOMIC_ERP` OFF/ON 양쪽 Playwright E2E(PC/모바일, 6개 역할 포함)를 실행할 것.
3. **운영 반영 직전 전체 백업 확보**: JSON 전체 백업 + 첨부파일 백업 + Supabase 스냅샷 확보 후 [`docs/phase5-prod-rollout-runbook.md`](../docs/phase5-prod-rollout-runbook.md) 절차대로 진행할 것.

### 운영 반영 후 처리 가능한 개선사항 (Non-Blockers)
1. 기존 레거시 코드의 ESLint 오류 179개(주로 `App.tsx`, `supabaseClient.ts`의 `@typescript-eslint/no-explicit-any` 등) 점진적 해소.
2. Vite 번들 청크 분할(`dist/assets/index-*.js` 2.8MB)로 초기 로딩 성능 개선.
3. CI(GitHub Actions)에 `npm run test:unit` 및 로컬 PostgreSQL 16 동시성 검증 스크립트(`scripts/run-phase3-local-pg-tests.sh`) 자동화 연동.

---

## 8. 5차 최종 보완 내역 (GPT 운영 읽기 전용 점검 반영)

GPT의 운영 Supabase 읽기 전용 독립 점검 결과(`purchases` 2,292건, `maints` 103건, `maintenance_purchase_links` 77건, 34개 테이블 존재·RLS 모두 활성화, 구매 수량 초과 0건, 정비 품목 ID 누락·중복 0건, **정비 연결 불일치 2건**)를 반영하여 아래 4건을 추가 보완하고 검증했습니다.

1. **운영 사전점검 SQL 수정 및 로컬 PG16 실실행 검증 (`PASS P01`)**
   - [`supabase/review/phase5_prod_precheck_readonly.sql`](../supabase/review/phase5_prod_precheck_readonly.sql)의 테이블 목록을 `restore_erp_backup_atomic_review.sql`의 `v_allowed_tables` 34개와 정확히 일치하도록 수정하고, `deleted_records.payload` → `deleted_records.data`로 수정.
   - `scripts/run-phase3-local-pg-tests.sh`의 `P01` 단계에서 사전점검 SQL 전체를 로컬 PostgreSQL 16에 직접 실행해 문법·컬럼·34/34 테이블 일치 확인.
2. **기존 정비 연결 불일치 2건 원인 분석·예방 및 진단/복구 SQL 작성 (`PASS P02`)**
   - **발생 가능 원인(실제 코드 기준)**: ① 3차 원자적 RPC 도입 전 비원자적 저장 경로에서 `maints` 본문 저장 후 `replace_maintenance_purchase_links` 실패/누락으로 새 품목 ID와 기존 연결 `maintenance_row_id`가 어긋난 경우, ② 과거 `buildMaintenanceEditData`/`restoreMaintDraft`/`applyMaintenanceTemplate` 경로에서 기존 `row.id`가 재생성되거나 임시저장 품목 ID로 덮어씌워진 경우.
   - **코드 예방**: [`buildMaintenanceEditData`](../src/features/maintenance/maintenanceModel.ts)에서 기존 `row.id`가 존재할 때 `createId()`를 호출하지 않고 원본 ID를 그대로 보존하도록 보강(`P5-09`). 3차 트리거(`trg_links_integrity_deferred`) 적용 후에는 DB 레벨에서 불일치가 원천 차단됨.
   - **진단/복구 검토용 SQL**: [`phase5_maint_link_mismatch_diagnose_readonly.sql`](../supabase/review/phase5_maint_link_mismatch_diagnose_readonly.sql)(100% 읽기 전용) 및 [`phase5_maint_link_mismatch_repair_review.sql`](../supabase/review/phase5_maint_link_mismatch_repair_review.sql)(품목명·규격·단가·잔여수량 1:1 완전 일치 시에만 갱신, 모호한 건이 1건이라도 있으면 `SQLSTATE 22023`으로 전체 롤백, 기본 `ROLLBACK` 안전장치 포함). 운영 미실행, 로컬 PG16 `P02`에서 명확/모호 양쪽 검증 완료.
3. **새로고침 중복 저장 방지 오류 수정 (`P5-07`)**
   - `App.tsx`의 `[userEmail]` 단일 의존 `useEffect`가 최초 마운트 시에도 `sessionStorage`를 즉시 초기화하던 문제를 수정.
   - [`reconcileRetrySessionUser`](../src/features/integrity/atomicErpClient.ts)를 도입하고 `[authLoading, userEmail]`에 연결하여, 초기 인증 로딩(`authLoading=true`) 및 동일 사용자 새로고침 시 요청 식별자를 보존하고 실제 로그아웃·계정 전환 시에만 초기화하도록 개선.
4. **작업로그 오류 처리 수정 (`P5-08`)**
   - `App.tsx`의 `addActivityLog`가 `supabase.from("activity_logs").insert(...)`의 `{ error }`를 검사하고 `Promise<boolean>`을 반환하도록 수정.
   - `savePurchase` 및 `saveMaint`에서 로그 기록 실패 시 `activityLogged`를 `true`로 표시하지 않으며, 이미 성공한 본문 저장을 재시도하도록 유도하지 않아 본문 중복 저장 및 재시도 시 로그 중복을 모두 방지.
5. **최종 보완 검증 수치**
   - 단위 테스트: **203 / 203 통과** (`P5-07`~`P5-10` 4건 추가)
   - 로컬 PostgreSQL 16: **전체 통과** (`R01` + `T01`~`T09` + `C01`~`C08-A/B` + `P01`~`P02`)
   - 프로덕션 빌드 / E2E 타입 검사: **성공** (오류 0건)
   - ESLint: **179 errors, 10 warnings** (신규 오류 0건)

