# HANDOVER.md — 태명산업개발 ERP 최신 작업 현황 및 인수인계

> **이 문서는 새로운 AI 또는 개발자가 작업을 시작할 때 `AGENTS.md` 다음으로 가장 먼저 읽어야 하는 단일 최신 기준 문서입니다.**  
> **최종 갱신일**: 2026-12-17  
> **기준 브랜치**: `main`

---

## 1. 현재 운영 버전 및 배포 상태

| 항목 | 현재 상태 |
|---|---|
| **저장소** | `jsd2973-tech/erp-system` |
| **운영 기준 브랜치** | `main` |
| **PR #120 기능 배포 커밋 SHA** | `6fb9ac8945d4e2a3254f4ad1632cf293fb822936` (PR #120) |
| **운영 접속 주소** | `https://taemyung-erp.vercel.app` |
| **Vercel Production 기능 플래그** | `VITE_ENABLE_ATOMIC_ERP=true` (**활성 운영 중**) |
| **운영 데이터 정합성 (2026-12-17 기준)** | 구매 2,295건 · 정비 104건 · 구매·정비 연결 77건 · **정비 연결 오류 0건** |
| **최신 자동 검증 결과** | 총 **243개 검사 통과** (단위 203/203 + E2E ON 20/20 + E2E OFF 20/20, PC·모바일 포함, 빌드·E2E 타입검사 통과) |

---

## 2. 최신 완료 작업 (1~5차 + PR #120 운영 반영 완료)

1. **1차 안정화 (`7833ee8` ~ `2ee928f`)**: `HomeDashboard` 조건부 Hook 크래시 제거, 신규 정비 중복 저장 방지, 정비일정 완료 덮어쓰기 방지, 무관한 고아 연결 전역 차단 해소, 구매 수정 시 지급·수취·세금계산서 상태 보호, 구매 엑셀 재업로드 연결 ID 보존 및 부분 실패 처리
2. **2차 백업·복구 (`f482e48` ~ `97e81f1`)**: 34개 업무 테이블 전체 백업(1,000건 초과 및 서버 반환 한도 대응), 비공개 유류 영수증(`fuel-receipts`) 포함 첨부파일 백업 및 원본 복구 UI, 기존 DB 병합 연결 수량·고유키 충돌 검증, 미사용 첨부파일 오삭제 차단, `dispatch_trip_corrections.corrected_at` 정렬 수정
3. **3차 DB 무결성·동시성 (`3694329` ~ `26ddfee`)**: `row_version` 낙관적 잠금, 수량·소수점 3자리·행 ID 트리거, 원자적 저장/휴지통/34개 테이블 백업 복구 RPC, 삭제 데이터 재생성 차단, `p_request_id` 멱등성, `layout_hotspots` 단조 시퀀스 동기화, 배차 푸시 억제, 로컬 PostgreSQL 16 2세션 병렬 동시성 검증 스크립트 구축
4. **4차 클라이언트 연동 (`f9cca4d`)**: `VITE_ENABLE_ATOMIC_ERP` 기능 플래그 기반 5개 신규 원자적 RPC 연동, `authenticated` 멱등성 소유자 검증, `p_is_new NULL` 차단, ON 실패 시 레거시 자동 폴백 금지
5. **5차 최종 보완 (`3f64e84` ~ `38db023`)**: 편집 진입 시점 `row_version` 고정(누락 시 `1` 대체 금지), 해시 전용 `sessionStorage` 재시도 관리자(`reconcileRetrySessionUser`로 새로고침 유지·로그아웃/계정 전환 시 초기화), `addActivityLog` 오류 반환 처리, 사전점검 SQL 34개 테이블·`deleted_records.data` 정합화, 정비 연결 불일치 진단/복구 SQL 작성 및 `buildMaintenanceEditData` ID 보존 보강
6. **GPT 추가 보완 및 PR #120 운영 배포 (`0d26507`, `effd6c3`, `6fb9ac8`)**:
   - GitHub Actions Playwright E2E를 `VITE_ENABLE_ATOMIC_ERP` ON/OFF 매트릭스로 분리 검증
   - 법인카드 삭제 전 DB 최신 단건 재조회(`cardService.getCardUse`)
   - 정비 휴지통 복원 시 `auth.users` 접근 오류 해결(`private.erp_restore_author_exists`)
   - 배차 다중 운행 E2E 타임아웃 예산 조정 및 중복 테스트 데이터 정리
   - 운영 DB 3차 SQL 전체 적용 완료 + 2026-10-02 V-BELT·물품운반 정비 연결 ID 불일치 2건 복구 완료 + Vercel Production 배포 완료

---

## 3. 최근 운영 DB 변경사항 (중복 실행 절대 금지)

아래 객체들은 **이미 운영 Supabase에 적용 완료**되어 실운영 중입니다.

- 컬럼: `purchases.row_version`, `maints.row_version`
- RPC: `save_purchase_safe`, `save_maintenance_with_links`, `replace_maintenance_purchase_links`, `move_record_to_trash_atomic`, `restore_deleted_record_atomic`, `restore_erp_backup_atomic`
- 내부 헬퍼·테이블: `private.erp_save_idempotency`, `private.erp_check_idempotency`, `private.erp_store_idempotency`, `private.erp_restore_author_exists`
- 트리거·권한: 구매·정비 수량 검증 및 동시성 보호 트리거, 백업 복구 시 배차 푸시 알림 억제(`app.erp_restore_in_progress`), `save_dispatch_order` `anon` 권한 제거

> **경고**: `supabase/review/` 내 `phase3_*` 및 `restore_erp_backup_atomic_review.sql`을 운영 DB에 다시 실행하지 마세요.

---

## 4. 현재 진행 중인 작업 · 미완료 작업 · 다음 권장 작업

### 현재 진행 중인 작업
- **`fix/erp-phase6-stability` (Antigravity, 검토·CI E2E 대기)**: 6차 안정화 및 기능 보완 완료 (유류 VAT/OCR/동일일 2회 주유/수정 보강, 배차·운송실적 취소/휴지통 제외·1,000행 페이지네이션·기사 모바일 청크 조회, 나라장터/LH/OCR 호출량 제한·타임아웃·CORS 축소, 콤마 금액 입력·부가세 0원 템플릿 보존·PDF Object URL 정리·비동기 레이스 가드, 설비 RLS·배차 푸시 제한 검토/원복 SQL 작성).
  - 단위 테스트 **212/212 통과** (기존 203 + 신규 9), 빌드·E2E 타입검사 통과, ESLint **179 errors / 10 warnings** (신규 0건), 로컬 PG16 (`R01`~`P02`) 전체 통과.
  - **미실행**: Playwright 브라우저 E2E(PC·모바일, `VITE_ENABLE_ATOMIC_ERP` ON/OFF) — 본 VM에 테스트 Supabase 자격증명 및 Chromium 미설치로 GitHub Actions CI(`.github/workflows/e2e.yml`)에서 최종 확인 필요.
- **복구 주의** — 12월 17일 수동 백업은 정비 연결 2건 수정 전 자료다. [백업 범위와 복구 절차](./DEPLOYMENT_GUIDE.md#manual-backup)를 확인한다. 다음 백업은 수정 후 데이터와 첨부 원본을 포함하고, 격리 환경에서 복원 검증할 것.

### 미완료 작업 / 다음 권장 작업 (상세는 `docs/KNOWN_ISSUES.md` 참조)
1. **[CI/E2E]** `fix/erp-phase6-stability` PR 생성 후 GitHub Actions Playwright E2E(`atomic: true/false`, PC·모바일 40개) 통과 확인
2. **[운영 확인 필요 — DB 검토 SQL]** `supabase/review/phase6_01_security_push_and_equipment_rls_review.sql`(설비현황 RLS Fail-Open 제거 + 배차 푸시 수신자 제한)과 운영 실제 `pg_policies`/배차 푸시 트리거 대조 및 테스트 DB 검증 후 적용 여부 결정
3. **[P2 품질·유지보수]** 기존 ESLint 오류 179개 점진적 해소 및 CI에 `npm run lint` 편입, 2.84MB 단일 번들 청크 분할, 초기 핵심 17개 테이블 운영 RLS 코드화

---

## 5. 절대 변경·훼손하면 안 되는 기능 (Protected Invariants)

- **구매·정비 통합 저장 RPC 및 낙관적 잠금**: `save_purchase_safe`, `save_maintenance_with_links`, 편집 진입 시점 `row_version` 고정, 해시 전용 재시도 관리자
- **구매 상태 필드 보호**: 일반 수정 시 `payment_status`, `paid_date`, `receipt_status`, `received_date`, `tax_invoice_received` 덮어쓰기 방지
- **현장직원 정비등록 권한**: `field` 역할의 `maint_new` 접근 및 저장 경로 유지
- **백업·복구 34개 테이블 호환성**: v1/v2 백업 파일 호환, `dispatch_trip_corrections.corrected_at` 정렬, 비원자적 자동 복구 차단
- **기존 PC·모바일 UI 디자인 및 메뉴 구조**: 사용자 요청 없는 임의 UI 개편 금지

---

## 6. 다른 AI에게 전달할 사항

- **`docs/phase2-*.md` ~ `docs/phase5-*.md`는 과거 기록입니다.** 해당 문서들에 적힌 "미적용 / NO-GO / OFF" 문구는 PR #120 운영 반영 이전 시점 기준이므로, 현재 상태는 항상 이 `HANDOVER.md`를 기준으로 판단하세요.
- **`npm run lint`는 반드시 `npm run test:unit`이 완전히 끝난 뒤 단독으로 실행하세요.** (단위 테스트가 실행 중 생성하는 임시 `*.tmp.mjs` 파일과 겹칠 수 있음)
- **로컬 환경에 Chromium 또는 테스트 Supabase 자격증명이 없는 경우**, Playwright E2E는 미실행으로 솔직하게 기록하고 GitHub Actions CI(`.github/workflows/e2e.yml`)에서 최종 검증하세요.

---

## 7. 작업 담당자 및 브랜치 현황

| 브랜치 | 담당 | 상태 | 주요 수정 파일 | 비고 |
|---|---|---|---|---|
| `main` (기능 기준 `6fb9ac8`, 문서 기준 `d0388a5`) | 공통 기준선 | **운영 배포 중** | — | PR #120·#121 병합 완료, 직접 수정 금지 |
| `fix/erp-phase6-stability` | Antigravity | 구현·단위/로컬PG16 검증 완료 (Codex/CI 검토 대기) | `src/features/fuel/*`, `src/features/dispatch/*`, `api/*`, `vercel.json`, `src/features/card/useCardModule.ts`, `src/features/maintenance/maintenanceModel.ts`, `src/features/master-data/useMasterDataModule.ts`, `src/features/bidding/useBidding.ts`, `src/App.tsx`, `supabase/review/phase6_*`, `tests/phase6-stability.test.mjs`, `docs/*.md` | `main` 미병합, 운영 DB·배포 미반영 |

> 새 작업을 시작하는 AI는 작업 시작 시 이 표에 자신의 브랜치·담당·수정 예정 파일을 기록하고, PR 병합 완료 시 정리합니다.
