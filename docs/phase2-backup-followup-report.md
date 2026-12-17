# 태명산업개발 ERP 2차 백업·복구 보완 작업 완료 보고서

- **저장소**: `jsd2973-tech/erp-system`
- **작업 브랜치**: `fix/erp-phase2-backup` (`main` 브랜치 미수정·미병합, 운영 DB·Storage·SQL 미적용, 운영 배포 미수행)
- **기준 커밋**: `f482e48`
- **민감정보 검증**: 본 보고서 및 커밋 전체에 API 키·비밀번호·토큰·개인정보 미포함

---

## 1. 전체 변경 파일 목록

- **수정 (4개)**
  - `src/features/backup/backupCatalog.ts` — 서버 `max_rows` 반환 한도 대응, 실제 반환 행 수 기반 페이지 이동, exact count 대조, 반복 페이지·무한 조회 차단
  - `src/features/backup/backupRestore.ts` — 기존 DB + 백업 병합 기준 구매·정비 연결 수량 검증, 기존 DB 포함 15개 테이블 보조 UNIQUE 충돌 검사, `dispatch_order_id` 등 FK 검증 강화, 비관리자 차단 및 원자적 복구 RPC 미적용 시 자동 비원자적 복구 차단
  - `src/features/backup/backupAttachments.ts` — SHA-256 해시 계산·무결성 검증, 첨부파일 원본 복구(`restoreBackupAttachments`) 및 실패 건 선택 재시도(`retryOnlyKeys`), 불완전 스냅샷 삭제 차단, 작성 중 초안 URL 보호, 삭제 전 상세 확인 문구 생성
  - `src/App.tsx` — `BackupPermissionPage`에 `isAdmin`·작성 중 초안 URL 연동, `restoreJsonBackup`에 관리자 검증·`existingRowsByTable` 병합 검증·`restore_erp_backup_atomic` RPC 호출(`allowNonAtomicFallback: false`), 삭제 전 파일명·경로·용량·건수 표시 적용
- **신규 (4개)**
  - `supabase/review/restore_erp_backup_atomic_review.sql` — 검토 전용 원자적 복구 RPC 설계 SQL (`supabase/migrations/` 외부 배치, 자동 적용 제외)
  - `docs/backup-restore-schema-and-prod-check.md` — 34개 업무 테이블 스키마 대조표 및 운영 DB 읽기 전용 점검 SQL
  - `tests/phase2-backup-followup.test.mjs` — 24개 필수 회귀 테스트
  - `docs/phase2-backup-followup-report.md` — 본 완료 보고서

---

## 2. 보완사항별 수정 전·후 비교

### (1) 백업 데이터 조회 누락 방지 (`src/features/backup/backupCatalog.ts`)
- **수정 전**: `rows.length < pageSize`이면 조회를 종료하여, 요청 `pageSize=1000` 대비 서버 반환 한도가 `500`인 경우 전체 1,250건 중 500건만 조회하고 750건이 누락됨.
- **수정 후**:
  - 첫 페이지에서 `select("*", { count: "exact" })`로 서버 전체 건수(`expectedCount`)를 확보.
  - 실제 반환된 행 수(`from += rows.length`) 기준으로 다음 범위를 이동하고, 빈 배열(`rows.length === 0`) 또는 `expectedCount` 도달까지 조회.
  - 신규 PK 추가 건수가 0인 반복 페이지 반환 및 `maxPages(2000)` 초과 시 즉시 예외로 무한 조회 차단.
  - 최종 조회 건수가 `expectedCount`와 불일치하면 예외를 발생시켜 불완전 백업의 정상 완료를 차단(34개 테이블 전체 동일 적용).

### (2) 복구 트랜잭션 및 부분 반영 방지 (`backupRestore.ts`, `supabase/review/restore_erp_backup_atomic_review.sql`)
- **수정 전**: 클라이언트에서 테이블별 순차 `upsertInChunks`를 실행해 중간 실패 시 먼저 저장된 테이블이 남는 부분 반영 발생.
- **수정 후**:
  - 관리자 전용 `SECURITY DEFINER`, `set search_path = ''`, 34개 허용 테이블·명시적 컬럼·FK 위상 순서 기반 단일 트랜잭션 `public.restore_erp_backup_atomic(p_payload jsonb)` 검토용 SQL 작성(민감/인증/푸시 테이블 제외, `revoke all from public, anon`).
  - 클라이언트 `restoreJsonBackup`은 `isAdmin` 검증 후 `restore_erp_backup_atomic` RPC를 호출하며, RPC 미적용 상태(`PGRST202` 등)에서는 `allowNonAtomicFallback: false`로 비원자적 자동 복구를 차단해 롤백이 보장되는 것처럼 오인되는 위험을 제거.

### (3) 기존 DB 포함 구매·정비 연결 수량 검증 (`backupRestore.ts`)
- **수정 전**: 백업 파일 내부의 `maintenance_purchase_links` 합계만 검증해 기존 DB에 이미 연결된 수량을 놓칠 수 있었고, 정비 행 수량 초과 검증이 빠져 있었음.
- **수정 후**: 기존 DB의 `purchases`, `maints`, `maintenance_purchase_links`와 복구 대상을 `id` 기준으로 병합한 **최종 상태**를 기준으로 검증. 동일 연결 `id` 수정 시 기존 행을 덮어써 중복 합산을 방지하고, 구매 행별·정비 행별 최종 `used_qty` 합계(소수점 3자리 정수 밀리단위)가 수량을 초과하거나 존재하지 않는 구매·정비·품목 행을 참조하면 관련 ID와 사유를 표시하고 차단.

### (4) 기존 DB 고유키 충돌 방지 (`backupRestore.ts`)
- **수정 전**: 백업 파일 내부 중복만 일부 검사하여 기존 DB에 다른 `id`로 존재하는 `source_key`, `source_fingerprint`, `vehicle_number` 등과 충돌 시 런타임 실패 위험 존재.
- **수정 후**: `TABLE_UNIQUE_KEY_EXTRACTORS`로 15개 테이블의 보조 UNIQUE 키를 백업 내부 및 기존 DB 행(`existingRowsByTable`) 양쪽과 대조. 다른 `id`로 동일 고유키가 존재하면 임의 병합·덮어쓰기를 차단하고 충돌 테이블·키·기존 ID·백업 ID·해결 안내를 표시. 동일 `id` 재복구는 중복 없이 정상 통과.

### (5) 34개 테이블 스키마·기본키 검증 (`docs/backup-restore-schema-and-prod-check.md`, `backupRestore.ts`)
- `dispatch_trips`의 실제 FK 컬럼이 `order_id`가 아닌 `dispatch_order_id`임을 SQL에서 확인해 반영(`dispatch_order_id` + 레거시 `order_id` 폴백).
- `maintenance_equipment_settings`의 단일행 제약(`id = 'crusher'`) 및 `authenticated` `INSERT` 권한 부재 확인.
- 저장소 DDL 확인 완료 16개 테이블과 운영 DB 확인 필요 18개 테이블을 구분하고 읽기 전용 점검 SQL 작성.

### (6) 첨부파일 원본 복구 기능 (`backupAttachments.ts`)
- 백업 시 `첨부파일_목록.json`에 SHA-256 해시(`sha256`) 추가 기록.
- `restoreBackupAttachments` 구현: `receipts`, `purchase-photos`, `maintenance-photos`, `fuel-receipts`(비공개 유지) 4개 허용 버킷만 허용, 경로 탈출(`..`) 차단, 누락·크기 불일치·SHA-256 불일치 감지, `checkRemoteExists` + `upsert: false`로 기존 파일 무단 덮어쓰기·중복 업로드 방지, 실패 파일 목록·사유 및 실패 건만 재시도(`retryOnlyKeys`) 지원.
- DB 트랜잭션과 Storage 업로드는 별개 시스템이므로 자동 교차 롤백되지 않음을 명시하고, 멱등 재시도(`upsert: false` + `retryOnlyKeys`) 기반 보상 전략 적용.

### (7) 미사용 첨부파일 오삭제 방지 강화 (`backupAttachments.ts`, `App.tsx`)
- `fetchFullBackupSnapshot` 조회 실패 또는 건수 불일치 시 즉시 차단(`snapshotComplete: false` 차단).
- 휴지통(`deleted_records`), 과거·현재 단일 `image_url`/복수 `image_urls`, 작성 중 초안(`activeDraftUrls`), 7일 이내, 생성시각 불명확, 유류 비공개 버킷(`fuel-receipts`) 모두 보호.
- 삭제 직전 DB 최신 스냅샷 + 초안 재조회 후 `formatCleanupConfirmation`으로 삭제 대상 파일명·버킷·경로·용량·건수를 사전 표시.

---

## 3. 테스트·빌드·타입·린트 실행 결과

*(모든 테스트는 모의 객체 기반 로컬 격리 환경에서 실행되었으며, 운영 DB·운영 Storage·실제 E2E 브라우저 테스트는 운영 보호 원칙에 따라 실행하지 않았습니다.)*

| 검증 항목 | 직전 커밋 (`f482e48`) | 이번 보완 커밋 | 변화 |
| --- | --- | --- | --- |
| `npm run test:unit` | 146/146 통과 | **170/170 통과** (실패 0) | **+24 신규 필수 회귀 테스트 전부 통과 (기존 146개 전부 유지)** |
| `npm run build` | 성공 | **성공** (`tsc -b && vite build`) | TypeScript 오류 0건 |
| `npm run test:e2e:typecheck` | 통과 | **통과** | 오류 0건 |
| `npm run lint` | 191문제 (오류 181, 경고 10) | **191문제 (오류 181, 경고 10)** | 악화 0건 (신규·수정 백업/복구/테스트 파일 Lint 오류 0건) |
| Playwright E2E | 미실행 | **미실행** | 독립 테스트 DB 미구성으로 운영 DB 보호 원칙에 따라 미실행 |

---

## 4. 기존 백업 파일 호환 여부
- **v1 백업 파일(루트 평면 JSON 및 `{ backup_version: "taemyung-erp-v1", data }` + `groups`/`permits`/`cardUses`/`maintenancePurchaseLinks` 별칭)**: 100% 호환 확인(테스트 08 통과).
- **v2 백업 파일(34개 업무 테이블 + `record_counts` + `excluded_tables`)**: 100% 호환 확인(테스트 09 통과).

---

## 5. 실제 운영 DB에서만 확인 가능한 항목 및 미해결 위험
1. **레거시 18개 테이블의 실제 PK·복합 PK·UNIQUE·컬럼명**: `docs/backup-restore-schema-and-prod-check.md`의 읽기 전용 SQL을 운영자가 직접 실행해 확인해야 합니다(특히 `layout_hotspots`, `user_permissions`).
2. **원자적 복구 RPC 운영 적용 전 상태**: `supabase/review/restore_erp_backup_atomic_review.sql`은 검토용 초안(대표 3개 테이블 블록 포함)이며, 운영 DB 컬럼 대조 완료 후 34개 전체 블록을 완성·스테이징 검증한 뒤 마이그레이션으로 적용해야 합니다. 적용 전까지는 안전을 위해 클라이언트에서 자동 비원자적 복구가 차단됩니다.
3. **DB와 Storage 간 교차 트랜잭션 한계**: PostgreSQL 트랜잭션과 Supabase Storage 업로드는 분리된 시스템이므로, DB 복구 성공 후 첨부파일 복구를 실행하고 실패 파일은 `retryOnlyKeys`로 재시도하는 운영 절차가 필요합니다.
4. **첨부파일 복구 UI 버튼 연결**: `restoreBackupAttachments` 핵심 엔진과 테스트는 완료되었으며, 기존 UI/디자인 임의 변경 금지 원칙에 따라 백업 화면에 새 버튼/모달을 추가하는 UI 작업은 다음 단계에서 디자인 승인 후 연결하도록 분리했습니다.
