# 태명산업개발 사내 생산관리 ERP (`jsd2973-tech/erp-system`)

세종시 금남면 골재 선별·파쇄 사업장 **태명산업개발**의 사내 생산관리 ERP 시스템입니다.  
운영 주소: `https://taemyung-erp.vercel.app`

## 공동 개발 및 인수인계 문서 (읽는 순서)

모든 개발자 및 AI 에이전트(GPT, Codex, Gemini, Antigravity)는 작업 시작 전 아래 순서대로 문서를 확인해야 합니다.

| 순서 | 문서 | 역할 |
|---:|---|---|
| 1 | [`AGENTS.md`](./AGENTS.md) | 공동 개발 필수 규칙, 브랜치·테스트·문서 유지관리 원칙, AI 충돌 방지 규칙 |
| 2 | [`docs/HANDOVER.md`](./docs/HANDOVER.md) | **최신 운영 기준선**, 최근 DB 변경사항, 진행 중 작업, 다음 권장 작업 |
| 3 | [`docs/ERP_SYSTEM_GUIDE.md`](./docs/ERP_SYSTEM_GUIDE.md) | 회사 업무 흐름, 모듈별 구조, 담당 소스파일 및 주요 함수 안내 |
| 4 | [`docs/DATABASE_GUIDE.md`](./docs/DATABASE_GUIDE.md) | 전체 테이블·RPC·RLS·트리거·Storage·34개 백업 구조 및 SQL 주의사항 |
| 5 | [`docs/DEPLOYMENT_GUIDE.md`](./docs/DEPLOYMENT_GUIDE.md) | Vercel·Supabase 배포 구조, 환경변수, 테스트·CI, 장애 원복 절차 |
| 6 | [`docs/CHANGELOG.md`](./docs/CHANGELOG.md) | 1~5차 개선·PR #120 운영 반영 이력 및 향후 변경 기록 양식 |
| 7 | [`docs/KNOWN_ISSUES.md`](./docs/KNOWN_ISSUES.md) | 현재 미해결 이슈(P0~P3), 린트·성능 기술 부채, 개선 후보 |

---

# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```
