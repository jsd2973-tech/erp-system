import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const rootDir = process.cwd();
const createdFiles = [];

const transpileToMjs = (relativePath) => {
  const sourcePath = path.join(rootDir, relativePath);
  const source = fs.readFileSync(sourcePath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: sourcePath,
  });
  const outPath = path.join(
    path.dirname(sourcePath),
    `${path.basename(relativePath, ".ts")}.phase5.tmp.mjs`,
  );
  fs.writeFileSync(outPath, outputText, "utf8");
  createdFiles.push(outPath);
  return outPath;
};

const atomicClientPath = transpileToMjs("src/features/integrity/atomicErpClient.ts");
const maintModelPath = transpileToMjs("src/features/maintenance/maintenanceModel.ts");

const {
  hashAtomicPayload,
  createAtomicRetryManager,
  reconcileRetrySessionUser,
  executeAtomicPurchaseSave,
  executeAtomicMaintenanceSaveRpc,
} = await import(pathToFileURL(atomicClientPath).href);
const {
  buildMaintenanceEditData,
} = await import(pathToFileURL(maintModelPath).href);

test.after(() => {
  for (const file of createdFiles) {
    try {
      fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }
});

const createMemoryStorage = () => {
  const store = new Map();
  return {
    store,
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
};

test("P5-01. 편집 진입 시점의 원본 row_version을 보존하여 도중 loadAll 재조회로 타인 수정을 덮어쓰지 않는다 (구매·정비)", async () => {
  // 시나리오: 직원 A가 row_version=3인 구매/정비를 편집 화면에 열었음.
  // 도중에 직원 B가 저장하여 DB가 row_version=4가 되었고, 직원 A 화면에 loadAll()이 실행되어 배열이 v4로 갱신됨.
  // 직원 A가 저장을 누르면 배열 최신값(4)이 아니라 최초 편집 진입 버전(3)으로 RPC를 호출해야 충돌을 감지할 수 있다.
  const capturedPurchaseBaseVersion = 3;
  const capturedMaintBaseVersion = 7;

  const purchaseRpcVersions = [];
  const pRes = await executeAtomicPurchaseSave({
    enabled: true,
    purchaseDbPayload: { id: "pur-1", vendor: "태명상사", total: 10000 },
    isNew: false,
    expectedVersion: capturedPurchaseBaseVersion,
    requestId: "pur-req-conflict",
    rpcSavePurchaseSafe: async (args) => {
      purchaseRpcVersions.push(args.p_expected_version);
      return {
        data: null,
        error: {
          code: "40001",
          message: "row_version conflict: expected 3, actual 4",
        },
      };
    },
    legacySave: async () => {
      throw new Error("ON 상태에서 legacy fallback 호출 금지");
    },
  });

  assert.deepEqual(purchaseRpcVersions, [3]);
  assert.equal(pRes.ok, false);
  assert.match(pRes.message, /다른 직원이 먼저 수정한 자료/);

  const maintRpcVersions = [];
  const mRes = await executeAtomicMaintenanceSaveRpc({
    enabled: true,
    maintDbPayload: { id: "mnt-1", title: "컨베이어 벨트 교체" },
    linksDbPayload: [],
    isNew: false,
    expectedVersion: capturedMaintBaseVersion,
    requestId: "mnt-req-conflict",
    rpcSaveMaintenanceWithLinks: async (args) => {
      maintRpcVersions.push(args.p_expected_version);
      return {
        data: null,
        error: {
          code: "40001",
          message: "row_version conflict: expected 7, actual 8",
        },
      };
    },
    legacySave: async () => {
      throw new Error("ON 상태에서 legacy fallback 호출 금지");
    },
  });

  assert.deepEqual(maintRpcVersions, [7]);
  assert.equal(mRes.ok, false);
  assert.match(mRes.message, /다른 직원이 먼저 수정한 자료/);
});

test("P5-02. 기존 레코드 수정 시 row_version이 누락(null/undefined/NaN)되면 임의로 1을 사용하지 않고 즉시 차단한다", async () => {
  let purchaseRpcCalled = false;
  for (const invalidVersion of [null, undefined, Number.NaN]) {
    const res = await executeAtomicPurchaseSave({
      enabled: true,
      purchaseDbPayload: { id: "pur-missing-v", vendor: "테스트" },
      isNew: false,
      expectedVersion: invalidVersion,
      requestId: "pur-req-no-ver",
      rpcSavePurchaseSafe: async () => {
        purchaseRpcCalled = true;
        return { data: { ok: true }, error: null };
      },
      legacySave: async () => ({ ok: true }),
    });
    assert.equal(res.ok, false);
    assert.match(res.message, /버전 정보/);
  }
  assert.equal(purchaseRpcCalled, false);

  let maintRpcCalled = false;
  for (const invalidVersion of [null, undefined, Number.NaN]) {
    const res = await executeAtomicMaintenanceSaveRpc({
      enabled: true,
      maintDbPayload: { id: "mnt-missing-v", title: "테스트" },
      linksDbPayload: [],
      isNew: false,
      expectedVersion: invalidVersion,
      requestId: "mnt-req-no-ver",
      rpcSaveMaintenanceWithLinks: async () => {
        maintRpcCalled = true;
        return { data: { ok: true }, error: null };
      },
      legacySave: async () => ({ ok: true }),
    });
    assert.equal(res.ok, false);
    assert.match(res.message, /버전 정보/);
  }
  assert.equal(maintRpcCalled, false);
});

test("P5-03. 저장 재시도 관리자는 응답 유실·새로고침 후 동일 요청의 requestId/recordId를 재사용하며 민감 업무 데이터를 평문 저장하지 않는다", () => {
  const storage = createMemoryStorage();
  const sensitivePayload = {
    vendor: "비밀거래처주식회사",
    accountNumber: "110-123-456789",
    total: 5500000,
    rows: [{ id: "r1", item: "고압호스", qty: 2 }],
  };

  // 첫 번째 시도 (응답 유실 가정)
  const managerBeforeRefresh = createAtomicRetryManager("test_erp_retry_pur", storage);
  let createdCount = 0;
  const first = managerBeforeRefresh.prepare({
    userKey: "office@taemyung.co.kr",
    payloadForHash: sensitivePayload,
    createRecordId: () => `pur-new-${++createdCount}`,
    prefix: "pur",
  });

  assert.equal(first.recordId, "pur-new-1");
  assert.equal(first.activityLogged, false);

  // sessionStorage에 평문 거래처명/계좌번호/품목명이 절대 저장되지 않았는지 확인
  const storedRaw = storage.getItem("test_erp_retry_pur") || "";
  assert.ok(storedRaw.length > 0);
  assert.equal(storedRaw.includes("비밀거래처주식회사"), false);
  assert.equal(storedRaw.includes("110-123-456789"), false);
  assert.equal(storedRaw.includes("고압호스"), false);
  assert.equal(storedRaw.includes(hashAtomicPayload(sensitivePayload)), true);

  // 새로고침 후 새 매니저 인스턴스에서 동일 payload로 재시도 → 동일 requestId & recordId 유지
  const managerAfterRefresh = createAtomicRetryManager("test_erp_retry_pur", storage);
  const retry = managerAfterRefresh.prepare({
    userKey: "office@taemyung.co.kr",
    payloadForHash: sensitivePayload,
    createRecordId: () => `pur-new-${++createdCount}`,
    prefix: "pur",
  });

  assert.equal(retry.requestId, first.requestId);
  assert.equal(retry.recordId, first.recordId);
  assert.equal(createdCount, 1);
  assert.equal(retry.activityLogged, false);

  // 작업로그 기록 완료 표시 후 다시 조회하면 중복 기록 차단됨
  managerAfterRefresh.markActivityLogged(retry.requestId);
  const afterLog = managerAfterRefresh.prepare({
    userKey: "office@taemyung.co.kr",
    payloadForHash: sensitivePayload,
    createRecordId: () => `pur-new-${++createdCount}`,
    prefix: "pur",
  });
  assert.equal(afterLog.activityLogged, true);
});

test("P5-04. 입력 내용 변경 시 requestId를 교체하고, 사용자 로그아웃·계정 변경 시 재시도 상태를 즉시 초기화한다", () => {
  const storage = createMemoryStorage();
  const manager = createAtomicRetryManager("test_erp_retry_mnt", storage);

  const first = manager.prepare({
    userKey: "field1@taemyung.co.kr",
    payloadForHash: { title: "베어링 교체", total: 100000 },
    createRecordId: () => "mnt-new-1",
    prefix: "mnt",
  });

  // 입력 내용 변경 → recordId는 유지하되 requestId는 새로 발급(동일 요청ID 다른 내용 충돌 방지)
  const modified = manager.prepare({
    userKey: "field1@taemyung.co.kr",
    payloadForHash: { title: "베어링 및 축 교체", total: 250000 },
    createRecordId: () => "mnt-new-2",
    prefix: "mnt",
  });

  assert.equal(modified.recordId, "mnt-new-1");
  assert.notEqual(modified.requestId, first.requestId);
  assert.equal(modified.activityLogged, false);

  // 다른 계정으로 전환 시 이전 사용자의 recordId/requestId가 재사용되지 않는다
  const otherUser = manager.prepare({
    userKey: "field2@taemyung.co.kr",
    payloadForHash: { title: "베어링 및 축 교체", total: 250000 },
    createRecordId: () => "mnt-new-3",
    prefix: "mnt",
  });

  assert.equal(otherUser.recordId, "mnt-new-3");
  assert.notEqual(otherUser.requestId, modified.requestId);

  // clear() 호출 시 storage에서도 완전히 제거
  manager.clear();
  assert.equal(storage.getItem("test_erp_retry_mnt"), null);
});

test("P5-05. App.tsx의 5개 신규 원자적 RPC 호출 경로가 모두 isAtomicErpEnabled()로 보호되며 OFF 시 비원자적 복구 전환이 차단된다", () => {
  const appSource = fs.readFileSync(path.join(rootDir, "src/App.tsx"), "utf8");

  // 1) editPurchase / editMaint에서 최초 row_version을 ref에 캡처하는지 확인
  assert.match(appSource, /editingPurchaseBaseVersionRef\.current\s*=\s*typeof p\.row_version/);
  assert.match(appSource, /editingMaintBaseVersionRef\.current\s*=\s*typeof m\.row_version/);

  // 2) 저장 시점에 배열 조회(existingPurchase?.row_version ?? 1 등) 대신 캡처된 ref를 사용하는지 확인
  assert.equal(appSource.includes("existingPurchase?.row_version ?? 1"), false);
  assert.equal(appSource.includes("existingMaint?.row_version ?? 1"), false);
  assert.match(appSource, /expectedVersion:\s*isNewPurchase\s*\?\s*null\s*:\s*editingPurchaseBaseVersionRef\.current/);
  assert.match(appSource, /expectedVersion:\s*isNewMaint\s*\?\s*null\s*:\s*editingMaintBaseVersionRef\.current/);

  // 3) restoreJsonBackup에서 !isAtomicErpEnabled() 시 명시적 차단 및 allowNonAtomicFallback: false 유지
  assert.match(appSource, /if\s*\(!isAtomicErpEnabled\(\)\)\s*\{\s*alert\([\s\S]*?VITE_ENABLE_ATOMIC_ERP/);
  assert.match(appSource, /allowNonAtomicFallback:\s*false/);

  // 4) 로그아웃/계정 변경 시 재시도 관리자 및 기준 버전 초기화 useEffect 존재 확인
  assert.match(appSource, /purchaseRetryManagerRef\.current\.clear\(\)/);
  assert.match(appSource, /maintRetryManagerRef\.current\.clear\(\)/);

  // 5) 원자적 정비 저장 시 구매연결 추가/해제 작업로그 보존 확인
  assert.match(appSource, /getMaintenancePurchaseLinkChanges\(previousLinks,\s*persistedLinks\)/);
});

test("P5-06. 운영 사전점검 SQL 파일은 읽기 전용 SELECT 쿼리만 포함하고 데이터 변경 구문을 포함하지 않는다", () => {
  const sqlPath = path.join(rootDir, "supabase/review/phase5_prod_precheck_readonly.sql");
  assert.equal(fs.existsSync(sqlPath), true, "phase5_prod_precheck_readonly.sql 파일이 존재해야 합니다");

  const sql = fs.readFileSync(sqlPath, "utf8");
  // 주석(-- ...)과 문자열 리터럴('...') 제거 후 DDL/DML 키워드 검사
  const stripped = sql
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/'(?:''|[^'])*'/g, "''");

  const forbidden = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|MERGE)\b/i;
  const match = stripped.match(forbidden);
  assert.equal(match, null, `읽기 전용 사전점검 SQL에 금지된 변경 구문이 포함되어 있습니다: ${match?.[0]}`);
  assert.match(stripped, /\bSELECT\b/i);
});

test("P5-07. App 초기화·새로고침 시 동일 사용자의 재시도 정보를 유지하고, 실제 로그아웃 및 계정 전환 시에만 초기화한다", () => {
  const storage = createMemoryStorage();
  const purMgr = createAtomicRetryManager("erp_retry_p", storage);
  const mntMgr = createAtomicRetryManager("erp_retry_m", storage);

  // 새로고침 직전, office@taemyung.co.kr 사용자가 응답 유실로 대기 중인 요청 저장
  const savedPur = purMgr.prepare({
    userKey: "office@taemyung.co.kr",
    payloadForHash: { vendor: "태명", total: 10000 },
    createRecordId: () => "pur-keep-1",
    prefix: "pur",
  });
  let resetCount = 0;
  let lastAuthUser = "";

  // 1) 새로고침 직후 초기 마운트: authLoading=true, userEmail="" → 절대 clear하면 안 됨!
  const step1 = reconcileRetrySessionUser({
    authLoading: true,
    previousAuthenticatedUser: lastAuthUser,
    nextUserEmail: "",
    managers: [purMgr, mntMgr],
    onResetEditingVersions: () => { resetCount += 1; },
  });
  lastAuthUser = step1.nextAuthenticatedUser;
  assert.equal(step1.clearedAll, false);
  assert.equal(resetCount, 0);
  assert.equal(purMgr.read()?.requestId, savedPur.requestId);

  // 2) 인증 세션 복원 완료: authLoading=false, userEmail="office@taemyung.co.kr" (동일 사용자 새로고침) → 유지!
  const step2 = reconcileRetrySessionUser({
    authLoading: false,
    previousAuthenticatedUser: lastAuthUser,
    nextUserEmail: "office@taemyung.co.kr",
    managers: [purMgr, mntMgr],
    onResetEditingVersions: () => { resetCount += 1; },
  });
  lastAuthUser = step2.nextAuthenticatedUser;
  assert.equal(step2.clearedAll, false);
  assert.equal(resetCount, 0);
  assert.equal(purMgr.read()?.requestId, savedPur.requestId);
  assert.equal(purMgr.read()?.recordId, "pur-keep-1");

  // 3) 다른 계정으로 전환: authLoading=false, userEmail="admin@taemyung.co.kr" → 즉시 초기화!
  const step3 = reconcileRetrySessionUser({
    authLoading: false,
    previousAuthenticatedUser: lastAuthUser,
    nextUserEmail: "admin@taemyung.co.kr",
    managers: [purMgr, mntMgr],
    onResetEditingVersions: () => { resetCount += 1; },
  });
  lastAuthUser = step3.nextAuthenticatedUser;
  assert.equal(step3.clearedAll, true);
  assert.equal(resetCount, 1);
  assert.equal(purMgr.read(), null);

  // 4) 새 계정으로 요청 저장 후 실제 로그아웃(authLoading=false, userEmail="") → 즉시 초기화!
  purMgr.prepare({
    userKey: "admin@taemyung.co.kr",
    payloadForHash: { vendor: "태명", total: 20000 },
    createRecordId: () => "pur-admin-1",
    prefix: "pur",
  });
  const step4 = reconcileRetrySessionUser({
    authLoading: false,
    previousAuthenticatedUser: lastAuthUser,
    nextUserEmail: "",
    managers: [purMgr, mntMgr],
    onResetEditingVersions: () => { resetCount += 1; },
  });
  assert.equal(step4.clearedAll, true);
  assert.equal(resetCount, 2);
  assert.equal(purMgr.read(), null);

  // App.tsx가 [authLoading, userEmail]로 reconcileRetrySessionUser를 호출하는지 검증
  const appSource = fs.readFileSync(path.join(rootDir, "src/App.tsx"), "utf8");
  assert.match(appSource, /reconcileRetrySessionUser\(\{[\s\S]*?authLoading,[\s\S]*?nextUserEmail:\s*userEmail/);
  assert.match(appSource, /\},\s*\[authLoading,\s*userEmail\]\)/);
});

test("P5-08. addActivityLog는 Supabase insert error를 검사해 boolean을 반환하며 실패 시 activityLogged를 true로 처리하지 않는다", () => {
  const appSource = fs.readFileSync(path.join(rootDir, "src/App.tsx"), "utf8");
  assert.match(appSource, /const\s*\{\s*error\s*\}\s*=\s*await supabase\.from\("activity_logs"\)\.insert\(/);
  assert.match(appSource, /if\s*\(error\)\s*\{\s*console\.error\("activity log failed",\s*error\);\s*return false;\s*\}/);
  assert.match(appSource, /if\s*\(logged\)\s*\{\s*purchaseRetryManagerRef\.current\.markActivityLogged\(purchaseRetryEntry\.requestId\);/);
  assert.match(appSource, /if\s*\(allLogsOk\)\s*\{\s*maintRetryManagerRef\.current\.markActivityLogged\(retryEntry\.requestId\);/);
});

test("P5-09. 정비 수정 화면 진입(buildMaintenanceEditData) 시 기존 품목 ID를 불필요하게 재생성하지 않는다", () => {
  let generatedCount = 0;
  const createId = () => `generated-${++generatedCount}`;

  const editData = buildMaintenanceEditData(
    {
      id: "maint-existing-1",
      date: "2026-12-16",
      warehouse: "크러셔",
      manager: "홍길동",
      title: "베어링 교체",
      detail: "",
      cost: 11000,
      items: [
        { id: "row-keep-1", item: "베어링", spec: "6205", qty: 1, price: 10000, supply: 10000, vat: 1000, total: 11000 },
        { id: "row-keep-2", item: "오일씰", spec: "35x50", qty: 1, price: 5000, supply: 5000, vat: 500, total: 5500 },
      ],
    },
    createId,
  );

  assert.equal(generatedCount, 0, "기존 item.id가 존재하면 createId()가 한 번도 호출되면 안 됩니다");
  assert.deepEqual(
    editData.items.map((item) => item.id),
    ["row-keep-1", "row-keep-2"],
  );
});

test("P5-10. 운영 사전점검 SQL의 34개 테이블 목록은 restore_erp_backup_atomic_review.sql과 정확히 일치하고 deleted_records.data를 사용한다", () => {
  const restoreSql = fs.readFileSync(
    path.join(rootDir, "supabase/review/restore_erp_backup_atomic_review.sql"),
    "utf8",
  );
  const precheckSql = fs.readFileSync(
    path.join(rootDir, "supabase/review/phase5_prod_precheck_readonly.sql"),
    "utf8",
  );
  const diagnoseSql = fs.readFileSync(
    path.join(rootDir, "supabase/review/phase5_maint_link_mismatch_diagnose_readonly.sql"),
    "utf8",
  );

  const allowedBlockMatch = restoreSql.match(/v_allowed_tables constant text\[\]\s*:=\s*array\[([\s\S]*?)\];/);
  assert.ok(allowedBlockMatch, "v_allowed_tables 정의를 찾을 수 있어야 합니다");
  const expectedTables = [...allowedBlockMatch[1].matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).sort();
  assert.equal(expectedTables.length, 34);

  const precheckBlockMatch = precheckSql.match(/FROM\s*\(\s*VALUES([\s\S]*?)\)\s*AS\s*t\(table_name\)/);
  assert.ok(precheckBlockMatch, "사전점검 SQL의 VALUES 테이블 목록을 찾을 수 있어야 합니다");
  const precheckTables = [...precheckBlockMatch[1].matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(precheckTables, expectedTables);

  // deleted_records는 payload가 아니라 data 컬럼 사용 확인
  assert.equal(precheckSql.includes("WHERE payload IS NULL"), false);
  assert.equal(precheckSql.includes("WHERE data IS NULL"), true);

  // 진단 SQL도 100% 읽기 전용 확인
  const strippedDiag = diagnoseSql
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/'(?:''|[^'])*'/g, "''");
  assert.equal(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT|REVOKE|MERGE)\b/i.test(strippedDiag), false);
});

