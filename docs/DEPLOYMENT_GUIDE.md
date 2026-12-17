# DEPLOYMENT_GUIDE.md — 배포 · 환경변수 · 테스트 · 장애 원복 가이드

> **운영 주소**: `https://taemyung-erp.vercel.app`  
> **기준 커밋**: `main` @ `6fb9ac8945d4e2a3254f4ad1632cf293fb822936`

---

## 1. GitHub 저장소 및 브랜치 관리

```mermaid
flowchart LR
  MAIN["main (운영 배포 기준선)"] -->|git checkout -b| FEAT["fix/* · feat/* · docs/*"]
  FEAT -->|Push & PR 생성| CI["GitHub Actions CI<br/>Unit 203 + E2E ON 20 + E2E OFF 20"]
  CI -->|독립 코드 검토 + 사용자 승인| MAIN
  MAIN -->|Vercel 자동/승인 배포| PROD["Production<br/>taemyung-erp.vercel.app"]
```

- `main`: 실제 운영 배포 기준 브랜치. **직접 수정·커밋·강제 푸시 금지.**
- 작업 브랜치: 항상 최신 `origin/main`에서 분기(`fix/`, `feat/`, `docs/`, `chore/`, `test/`).
- PR 병합 후 머지 완료된 작업 브랜치는 정리하여 AI 간 혼선을 방지합니다.

---

## 2. Vercel 운영 배포 및 Supabase 환경 구분

### 2-1. 배포 구조
- **프론트엔드**: Vite 빌드 결과물(`dist/`)을 Vercel이 정적 호스팅
- **서버리스 API**: `api/receipt-ocr.ts`, `api/g2b.ts`, `api/lh.ts`가 Vercel Serverless Functions로 동작 (`vercel.json` 설정 참조)
- **Edge Function**: `supabase/functions/dispatch-push/index.ts`가 Supabase Edge Functions에서 배차 웹 푸시 발송 처리

### 2-2. 운영 vs 테스트 환경 구분
| 항목 | 운영 환경 (Production) | 테스트 환경 (E2E / CI) | 로컬 개발 환경 |
|---|---|---|---|
| 호스팅 | Vercel Production (`taemyung-erp.vercel.app`) | GitHub Actions 로컬 Vite Preview + 원격 테스트 Supabase | `npm run dev` |
| DB | 운영 Supabase (**접근 금지**) | 전용 테스트 Supabase (`erp-dispatch-test`) | 테스트 Supabase 또는 로컬 PG16 |
| `VITE_ENABLE_ATOMIC_ERP` | **`true` (활성 운영 중)** | CI 매트릭스에서 `true` / `false` 양쪽 검증 | 필요에 따라 `.env.local` 설정 |

---

## 3. 환경변수 목록 및 역할 (값 기재 금지)

### 3-1. 클라이언트 공개 환경변수 (`VITE_*` — 브라우저 번들 포함)
| 변수명 | 역할 | 비고 |
|---|---|---|
| `VITE_SUPABASE_URL` | 연결할 Supabase 프로젝트 URL | 운영/테스트 분리 |
| `VITE_SUPABASE_ANON_KEY` | Supabase Anon(Public) 키 | RLS로 보호됨 |
| `VITE_ENABLE_ATOMIC_ERP` | 통합 원자적 RPC 기능 플래그 | 코드 기본값 `false`, **Vercel Production은 `true` 운영 중** |
| `VITE_SENTRY_DSN` | Sentry 오류 수집 DSN | 선택 사항 |
| `VITE_MONITORING_ENVIRONMENT` | Sentry 환경 구분값 (`production` 등) | 선택 사항 |
| `VITE_MONITORING_RELEASE` | Sentry 릴리스 식별자 | 선택 사항 |
| `VITE_SUPABASE_TEST_MODE` / `VITE_SUPABASE_E2E_MODE` / `VITE_TEST_ADMIN_EMAIL` | 테스트/E2E 전용 플래그 | 운영에서 설정 금지 |

### 3-2. 서버리스 / Edge Function 비밀 환경변수 (클라이언트 노출 절대 금지)
| 변수명 | 사용 위치 | 역할 |
|---|---|---|
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SUPABASE_PUBLISHABLE_KEY` | `api/receipt-ocr.ts` | 요청자 JWT 및 `user_permissions` 서버 측 검증 |
| `SUPABASE_SERVICE_ROLE_KEY` | `supabase/functions/dispatch-push/index.ts` | 푸시 발송 큐(`dispatch_push_*`) 서버 측 처리 |
| `GOOGLE_CLOUD_VISION_API_KEY` (또는 `GOOGLE_VISION_API_KEY`) | `api/receipt-ocr.ts` | 영수증 OCR API 호출 |
| `G2B_SERVICE_KEY` | `api/g2b.ts` | 공공데이터포털 나라장터 입찰공고 API 키 |
| `LH_SERVICE_KEY` | `api/lh.ts` | LH 입찰공고 API 키 |

### 3-3. E2E 테스트 전용 환경변수 (`E2E_*` — GitHub Actions Secrets)
- `E2E_SUPABASE_URL`, `E2E_SUPABASE_ANON_KEY`, `E2E_BASE_URL`
- `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD`, `E2E_DRIVER_EMAIL`, `E2E_DRIVER_PASSWORD`
- `e2e/safety.ts`가 운영 URL 혼입을 차단하는 안전장치를 수행합니다.

---

## 4. 로컬 개발 환경 구성 및 테스트 명령어

### 4-1. 로컬 실행
```bash
npm ci
# .env.local에 테스트용 VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY 설정 (운영 키 사용 금지)
npm run dev
```

### 4-2. 검증 명령어 세트
```bash
# 1. 단위 테스트 (203/203 통과 필수)
npm run test:unit

# 2. 프로덕션 빌드 (TypeScript 검사 + Vite 번들)
npm run build

# 3. E2E TypeScript 타입 검사
npm run test:e2e:typecheck

# 4. ESLint (반드시 test:unit 종료 후 단독 실행!)
# 기준선: 179 errors, 10 warnings (신규 오류 0건 필수)
npm run lint

# 5. 로컬 PostgreSQL 16 격리 무결성·동시성 테스트 (운영 DB 미접속, /tmp 임시 클러스터 자동 정리)
bash scripts/run-phase3-local-pg-tests.sh
```

### 4-3. Playwright E2E 및 GitHub Actions 자동 테스트
- 워크플로우: `.github/workflows/e2e.yml`
- **Job 1 (`build-and-unit`)**: `npm run test:unit`, `npm run build`, `npm run test:e2e:typecheck`
- **Job 2 (`browser-e2e`)**: `matrix.atomic: ["true", "false"]`, `max-parallel: 1`로 **기능 ON(20개) / OFF(20개) 총 40개 브라우저 테스트(PC·모바일 포함)** 자동 실행 및 리포트 아티팩트 업로드
- 로컬 수동 실행(전용 테스트 환경 및 Chromium 설치 시):
  - `npm run test:e2e` (전체) / `npm run test:e2e:smoke` / `npm run test:e2e:regression` / `npm run test:e2e:mobile`

---

## 5. 운영 반영 전 체크리스트

1. 최신 `origin/main` 기반 브랜치에서 작업했는가?
2. `npm run test:unit` (203+), `npm run build`, `npm run test:e2e:typecheck`, `npm run lint` (신규 오류 0건)를 모두 통과했는가?
3. GitHub Actions E2E 매트릭스(`atomic: true` & `atomic: false`, PC·모바일)가 모두 통과했는가?
4. DB 변경이 포함된 경우:
   - `supabase/review/`에 검토 SQL + 원복 SQL을 작성하고 로컬 PG16 및 테스트 DB에서 적용 → 원복 → 재적용 검증을 완료했는가?
   - 운영 반영 직전 JSON 전체 백업 + 첨부파일 백업 + Supabase 스냅샷을 확보했는가?
5. 기존 기능·UI 디자인 훼손이 없고, 사용자의 명시적 병합·배포 승인을 받았는가?

---

## 6. 장애 발생 시 원복 절차 및 백업·복구 방법

### 6-1. 단계별 원복 절차
1. **1단계 — 앱 무중단 즉시 원복 (신규 RPC 호출 중단)**:
   - Vercel Production 환경변수에서 `VITE_ENABLE_ATOMIC_ERP=false`로 변경 후 재배포합니다.
   - 프론트엔드가 즉시 기존 레거시 저장·삭제 경로로 복귀하며, 전체 백업 복구는 안전상 자동 차단됩니다.
2. **2단계 — 프론트엔드 이전 커밋 롤백**:
   - Vercel Deployments에서 직전 정상 배포(예: `6fb9ac8`)로 Instant Rollback 수행.
3. **3단계 — DB 객체 완전 원복 (극히 예외적인 경우만)**:
   - **반드시 1단계(`VITE_ENABLE_ATOMIC_ERP=false`) 완료 후**, Supabase SQL Editor에서 `supabase/review/phase3_99_rollback_review.sql`을 실행합니다. 기존 34개 업무 테이블 데이터와 기존 RLS 정책은 삭제되지 않습니다.

### 6-2. 백업 및 복구 방법 (관리자 전용)
- **정기 백업**: ERP 관리자 메뉴 → **기초정보 > 데이터 백업**에서 **첨부파일 포함 전체 백업** 실행 (34개 업무 테이블 DB 직접 조회 + 4개 Storage 버킷 포함).
- **DB 복구**: 사전 검증 통과 → 관리자 2차 확인(`user_permissions` 포함 시 추가 확인) → `restore_erp_backup_atomic` 단일 트랜잭션 실행.
  - 복구 중 네트워크 오류(`outcomeUnknown`) 시 롤백으로 단정하지 말고 실제 DB 건수를 먼저 확인합니다.
- **첨부파일 복구**: 백업 폴더의 `첨부파일_목록.json`과 `attachments/`를 복구 UI에 업로드 → 미리보기 확인 → 기존 파일 덮어쓰기 없이 복구 → 실패 건만 재시도.
- 상세 운영 런북은 [`docs/phase5-prod-rollout-runbook.md`](./phase5-prod-rollout-runbook.md)를 참고하세요.

<a id="manual-backup"></a>
### 6-3. 운영 수동 백업과 복원 시 주의사항

2026-12-17 확인 당시 운영 프로젝트의 Supabase Free 플랜에는 예약 프로젝트 백업이 없었다. 요금제 변경 시 대시보드에서 다시 확인한다.

| 항목 | 2026-12-17 13시 24분 KST 수동 백업 |
|---|---|
| 보관 형식 | AES-256 암호화 ZIP 내부의 `ERP_34.json` 및 검증용 목록 |
| 업무 데이터 | 34개 테이블 7,163행. 구매 2,295건, 정비 104건, 연결 77건 포함 |
| 부가 자료 | 도면 설정, 배차 관리자 매핑, 스키마·정책 등 참고 자료 및 저장 객체 목록 358건 |
| 제외 범위 | 첨부파일 원본, 인증 계정, 푸시 테이블, 전체 DDL·권한·확장 |
| 검증 수준 | 추출 전후 해시 및 압축 해제 후 내용 일치 확인. 전체 복원 미검증 |

**이 백업은 정비 연결 2건의 수정 전 자료다.** 그대로 복구하면 10월 2일 정비 연결 불일치가 다시 생길 수 있다. 배포 후 새 백업을 우선 사용한다. 과거 자료가 필요하면 격리 환경에서 [연결 진단 SQL](../supabase/review/phase5_maint_link_mismatch_diagnose_readonly.sql)로 확인한다. 기존 복구 SQL을 운영에 재실행하지 않는다.

1. 다음 운영 변경 전 DB 데이터와 첨부 원본을 함께 확보한다. 원본과 파일 목록의 경로·크기·누락 건수를 대조한다. 백업과 암호는 분리 보관하고 저장소에는 올리지 않는다.
2. 격리된 환경에서 인증 참조와 테이블별 건수, 구매 잔량, 정비 연결, 첨부 열람을 검증한다. 복원에 실패하면 운영 반영을 보류한다.
3. 복원 시점, 사용 백업, 검증 결과, 남은 누락 항목을 기록한다. 앱 버전 원복만으로 DB 변경이나 파일이 되돌아가지는 않는다.
