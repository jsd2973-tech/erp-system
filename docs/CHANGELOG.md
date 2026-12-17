# CHANGELOG.md — 태명산업개발 ERP 개발 및 운영 반영 이력

> **유지관리 규칙**: 모든 AI와 개발자는 의미 있는 작업 완료 시 아래 **"향후 변경 기록 양식"**에 맞춰 최상단에 새 항목을 추가합니다.

---

## 1. 주요 운영 반영 및 개발 이력 (최신순)

### [2026-12-17] 6차 안정화 및 기능 보완 (`fix/erp-phase6-stability`, 미병합·미배포)
- **담당 AI / 검토자**: Antigravity 구현 / Codex·CI 검토 대기
- **브랜치**: `fix/erp-phase6-stability` (기준: `origin/main` @ `d0388a5`)
- **주요 변경 내용**:
  - **유류관리**: 단가 부가세 별도/포함 모드(`FuelUnitPriceVatMode`) 및 OCR/빠른선택 자동 추론(`inferFuelUnitPriceVatMode`), 합계 역산(`resolveFuelEntryAmounts`), `contextQuantityForUnitPrice` 항진 오류 수정, 주유내역 수정 화면에 수량·단가·공급가액·부가세·합계 수정 기능 보강, 동일 일자·차량·금액 2회 주유 결정적 순번 지문(`|#2`) 도입(1회차 하위 호환 및 재업로드 중복 방지), 영수증 교체 대상 ref 고정 및 중복 제출/월 전환 레이스 가드
  - **배차·운송실적**: 취소·휴지통 배차의 완료 운행을 `summarizeResults`·`transportResultsService`·`dispatchStatusService`·`summarizeDispatchOverview`에서 제외 및 중복 운행 제거, `dispatchService.fetchAllDispatchTableRows`로 9개 테이블 1,000행 제한 누락 방지, `dispatchMobileService` 100건 청크 조회(HTTP 414 방지) 및 전일 미완료 운행 보존, `buildDailySummary` 최신 활동 시간 역전 수정
  - **보안·외부 API**: `api/g2b.ts`·`api/lh.ts` 비로그인 조회 유지 + IP별 분당 30회 제한 + fetch 타임아웃/8.5초 예산 + LH `partial` 비캐시 + `vercel.json` `icn1` 리전 지정; `api/receipt-ocr.ts` CORS 허용 범위 축소 + 사용자별 분당 20회/일일 200회 제한 + 10초 타임아웃 + 실제 바이트 크기 검증; 설비현황 RLS Fail-Open 제거 및 배차 푸시 수신자 제한 검토/원복 SQL(`supabase/review/phase6_01_*`, `phase6_99_*`) 작성(운영 미실행)
  - **입력·성능**: 법인카드·정비·품목 콤마 포함 금액 입력 처리, 정비 템플릿 복사 시 명시적 부가세 0원 유지, `App.tsx` 렌더 중 PDF `URL.createObjectURL` 누수 제거(`openLocalPdfFile` + `revokePdfObjectUrl`), `useBidding.ts`·`App.tsx(loadAll)` 비동기 레이스 가드
- **검증 결과**:
  - 단위 테스트: `npm run test:unit` **212/212 통과** (기존 203 + 6차 신규 9)
  - 빌드 / E2E 타입 / 린트: `npm run build` 성공, `npm run test:e2e:typecheck` 통과, `npm run lint` **179 errors, 10 warnings** (신규 오류 0건)
  - 로컬 PostgreSQL 16: `bash scripts/run-phase3-local-pg-tests.sh` 전체 통과 (`R01`~`P02`)
  - Playwright 브라우저 E2E (PC·모바일, ON/OFF): 본 VM에 테스트 Supabase 자격증명·Chromium 미설치로 **미실행** (GitHub Actions CI 검증 필요)
- **운영 배포 / DB 적용 여부**: **미배포 / 운영 DB 미적용**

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
