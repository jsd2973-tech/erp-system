# 태명산업개발 ERP 3차 데이터 무결성·동시성·원자적 복구 완료 보고서

- **저장소**: `jsd2973-tech/erp-system`
- **작업 브랜치**: `fix/erp-phase3-integrity` (`main` 미수정·미병합, 운영 DB·Storage·SQL 미적용, 운영 배포·실제 알림 발송 미수행)
- **기준 커밋**: `97e81f1132bfe74d755160114277414c098a26ba` (`fix/erp-phase2-backup`)
- **민감정보 검증**: 본 보고서 및 커밋 전체에 운영 업무 레코드·인증정보·API 키·토큰 미포함

---

## 1. 변경 파일 목록 (총 10개)

### 검토 전용 SQL (`supabase/review/` — 자동 마이그레이션 아님, 운영 미적용)
1. `supabase/review/phase3_01_purchase_maintenance_integrity_review.sql` — `purchases`/`maints` 서버 관리 `row_version` + JSONB 행 ID/중복/수량(`numeric(14,3)`)/단위 검증 + 통일된 잠금 순서(구매 ID ASC → 정비 ID ASC) + 지연 무결성 트리거 + 호환 강화 `replace_maintenance_purchase_links` + 통합 저장 RPC `save_maintenance_with_links` / `save_purchase_safe`
2. `supabase/review/phase3_02_trash_atomic_review.sql` — `deleted_records.source_table` 고정 허용 목록 제약(`NOT VALID`) + 단일 트랜잭션 `move_record_to_trash_atomic` / `restore_deleted_record_atomic`
3. `supabase/review/restore_erp_backup_atomic_review.sql` — 2026-12-16 KST 운영 DB 메타데이터 기준 **34개 전체 테이블** 명시적 컬럼·타입 구현, 누락 키(기본값 보존) vs 명시 `null` 구분, `layout_hotspots` `GENERATED ALWAYS AS IDENTITY`(`OVERRIDING SYSTEM VALUE` + 시퀀스 동기화 + `(page,device,name)` 충돌 검사), `user_permissions` 별도 확인 및 관리자 잠금 방지, `auth.users` 참조 누락 정책(`abort`/`nullify`), 복구 트랜잭션 한정 푸시 억제, 요청 vs 반영 건수 교차 검증
4. `supabase/review/phase3_03_dispatch_push_suppress_and_acl_review.sql` — `dispatch_push_private.capture_order()`(지연 트리거) 및 `capture_trip()`(즉시 트리거)의 복구 트랜잭션 한정 푸시 억제 + 구버전 `save_dispatch_order(jsonb, text[])` `anon` 실행 권한 회수 제안
5. `supabase/review/phase3_local_pg_schema_fixture.sql` — 독립 로컬 PostgreSQL 16 검증 전용 34개 테이블 스키마 픽스처
6. `supabase/review/phase3_local_pg_test.sql` — 독립 로컬 PostgreSQL 16 통합·롤백·IDENTITY·푸시·권한 검증 SQL

### 애플리케이션 및 단위 테스트
7. `src/features/backup/backupRestore.ts` — `ALLOWED_TRASH_SOURCE_TABLES`, `hasExcessiveDecimalScale`(`numeric(14,3)`), JSONB 내부 중복 행 ID 검사, `layout_hotspots` 양의 정수 ID 검사, `user_permissions` 관리자 잠금 사전 검사, 배차 기능적 UNIQUE 인덱스 정규화 정렬 (신규 DB RPC는 적용 전 자동 활성화하지 않음)
8. `tests/phase3-integrity-unit.test.mjs` — 3차 TypeScript 사전 검증 회귀 테스트 6건(`P3-01`~`P3-06`)
9. `tests/phase2-backup-final.test.mjs`, `tests/phase2-backup-followup.test.mjs` — 34개 전체 구현 SQL 검증(`F07`) 및 운영 실스키마(`layout_hotspots.id` bigint) 반영(기존 177개 검증 기준 유지)
10. `docs/phase3-integrity-report.md` — 본 완료 보고서

---

## 2. 핵심 설계 및 기존 클라이언트 호환·전환 순서

### (1) 구매·정비 저장 일관성 및 호환 전환
- **잠금 순서 통일**: 모든 경로(`save_maintenance_with_links`, `save_purchase_safe`, `replace_maintenance_purchase_links`, 휴지통 이동/복원, 직접 쓰기 지연 트리거)에서 **① 구매 ID 오름차순(`pg_advisory_xact_lock` + `FOR UPDATE`) → ② 정비 ID 오름차순** 순서로 잠가 교착상태와 경합 초과사용을 동시에 방지합니다.
- **컬럼명 대소문자 보존**: `purchases`는 `supplytotal`/`vattotal`/`itemsummary`(소문자), `maints`는 `"supplyTotal"`/`"vatTotal"`(카멜케이스)로 정확히 매핑했습니다.
- **기존 클라이언트 호환 전환 순서**:
  1. `phase3_01` 적용 시 기존 `replace_maintenance_purchase_links(text, jsonb)` 시그니처를 유지하므로 **구버전 프론트엔드도 무중단 동작**하면서 서버 측 잠금·수량·행 ID 검증 혜택을 즉시 받습니다.
  2. 프론트엔드에 `row_version` 읽기 및 `save_maintenance_with_links`/`save_purchase_safe` 호출을 배포합니다(응답 유실 시 동일 요청 ID로 조회 후 재시도, `40001 version_conflict` 시 최신 데이터 재조회 안내).
  3. 현장직원 `maint_new` 권한은 `p_is_new=true` 신규 삽입에 한해 보존하며, 기존 정비 수정·삭제는 `office`/`admin`만 허용합니다.

### (2) 구버전 `save_dispatch_order(jsonb, text[])` 검토 결과
- 저장소 `src/` 전체 검색 결과 **잔존 호출처는 0건**이며, 현행 앱(`src/features/dispatch/dispatchService.ts:52`)은 `save_dispatch_order_with_assignments(jsonb, jsonb)`만 호출합니다.
- `20260917154500_dispatch_company_assignments_acl.sql`에서 신버전 RPC 3건의 `anon` 권한을 회수할 때 구버전 `save_dispatch_order(jsonb, text[])`가 누락되어 운영 메타데이터에 남아 있었습니다.
- **제안**: `phase3_03`의 `revoke all on function public.save_dispatch_order(jsonb, text[]) from public, anon;`을 우선 적용해 익명 실행 권한을 제거하고, 구버전 캐시 만료 확인 후 함수 폐기를 검토합니다.

---

## 3. 검증 결과 (테스트 유형별 명확 구분)

### A. 독립 로컬 PostgreSQL 16.16 실DB SQL·동시성 검증 (운영 DB 미접속)
- **환경**: VM 내부 임시 로컬 클러스터(`/tmp/pg_erp_phase3`, 테스트 종료 시 자동 정지·삭제)에 34개 운영 테이블 메타데이터 픽스처 + 검토 SQL 4종을 적재해 직접 실행.
- **결과**: **전 항목 통과 (T01~T06)**
  - **T01**: 구매 상태필드 보존 + `row_version` 증가, `0.1 + 0.2 = 0.3` 정확 합산, `0.1234` 4자리 사전 차단, 이전 연결 교체(8→9 중복 합산 없음), 동일 정비 수정 버전 충돌(`40001`), 구매 수량 축소(10→5) 차단, 정비 본문 저장 후 연결 실패 시 본문까지 전체 롤백
  - **T02**: 현장직원(`maint_new=true`) 신규 등록 허용 / 기존 수정 거절 / 백업 복구 거절, `anon`의 `save_dispatch_order(jsonb,text[])` 실행 권한 회수 확인
  - **T03**: `deleted_records.source_table` 비허용 테이블 차단, 활성 연결 보유 구매 삭제 차단, 정비+연결 원자적 휴지통 이동, 삭제 후 구매수량 소진 시 복원 차단 및 전체 롤백, 정상 복원 시 본문·연결·휴지통 일괄 정리
  - **T04**: 34개 전체 테이블 원자적 복구 성공(`applied` 34개 일치), `user_permissions` 미확인 차단, 34번째 테이블 실패 시 1~33번 전체 롤백, `auth.users` 미존재 참조 기본 `abort` 차단, `layout_hotspots` `OVERRIDING SYSTEM VALUE` ID `500` 복구 후 신규 INSERT `501` 발급
  - **T05**: 복구 중 `dispatch_orders` 지연 트리거(`capture_order`) 및 `dispatch_trips` 즉시 트리거(`capture_trip`) 푸시 0건 억제 확인 + 복구 커밋 후 별도 트랜잭션 정상 저장 시 푸시 알림 정상 생성 확인
  - **T06 (실제 2세션 병렬 경합)**: 2개의 동시 `psql` 세션이 구매수량 10개에 각각 8개 사용 시도 → 세션 1 성공(`rc=0`), 세션 2 차단·롤백(`rc=1`, `누적 사용수량(16.000)이 구매수량(10.000)을 초과했습니다`), 최종 `used_qty = 8.000`

### B. Node 단위 테스트 / 빌드 / 타입 / 린트 (로컬 모의 환경)
| 검증 항목 | 직전 기준 (`97e81f1`) | 현재 (`fix/erp-phase3-integrity`) | 비교 |
| --- | --- | --- | --- |
| `npm run test:unit` | 177/177 통과 | **183/183 통과** (실패 0) | **+6 신규 테스트(`P3-01`~`P3-06`) 통과, 기존 177개 전체 유지** |
| `npm run build` | 성공 | **성공** (`tsc -b && vite build`) | TypeScript 오류 0건 |
| `npm run test:e2e:typecheck` | 통과 | **통과** | 오류 0건 |
| `npm run lint` | 191문제 (오류 181, 경고 10) | **191문제 (오류 181, 경고 10)** | 악화 0건 |

### C. 브라우저(Playwright) E2E 테스트
- **상태**: **미실행** (운영 DB 보호 원칙 및 `erp-dispatch-test` 테스트 환경 미가용으로 인해 실행하지 않았습니다.)

---

## 4. 스테이징 → 운영 적용 순서 및 원복(롤백) 계획

### 권장 적용 순서 (반드시 격리 스테이징 검증 후 운영 적용)
1. **사전 점검(읽기 전용)**: 운영 `purchases.rows`, `maints.items`, `deleted_records.source_table`, 기존 고아 `maintenance_purchase_links` 존재 여부 조회.
2. `phase3_03_dispatch_push_suppress_and_acl_review.sql` 적용 (푸시 억제 가드 + 구버전 `save_dispatch_order` `anon` 권한 회수).
3. `phase3_01_purchase_maintenance_integrity_review.sql` 적용 (`row_version`, JSONB/수량 트리거, 호환 `replace_maintenance_purchase_links`, 신규 통합 RPC).
4. `phase3_02_trash_atomic_review.sql` 적용 (`NOT VALID` 제약 → 기존 데이터 정리 후 `VALIDATE CONSTRAINT`, 휴지통 원자 RPC).
5. `restore_erp_backup_atomic_review.sql` 적용 (34개 전체 테이블 원자적 복구 RPC).
6. 스테이징에서 관리자/사무실/현장/기사 역할별 실사용 검증 후 클라이언트에서 신규 RPC 점진 전환.

### 원복(롤백) 계획
- **실행 가능한 검토용 원복 SQL**: `supabase/review/phase3_99_rollback_review.sql` (독립 로컬 PostgreSQL 16에서 적용 → 원복 → 재적용 검증 완료)
- **트리거 개별 원복 문법 (PostgreSQL은 `DROP TRIGGER`당 1개 트리거만 허용)**:
  - `drop trigger if exists trg_purchases_link_integrity_deferred on public.purchases;`
  - `drop trigger if exists trg_purchases_validate_rows_before on public.purchases;`
  - `drop trigger if exists trg_purchases_bump_row_version on public.purchases;`
  - `drop trigger if exists trg_maints_link_integrity_deferred on public.maints;`
  - `drop trigger if exists trg_maints_validate_items_before on public.maints;`
  - `drop trigger if exists trg_maints_bump_row_version on public.maints;`
  - `drop trigger if exists trg_links_integrity_deferred on public.maintenance_purchase_links;`
  - `drop trigger if exists trg_links_validate_scale_before on public.maintenance_purchase_links;`
- `replace_maintenance_purchase_links` 및 `capture_order`/`capture_trip`은 기존 마이그레이션(`20261002042000`, `20260914014500`) 본문으로 재적용합니다.
- 신규 RPC(`save_maintenance_with_links`, `save_purchase_safe`, `move_record_to_trash_atomic`, `restore_deleted_record_atomic`, `restore_erp_backup_atomic`)는 `drop function if exists ...`로 제거 가능합니다(기존 데이터 손실 없음).
- **`row_version` 컬럼**: 원복 시 기존 앱과 충돌하지 않으므로 유지해도 안전하며, 완전 제거가 필요하면 `alter table ... drop column if exists row_version;`을 별도 실행합니다.

---

## 5. 미확인 항목 및 남은 위험
1. **운영 RLS 제한형(RESTRICTIVE) 정책 실사용 교차 검증**: 34개 테이블의 RLS 정책(특히 제한형 정책 2개가 존재하는 `purchases`, `maints`, `deleted_records` 등)은 로컬 픽스처에 원문이 없으므로, 스테이징 DB에서 `admin`/`office`/`field`/`driver`/`anon` 역할별로 `SECURITY INVOKER` RPC(`save_maintenance_with_links`, `save_purchase_safe`, `move_record_to_trash_atomic`, `restore_deleted_record_atomic`)를 반드시 실측 검증해야 합니다.
2. **운영 기존 데이터 정합성**: 운영 DB에 이미 존재하는 `purchases.rows`/`maints.items` 중 `id` 누락 또는 4자리 소수점 레거시 행이 있다면 `phase3_01` 트리거 적용 전 사전 점검 쿼리로 확인해야 합니다.
3. **시퀀스 비롤백 특성**: PostgreSQL의 `setval`은 트랜잭션 롤백 대상이 아니므로, `restore_erp_backup_atomic`에서 모든 34개 테이블 검증 완료 직후 최후미에 실행하도록 배치했습니다(실패 시 시퀀스가 변경되지 않음).
4. **DB 복구와 첨부파일 복구 분리**: PostgreSQL 트랜잭션과 Supabase Storage는 분리된 시스템이므로, DB 원자적 복구 성공 후 2차에서 연결한 첨부파일 원본 복구 UI(실패 건 재개 가능 목록)를 순차 실행하는 운영 절차를 유지합니다.
