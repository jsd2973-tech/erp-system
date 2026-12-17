# AGENTS.md — 태명산업개발 ERP 공동 개발 규칙 및 AI 작업 지침

> **적용 대상**: 이 저장소(`jsd2973-tech/erp-system`)에 참여하는 모든 AI 에이전트(GPT, Codex, Gemini, Antigravity 등) 및 개발자  
> **기준 저장소**: `jsd2973-tech/erp-system` (`main` 브랜치 기준)  
> **운영 시스템**: 태명산업개발 사내 생산관리 ERP (세종시 금남면 골재 선별·파쇄 사업장 실운영 중)

---

## 1. 프로젝트 소개

이 저장소는 **태명산업개발**이 실제 현업에서 매일 사용하는 사내 생산관리 ERP 웹 애플리케이션입니다.

- **핵심 업무 영역**: 구매관리, 정비관리 및 설비현황, 구매·정비 품목 연결(잔여수량 관리), 배차관리 및 기사 모바일, 운송실적, 유류관리, 법인카드, 영수증 OCR, 입찰공고(나라장터/LH), 기초정보(거래처·품목·창고·권한), 백업·복구·휴지통, 웹 푸시 알림
- **기술 스택**: React 19 + TypeScript + Vite 8 + Supabase (PostgreSQL / Auth / Storage / Edge Functions) + Vercel (프론트엔드 및 Serverless Functions)
- **운영 주소**: `https://taemyung-erp.vercel.app`

---

## 2. 개발 시작 전 필수 확인사항 (Mandatory Pre-Flight)

**모든 AI는 코드를 1줄이라도 수정하기 전에 반드시 아래 순서로 문서를 읽고 환경을 확인해야 합니다.**

1. [`AGENTS.md`](./AGENTS.md) (본 문서) — 공통 규칙과 금지사항 확인
2. [`docs/HANDOVER.md`](./docs/HANDOVER.md) — 최신 운영 버전, 진행 중인 작업, 미완료 과제, 최근 DB 변경사항 확인
3. 작업 대상 영역에 해당하는 기술 문서 확인:
   - 업무·화면·모듈 구조: [`docs/ERP_SYSTEM_GUIDE.md`](./docs/ERP_SYSTEM_GUIDE.md)
   - DB 테이블·RPC·RLS·트리거·Storage: [`docs/DATABASE_GUIDE.md`](./docs/DATABASE_GUIDE.md)
   - 배포·환경변수·테스트·장애 원복: [`docs/DEPLOYMENT_GUIDE.md`](./docs/DEPLOYMENT_GUIDE.md)
   - 누적 이력: [`docs/CHANGELOG.md`](./docs/CHANGELOG.md)
   - 잔여 이슈·기술 부채: [`docs/KNOWN_ISSUES.md`](./docs/KNOWN_ISSUES.md)
4. Git 상태 및 최신 `main` 확인:
   ```bash
   git fetch origin
   git log -n 5 --oneline origin/main
   git branch -r
   ```

> **주의**: `docs/phase2-*.md` ~ `docs/phase5-*.md`는 운영 반영 이전 단계의 과거 이력 기록입니다. 현재 실제 운영 상태와 충돌하는 내용이 있을 경우 **항상 `docs/HANDOVER.md`와 실제 `origin/main` 소스코드를 우선 기준**으로 삼습니다.

---

## 3. 브랜치 생성 및 Git 작업 규칙

- **`main` 브랜치 직접 수정·직접 커밋·강제 푸시(`--force`) 절대 금지**
- 모든 작업은 최신 `origin/main`에서 새 브랜치를 생성해 시작합니다.
  ```bash
  git fetch origin main
  git checkout -b <prefix>/<short-topic> origin/main
  ```
- **브랜치 명명 규칙**:
  - 버그 수정: `fix/<topic>`
  - 기능 개선/추가: `feat/<topic>`
  - 문서 작성/갱신: `docs/<topic>`
  - 테스트/인프라: `chore/<topic>` 또는 `test/<topic>`
- PR 병합(`main` 머지) 및 운영 배포는 **반드시 사용자의 명시적 승인 후**에만 수행합니다.

---

## 4. 기존 기능 및 디자인 보존 원칙

이 시스템은 사무실 직원, 현장 직원, 배차관리자, 운송기사가 매일 실무에 사용하는 운영 시스템입니다.

- **기존 PC 및 모바일 화면 디자인, 메뉴 위치, 업무 흐름을 임의로 변경하지 마세요.**
- **요청 범위와 무관한 대규모 리팩토링 금지** (`src/App.tsx`의 미요청 영역 임의 개편 금지).
- **기존 핵심 불변 규칙(Invariants) 유지**:
  - 구매·정비 저장의 `row_version` 낙관적 잠금(편집 진입 시점 기준 버전 고정, 누락 시 임의 `1` 대체 금지)
  - 해시 전용 `sessionStorage` 재시도 관리자(업무 평문 미저장, 새로고침 유지, 로그아웃·계정 전환 시 초기화)
  - `VITE_ENABLE_ATOMIC_ERP=true` 환경에서 RPC 실패 시 레거시 저장 경로로 자동 폴백 금지
  - 구매 일반 수정 시 지급·수취·세금계산서 상태 덮어쓰기 방지
  - 34개 업무 테이블 백업·복구 호환성 유지
  - 현장직원의 `maint_new`(정비 등록) 권한 유지
- **불필요한 외부 라이브러리 추가 금지**

---

## 5. 운영 DB 및 환경 보호 원칙 (절대 준수)

- **운영 Supabase DB에 직접 접속하거나 데이터를 조회·수정·삭제하지 마세요.**
- **이미 운영 DB에 적용된 `supabase/review/phase3_*` 및 `restore_erp_backup_atomic_review.sql`을 중복 실행하지 마세요.**
- **자동 실행되는 `supabase/migrations/` 폴더에 승인 없는 SQL을 임의로 추가하지 마세요.** DB 변경이 필요한 경우 `supabase/review/` 아래에 검토용 SQL과 원복 SQL을 함께 작성하고, 로컬 PostgreSQL 16 또는 전용 테스트 DB에서 검증한 뒤 사용자·총괄 검토를 받으세요.
- **API 키, 비밀번호, JWT 토큰, 개인정보(실명·연락처), 거래처 계좌번호 등 민감정보를 코드·문서·로그·커밋에 절대 기록하지 마세요.**
- **운영 환경변수(Vercel Production 등)를 임의로 변경하지 마세요.**

---

## 6. 테스트 및 검증 방법

코드 변경 시 아래 검증을 수행하고 **실행한 항목과 미실행 항목을 구분하여 사실대로 보고**해야 합니다. (실행하지 않은 테스트를 통과로 표기 금지, 기존 테스트 삭제·완화 금지)

```bash
# 1. 단위 테스트 (현재 기준 203개 전체 통과 필수)
npm run test:unit

# 2. 프로덕션 빌드 (TypeScript + Vite)
npm run build

# 3. E2E 타입 검사
npm run test:e2e:typecheck

# 4. 정적 분석 (반드시 test:unit 종료 후 단독 실행 — 임시 .mjs 충돌 방지)
# 기준선: 179 errors, 10 warnings (신규 오류 0건 필수)
npm run lint

# 5. DB 무결성·동시성 변경 시 로컬 PostgreSQL 16 격리 검증 (운영 DB 미접속)
bash scripts/run-phase3-local-pg-tests.sh
```

- **Playwright 브라우저 E2E**: 전용 테스트 Supabase 환경(`E2E_SUPABASE_URL` 등)이 구성된 환경 또는 GitHub Actions CI(`.github/workflows/e2e.yml`)에서 `VITE_ENABLE_ATOMIC_ERP` ON/OFF 양쪽 및 PC·모바일 화면을 검증합니다.

---

## 7. 커밋 · 병합 · 배포 규칙

- 커밋 메시지는 목적과 범위가 드러나도록 명확하게 작성합니다. (예: `fix(fuel): ...`, `docs: ...`)
- 작업 완료 시 **작업 브랜치에만 커밋 및 푸시**하고, 최종 커밋 SHA와 검증 결과를 보고합니다.
- 사용자 승인 없이 `main` 병합, 태그 생성, Vercel 운영 배포를 실행하지 마세요.

---

## 8. 문서 유지관리 의무 (Documentation Maintenance Policy)

1. **작업 시작 전**: 모든 AI는 `AGENTS.md`와 `docs/HANDOVER.md`를 먼저 읽고 현재 기준선과 진행 중 작업을 파악합니다.
2. **작업 완료 후**: 실제 변경사항이 발생했다면 아래 문서를 반드시 함께 갱신합니다.
   - [`docs/CHANGELOG.md`](./docs/CHANGELOG.md) — 날짜, 담당 AI, 브랜치/PR/커밋, 변경 파일, 수정 이유, 검증 결과, 배포 여부 기록
   - [`docs/HANDOVER.md`](./docs/HANDOVER.md) — 최신 완료 작업, 진행 중/미완료 작업, 다음 권장 작업, 브랜치 현황 갱신
   - [`docs/KNOWN_ISSUES.md`](./docs/KNOWN_ISSUES.md) — 해결된 이슈 제거, 신규 발견 이슈 추가(확인된 사실과 추정 구분)
   - 구조/DB/배포 변경이 있었다면 [`docs/ERP_SYSTEM_GUIDE.md`](./docs/ERP_SYSTEM_GUIDE.md), [`docs/DATABASE_GUIDE.md`](./docs/DATABASE_GUIDE.md), [`docs/DEPLOYMENT_GUIDE.md`](./docs/DEPLOYMENT_GUIDE.md) 동기화
3. **불일치 해소 원칙**: 코드와 문서 내용이 다르면 **실제 최신 `main` 코드 및 검증된 운영 상태**를 기준으로 문서를 정정합니다.

---

## 9. AI 간 동시 작업 충돌 방지 규칙

여러 AI(GPT, Codex, Gemini, Antigravity)가 병렬·교대로 참여하므로 충돌 방지를 위해 아래 절차를 따릅니다.

1. **작업 시작 전 확인**: `git fetch origin`, `git branch -r`, 그리고 `docs/HANDOVER.md`의 **"작업 담당자 및 브랜치 현황"** 표를 확인합니다.
2. **동일 파일 동시 수정 금지**: 특히 초대형 파일인 `src/App.tsx`(약 22,500줄)나 공통 서비스 파일(`atomicErpClient.ts`, `backupRestore.ts` 등)은 동시에 두 브랜치에서 수정하지 않습니다.
3. **작업 범위 선언**: 병렬 작업이 불가피한 경우 모듈 단위(예: `src/features/fuel/` vs `src/features/bidding/`)로 수정 파일을 명확히 분리하고, PR 병합 직후 다른 브랜치는 즉시 `origin/main`을 rebase/merge해 최신화합니다.
4. **역할 분담 존중**: 코드 변경, 독립 검증(코드 리뷰·모의 테스트·E2E), 운영 반영 승인의 역할을 명확히 구분하고 임의로 다음 단계(병합·배포)로 넘어가지 않습니다.

## 10. 정기 교차 검수

- 작업 시작 시 최신 `origin/main`과 [인수인계 현황](docs/HANDOVER.md), 열린 PR을 대조한다. 다른 도구의 대화 내용이 자동 공유된다고 가정하지 않는다.
- PR 검토 시 작성자와 별도의 검토자가 변경 파일과 테스트 결과를 같은 커밋 기준으로 확인한다. 독립 검토가 없으면 자체 검토로 표시한다. 다른 AI로 자료를 전송할 때는 공유 승인을 확인한다.
- 매월 첫 유지보수 작업에서 마지막 검수 이후의 병합 내역, 배포 버전, DB 변경 기록, 백업 범위와 미해결 이슈를 대조한다. 운영 DB 조회 없이 확인할 수 없는 내용은 미확인으로 남긴다.
- 검수일, 기준 SHA, 검토자, 실제 실행한 검사, 건너뛴 검사와 사유를 변경 이력에 남긴다. 후속 조치는 담당자와 함께 인수인계서에 적는다. 이 절차 자체가 예약 실행을 설정하지는 않는다.
