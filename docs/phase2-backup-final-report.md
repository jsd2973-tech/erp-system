# 태명산업개발 ERP 2차 백업·복구 최종 보완 완료 보고서

- **저장소**: `jsd2973-tech/erp-system`
- **작업 브랜치**: `fix/erp-phase2-backup` (`main` 브랜치 미수정·미병합, 운영 DB·Storage·SQL 미적용, 운영 배포 미수행)
- **기준 커밋**: `f517758`
- **민감정보 검증**: 본 보고서 및 커밋 전체에 API 키·비밀번호·토큰·개인정보 미포함

---

## 1. 운영 DB 읽기 전용 검증 결과 반영 요약
- 백업 대상 **34개 업무 테이블 모두 존재** 확인
- 34개 테이블 **모두 단일 기본키 `id`** 사용 확인
- 34개 테이블 **모두 RLS 활성화** 확인
- `dispatch_trip_corrections` 정렬 컬럼이 `created_at`이 아닌 **`corrected_at`**임을 반영
- `restore_erp_backup_atomic` RPC는 아직 운영 DB에 **미적용** 상태 (본 커밋에서도 운영 적용하지 않음)

---

## 2. 변경 파일 목록 (총 9개)

- **수정 (7개)**
  1. `src/features/backup/backupCatalog.ts` — `dispatch_trip_corrections.orderColumn`을 `created_at` → `corrected_at`으로 수정
  2. `src/features/backup/backupRestore.ts` — `callerIsAdmin` 기본값 `false` 적용, RPC 미연결 시 기본 차단, RPC 응답 검증 강화(`data.ok === true` + 테이블별 요청 건수 vs 실제 반영 건수 대조), 네트워크·통신 예외 시 `outcomeUnknown: true`로 전체 롤백 단정 금지 및 실제 DB 반영 여부 확인 안내
  3. `src/features/backup/backupAttachments.ts` — `AttachmentRestoreSummary` 건수 필드 추가, `parseAttachmentManifestJson`, `prepareAttachmentRestorePreview`, `formatAttachmentRestoreConfirmation`, `checkStorageObjectExists` 구현
  4. `src/App.tsx` — `BackupPermissionPage`의 기존 복구 카드 디자인을 유지한 채 첨부파일 원본 복구 UI(폴더 선택·무결성 미리보기·진행률 `<progress>`·사용자 확인·실패 건만 재시도) 연결 및 `restoreJsonBackup`의 `outcomeUnknown` 안내 반영
  5. `supabase/review/restore_erp_backup_atomic_review.sql` — `v_implemented_tables` 가드로 미구현 테이블에 데이터가 있으면 예외(`0A000`)로 즉시 차단해 조용한 성공 방지, 반영 건수 불일치 시 예외로 전체 롤백(운영 미적용·검토 전용 유지)
  6. `docs/backup-restore-schema-and-prod-check.md` — 운영 DB 확인 결과(34개 존재·PK `id`·RLS 활성화·`corrected_at`) 반영
  7. `tests/phase2-backup-restore.test.mjs`, `tests/phase2-backup-followup.test.mjs` — `callerIsAdmin=false`·비원자적 폴백 기본 차단 강화에 맞춰 순차 폴백 전용 테스트 호출에만 명시적 옵션(`callerIsAdmin: true`, `allowNonAtomicFallback: true`) 전달(기존 검증 기준 유지)
- **신규 (2개)**
  8. `tests/phase2-backup-final.test.mjs` — 2차 최종 보완 7개 회귀 테스트(`F01`~`F07`)
  9. `docs/phase2-backup-final-report.md` — 본 완료 보고서

---

## 3. 항목별 수정 전·후 비교

1. **`dispatch_trip_corrections` 정렬 컬럼 수정 (`backupCatalog.ts`)**
   - **전**: `orderColumn: "created_at"` (운영 DB 실제 컬럼과 불일치 → 전체 백업 시 오류 위험)
   - **후**: `orderColumn: "corrected_at"` (운영 DB 확인 결과와 일치, `F01` 회귀 테스트 추가)

2. **복구 RPC 응답 검증 및 네트워크 오류 안내 강화 (`backupRestore.ts`, `App.tsx`)**
   - **전**: `rpcRestoreAtomic`이 `error: null`만 반환하면 `data` 내용이나 테이블별 실제 반영 건수를 검증하지 않고 성공 처리.
   - **후**:
     - `data.ok === true` 여부 필수 검증
     - `data.applied`(또는 `data.restored_counts`)의 테이블별 실제 반영 건수와 요청 건수를 1:1 대조해 누락·불일치 시 정상 완료 차단(`outcomeUnknown: true`)
     - 네트워크 오류(`Failed to fetch`, 502/503/504/408, 통신 예외 등) 발생 시 전체 롤백됐다고 단정하지 않고 실제 DB 반영 여부를 반드시 먼저 확인하도록 안내

3. **복구 실행 안전장치 강화 (`backupRestore.ts`)**
   - **전**: `callerIsAdmin = true` 기본값, `rpcRestoreAtomic` 미전달 시 `upsertTableRows`로 비원자적 순차 복구 실행 가능.
   - **후**: `callerIsAdmin = false` 기본값(fail-closed), `rpcRestoreAtomic` 미연결 또는 미적용(`PGRST202`/`42883`) 시 기본적으로 복구 차단, `allowNonAtomicFallback: true`를 명시하지 않으면 비원자적 순차 복구 자동 실행 금지. 기존 v1/v2 백업 호환성 유지.

4. **첨부파일 원본 복구 UI 연결 (`App.tsx`, `backupAttachments.ts`)**
   - 기존 `restore-card` 레이아웃·스타일 클래스를 그대로 유지하면서 첨부파일 원본 복구 영역을 추가.
   - **폴더 선택(미리보기)**: `첨부파일_목록.json` 파싱 + 로컬 파일 존재·크기·SHA-256 무결성 사전 검사 + 복구 가능/누락·손상/용량/유류 비공개 영수증 건수 표시.
   - **사용자 확인 및 진행률**: 업로드 전 버킷별 건수·기존 파일 덮어쓰기 금지·비공개 유류 권한 유지 안내 `confirm`, 실행 중 `<progress>` 및 퍼센트 표시.
   - **덮어쓰기 방지 & 실패 재시도**: `checkStorageObjectExists` + `upsert: false`로 기존 원격 파일 보호, 실패 파일 목록·사유 표시 및 `실패 건만 재시도` 버튼 제공.

5. **검토용 원자적 복구 SQL 조용한 성공 차단 (`supabase/review/restore_erp_backup_atomic_review.sql`)**
   - **전**: 34개 허용 목록에 포함된 미구현 31개 테이블 데이터가 전달되어도 건너뛰고 `ok: true` 반환 위험.
   - **후**: `v_implemented_tables` 목록과 대조해 미구현 테이블에 1건 이상 데이터가 있으면 즉시 `errcode = '0A000'` 예외로 전체 트랜잭션 차단, 마지막에 요청 건수 vs 실제 `v_applied` 건수 불일치 시에도 예외로 전체 롤백. 운영 DB에는 미적용 상태 유지.

---

## 4. 검증 결과 (기준 `f517758` 대비)

*(모든 단위 테스트는 로컬 격리 모의 환경에서 실행했으며, 운영 DB·운영 Storage·실제 E2E 테스트는 운영 보호 원칙에 따라 실행하지 않았습니다.)*

| 검증 항목 | 직전 기준 (`f517758`) | 현재 최종 보완 | 비교 |
| --- | --- | --- | --- |
| `npm run test:unit` | 170/170 통과 | **177/177 통과** (실패 0) | **+7 신규 회귀 테스트(`F01`~`F07`) 통과, 기존 170개 전체 유지** |
| `npm run build` | 성공 | **성공** (`tsc -b && vite build`) | TypeScript 오류 0건 |
| `npm run test:e2e:typecheck` | 통과 | **통과** | 오류 0건 |
| `npm run lint` | 191문제 (오류 181, 경고 10) | **191문제 (오류 181, 경고 10)** | 악화 0건 (신규·수정 코드 오류 0건) |
| Playwright E2E | 미실행 | **미실행** | 독립 테스트 DB 미구성으로 운영 DB 보호 원칙에 따라 미실행 |
