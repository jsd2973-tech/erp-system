# ERP_SYSTEM_GUIDE.md — 태명산업개발 ERP 시스템 실무 개발 가이드

> **대상 독자**: 프로젝트에 처음 참여하는 개발자 및 AI 에이전트  
> **기준 커밋**: `main` @ `6fb9ac8945d4e2a3254f4ad1632cf293fb822936`

---

## 1. 회사 업무 특성과 시스템 운영 목적

**태명산업개발**은 세종시 금남면에서 **골재 선별·파쇄 사업**을 운영하는 제조·운송 현장 기업입니다.

- **현장 특성**: 대형 크러셔·스크린·컨베이어·중장비의 지속적인 부품 구매와 예방/수리 정비가 빈번하게 발생하며, 동시에 덤프차량 배차·상하차 운행·유류 주입·법인카드 지출·공공 입찰공고 모니터링이 매일 병행됩니다.
- **시스템 운영 목적**:
  1. **자재 구매 → 정비 사용 수량 추적**: 구매한 부품이 어느 설비 정비에 몇 개 사용되었는지 소수점 3자리까지 잔여수량을 정확히 관리
  2. **현장·사무실·기사 간 실시간 협업**: PC(사무실·관리자)와 모바일(현장직원·운송기사)이 동일한 Supabase 백엔드에서 실시간 업무 처리
  3. **재무·정산 증빙 자동화**: 지급/수취/세금계산서 상태 분리, 은행 대량이체 엑셀, 영수증 OCR, 유류·법인카드·운송실적 엑셀 출력
  4. **데이터 무결성 및 재해 복구**: 원자적 트랜잭션 RPC, 낙관적 잠금(`row_version`), 34개 테이블 전체 백업·복구 및 휴지통 보호

---

## 2. 전체 기술 스택 및 프로젝트 구조

### 2-1. 기술 스택
| 계층 | 기술 / 라이브러리 | 용도 |
|---|---|---|
| 프론트엔드 | React 19, TypeScript 6, Vite 8 | SPA UI, 상태 관리 |
| 차트 · 문서 | Recharts 3, `xlsx` / `xlsx-js-style`, `jspdf`, `lucide-react` | 통계 차트, 엑셀 입출력(서식 포함), PDF |
| 백엔드 · DB | Supabase (`@supabase/supabase-js` v2, PostgreSQL 16, Auth, Storage, Edge Functions) | 데이터 저장, RLS 권한, RPC 트랜잭션, 파일 보관, 웹 푸시 |
| 서버리스 API | Vercel Serverless Functions (`api/*.ts`) | 영수증 OCR(Google Cloud Vision), 나라장터(`g2b`), LH(`lh`) 입찰 프록시 |
| 모니터링 | `@sentry/react` (`src/lib/errorMonitoring.ts`) | 클라이언트 오류 수집 (민감정보 마스킹 포함) |
| 테스트 | Node Test Runner (`tests/*.test.mjs`), Playwright (`e2e/`), 로컬 PG16 스크립트 | 단위 203개, E2E ON/OFF 40개, DB 동시성 검증 |

### 2-2. 디렉터리 구조
```text
erp-system/
├── api/                         # Vercel Serverless API (receipt-ocr, g2b, lh)
├── docs/                        # 영구 인수인계 문서 및 1~5차 단계별 이력 문서
├── e2e/                         # Playwright E2E 테스트 (pages/, specs/, helpers/)
├── scripts/                     # 로컬 PostgreSQL 16 무결성·동시성 검증 스크립트
├── src/
│   ├── App.tsx                  # 메인 앱 컨테이너(라우팅·메뉴·구매/정비/백업/대시보드 핵심 오케스트레이션)
│   ├── AuthEntry.tsx            # 로그인 진입 UI
│   ├── authLogin.ts             # 로그인 식별자·계정 보조 로직
│   ├── supabaseClient.ts        # Supabase 클라이언트 초기화
│   ├── components/              # AppErrorBoundary 등 공용 컴포넌트
│   ├── lib/                     # Sentry 오류 모니터링 및 개인정보 마스킹
│   └── features/
│       ├── backup/              # 34개 테이블 백업 카탈로그, 원자적 복구, 첨부 백업/복구
│       ├── bidding/             # 나라장터(G2B)·LH 입찰공고 조회
│       ├── card/                # 법인카드 사용내역, OCR, 엑셀/첨부
│       ├── dispatch/            # 배차관리, 기사 모바일, GPS, 운행 정정, 운송실적
│       ├── fuel/                # 유류관리, 유류 OCR, 엑셀 일괄등록, 비공개 영수증
│       ├── integrity/           # 원자적 RPC 클라이언트, 기능 플래그, 해시 재시도 관리자
│       ├── maintenance/         # 정비등록·조회·통계, 구매연결, 정비일정, 설비현황
│       ├── master-data/         # 거래처·품목·창고·창고그룹·거래처 계좌·인허가
│       ├── purchase/            # 구매등록·조회·지급·수취·엑셀 임포트·단가이력·대량이체
│       └── push/                # 웹 푸시 알림 설정 및 알림 내역
├── supabase/
│   ├── functions/dispatch-push/ # 배차 웹 푸시 발송 Edge Function
│   ├── migrations/              # 적용 완료된 스키마 마이그레이션
│   └── review/                  # 검토·수동 적용용 SQL (3차 무결성·복구·원복·사전점검·불일치 복구)
└── tests/                       # 단위 테스트 (*.test.mjs)
```

---

## 3. 로그인 및 직원별 권한

- **인증 방식**: Supabase Auth(이메일/비밀번호 세션) + `public.user_permissions` 테이블 기반 역할/승인 검증
- **로그인 진입**: `src/AuthEntry.tsx`, `src/authLogin.ts`
- **역할별 업무 권한**:

| 역할 (`role`) | 대상 직원 | 주요 허용 업무 | 제한 사항 |
|---|---|---|---|
| `admin` | 관리자 | 전 메뉴 CRUD, 휴지통 복원/영구삭제, 백업·복구, 사용자 권한 관리, 배차·운행 정정 | — |
| `office` | 사무실 직원 | 구매·정비·법인카드·유류·입찰·기초정보 등록/조회/수정, 지급·수취 관리 | 전체 백업 복구·권한 관리·일부 삭제 제한 |
| `field` | 현장 직원 | 정비등록(`maint_new`), 현장 사진 등록·조회 등 허용된 메뉴 중심 | 구매·정산·백업·권한 관리 차단 |
| `dispatch_manager` | 배차 관리자 | 배차 등록·수정·차량 배정, 운행현황 모니터링, 운송실적 조회 | 일반 ERP 구매/정비/백업 차단 |
| `driver` | 운송 기사 | 전용 기사 모바일 화면(`DriverMobileApp`) — 배정 배차 확인, 운행시작/상차/하차, GPS 전송 | 관리자/사무실 ERP 메뉴 전면 차단 |

> **주의**: 현장직원의 `maint_new` 등록 권한과 기사 모바일 전용 진입 게이트(`DispatchAuthGate`)는 실제 현장 운영의 핵심이므로 어떤 수정에서도 훼손하면 안 됩니다.

---

## 4. 핵심 모듈별 업무 흐름 및 담당 소스파일

### 4-1. 전체 기능 간 데이터 연동 관계

```mermaid
flowchart LR
  MD[기초정보<br/>거래처·품목·창고] --> PUR[구매관리<br/>purchases]
  MD --> MNT[정비관리<br/>maints]
  MD --> EQ[설비현황<br/>maintenance_equipment_items]
  PUR <-->|maintenance_purchase_links<br/>잔여수량·단가 스냅샷| MNT
  EQ --> MNT
  SCH[정비일정<br/>maintenance_schedules] -->|완료 시 schedule-maint-id| MNT
  RPH[영수증/정비사진] -->|처리완료 연동| PUR
  RPH -->|처리완료 연동| MNT
  OCR[영수증 OCR<br/>api/receipt-ocr.ts] --> CARD[법인카드<br/>card_uses]
  OCR --> FUEL[유류관리<br/>fuel_records]
  DISP[배차관리<br/>dispatch_orders] --> TRIP[기사 모바일<br/>dispatch_trips]
  TRIP --> TRES[운송실적<br/>TransportResults]
  DISP -->|Web Push| PUSH[푸시 알림<br/>dispatch-push]
  PUR & MNT & CARD --> TRASH[휴지통<br/>deleted_records]
  PUR & MNT & CARD & FUEL & DISP & MD & EQ --> BKP[전체 백업·복구<br/>34개 테이블 + 4개 버킷]
```

### 4-2. 구매관리 (`src/features/purchase/`, `src/App.tsx`)
- **업무 흐름**: 구매 등록(다중 품목 행 `rows` JSONB, 공급가/부가세/합계 자동 계산) → 목록 조회·필터(기간·거래처·품목·창고·지급·수취 4종) → 물품 수취 확인 → 지급 완료·대량이체 엑셀 출력 → 거래처별 단가 이력 추적
- **핵심 보호 장치**:
  - `save_purchase_safe` RPC로 저장하며 편집 진입 시점의 `row_version`을 고정(`editingPurchaseBaseVersionRef`)해 동시 수정 덮어쓰기를 차단
  - 일반 수정 시 `payment_status`, `paid_date`, `receipt_status`, `received_date`, `tax_invoice_received` 상태를 절대 덮어쓰지 않고 별도 경로로 분리
  - 수취 상태 변경 시 `usePurchaseReceiptStatus`의 `loadRevision`으로 지연 응답 역전 방지
  - 구매 엑셀 재업로드(`purchaseExcelImport.ts`) 시 기존 `purchase_row_id` 보존, 연결된 품목 삭제·수량 축소 차단, 500건 청크 부분 실패 집계
- **주요 파일/함수**: `purchaseModel.ts` (`toPurchase`, `fromPurchase`, `filterPurchases`), `purchaseService.ts`, `purchaseExcelImport.ts` (`planPurchaseExcelImport`, `executePurchaseExcelImport`), `usePurchaseReceiptStatus.ts`, `bulkTransferWorkbook.ts`, `purchasePriceHistory.ts`, `PurchaseEntry.tsx`, `PurchaseScreens.tsx`

### 4-3. 정비관리 및 설비현황 (`src/features/maintenance/`, `src/App.tsx`)
- **업무 흐름**: 정비 등록(창고/설비/담당자/작업내용/품목 행 `items` JSONB/사진 첨부) → 구매 품목 연결 → 설비별 정비이력 자동 집계 → 정비일정(`maintenance_schedules`) 완료 처리 시 `schedule-maint-{id}` 생성(기존 내역 덮어쓰기 방지)
- **핵심 보호 장치**:
  - `save_maintenance_with_links` RPC로 정비 본문과 `maintenance_purchase_links`를 **단일 DB 트랜잭션**으로 커밋
  - `buildMaintenanceEditData`에서 기존 `item.id`를 재생성하지 않고 보존
  - 첨부파일 업로드 중 다른 정비로 전환해도 `maintUploadSessionRef` 세션 토큰으로 파일 혼입 차단
  - 정비사진 처리완료 연동(`markMaintenancePhotoProcessed`) 및 이전 작성 임시저장(`MAINT_DRAFT_KEY`) 유지
- **주요 파일/함수**: `maintenanceModel.ts` (`buildMaintenanceEditData`, `calculateMaintenanceTotals`), `maintenanceSave.ts`, `maintenanceSchedule.ts` (`completeMaintenanceSchedule`), `maintenanceService.ts`, `maintenancePurchaseModel.ts`, `maintenancePurchaseLinkService.ts` (`getMaintenancePurchaseLinkChanges`), `useEquipmentModule.ts`, `equipmentModel.ts`, `equipmentService.ts`, `EquipmentOverview.tsx`

### 4-4. 구매·정비 연결 및 잔여수량 계산
- **원리**: `purchases.rows[*].id`(`purchase_row_id`)와 `maints.items[*].id`(`maintenance_row_id`)를 `maintenance_purchase_links` 테이블로 다대다 연결합니다.
- **정확도**: JS 부동소수점 오차(`0.1 + 0.2 > 0.3`)를 방지하기 위해 클라이언트(`toQuantityMilli`)는 정수 밀리단위(`Math.round(qty * 1000)`), DB는 `numeric(14, 3)`으로 소수점 3자리를 일치시킵니다.
- **검증 범위**: `saveMaint`는 현재 정비와 관련된 `(purchase_id, purchase_row_id)`만 검증하여 무관한 과거 이상 데이터가 전체 정비 등록을 막지 않도록 하며, DB 트리거(`trg_links_integrity_deferred`, `trg_purchases_link_integrity_deferred`, `trg_maints_link_integrity_deferred`)가 최종 정합성을 강제합니다.

### 4-5. 배차관리 · 기사 모바일 · 운송실적 (`src/features/dispatch/`)
- **배차관리 (`DispatchPage.tsx`, `DispatchRegister.tsx`, `DispatchList.tsx`, `DispatchDetail.tsx`)**: 고객사·현장·품목·차량·기사 기준정보 기반으로 일일 배차 오더 생성 및 차량 배정(`save_dispatch_order_with_assignments` RPC).
- **기사 모바일 (`DriverMobileApp.tsx`, `DispatchAuthGate.tsx`)**: 기사가 본인 배정 건을 확인하고 `운행시작 → 상차완료 → 하차완료` 단계별 액션과 GPS 위치(`dispatch_trip_locations`)를 기록(`dispatchMobileService.ts`).
- **운행현황 및 정정 (`DriverStatusDashboard.tsx`, `DispatchManagerDashboard.tsx`, `dispatchCorrectionService.ts`)**: 실시간 차량 운행 상태 모니터링 및 관리자 운행 이벤트 취소/정정(`correct_dispatch_trip_event` RPC → `dispatch_trip_corrections` 기록).
- **운송실적 및 엑셀 (`TransportResults.tsx`, `transportResults.ts`, `transportResultsService.ts`, `transportResultsExport.ts`)**: KST(`Asia/Seoul`) 날짜 경계 기준으로 완료된 운행을 기간·고객사·차량별 집계 및 엑셀 다운로드.

### 4-6. 유류관리 및 법인카드 (`src/features/fuel/`, `src/features/card/`)
- **유류관리**: 수동 입력(`FuelEntry.tsx`), 엑셀 일괄 업로드(`FuelImportPreview.tsx`, `fuelImport.ts`), 주유 영수증 OCR(`fuelOcr.ts`, `fuelReceiptOcr.ts`), 비공개 버킷 `fuel-receipts` 서명 URL 조회(`fuelReceiptService.ts`), 유류 명세서 엑셀 출력(`fuelStatementExport.ts`).
- **법인카드**: 카드 사용내역 등록/조회(`CardEntry.tsx`, `CardScreens.tsx`, `useCardModule.ts`), 카드 영수증 OCR(`cardOcr.ts`, `receiptOcr.ts`), 삭제 전 DB 최신 단건 재조회(`cardService.getCardUse`) 후 휴지통 이동.

### 4-7. 영수증 OCR (`api/receipt-ocr.ts`)
- Vercel Serverless Function이 클라이언트의 Supabase Bearer JWT와 `user_permissions` 권한을 검증한 뒤 Google Cloud Vision API를 호출해 텍스트를 추출하고, 클라이언트 파서(`receiptOcr.ts`, `fuelReceiptOcr.ts`)가 날짜·가맹점·금액·수량·단가를 구조화합니다.

### 4-8. 거래처·품목·창고 관리 (`src/features/master-data/`)
- 거래처(`vendors`), 거래처 계좌(`vendor_accounts`), 품목(`items`), 창고그룹(`warehouse_groups`), 창고(`warehouses`), 도면 핫스팟(`layout_hotspots`), 인허가 갱신(`permit_renewals`) CRUD 및 엑셀 일괄 등록/내보내기(`masterDataImport.ts`, `vendorExport.ts`).

### 4-9. 입찰공고 (`src/features/bidding/`, `api/g2b.ts`, `api/lh.ts`)
- 나라장터(`api/g2b.ts`, 30·90일 조회 시 7일 단위 자동 분할) 및 LH(`api/lh.ts`) 공공 입찰공고를 키워드·지역·기간으로 조회(`BiddingPage.tsx`, `useBidding.ts`, `biddingService.ts`).

### 4-10. 백업 · 복구 · 휴지통 (`src/features/backup/`, `src/features/integrity/`)
- **백업 (`backupCatalog.ts`, `backupAttachments.ts`)**: React 메모리 대신 DB에서 직접 34개 업무 테이블을 `actualRows` 기반 페이지네이션 + 총건수 대조로 조회. 첨부파일 포함 백업 시 4개 버킷(`receipts`, `purchase-photos`, `maintenance-photos`, `fuel-receipts`)을 `attachments/` 폴더와 `첨부파일_목록.json`으로 묶어 내보냄.
- **복구 (`backupRestore.ts`, `App.tsx:restoreJsonBackup`)**: v1/v2 백업 파일 호환. 복구 전 기존 DB와 병합하여 연결 수량·고유키(`source_key`, `source_fingerprint`, 복합키)·FK를 사전 검증한 뒤 관리자 2차 확인을 거쳐 `restore_erp_backup_atomic` RPC 실행. 첨부파일 원본 복구 UI는 기존 파일 덮어쓰기 방지 및 실패 건 재시도 지원.
- **미사용 첨부 정리**: DB 최신 참조 재검증 + 7일 이내 보호 + 휴지통/비공개 유류 버킷 보호 + 불완전 조회 시 삭제 전면 차단.
- **휴지통**: `move_record_to_trash_atomic` / `restore_deleted_record_atomic` RPC로 원본 삭제·연결 보존·휴지통 복원을 원자적 처리.

### 4-11. 푸시 알림 (`src/features/push/`, `supabase/functions/dispatch-push/`)
- Web Push(VAPID) 기반 배차 신규·물량변경·취소·운행진행률 알림. 브라우저 `ServiceWorker` + `PushManager`로 기기를 구독(`PushSettings.tsx`)하고 `dispatch-push` Edge Function이 발송 큐(`dispatch_push_deliveries`)를 처리.

---

## 5. PC 및 모바일 UI 구조

- **반응형 단일 SPA**: `src/App.tsx`의 `menuTab` 상태와 CSS(`App.css`, `erpListDesign.css`, `dispatch-responsive.css`, `driverMobile.css`)로 PC와 모바일 뷰포트를 동시에 지원합니다.
- **기사 전용 모바일 뷰**: `driver` 역할은 `DispatchAuthGate`를 통해 일반 ERP 메뉴 없이 `DriverMobileApp` 전용 UI로 진입합니다.
- **현장직원 모바일 뷰**: `HomeDashboard`가 `currentRole === "field"`일 때 현장용 간소화 대시보드를 렌더링하며, 모든 `useState` Hook은 조기 `return` 이전에 선언되어 역할 전환 시 크래시가 발생하지 않습니다.

---

## 6. 업무상 예외사항과 실무 주의점

1. **작업로그(`addActivityLog`) 실패 처리**: 본문 저장이 이미 성공한 상태에서 작업로그 INSERT만 실패해도 본문을 재저장하지 않도록 `addActivityLog`가 `boolean`을 반환하며, 성공 시에만 `activityLogged = true`를 기록합니다.
2. **새로고침 재시도 보호**: `App.tsx`의 `useEffect([authLoading, userEmail])`는 `reconcileRetrySessionUser`를 통해 초기 세션 로딩 중에는 `sessionStorage`를 지우지 않고, 동일 사용자 새로고침 시 요청 식별자를 보존합니다.
3. **법인카드 삭제 시 최신 재조회**: 목록 지연 갱신으로 수정 전 값이 휴지통에 백업되는 것을 막기 위해 `useCardModule.ts`의 `deleteCardUse`는 삭제 직전 `service.getCardUse(id)`로 DB 최신 행을 읽습니다.
4. **백업 복구와 첨부파일 복구의 분리**: DB 복구는 PostgreSQL 단일 트랜잭션(`restore_erp_backup_atomic`)이지만 Storage 업로드는 별개이므로, 부분 실패 시 UI의 **실패 파일 재시도** 기능을 사용해야 합니다.

## 2026-12-29 · feat/purchase-cost-card-duplicate

구매 입력에서 선택 품목 단위를 행에 보존하고 기준일까지 동일 품목·규격·단위의 최저 거래처와 최근가 기준 공급가액 차이를 표시한다. 단위 일치 기록이 없으면 과거 단위 미상 그룹을 표시한다. 카드 저장 시 같은 날·금액인 행의 사용처를 비교하고 자신은 제외한다.
