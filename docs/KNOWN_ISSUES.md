# KNOWN_ISSUES.md — 현재 미해결 이슈 · 기술 부채 · 개선 후보

### 2026-12-30 · feat/purchase-picker-layout

900px 팝업 높이가 내용에 따라 화면을 벗어나던 문제 수정. 예시 데이터 기준 브라우저 확인, 실기기 키보드는 미검증.

### 2026-12-30 · feat/recent-vendor-orders

최근 구매 불러오기는 접근 가능한 구매 이력과 입력일 기준이며 수기 공급가·세금은 재계산됨.

### 2026-12-30 · feat/reorder-vendor-picks

재구매 시 수기 조정 공급가·부가세는 승계하지 않고 수량×단가 기준으로 다시 계산하므로 저장 전 확인 필요. 추천은 단가 이력에 포함된 품목에 한함.

### 2026-12-29 · PR #127

모바일 등록 화면의 실기기 키보드와 카메라 복귀는 미검증. 높이 520px 이하에서는 저장 버튼 고정을 해제함.

> **관리 원칙**:
> - 1~5차 및 PR #120에서 **이미 해결 완료된 문제**(HomeDashboard Hook, 구매·정비 동시성/수량/상태 덮어쓰기, 백업 34개 테이블·첨부 복구, 법인카드 삭제 전 재조회, 정비 휴지통 복원 `auth.users` 권한 등)는 **중복 등록하지 않습니다.**
> - 모든 항목은 **확인된 사실(실제 소스코드 검증)**과 **추정/운영 확인 필요**를 명확히 구분합니다.
> - 해결 완료 시 이 문서에서 제거하고 `docs/CHANGELOG.md`로 이동합니다.

---

## 1. 우선순위별 미해결 이슈 (P0 ~ P3)

### P0 — 보안 · 권한 · 금액 왜곡 (최우선 권장)

| ID | 구분 | 위치 | 현상 및 영향 | 근거 구분 |
|---|---|---|---|---|
| **KI-01** | 보안/API | `api/g2b.ts`, `api/lh.ts`, `src/features/bidding/biddingService.ts` | `api/receipt-ocr.ts`와 달리 Supabase JWT 인증이 없어 외부 미인증 호출로 `G2B_SERVICE_KEY`/`LH_SERVICE_KEY` 쿼터·Vercel 실행량 소진 가능. `api/g2b.ts`는 90일 조회 시 다중 호출 폭증 및 `fetch` 타임아웃 부재로 504 위험 | **확인된 사실** |
| **KI-02** | 보안/권한 | `supabase/migrations/20260914014500_dispatch_push_all_authenticated_users.sql`, `supabase/functions/dispatch-push/index.ts` | 배차 푸시 수신 대상 필터가 제거되어 `dispatch_push_devices`에 등록된 모든 인증 사용자(미배정 기사·비배차 직원 포함)에게 전체 배차 정보 발송 가능 | **확인된 사실** |
| **KI-03** | 보안/RLS | `supabase/migrations/20261013232049_maintenance_equipment_status.sql` | `private.erp_can_read/manage_maintenance_equipment`가 `SECURITY INVOKER` + `NOT EXISTS (user_permissions ...)` 구조여서 조건에 따라 일반 사용자가 설비 관리 권한을 얻는 Fail-Open 가능성 | **확인된 사실** (운영 정책 원문 별도 확인 필요) |
| **KI-04** | 유류 금액 | `src/features/fuel/fuelReceiptOcr.ts` (`contextQuantityForUnitPrice`), `src/features/fuel/fuelModel.ts`, `FuelEntry.tsx` | ① `Math.abs(q - round(q*1000)/1000) <= 0.001`이 수학적 항진(항상 참)이어서 유가 변동 시 직전 단가로 역산한 오수량이 높은 신뢰도로 자동 입력됨. ② OCR(`unit_price` VAT 포함)과 수동 입력(`unit_price` VAT 별도)의 기준 충돌로 빠른선택 복사 시 10% 부가세 이중 부과 가능 | **확인된 사실** |

### P1 — 데이터 정합성 · 배차 · 성능 한계

| ID | 구분 | 위치 | 현상 및 영향 | 근거 구분 |
|---|---|---|---|---|
| **KI-05** | 배차 실적 | `src/features/dispatch/transportResultsService.ts`, `transportResults.ts`, `DispatchPage.tsx`, `dispatchStatusService.ts` | 휴지통 이동 또는 취소된 배차의 완료 운행(`dispatch_trips`)이 운송실적·엑셀·운행현황 KPI에 계속 합산될 수 있음 | **확인된 사실** |
| **KI-06** | 배차 누적 한계 | `src/features/dispatch/dispatchService.ts`, `dispatchStatusService.ts`, `dispatchMobileService.ts`, `fuelService.ts` | `dispatch_orders`(DESC)와 `dispatch_order_vehicles`(ASC) 무제한 조회로 1,000건 초과 시 최신 배차 차량 배정 소실 위험. `dispatchMobileService`의 역대 전체 `orderIds` `.in()` 쿼리는 누적 시 HTTP 414 위험 | **확인된 사실** (PostgREST `max-rows=1000` 가정 전제) |
| **KI-07** | 중복 제출 | `FuelEntry.tsx`, `FuelManagement.tsx`, `DispatchRegister.tsx`, `useMasterDataModule.ts` | 유류·배차·기초정보 일부 저장/삭제 핸들러에 동기 `useRef` 중복 제출 가드 누락 (빠른 더블클릭 시 중복 생성 위험) | **확인된 사실** |
| **KI-08** | 유류 임포트 | `src/features/fuel/fuelImport.ts`, `fuelModel.ts` | 같은 날 동일 차량·주유소·정액 2회 주유 시 순번 없는 `source_fingerprint` 충돌로 2번째 건 묵음 누락, 32-bit FNV-1a 해시 충돌 및 음수 환불 행 처리 미흡 | **확인된 사실** |
| **KI-09** | OCR 비용/보안 | `api/receipt-ocr.ts`, `cardOcr.ts`, `fuelOcr.ts` | 사용자별 OCR 호출 레이트 리밋 및 업스트림 `AbortController` 타임아웃 부재, `*.vercel.app` CORS 허용 범위 과다 | **확인된 사실** |
| **KI-10** | 메모리 누수 | `src/App.tsx` (정비/입고 PDF 미리보기 `URL.createObjectURL`) | 렌더 중 `URL.createObjectURL(file)` 반복 호출 및 `revokeObjectURL` 미호출로 PDF 미리보기 시 메모리 누수 | **확인된 사실** |

### P2 — 안정성 · 테스트 · 기술 부채

| ID | 구분 | 위치 | 현상 및 영향 | 근거 구분 |
|---|---|---|---|---|
| **KI-11** | 비동기 경합 | `FuelManagement.tsx`, `useBidding.ts`, `DriverMobileApp.tsx`, `DriverStatusDashboard.tsx`, `DispatchManagerDashboard.tsx` | 빠른 탭·월 전환 시 이전 비동기 응답이 최신 화면을 덮어쓰는 요청 순번(`generation`) 가드 부재 | **확인된 사실** |
| **KI-12** | 카드 입력/정렬 | `useCardModule.ts`, `cardService.ts`, `receiptOcr.ts` | 콤마 포함 금액 파싱·`Number.isFinite` 보강, `fetchCardUses` 페이지네이션 `id` 보조 정렬, 할인 영수증 OCR 우선순위(118 vs 115) 개선 필요 | **확인된 사실** |
| **KI-13** | 배차 상태 | `dispatchModel.ts` (`buildDailySummary`), `supabase/dispatch_phase2_driver_trips.sql` | 1회차 하차 후 2회차 상차 진행 중 `lastActivityLabel` 시간 역전, 취소된 배차의 진행 중 운행 상/하차 완료 허용, 완료 운행 GPS 재호출 덮어쓰기 | **확인된 사실** |
| **KI-14** | 운영 RLS 코드화 | `supabase/migrations/` | 초기 핵심 ERP 17개 테이블의 운영 실제 `pg_policies` DDL이 저장소 마이그레이션 파일로 버전 관리되지 않음 | **운영 확인 필요 (추정)** |
| **KI-15** | CI 품질 게이트 | `.github/workflows/e2e.yml` | `npm run lint`, `scripts/run-phase3-local-pg-tests.sh`, `tests/*.sql`이 GitHub Actions CI에 아직 미편입 | **확인된 사실** |

### P3 — 성능 · 구조 개선 · 추가 기능 후보

| ID | 구분 | 위치 | 내용 |
|---|---|---|---|
| **KI-16** | 번들·렌더 성능 | `src/App.tsx` (~22,500줄), `dist/assets/index-*.js` (2.84 MB) | 단일 대형 `App.tsx` 점진적 모듈 분리, `React.lazy` 코드 스플리팅, 탭 전환마다 8개 테이블 전체를 재조회하는 `loadAll()` 지연 로딩·캐싱 전환, `HomeDashboard` 집계 `useMemo` 적용 |
| **KI-17** | DB 인덱스 | `dispatch_trip_locations`, `dispatch_trips`, `purchases`, `maints` | 핫 쿼리 복합 인덱스(`(captured_at desc)`, `(status, unloading_completed_at)`, `(date desc, id desc)`) 추가 검토 |
| **KI-18** | ESLint 기술 부채 | 전역 (`src/App.tsx`, `src/supabaseClient.ts`, `supabase/functions/dispatch-push/index.ts` 등) | 기존 레거시 ESLint **179 errors, 10 warnings** (`@typescript-eslint/no-explicit-any`, `react-hooks/refs`, `set-state-in-effect`, `exhaustive-deps` 등) 점진적 해소 |
| **KI-19** | 보안 개선 후보 | `src/authLogin.ts` | 기사 이름–계정 매핑이 프론트엔드 번들에 포함되어 있어 서버 측 조회 이전 검토 |
| **KI-20** | 추가 기능 후보 | 유류·배차·구매·정비 | 유류 OCR/수동 VAT 토글 UI, 입찰공고 즐겨찾기/알림, 백업 스케줄 알림, 핵심 모듈별 대시보드 리포트 고도화 |

## 2026-12-28 · feat/card-merchant-history

사용처 보정은 현재 읽어 온 카드 내역에 의존한다. 번호가 다르거나 모호하면 원문을 유지한다. 별도 별칭 DB는 없다.

## 2026-12-28 · fix/card-receipt-review

상호 보정 기록은 같은 브라우저에서 접근 가능한 저장 내역만 참조한다. 사업자번호가 없거나 여러 개면 기기 보정은 생략한다. 실물 영수증 정확도 미측정.

## 2026-12-28 · feat/card-vendor-match

거래처가 로드되지 않거나 번호가 없으면 등록번호 매칭이 제한된다. 명칭 충돌과 지점 차이는 직접 확인한다.

## 2026-12-29 · fix/card-ocr-vendor-evidence

영수증에 매장 전화가 없거나 등록된 거래처에 전화번호가 없으면 전화 대조가 제한된다. 여러 사업자번호가 읽히면 상호 확인이 필요하다.

## 2026-12-29 · feat/purchase-cost-card-duplicate

단위가 없는 과거 구매 기록은 단위 미확인 참고값이다. 동시 카드 등록은 사전 조회만으로 완전히 차단할 수 없다. 별도 결제는 확인 후 등록한다.
