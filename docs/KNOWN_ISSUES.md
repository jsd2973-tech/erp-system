# KNOWN_ISSUES.md — 현재 미해결 이슈 · 부분 해결 · 운영 확인 필요 항목

> **관리 원칙**:
> - 1~5차(PR #120) 및 6차(`fix/erp-phase6-stability`)에서 **완전 해결된 문제**는 중복 등록하지 않고 `docs/CHANGELOG.md`로 이동합니다.
> - 모든 항목은 **부분 해결(운영 DB 적용/CI 확인 필요)**, **미해결**, **운영 환경 확인 필요**를 명확히 구분합니다.

---

## 1. 부분 해결 · 운영 적용/검증 대기 항목 (6차 브랜치 반영, 운영 미적용)

| ID | 구분 | 상태 | 위치 | 내용 및 남은 조치 |
|---|---|---|---|---|
| **KI-01** | 입찰 API | **부분 해결 (비로그인 유지)** | `api/g2b.ts`, `api/lh.ts`, `vercel.json` | 6차에서 IP별 분당 30회 호출 제한, 7초 fetch 타임아웃, 8.5초 시간 예산, LH `partial` 응답 `no-store` 비캐시, `icn1` 리전 지정 완료. 단, **기존 비로그인 입찰조회 기능 유지** 원칙상 JWT 인증은 미적용이며 서버리스 인스턴스 간 분산 레이트 리밋(Upstash/KV 등)은 운영 트래픽 추이에 따라 추후 검토 필요 |
| **KI-02** | 배차 푸시 권한 | **검토 SQL 작성 (운영 미적용)** | `supabase/review/phase6_01_security_push_and_equipment_rls_review.sql` | 권한 보유자(`admin`/`office`/`dispatch_manager`) 및 해당 배정 기사 중심의 수신자 함수(`private.erp_dispatch_push_recipients`)와 복구 중 억제(`app.erp_restore_in_progress`) 유지 SQL을 작성함. 운영 `dispatch_push` 트리거 원문 확인 및 테스트 DB 검증 후 적용 필요 |
| **KI-03** | 설비현황 RLS | **검토 SQL 작성 (운영 미적용)** | `supabase/review/phase6_01_security_push_and_equipment_rls_review.sql` | `erp_can_read/manage_maintenance_equipment`를 `SECURITY DEFINER`로 전환하고 `NOT EXISTS` Fail-Open을 제거(정상 `admin`/`office`/`field(maint_new)` 유지)하는 검토 SQL 및 원복 SQL 작성 완료. 운영 `pg_policies` 대조 및 테스트 DB 5개 역할 검증 후 적용 필요 |
| **KI-09** | OCR 비용/보안 | **부분 해결** | `api/receipt-ocr.ts` | 6차에서 CORS를 `taemyung-erp.vercel.app`·`taemyung-erp-*.vercel.app`·`localhost`로 축소, 사용자별 분당 20회/일일 200회 호출 제한, 10초 `AbortController` 타임아웃, 실제 바이트 크기 검증 완료. 단, 서버리스 콜드스타트 간 영구 카운터(DB/KV)는 미도입(인메모리 슬라이딩 윈도우 기준) |

---

## 2. 미해결 이슈 (P1 ~ P3)

### P1 — 데이터 정합성 · 안정성

| ID | 구분 | 위치 | 현상 및 영향 | 근거 구분 |
|---|---|---|---|---|
| **KI-07** | 중복 제출 | `DispatchRegister.tsx`, `useMasterDataModule.ts` | 유류(`FuelEntry`, `FuelManagement`)는 6차에서 `useRef` 가드 완료. 배차 등록 및 기초정보 일부 핸들러는 `useRef` 동기 중복 제출 가드 추가 여지 남아 있음 | **확인된 사실** |
| **KI-08** | 유류 환불 음수 | `src/features/fuel/fuelImport.ts`, `fuelModel.ts` | 6차에서 동일 일자·차량·금액 2회 주유 지문 분리 및 재업로드 중복 방지는 해결 완료. 단, 주유소 명세서에 음수 환불 행이 포함될 경우 DB `quantity >= 0` 제약과의 업무 처리 기준(환불 행 허용 여부)은 회사 업무 정책 결정 필요 | **확인된 사실 (업무 기준 확인 필요)** |

### P2 — 안정성 · 테스트 · 운영 확인 필요

| ID | 구분 | 위치 | 현상 및 영향 | 근거 구분 |
|---|---|---|---|---|
| **KI-11** | 비동기 경합 | `DriverMobileApp.tsx`, `DriverStatusDashboard.tsx`, `DispatchManagerDashboard.tsx` | 6차에서 `FuelManagement.tsx`, `useBidding.ts`, `App.tsx(loadAll)` 레이스 가드 완료. 배차 대시보드/기사 이력 폴링·포커스 중복 요청 가드는 후속 보완 후보 | **확인된 사실** |
| **KI-12** | 카드 정렬/OCR | `src/features/card/cardService.ts`, `receiptOcr.ts` | 6차에서 카드 콤마 금액 파싱·`Number.isFinite`·`place.trim()` 완료. `fetchCardUses`의 `.order("id")` 보조 정렬은 기존 단위 테스트(`tests/card-service.test.mjs`) 계약 보존을 위해 보류; 할인 영수증 OCR 우선순위(118 vs 115)는 실제 영수증 샘플 확인 후 조정 필요 | **확인된 사실** |
| **KI-13** | 배차 완료 가드 | `supabase/dispatch_phase2_driver_trips.sql` | 6차에서 `buildDailySummary` 시간 역전 및 취소/휴지통 배차의 실적·KPI 제외 완료. DB RPC(`complete_dispatch_loading/unloading`) 단계에서 취소된 배차의 진행 중 운행 완료 차단 및 완료 운행 GPS 재호출 보호는 별도 DB 마이그레이션 검토 필요 | **확인된 사실** |
| **KI-14** | 운영 RLS 코드화 | `supabase/migrations/` | 초기 핵심 ERP 17개 테이블의 운영 실제 `pg_policies` DDL이 저장소 마이그레이션 파일로 버전 관리되지 않음 | **운영 확인 필요 (추정)** |
| **KI-15** | CI 품질 게이트 | `.github/workflows/e2e.yml` | `npm run lint`, `scripts/run-phase3-local-pg-tests.sh`, `tests/*.sql`이 GitHub Actions CI에 아직 미편입 | **확인된 사실** |

### P3 — 성능 · 기술 부채 · 추가 기능 후보

| ID | 구분 | 위치 | 내용 |
|---|---|---|---|
| **KI-16** | 번들·렌더 성능 | `src/App.tsx` (~22,500줄), `dist/assets/index-*.js` (2.84 MB) | 단일 대형 `App.tsx` 점진적 모듈 분리, `React.lazy` 코드 스플리팅, 탭 전환마다 8개 테이블 전체를 재조회하는 `loadAll()` 지연 로딩·캐싱 전환, `HomeDashboard` 집계 `useMemo` 적용 |
| **KI-17** | DB 인덱스 | `dispatch_trip_locations`, `dispatch_trips`, `purchases`, `maints` | 핫 쿼리 복합 인덱스(`(captured_at desc)`, `(status, unloading_completed_at)`, `(date desc, id desc)`) 추가 검토 |
| **KI-18** | ESLint 기술 부채 | 전역 (`src/App.tsx`, `src/supabaseClient.ts`, `supabase/functions/dispatch-push/index.ts` 등) | 기존 레거시 ESLint **179 errors, 10 warnings** 점진적 해소 |
| **KI-19** | 보안 개선 후보 | `src/authLogin.ts` | 기사 이름–계정 매핑의 서버 측 조회 이전 검토 |
| **KI-20** | 추가 기능 후보 | 유류·배차·구매·정비 | 입찰공고 즐겨찾기/알림, 백업 스케줄 알림, 핵심 모듈별 대시보드 리포트 고도화 |
