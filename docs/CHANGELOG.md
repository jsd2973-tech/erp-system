# CHANGELOG.md — 태명산업개발 ERP 개발 및 운영 반영 이력

### 2026-12-30 · feat/purchase-picker-layout

Codex · 49d3bad · PurchaseEntry.tsx, erpListDesign.css. 최근 구매와 추천 품목의 합계와 단가를 구분하고 팝업 대비 개선. 예시 데이터 Chromium 10개 너비 및 기존 단위 테스트 5건 확인. 운영 미배포.

### 2026-12-30 · feat/recent-vendor-orders

Codex · c2ce635 · App.tsx, PurchaseEntry, PurchaseScreens, reorder.ts, 테스트. 구매조회 재구매 제거 및 신규 입력 내 최근 3건 불러오기. 모듈 타입 검사 및 관련 테스트 5건 통과. 운영 미배포.

### 2026-12-30 · feat/reorder-vendor-picks

Codex · 0a8fc0e · App.tsx, PurchaseEntry, PurchaseScreens, reorder.ts 및 테스트. 반복 입력 감소를 위해 재구매 초안 및 거래처별 상위 5개 추천 추가. 로컬 신규 테스트 3건과 모듈 타입 검사 통과. 운영 미배포.

### 2026-12-29 · PR #127

Codex · feat/mobile-entry-actions · 66f158d · src/styles/erpListDesign.css. 모바일 영수증 촬영을 위로 이동하고 세 등록 화면 하단에 저장·초기화를 배치. Chromium 예시 데이터 320/390/430px 배치 확인, 높이 420px 고정 해제 확인. 운영 미반영.

> **유지관리 규칙**: 모든 AI와 개발자는 의미 있는 작업 완료 시 아래 **"향후 변경 기록 양식"**에 맞춰 최상단에 새 항목을 추가합니다.

---

## 1. 주요 운영 반영 및 개발 이력 (최신순)

### [2026-12-17] 공동 인수인계 문서 작성 및 교차 검수

- Antigravity가 작성한 `33d79b8`을 Codex가 기능 기준 `6fb9ac8` 및 운영 점검 기록과 대조했다.
- 중복 저장 방지 테이블과 기본키를 정정하고, 운영·테스트 권한 차이와 수동 백업의 한계, 정기 검수 절차를 기록했다.
- 문서 전용 변경이다. 앱 코드·DB·환경변수 변경 없음. PR #120의 테스트 결과와 문서 검수 결과를 구분한다.

### [2026-12-17] PR #120 운영 배포 완료 — 1~5차 안정화·백업·DB 무결성·원자적 RPC 통합
- **PR / 커밋 SHA**: PR #120 / `6fb9ac8945d4e2a3254f4ad1632cf293fb822936`
- **담당 AI**: GPT (총괄·추가 보완·운영 DB 반영·E2E 검증), Antigravity (1~5차 구현·단위/로컬 PG16 검증)
- **운영 배포 여부**: **완료** (`https://taemyung-erp.vercel.app`, Vercel `VITE_ENABLE_ATOMIC_ERP=true`)
- **운영 DB 적용 내역**:
  - `purchases.row_version`, `maints.row_version` 추가
  - `save_purchase_safe`, `save_maintenance_with_links`, `replace_maintenance_purchase_links`, `move_record_to_trash_atomic`, `restore_deleted_record_atomic`, `restore_erp_backup_atomic` 적용
  - `private.erp_save_idempotency`, `private.erp_check_idempotency`, `private.erp_store_idempotency`, `private.erp_restore_author_exists` 적용
  - 구매·정비 수량 검증 및 동시성 보호 트리거, 백업 복구 시 배차 푸시 억제, `save_dispatch_order` `anon` 권한 차단 적용
  - 2026-10-02 V-BELT·물품운반 정비 연결 ID 불일치 2건 복구 완료 (운영 기준: 구매 2,295건, 정비 104건, 연결 77건, 오류 **0건**)
- **최종 검증 결과**:
  - 단위 테스트 **203/203 통과**, 브라우저 E2E ON **20/20 통과**, 브라우저 E2E OFF **20/20 통과** (PC·모바일 포함 총 **243개 검사 통과**)
  - 프로덕션 빌드, E2E 타입 검사, 로컬 PostgreSQL 16 (`R01`, `T01`~`T09`, `C01`~`C08-A/B`, `P01`~`P02`) 전체 통과, ESLint 신규 오류 0건

---

### [2026-12-16 ~ 2026-12-17] PR #120 포함 세부 단계 이력

| 단계 | 커밋 SHA | 담당 AI | 핵심 변경사항 | 주요 파일 |
|---|---|---|---|---|
| **GPT E2E·권한 최종 보완** | `effd6c3`, `0d26507` | GPT | E2E ON/OFF 매트릭스 분리, 백업 복구 성공/차단 실DB 검증, 법인카드 삭제 전 최신 단건 재조회(`getCardUse`), 정비 휴지통 복원 `auth.users` 권한 오류 수정(`erp_restore_author_exists`), 배차 E2E 타임아웃 보완 | `.github/workflows/e2e.yml`, `e2e/specs/equipment-status.spec.ts`, `e2e/specs/dispatch-driver-flow.spec.ts`, `src/features/card/cardService.ts`, `useCardModule.ts`, `supabase/review/phase3_02_*`, `phase3_99_*` |
| **5차 최종 보완** | `38db023` | Antigravity | 사전점검 SQL 34개 테이블·`deleted_records.data` 수정 및 로컬 PG16 실실행(`P01`), 정비 연결 불일치 진단/복구 검토 SQL(`P02`) 및 `buildMaintenanceEditData` ID 보존, `reconcileRetrySessionUser` 새로고침 재시도 유지, `addActivityLog` 오류 검사(`Promise<boolean>`) | `src/App.tsx`, `atomicErpClient.ts`, `maintenanceModel.ts`, `scripts/run-phase3-local-pg-tests.sh`, `supabase/review/phase5_*`, `tests/phase5-validation.test.mjs` |
| **5차 통합 검증·준비** | `3f64e84` | Antigravity | 편집 진입 `row_version` 고정(누락 시 `1` 대체 금지), 해시 전용 `sessionStorage` 재시도 관리자, 정비 구매연결 추가/해제 작업로그 보존, `restoreJsonBackup` 기능 플래그 차단, 사전점검 SQL·운영 런북·검증 보고서 작성 | `src/App.tsx`, `atomicErpClient.ts`, `supabase/review/phase5_prod_precheck_readonly.sql`, `docs/phase5-*.md`, `tests/phase5-validation.test.mjs` |
| **4차 클라이언트 연동** | `f9cca4d` | Antigravity | 3차 잔여 보완(`authenticated` 멱등 소유자 검증, `C08` SQLSTATE 자동 검증, `p_is_new NULL` 차단), `VITE_ENABLE_ATOMIC_ERP` 기능 플래그 기반 5개 원자적 RPC 클라이언트 연동(ON 실패 시 레거시 폴백 금지) | `src/features/integrity/atomicErpClient.ts`, `src/App.tsx`, `supabase/review/phase3_*`, `tests/phase4-integration.test.mjs`, `docs/phase4-integration-report.md` |
| **3차 DB 무결성·동시성** | `26ddfee`, `3694329` | Antigravity | `row_version`, 수량·소수점 3자리·행 ID 트리거, 원자적 저장/휴지통/34개 복구 검토 SQL + 원복 SQL, 삭제 레코드 재생성 차단, `p_request_id` 멱등성, `layout_hotspots` 단조 시퀀스 동기화, 로컬 PG16 2세션 병렬 경합 8종 자동 검증 | `supabase/review/phase3_*.sql`, `restore_erp_backup_atomic_review.sql`, `scripts/run-phase3-local-pg-tests.sh`, `tests/phase3-integrity-unit.test.mjs`, `docs/phase3-*.md` |
| **2차 백업·복구 안정화** | `97e81f1`, `f517758`, `f482e48` | Antigravity | 34개 업무 테이블 DB 직접 백업(서버 반환 한도 대응 + 건수 대조), `fuel-receipts` 비공개 첨부 백업·원본 복구 UI, 기존 DB 병합 수량·고유키 충돌 검증, 미사용 첨부 오삭제 차단, `dispatch_trip_corrections.corrected_at` 정렬 수정, `restore_erp_backup_atomic` 응답·건수 검증 | `src/features/backup/*`, `src/App.tsx`, `tests/phase2-*.test.mjs`, `docs/phase2-*.md`, `docs/backup-restore-schema-and-prod-check.md` |
| **1차 안정화** | `2ee928f`, `fce9a19`, `7833ee8` | Antigravity | `HomeDashboard` 조건부 Hook 오류 수정, 신규 정비 중복 저장·상태 혼입 방지, 정비일정 완료 덮어쓰기 방지, 무관한 고아 연결 전역 차단 해소, 구매 수정 시 상태 필드 보호, 구매 엑셀 재업로드 연결 ID 보존 및 부분 실패 집계 | `src/App.tsx`, `src/features/maintenance/*`, `src/features/purchase/*`, `tests/phase1-stability.test.mjs` |
| **이전 운영 기준 (PR #119)** | `33263bc` | 기존 개발팀 | 나라장터 30·90일 조회 7일 단위 자동 분할 | `api/g2b.ts` 등 |

---

## 2. 향후 변경 기록 양식 (복사해 최상단에 추가)

```markdown
### [YYYY-MM-DD] <작업 제목> (PR #NNN / 브랜치명)
- **담당 AI / 검토자**: <예: Codex 구현 / GPT 검증>
- **브랜치 / 커밋 SHA**: `<branch-name>` / `<full-commit-sha>`
- **변경 파일**:
  - `path/to/file1.ts`
  - `path/to/file2.sql`
- **수정 이유**: <발생 문제 또는 업무 요구사항>
- **주요 변경 내용**:
  - <변경 사항 1>
  - <변경 사항 2>
- **검증 결과**:
  - 단위 테스트: `npm run test:unit` (NNN/NNN 통과)
  - 빌드 / E2E 타입 / 린트: 통과 / 신규 오류 0건
  - E2E / 로컬 PG16: 실행 결과 또는 미실행 사유 명시
- **운영 배포 / DB 적용 여부**: 미배포 / 배포 완료 (YYYY-MM-DD)
```

## 2026-12-28 · feat/card-merchant-history

Codex 자체 검토 · 기준 d0388a5. 카드 merchantHistory, receiptOcr, useCardModule, CardScreens 및 api/receipt-ocr에서 사용처 표기 분산을 줄였다. tests/cardMerchantHistory.test.mjs 7건 통과, 카드 모듈과 OCR API 격리 타입 검사 통과. 전체 체크아웃 인증 제한으로 전체 단위 테스트, 빌드, E2E, 린트 미실행. 운영 미배포.

## 2026-12-28 · fix/card-receipt-review

Codex 자체 검토 · 기준 508a1b1. api/receipt-ocr, receiptOcr, useCardModule, merchantHistory, cardModel, tests/cardSlip.test.mjs에서 카드 전표 상호·일자·승인액 선별과 사진 교체 및 기기 내 수정 이력 처리. 격리 테스트 17건, 타입 검사 통과. 전체 빌드와 회귀 검사는 CI 대기, 로컬 전체 체크아웃 인증 제한으로 린트 미실행. 운영 반영 전.

## 2026-12-28 · feat/card-vendor-match

Codex 자체 검토 · 기준 14105c9. src/App.tsx, useCardModule, merchantHistory, cardMerchantHistory.test.mjs에서 카드 OCR과 거래처를 연결했다. 기존 카드 사용처 36건 정리 및 202행 타 필드 불변 검증. 카드 테스트 20건 및 격리 타입 검사 통과. 전체 검사는 CI 대기, 로컬 전체 체크아웃 제한으로 린트 미실행. 운영 코드 배포 전.

## 2026-12-29 · fix/card-ocr-vendor-evidence

Codex 자체 검토 · 기준 fcfbb11. api/receipt-ocr, receiptOcr, merchantHistory, useCardModule, tests/cardSlip.test.mjs에서 매장 전화와 등록 정보 대조 및 직원명 차단. 카드 테스트 25건 및 격리 타입 검사 통과. 전체 검사는 CI 대기. 전체 체크아웃 제한으로 로컬 린트 미실행. 운영 반영 전.

## 2026-12-29 · feat/purchase-cost-card-duplicate

Codex 자체 검토 · 기준 97dd36a. App.tsx, purchaseTypes, purchasePriceHistory, PurchaseEntry, cardModel, cardService, useCardModule, purchaseCostCardDuplicate.test.mjs 변경. 구매단가 및 수량 차액, 카드 중복 경고 추가. 격리 단위 33건 및 타입 검사 통과. 전체 검사는 CI 대기. 부분 체크아웃으로 로컬 린트 미실행. 운영 배포 전.
