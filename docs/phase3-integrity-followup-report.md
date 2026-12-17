# 태명산업개발 ERP 3차 추가 보완 및 독립 검증 완료 보고서

- **저장소**: `jsd2973-tech/erp-system`
- **작업 브랜치**: `fix/erp-phase3-integrity` (`main` 미수정·미병합, 운영 Supabase DB/Storage 미접속·미변경, 운영 배포 미수행)
- **기준 커밋**: `369432907154e17c0bdd6289ac46cd6e841b9b98`
- **민감정보 검증**: 본 보고서 및 커밋 전체에 운영 데이터·인증키·비밀번호·토큰 미포함

---

## 1. 변경사항 요약 (총 9개 파일)

1. **`supabase/review/phase3_01_purchase_maintenance_integrity_review.sql`**
   - **[1] 삭제된 구매·정비 재생성 방지**: `save_purchase_safe` 및 `save_maintenance_with_links`에서 **명시적 신규 등록(`p_is_new = true AND p_expected_version IS NULL`)**인 경우에만 `INSERT`를 허용하도록 수정. 수정 요청(`p_is_new = false`) 또는 `p_expected_version`이 전달된 요청에서 대상 행이 없으면 `deleted_conflict` (`40001`) 예외로 차단해 다른 직원이 삭제한 데이터를 오래된 화면에서 재생성하는 문제를 방지. 기존 현장직원 `maint_new` 신규 등록 권한과 신규 ID 중복 차단(`23505`) 유지.
   - **[4] 저장 재시도 및 중복 요청 방지**: `private.erp_save_idempotency` + `private.erp_check_idempotency` / `private.erp_store_idempotency` 추가 및 두 저장 RPC에 선택 인자 `p_request_id text default null` 추가(기존 4/3인자 호출 호환). 동일 `p_request_id` + 동일 payload 재전송 시 중복 생성 없이 기존 응답(`idempotent_replay: true`) 반환, 동일 `p_request_id`에 다른 내용/대상 전달 시 `idempotency_conflict` (`23505`)로 차단.
2. **`supabase/review/phase3_02_trash_atomic_review.sql`**
   - **[2] 휴지통 삭제·복구 영향 행 수(`ROW_COUNT`) 검증**:
     - `move_record_to_trash_atomic`: 정비 연결 삭제 후 `GET DIAGNOSTICS v_deleted_links = row_count`로 예상 연결 건수와 일치 검증, 원본 `DELETE` 후 `GET DIAGNOSTICS v_deleted_rows = row_count`가 정확히 `1`이 아니면(RLS 차단 또는 동시 삭제 포함) 예외로 전체 롤백.
     - `restore_deleted_record_atomic`: `deleted_records` 정리 `DELETE` 후 `GET DIAGNOSTICS v_deleted_trash = row_count`가 정확히 `1`이 아니면 전체 롤백.
3. **`supabase/review/restore_erp_backup_atomic_review.sql`**
   - **[3] `layout_hotspots` IDENTITY 시퀀스 보완**:
     - 복구 시 `LOCK TABLE public.layout_hotspots IN SHARE ROW EXCLUSIVE MODE`로 동시 `INSERT` ID 충돌 방지.
     - `setval` 호출 전 `SET CONSTRAINTS ALL IMMEDIATE;`로 지연 제약조건을 먼저 검증.
     - `pg_catalog.pg_sequence_last_value`로 현재 시퀀스 값을 읽고 `greatest(v_current_seq, v_max_id, 1)`이 현재 값보다 클 때만 `setval` 실행(기존 시퀀스 값보다 절대 낮아지지 않도록 보장).
     - **PostgreSQL `setval` 비롤백 특성 명시**: `setval`은 트랜잭션 롤백 대상이 아니므로 지연 제약조건까지 모두 검증한 최후미에 실행하며, 증가 방향 단조 동기화만 수행해 향후 ID 충돌을 원천 방지함.
4. **`supabase/review/phase3_99_rollback_review.sql`** (신규)
   - **[7] 실행 가능한 검토용 원복 SQL**: PostgreSQL 표준 단일 `DROP TRIGGER IF EXISTS ... ON ...;` 문법으로 모든 3차 트리거·RPC·제약·`private` 헬퍼/멱등성 테이블을 제거하고, 기존 `replace_maintenance_purchase_links` 및 `capture_order`/`capture_trip`을 원복.
5. **`docs/phase3-integrity-report.md`**
   - 복수 트리거 `DROP TRIGGER` 문법 오류를 개별 `DROP TRIGGER` 문법으로 수정하고 `phase3_99_rollback_review.sql` 참조 추가.
6. **`supabase/review/phase3_local_pg_test.sql`**
   - `T06`(삭제 재생성 차단 + `p_request_id` 멱등 재시도/변조 차단), `T07`(직접 `INSERT`/`UPDATE` 트리거 정합성), `T08`(34개 테이블 2회 반복 복구·시퀀스 하향 방지 `>=600`·누락 키 기본값 vs 명시적 `null` 구분·`UNIQUE` 충돌 롤백) 추가.
7. **`scripts/run-phase3-local-pg-tests.sh`** (신규)
   - 운영 DB와 완전히 격리된 `/tmp` 로컬 PostgreSQL 16 클러스터에서 **적용 → 원복 → 재적용(`R01`)**, **T01~T08**, **실제 2세션 병렬 동시성 경합 8종(`C01`~`C08`)**을 재현 실행하는 스크립트.
8. **`tests/phase3-integrity-unit.test.mjs`**
   - `P3-07`~`P3-10` 신규 단위 테스트 4건 추가(기존 183개 전체 유지 → 187개).
9. **`docs/phase3-integrity-followup-report.md`** (신규) — 본 완료 보고서.

---

## 2. 실제 테스트 결과 (테스트 유형별 명확 구분)

### A. 독립 로컬 PostgreSQL 16.16 실DB 검증 (`bash scripts/run-phase3-local-pg-tests.sh`)
- **환경**: VM 내부 임시 `/tmp/pg_erp_phase3_*` PostgreSQL 16.16 클러스터 (운영 DB 미접속, 종료 시 자동 정리)
- **결과**: **전 항목 통과 (`R01` + `T01`~`T08` + `C01`~`C08`)**
  - **R01 (원복 SQL 검증)**: 3차 SQL 4종 적용 → `phase3_99_rollback_review.sql` 원복(잔존 신규 함수 0건 확인) → 재적용 성공
  - **T01~T05**: 소수 `0.1+0.2=0.3`, 4자리 차단, 이전 연결 교체, 버전 충돌, 수량 축소 차단, 본문+연결 롤백, 역할별 허용/거절, `anon` `save_dispatch_order` 회수, 휴지통 이동/복원(소진 수량 차단), 34개 전체 복구 및 34번째 실패 롤백, `layout_hotspots` ID `500`→`501`, 지연/즉시 푸시 억제 및 복구 후 정상 푸시 발송
  - **T06**: 삭제된 구매·정비 수정 시 재생성 차단(`deleted_conflict 40001`), `p_request_id` 멱등 재시도(`idempotent_replay: true`, 중복 0건), 동일 `p_request_id` 상이 내용 차단(`23505`)
  - **T07**: 직접 `UPDATE purchases`(수량 축소), 직접 `INSERT maintenance_purchase_links`(미존재 `purchase_row_id`·구매수량 초과), 직접 `UPDATE maints`(연결된 품목 행 제거) 모두 트리거로 차단
  - **T08**: 34개 백업 2회 반복 복구 중복 0건, 기존 시퀀스 `600` 유지(최대 ID `500` 복구 시 하향 없음), 누락 키 기본값(`active=true`, `memo=''`) vs 명시적 `null`(`NOT NULL` 위반 차단) 구분, `layout_hotspots` `UNIQUE` 충돌 시 전체 롤백
  - **C01 (2세션)**: 구매수량 10개에 8개씩 동시 연결 → 세션 1 성공, 세션 2 롤백, 최종 `used_qty=8.000`
  - **C02 (2세션)**: 구매수량 축소(10→5)와 정비 연결(8개) 동시 실행 → 안전 직렬화(축소 차단)
  - **C03 (2세션)**: 동일 정비 동시 수정(`row_version=1`) → 세션 1 성공(`v=2`), 세션 2 `version_conflict` 차단
  - **C04 (2세션)**: 정비 삭제와 정비 수정 동시 실행 → 삭제 성공, 수정 `deleted_conflict` 차단(재생성 0건)
  - **C05 (2세션)**: 구매 삭제와 정비 연결 동시 실행 → 직렬화(활성 연결 존재 시 구매 삭제 차단, 고아 연결 0건)
  - **C06 (2세션)**: 동일 휴지통 레코드 동시 복구 → 1건만 성공, 1건 실패, `maints=1`, `deleted_records=0`
  - **C07 (2세션)**: 동일 레코드 동시 삭제 → 1건만 성공, 1건 실패, `deleted_records=1`
  - **C08 (2세션)**: 기존 연결을 다른 구매로 교차 변경(`P1→P2`, `P2→P1`) → 데드락(`40P01`) 0건, 수량 불변식 유지

### B. 빌드·단위 테스트·타입 검사·린트 (`3694329` 대비 비교)
| 검증 항목 | 직전 기준 (`3694329`) | 현재 보완 | 비고 |
| --- | --- | --- | --- |
| `npm run test:unit` | 183/183 통과 | **187/187 통과** (실패 0) | 기존 183개 전부 유지 + `P3-07`~`P3-10` 신규 4개 통과 |
| `npm run build` | 성공 | **성공** (`tsc -b && vite build`) | TypeScript 오류 0건 |
| `npm run test:e2e:typecheck` | 통과 | **통과** | 오류 0건 |
| `npm run lint` | 191문제 (오류 181, 경고 10) | **191문제 (오류 181, 경고 10)** | **신규 발생 문제 0건** (181 오류·10 경고는 기존 코드베이스 잔존 항목) |
| Playwright E2E | 미실행 | **미실행** | 운영 DB 보호 및 격리 테스트 환경 미가용 |

---

## 3. 미확인 사항 및 잔여 위험
1. **실제 운영 RLS(특히 제한형 정책)와 `SECURITY INVOKER` RPC 교차 검증 미완료**: 로컬 PG16 픽스처에는 운영의 모든 제한형 RLS 정책 원문이 없으므로, 스테이징 DB에서 `admin`/`office`/`field`/`driver`/`anon` 역할별로 실사용 검증이 필수입니다.
2. **직접 SQL `INSERT`의 `numeric(14,3)` 컬럼 반올림 특성**: RPC(`save_maintenance_with_links`, `replace_maintenance_purchase_links`)는 `jsonb` 입력 단계에서 소수점 4자리 이상(`0.1234`)을 사전 차단하지만, PostgreSQL의 직접 SQL `INSERT`는 컬럼 타입 `numeric(14,3)`으로 먼저 캐스팅(반올림)된 후 `BEFORE INSERT` 트리거가 실행됩니다. 따라서 모든 쓰기는 가급적 RPC 경로로 수렴해야 합니다.
3. **DB 복구와 첨부파일 복구의 트랜잭션 분리**: PostgreSQL `restore_erp_backup_atomic`과 Supabase Storage 파일 업로드는 별도 시스템이므로 교차 자동 롤백이 불가합니다. DB 복구 완료 후 첨부파일 원본 복구(실패 건 재개 가능 목록)를 별도 단계로 실행해야 합니다.
4. **`setval`의 비롤백 특성**: PostgreSQL 시퀀스 변경은 트랜잭션 롤백 대상이 아니므로, `SET CONSTRAINTS ALL IMMEDIATE` 이후 최후미에 단조 증가 방향으로만 호출하도록 설계했습니다.

---

## 4. 다음 단계 준비사항 (클라이언트 연결 필요 부분)
*(본 3차 보완에서는 미적용 DB RPC를 클라이언트에 자동 활성화하지 않았습니다.)*
1. **격리 스테이징 DB 적용 및 검증**: `phase3_03` → `phase3_01` → `phase3_02` → `restore_erp_backup_atomic` 순서로 스테이징 적용 후 역할별 RLS 및 `phase3_99_rollback_review.sql` 원복 검증.
2. **클라이언트 연결 작업(4차 또는 DB 적용 직후 별도 작업)**:
   - 구매·정비 신규 작성 폼에서 안정적인 `request_id`(UUID)를 생성·보존해 저장 응답 유실 재시도 시 `save_purchase_safe` / `save_maintenance_with_links`의 `p_request_id`로 전달하고, 저장 확정 또는 새 문서 초기화 시 폐기.
   - `purchases` / `maints` 모델에 `row_version` 필드 매핑 및 `40001`(`version_conflict` / `deleted_conflict`) 발생 시 최신 데이터 재조회 안내 UI 연결.
   - 휴지통 이동·복원 호출을 `move_record_to_trash_atomic` / `restore_deleted_record_atomic`으로 전환.
   - `private.erp_save_idempotency`의 주기적 정리(예: 30일 이상 경과 레코드 정리 배치) 검토.
