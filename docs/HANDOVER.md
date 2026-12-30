# HANDOVER.md — 태명산업개발 ERP 최신 작업 현황 및 인수인계

### 2026-12-30 · feat/purchase-picker-layout

구매입력에서 최근 구매/자주 산 품목 전환 및 접기. 모바일 목록과 PC 카드로 표시. 자동 검사와 승인 대기.

### 2026-12-30 · feat/recent-vendor-orders

신규 구매입력에서 거래처 선택 후 최근 3건 불러오기. 작성 중 품목 교체 전 확인. 날짜·첨부 유지, 창고는 비어 있을 때만 채움. 자동 검사 및 운영 승인 대기.

### 2026-12-30 · feat/reorder-vendor-picks

구매조회 재구매와 신규 입력 추천 구현. 기존 단가 이력을 사용하며 거래처명 일치 기준. PR 자동 검사와 운영 승인 대기.

### 2026-12-29 · PR #127

feat/mobile-entry-actions에서 모바일 카드·구매·정비 CSS 수정. 운영 승인 대기. Antigravity 교차 검토 항목은 Galaxy에서 카메라 복귀, 한글 키보드 열고 닫기, 마지막 필드와 저장 버튼 접근, 모달 겹침 확인. 테스트 데이터 사용.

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
- 공동 문서 작성 및 검수 완료. 최신 브랜치와 병합 상태는 GitHub에서 확인한다. 문서 변경으로 배포 SHA가 바뀔 수 있으므로 기능 기준과 현재 배포를 구분한다.
- **복구 주의** — 12월 17일 수동 백업은 정비 연결 2건 수정 전 자료다. [백업 범위와 복구 절차](./DEPLOYMENT_GUIDE.md#manual-backup)를 확인한다. 다음 백업은 수정 후 데이터와 첨부 원본을 포함하고, 격리 환경에서 복원 검증할 것.

### 미완료 작업 / 다음 권장 작업 (상세는 `docs/KNOWN_ISSUES.md` 참조)
1. **[P0 보안·권한]** `api/g2b.ts` 및 `api/lh.ts`에 Supabase JWT 인증·타임아웃 추가, `dispatch_push` 수신 대상 권한 필터 복구, 설비 현황 RLS 헬퍼(`erp_can_read/manage_maintenance_equipment`) Fail-Open 제거
2. **[P0 금액 정확성]** 유류 OCR `contextQuantityForUnitPrice` 항진 조건 수정 및 유류 단가 부가세 포함/별도 기준 통일
3. **[P1 배차·성능]** 휴지통/취소 배차의 완료 운행이 운송실적·KPI에 합산되는 문제 수정, `dispatch_order_vehicles` 1,000건 초과 시 절단 및 `ASC`/`DESC` 불일치 해소
4. **[P1 안정성]** 유류·배차·기초정보 중복 제출 `useRef` 가드 보완, `App.tsx` PDF `URL.createObjectURL` 메모리 누수 해제
5. **[P2 품질·유지보수]** 기존 ESLint 오류 179개 점진적 해소 및 CI에 `npm run lint` 편입, 2.8MB 단일 번들 청크 분할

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
| `main` (기능 기준 `6fb9ac8`) | 공통 기준선 | **PR #120 반영 완료** | — | PR #120 병합 완료, 직접 수정 금지 |
| `docs/erp-shared-handover` | Antigravity · Codex | 문서 작성 및 교차 검수 완료 | `AGENTS.md`, `README.md`, `docs/*.md` | 문서 전용, 코드·DB 무변경 |

> 새 작업을 시작하는 AI는 작업 시작 시 이 표에 자신의 브랜치·담당·수정 예정 파일을 기록하고, PR 병합 완료 시 정리합니다.

## 2026-12-28 · feat/card-merchant-history

카드 OCR 작업 브랜치에서 검토 중. 운영 원본은 보존한다. 다음 작업은 전체 CI, 독립 검토, 승인 후 배포 및 실제 영수증 확인이다.

## 2026-12-28 · fix/card-receipt-review

PR #122 운영 반영 완료. 카드 전표 인식 개선은 별도 브랜치에서 CI 및 승인 대기. 다음은 실물 전표 대조.

## 2026-12-28 · feat/card-vendor-match

PR #122, #123 운영 배포 완료. 등록 거래처 대조 작업은 자동 검사와 배포 승인 대기.

## 2026-12-29 · fix/card-ocr-vendor-evidence

PR #124 운영 반영 완료. 카드 상호·연락처 교차검증은 자동 검사와 승인 대기. 실제 사진의 운영 인식률은 미측정.

## 2026-12-29 · feat/purchase-cost-card-duplicate

PR #125 운영 반영 완료. 구매단가 비교와 카드 중복 경고는 CI 및 운영 승인 대기.
