# DATABASE_GUIDE.md — 태명산업개발 ERP 데이터베이스 설계 및 운영 가이드

> **대상 데이터베이스**: Supabase PostgreSQL 16 (`public`, `private`, `auth`, `storage` 스키마)  
> **운영 기준선**: `main` @ `6fb9ac8945d4e2a3254f4ad1632cf293fb822936` (2026-12-17 운영 DB 반영 완료)

---

## 1. 전체 테이블 목록 및 백업 대상 34개 업무 테이블

운영 DB의 핵심 업무 데이터는 **34개 업무 테이블**(`restore_erp_backup_atomic`의 `v_allowed_tables` 기준)과 **푸시·인증·내부 제어 테이블**로 구성됩니다.

### 1-1. 백업 대상 34개 업무 테이블 상세 (FK 복구 순서 기준)

| # | 테이블명 | 도메인 | 기본키 | 정렬 기준 컬럼 | 주요 역할 및 특징 |
|---:|---|---|---|---|---|
| 1 | `vendors` | 기초정보 | `id` | `id` | 거래처 마스터 |
| 2 | `warehouse_groups` | 기초정보 | `id` | `id` | 창고 그룹 마스터 |
| 3 | `warehouses` | 기초정보 | `id` | `id` | 창고/공정 마스터 (`group` 참조) |
| 4 | `items` | 기초정보 | `id` | `id` | 품목·규격·기준단가 마스터 |
| 5 | `layout_hotspots` | 기초정보 | `id` (IDENTITY) | `id` | 공장 도면 핫스팟 (복구 시 시퀀스 단조 증가 동기화 필요) |
| 6 | `maintenance_equipment_items` | 설비 | `id` | `id` | 설비 마스터 (`source_key` UNIQUE) |
| 7 | `maintenance_equipment_history` | 설비 | `id` | `id` | 이관된 과거 설비 정비이력 (`source_key` UNIQUE) |
| 8 | `maintenance_equipment_settings` | 설비 | `id` | `id` | 설비현황 설정 (싱글톤) |
| 9 | `purchases` | 구매 | `id` | `date`, `id` | 구매내역 (`rows` JSONB, 지급/수취/계산서 상태, **`row_version`**) |
| 10 | `maints` | 정비 | `id` | `date`, `id` | 정비내역 (`items` JSONB, 설비연결, **`row_version`**) |
| 11 | `maintenance_purchase_links` | 구매·정비 | `id` (UUID) | `created_at`, `id` | 구매행–정비행 연결 (`used_qty numeric(14,3)`, 복합 UNIQUE) |
| 12 | `card_uses` | 법인카드 | `id` | `date`, `id` | 법인카드 사용내역 및 영수증 URL |
| 13 | `permit_renewals` | 기초정보 | `id` | `id` | 인허가 갱신 관리 |
| 14 | `vendor_accounts` | 기초정보 | `id` | `id` | 거래처 입금 계좌 (대량이체용) |
| 15 | `receipt_photos` | 첨부/입고 | `id` | `created_at`, `id` | 입고 영수증 사진 및 처리완료 상태 |
| 16 | `maintenance_photos` | 첨부/정비 | `id` | `created_at`, `id` | 현장 정비 사진 및 처리완료 상태 |
| 17 | `maintenance_schedules` | 정비일정 | `id` | `id` | 정기 정비일정 (`schedule-maint-{id}` 생성 원천) |
| 18 | `update_notices` | 공지 | `id` | `created_at`, `id` | 시스템 업데이트 공지 |
| 19 | `site_notices` | 공지 | `id` | `created_at`, `id` | 현장 공지사항 |
| 20 | `user_permissions` | 권한 | `id` | `id` | 사용자 이메일별 역할(`role`)·승인·허용 메뉴 (복구 시 관리자 2차 확인 필수) |
| 21 | `activity_logs` | 감사로그 | `id` | `created_at`, `id` | 업무 등록·수정·삭제·연결 작업로그 |
| 22 | `deleted_records` | 휴지통 | `id` | `deleted_at`, `id` | 삭제 레코드 보관 (`source_table`, `record_id`, **`data` JSONB**) |
| 23 | `fuel_master_options` | 유류 | `id` (UUID) | `id` | 유류 차량·주유소·유종·현장 마스터 (`(category, name)` UNIQUE) |
| 24 | `fuel_records` | 유류 | `id` (UUID) | `fuel_date`, `id` | 유류 주입 내역 (`source_fingerprint` UNIQUE, 비공개 영수증 경로) |
| 25 | `dispatch_customers` | 배차 | `id` | `id` | 배차 고객사 마스터 |
| 26 | `dispatch_locations` | 배차 | `id` | `id` | 상/하차지 마스터 |
| 27 | `dispatch_items` | 배차 | `id` | `id` | 배차 골재 품목 마스터 |
| 28 | `dispatch_vehicles` | 배차 | `id` | `id` | 덤프차량 마스터 (차량번호 UNIQUE) |
| 29 | `dispatch_drivers` | 배차 | `id` | `id` | 운송기사 마스터 (`auth.users` 연결) |
| 30 | `dispatch_orders` | 배차 | `id` | `dispatch_date`, `id` | 배차 지시 오더 |
| 31 | `dispatch_order_vehicles` | 배차 | `id` | `id` | 배차–차량 배정 매핑 |
| 32 | `dispatch_trips` | 배차 | `id` | `created_at`, `id` | 기사 운행 기록(출발·상차·하차·운송량) |
| 33 | `dispatch_trip_locations` | 배차 | `id` | `captured_at`, `id` | 운행 단계별 GPS 위치 기록 |
| 34 | `dispatch_trip_corrections` | 배차 | `id` | **`corrected_at`**, `id` | 관리자 운행 정정 이력 (**`created_at` 아님 주의**) |

> **백업 제외 테이블(보안·인증·세션)**: `dispatch_push_config`(VAPID 개인키 포함), `dispatch_push_devices`(구독 엔드포인트), `dispatch_push_notices`, `dispatch_push_deliveries`, `dispatch_push_preferences`, `dispatch_admin_users`, `private.erp_save_idempotency`는 인증키·세션·내부 제어 데이터이므로 일반 백업에서 의도적으로 제외됩니다.

---

## 2. 핵심 테이블 관계 (Mermaid ERD)

```mermaid
erDiagram
  purchases ||--o{ maintenance_purchase_links : "purchase_id + rows[].id"
  maints ||--o{ maintenance_purchase_links : "maintenance_id + items[].id"
  maintenance_equipment_items ||--o{ maints : "equipment_item_id"
  dispatch_orders ||--o{ dispatch_order_vehicles : "order_id"
  dispatch_vehicles ||--o{ dispatch_order_vehicles : "vehicle_id"
  dispatch_orders ||--o{ dispatch_trips : "order_id"
  dispatch_drivers ||--o{ dispatch_trips : "driver_id"
  dispatch_trips ||--o{ dispatch_trip_locations : "trip_id"
  dispatch_trips ||--o{ dispatch_trip_corrections : "trip_id"
  purchases {
    text id PK
    text date
    text vendor
    jsonb rows
    text payment_status
    text receipt_status
    bigint row_version
  }
  maints {
    text id PK
    text date
    text warehouse
    text title
    jsonb items
    bigint row_version
  }
  maintenance_purchase_links {
    uuid id PK
    text maintenance_id FK
    text maintenance_row_id
    text purchase_id FK
    text purchase_row_id
    numeric used_qty
  }
  deleted_records {
    text id PK
    text source_table
    text record_id
    jsonb data
  }
```

---

## 3. 외래키 및 주요 고유(UNIQUE) 제약조건

- `maintenance_purchase_links`:
  - 복합 고유키: `(maintenance_id, maintenance_row_id, purchase_id, purchase_row_id)`
  - 수량 제약: `used_qty > 0`, 소수점 3자리(`numeric(14, 3)`)
  - 참조: `purchases(id)`, `maints(id)`, `created_by -> auth.users(id)`
- `maintenance_equipment_items` / `maintenance_equipment_history`: `source_key` UNIQUE
- `fuel_records`: `source_fingerprint` UNIQUE
- `fuel_master_options`: `(category, name)` UNIQUE
- `dispatch_vehicles`: 차량번호 UNIQUE
- `private.erp_save_idempotency`: `request_id` 단일 기본키 — 동일 요청 재전송 멱등성 보장

---

## 4. RPC 함수 목록 및 호출 위치

| RPC 함수명 | 보안 모드 | 역할 | 주요 호출 위치 |
|---|---|---|---|
| `public.save_purchase_safe` | `INVOKER` | 구매 신규/수정 원자적 저장 (`row_version` 검증, 상태필드 보존, `p_is_new` NULL 차단, 멱등성) | `src/App.tsx` (`savePurchase` → `atomicErpClient.ts`) |
| `public.save_maintenance_with_links` | `INVOKER` | 정비 본문 + `maintenance_purchase_links` 단일 트랜잭션 저장 (`FOR UPDATE` 잠금, 잔여수량 검증, `row_version`, 멱등성) | `src/App.tsx` (`saveMaint` → `atomicErpClient.ts`) |
| `public.replace_maintenance_purchase_links` | `INVOKER` | 레거시 경로 정비 연결 교체 (OFF 모드 호환용) | `src/features/maintenance/maintenancePurchaseLinkService.ts` |
| `public.move_record_to_trash_atomic` | `INVOKER` | 구매/정비/카드 삭제 + `deleted_records` 이동 단일 트랜잭션 (`ROW_COUNT=1` 검증) | `src/App.tsx` (`deletePurchase`, `deleteMaint`, `moveToTrash`) |
| `public.restore_deleted_record_atomic` | `INVOKER` | 휴지통 복원 + 정비 연결 복원 + 휴지통 삭제 단일 트랜잭션 (`erp_restore_author_exists`로 `created_by` 안전 처리) | `src/App.tsx` (`restoreDeletedRecord`) |
| `public.restore_erp_backup_atomic` | `DEFINER` | 관리자 전용 34개 테이블 단일 트랜잭션 복구 (FK 순서, 시퀀스 단조 증가, 배차 푸시 억제) | `src/App.tsx` (`restoreJsonBackup` → `backupRestore.ts`) |
| `public.save_maintenance_equipment_item` | `INVOKER` | 설비 마스터 수정 (`updated_at` 충돌 검증 `PT409`) | `src/features/maintenance/equipmentService.ts` |
| `public.save_dispatch_order_with_assignments` | `DEFINER` | 배차 오더 + 차량 배정 원자적 저장 | `src/features/dispatch/dispatchService.ts` |
| `public.delete_dispatch_order` / `restore_dispatch_order` / `permanently_delete_dispatch_order` | `DEFINER` | 배차 휴지통 이동·복원·영구삭제 | `src/features/dispatch/dispatchService.ts` |
| `public.is_dispatch_admin` | `DEFINER` | 배차 관리자 권한 판별 | `src/features/dispatch/dispatchAuthService.ts` |
| `public.can_correct_dispatch_trip` / `correct_dispatch_trip_event` | `DEFINER` | 운행 정정 권한 확인 및 이벤트 취소/정정 | `src/features/dispatch/dispatchCorrectionService.ts` |
| `private.erp_check_idempotency` / `erp_store_idempotency` | `DEFINER` | `auth.uid()`와 `created_by` 일치 검증 기반 멱등성 조회/저장 (`authenticated` 전용) | `save_purchase_safe`, `save_maintenance_with_links` 내부 호출 |
| `private.erp_restore_author_exists` | `DEFINER` | 관리자 여부 + `auth.users` 존재 여부 안전 확인 (정비 휴지통 복원 시 `auth.users` 직접 조회 권한 오류 방지) | `restore_deleted_record_atomic` 내부 호출 |

---

## 5. 구매·정비 동시성 보호 및 `row_version`·중복 저장 방지 구조

```mermaid
sequenceDiagram
  participant U as 사용자(브라우저)
  participant RM as AtomicRetryManager<br/>(sessionStorage 해시)
  participant RPC as save_maintenance_with_links<br/>(PostgreSQL)
  participant DB as purchases / maints / links

  U->>RM: 저장 클릭 (최초 진입 row_version 고정)
  RM-->>U: requestId + recordId 반환 (동일 입력 재시도 시 유지)
  U->>RPC: RPC 호출 (p_expected_version, p_is_new, p_request_id)
  RPC->>RPC: private.erp_check_idempotency(auth.uid 검증)
  alt 동일 requestId 재전송
    RPC-->>U: 이전 저장 결과 그대로 반환 (idempotentReplay=true)
  else 최초 요청
    RPC->>DB: 관련 purchases 행 ORDER BY id FOR UPDATE 잠금
    RPC->>DB: row_version 일치 확인 (불일치 시 SQLSTATE 40001)
    RPC->>DB: 삭제된 레코드 수정 시 SQLSTATE 40001 (재생성 차단)
    RPC->>DB: maints + links 갱신 및 지연 트리거 수량 검증 (초과 시 23514)
    RPC->>RPC: private.erp_store_idempotency 저장
    RPC-->>U: 최종 저장 데이터 + 새 row_version 반환
  end
```

- **편집 기준 버전 고정**: `editPurchase`/`editMaint` 진입 시 원본 `row_version`을 ref(`editingPurchaseBaseVersionRef`, `editingMaintBaseVersionRef`)에 고정하므로, 편집 도중 `loadAll()`이 배열을 최신 버전으로 갱신해도 타인의 변경을 덮어쓰지 못합니다. `row_version`이 누락(`null`/`undefined`/`NaN`)된 수정 요청은 임의로 `1`을 넣지 않고 즉시 차단합니다.
- **데드락 방지**: 복수 구매 행을 참조할 때 항상 `ORDER BY id FOR UPDATE`로 잠금 순서를 정규화합니다(로컬 PG16 `C08-A/B` 교차 전환 테스트로 검증).

---

## 6. RLS 정책 · DB 트리거 · Storage 버킷

### 6-1. RLS 및 권한 체계
- 운영 DB의 **34개 업무 테이블 모두 RLS 활성화** 상태입니다.
- `anon` 역할은 모든 신규 RPC 및 `save_dispatch_order` 실행 권한이 회수(`REVOKE`)되어 있습니다.
- `save_purchase_safe`, `save_maintenance_with_links`, `move_record_to_trash_atomic`, `restore_deleted_record_atomic`은 `SECURITY INVOKER`로 실행되어 기존 운영 RLS를 그대로 존중합니다.
- `restore_erp_backup_atomic`은 `SECURITY DEFINER`이지만 함수 최상단에서 `auth.uid()` 및 관리자(`admin`) 승인을 엄격 검증합니다.

### 6-2. 주요 DB 트리거
- `trg_purchases_bump_row_version` / `trg_maints_bump_row_version`: `UPDATE` 시 `row_version` 자동 증가
- `trg_purchases_validate_rows_before` / `trg_maints_validate_items_before` / `trg_links_validate_scale_before`: 행 ID 누락·중복·소수점 3자리 초과 차단
- `trg_purchases_link_integrity_deferred` / `trg_maints_link_integrity_deferred` / `trg_links_integrity_deferred`: `CONSTRAINT TRIGGER DEFERRABLE INITIALLY DEFERRED`로 직접 SQL `INSERT`/`UPDATE` 경로까지 포함해 구매·정비 연결 수량 초과 및 고아 연결 원천 차단
- 배차 푸시 트리거: `current_setting('app.erp_restore_in_progress', true) = 'on'`일 때 백업 복구 중 불필요한 푸시 발송 억제

### 6-3. Storage 버킷 및 첨부파일 관리
| 버킷명 | 공개 여부 | 용도 | 주요 호출 파일 |
|---|---|---|---|
| `receipts` | Public URL | 구매 영수증, 정비 첨부, 법인카드 영수증 | `App.tsx`, `cardService.ts`, `maintenanceService.ts` |
| `purchase-photos` | Public URL | 입고 현장 사진 | `App.tsx` |
| `maintenance-photos` | Public URL | 정비 현장 사진 | `App.tsx` |
| `fuel-receipts` | **Private (서명 URL 300초)** | 주유 영수증 비공개 보관 | `fuelReceiptService.ts`, `backupAttachments.ts` |

---

## 7. 운영 DB vs 테스트 DB 차이 및 SQL 적용 주의사항

| 구분 | 운영 Supabase DB | 테스트 Supabase DB (`erp-dispatch-test`) / 로컬 PG16 |
|---|---|---|
| 용도 | 실제 회사 운영 데이터 (구매 2,295건, 정비 104건, 연결 77건 기준) | GitHub Actions Playwright E2E 및 로컬 동시성 테스트 |
| 접근 규칙 | **AI 직접 접속·조회·수정·삭제 절대 금지** | 전용 테스트 계정·격리 환경에서만 테스트 실행 |
| 데이터 보존 | 실제 업무 데이터 영구 보존 | E2E 픽스처 생성 후 자동 정리 |

### 권한 차이와 검증 범위 (2026-12-17)

- 운영의 `purchases`, `maints`, `deleted_records`에는 로그인 여부와 `private.erp_is_approved()`를 확인하는 제한형 정책이 함께 있다. 승인 함수는 지정된 관리자 또는 등록된 직원인지 확인한다.
- 테스트 프로젝트의 같은 테이블은 승인 함수 중심의 허용형 정책을 사용한다. 테스트 승인 함수는 권한 목록 등록을 확인한다. 추가한 도면·인허가·계좌·사진·일정·공지 테이블 8개는 승인된 테스트 관리자에게만 열었다. 로컬 PG16의 모의 정책도 운영과 구별한다.
- 배포 전 각 역할의 조회·등록·수정·삭제·복구를 구분해 확인한다. 테스트 관리자와 기사 계정의 성공만으로 사무실·현장·배차관리자 권한을 판정하지 않는다. 운영 정책을 테스트 편의에 맞춰 완화하지 않는다.
- `private.erp_save_idempotency`는 요청 ID로 이전 응답을 찾는다. 호출자, 대상 테이블과 레코드, 요청 내용의 해시를 대조한다. `operation`은 기본키에 포함되지 않는다.

### 이미 운영 DB에 적용 완료된 SQL 목록 (**중복 실행 금지**)
1. `supabase/review/phase3_01_purchase_maintenance_integrity_review.sql`
2. `supabase/review/phase3_02_trash_atomic_review.sql` (`private.erp_restore_author_exists` 포함)
3. `supabase/review/phase3_03_dispatch_push_suppress_and_acl_review.sql`
4. `supabase/review/restore_erp_backup_atomic_review.sql`
5. 2026-10-02 V-BELT·물품운반 정비 연결 ID 불일치 2건 복구 완료 (운영 정비 연결 오류 **0건**)

### 원복 시 주의사항
- `supabase/review/phase3_99_rollback_review.sql`은 비상 원복용 스크립트입니다.
- **반드시 먼저 Vercel Production의 `VITE_ENABLE_ATOMIC_ERP`를 `false`로 전환·배포한 뒤**에만 DB 원복을 검토해야 합니다. 플래그가 ON인 상태에서 RPC를 삭제하면 구매·정비 저장이 즉시 중단됩니다.
