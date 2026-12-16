import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const rootDir = process.cwd();
const createdFiles = [];

const transpileToMjs = (relativePath, replacements = []) => {
  const sourcePath = path.join(rootDir, relativePath);
  const source = fs.readFileSync(sourcePath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: sourcePath,
  });
  let finalCode = outputText;
  for (const [from, to] of replacements) {
    finalCode = finalCode.replaceAll(from, to);
  }
  const outPath = path.join(
    path.dirname(sourcePath),
    `${path.basename(relativePath, ".ts")}.phase2final.tmp.mjs`,
  );
  fs.writeFileSync(outPath, finalCode, "utf8");
  createdFiles.push(outPath);
  return outPath;
};

const purchaseModelPath = transpileToMjs("src/features/purchase/purchaseModel.ts");
const purchasePricePath = transpileToMjs("src/features/purchase/purchasePriceHistory.ts", [
  ["./purchaseModel", `./${path.basename(purchaseModelPath)}`],
]);
const maintPurchasePath = transpileToMjs("src/features/maintenance/maintenancePurchaseModel.ts", [
  ["../purchase/purchaseModel", `./${path.relative(path.join(rootDir, "src/features/maintenance"), purchaseModelPath).replaceAll("\\", "/")}`],
  ["../purchase/purchasePriceHistory", `./${path.relative(path.join(rootDir, "src/features/maintenance"), purchasePricePath).replaceAll("\\", "/")}`],
]);
const backupCatalogPath = transpileToMjs("src/features/backup/backupCatalog.ts", [
  ["../purchase/purchaseModel", `./${path.relative(path.join(rootDir, "src/features/backup"), purchaseModelPath).replaceAll("\\", "/")}`],
]);
const backupRestorePath = transpileToMjs("src/features/backup/backupRestore.ts", [
  ["../maintenance/maintenancePurchaseModel", `./${path.relative(path.join(rootDir, "src/features/backup"), maintPurchasePath).replaceAll("\\", "/")}`],
  ["../purchase/purchaseModel", `./${path.relative(path.join(rootDir, "src/features/backup"), purchaseModelPath).replaceAll("\\", "/")}`],
  ["./backupCatalog", `./${path.basename(backupCatalogPath)}`],
]);
const backupAttachmentsPath = transpileToMjs("src/features/backup/backupAttachments.ts");

const { BACKUP_TABLE_SPECS, fetchBackupTableAllRows } = await import(pathToFileURL(backupCatalogPath).href);
const {
  parseBackupJson,
  validateAndPlanRestore,
  executeRestorePlan,
} = await import(pathToFileURL(backupRestorePath).href);
const {
  computeBlobSha256,
  parseAttachmentManifestJson,
  prepareAttachmentRestorePreview,
  formatAttachmentRestoreConfirmation,
  checkStorageObjectExists,
  restoreBackupAttachments,
} = await import(pathToFileURL(backupAttachmentsPath).href);

test.after(() => {
  for (const file of createdFiles) {
    try {
      fs.unlinkSync(file);
    } catch {
      // ignore cleanup errors
    }
  }
});

test("F01. dispatch_trip_corrections 정렬 컬럼이 corrected_at으로 설정되고 실제 조회 쿼리도 corrected_at을 사용한다", async () => {
  const spec = BACKUP_TABLE_SPECS.find((item) => item.table === "dispatch_trip_corrections");
  assert.ok(spec);
  assert.equal(spec.orderColumn, "corrected_at");
  assert.equal(spec.primaryKey, "id");

  const recordedOrders = [];
  const mockSupabase = {
    from(table) {
      assert.equal(table, "dispatch_trip_corrections");
      return {
        select() {
          return this;
        },
        order(column, opts) {
          recordedOrders.push({ column, ascending: opts.ascending });
          return this;
        },
        async range() {
          return {
            data: [{ id: "corr-1", trip_id: "trip-1", corrected_at: "2026-12-01T00:00:00Z" }],
            count: 1,
            error: null,
          };
        },
      };
    },
  };

  const rows = await fetchBackupTableAllRows(mockSupabase, spec, 1000);
  assert.equal(rows.length, 1);
  assert.deepEqual(recordedOrders, [
    { column: "corrected_at", ascending: false },
    { column: "id", ascending: false },
  ]);
});

test("F02. 복구 RPC가 error=null이어도 data.ok !== true이면 정상 완료로 처리하지 않는다", async () => {
  const parsed = parseBackupJson(JSON.stringify({ data: { vendors: [{ id: "v1", name: "태명" }] } }));
  const plan = validateAndPlanRestore({ parsedTables: parsed.tables, existingRowsByTable: {} });

  const nullDataResult = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    rpcRestoreAtomic: async () => ({ data: null, error: null }),
  });
  assert.equal(nullDataResult.ok, false);
  assert.equal(nullDataResult.outcomeUnknown, true);
  assert.match(nullDataResult.failedTable?.error || "", /data\.ok === true/);

  const falseOkResult = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    rpcRestoreAtomic: async () => ({ data: { ok: false, applied: { vendors: 1 } }, error: null }),
  });
  assert.equal(falseOkResult.ok, false);
  assert.equal(falseOkResult.outcomeUnknown, true);
});

test("F03. 복구 RPC 응답의 테이블별 실제 반영 건수가 요청 건수와 다르면 정상 완료로 처리하지 않는다", async () => {
  const parsed = parseBackupJson(JSON.stringify({
    data: {
      vendors: [{ id: "v1", name: "태명" }],
      items: [{ id: "i1", name: "볼트" }, { id: "i2", name: "너트" }],
    },
  }));
  const plan = validateAndPlanRestore({ parsedTables: parsed.tables, existingRowsByTable: {} });

  // items 반영 건수가 2건이 아니라 1건인 경우
  const mismatchResult = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    rpcRestoreAtomic: async () => ({
      data: { ok: true, applied: { vendors: 1, items: 1 } },
      error: null,
    }),
  });
  assert.equal(mismatchResult.ok, false);
  assert.equal(mismatchResult.outcomeUnknown, true);
  assert.match(mismatchResult.failedTable?.error || "", /요청 2건 vs 실제 반영 1건/);

  // items 키가 아예 누락된 경우
  const missingKeyResult = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    rpcRestoreAtomic: async () => ({
      data: { ok: true, applied: { vendors: 1 } },
      error: null,
    }),
  });
  assert.equal(missingKeyResult.ok, false);
  assert.match(missingKeyResult.failedTable?.error || "", /반영 누락/);

  // 요청 건수와 실제 반영 건수가 정확히 일치하면 성공
  const okResult = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    rpcRestoreAtomic: async () => ({
      data: { ok: true, applied: { vendors: 1, items: 2 } },
      error: null,
    }),
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.mode, "atomic-rpc");
  assert.equal(okResult.appliedTables.length, 2);
});

test("F04. 네트워크 오류나 통신 예외 발생 시 전체 롤백으로 단정하지 않고 실제 DB 반영 여부 확인 필요를 안내한다", async () => {
  const parsed = parseBackupJson(JSON.stringify({ data: { vendors: [{ id: "v1", name: "태명" }] } }));
  const plan = validateAndPlanRestore({ parsedTables: parsed.tables, existingRowsByTable: {} });

  const fetchErrResult = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    rpcRestoreAtomic: async () => ({
      data: null,
      error: { message: "TypeError: Failed to fetch", status: 504 },
    }),
  });
  assert.equal(fetchErrResult.ok, false);
  assert.equal(fetchErrResult.outcomeUnknown, true);
  assert.match(fetchErrResult.failedTable?.error || "", /전체 롤백됐다고 단정할 수 없으므로/);
  assert.match(fetchErrResult.failedTable?.error || "", /실제 DB 반영 여부/);

  const thrownResult = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    rpcRestoreAtomic: async () => {
      throw new Error("NetworkError when attempting to fetch resource");
    },
  });
  assert.equal(thrownResult.ok, false);
  assert.equal(thrownResult.outcomeUnknown, true);
  assert.match(thrownResult.failedTable?.error || "", /실제 DB 반영 여부/);
});

test("F05. callerIsAdmin을 생략하면 기본값 false로 차단되고, RPC 미연결 시 비원자적 순차 복구가 자동 실행되지 않는다", async () => {
  const parsed = parseBackupJson(JSON.stringify({ data: { vendors: [{ id: "v1", name: "태명" }] } }));
  const plan = validateAndPlanRestore({ parsedTables: parsed.tables, existingRowsByTable: {} });

  let rpcCalls = 0;
  let upsertCalls = 0;

  // 1) callerIsAdmin 생략 → 기본값 false로 차단
  const defaultAdminBlocked = await executeRestorePlan({
    plan,
    rpcRestoreAtomic: async () => {
      rpcCalls += 1;
      return { data: { ok: true, applied: { vendors: 1 } }, error: null };
    },
  });
  assert.equal(defaultAdminBlocked.ok, false);
  assert.equal(defaultAdminBlocked.mode, "blocked");
  assert.equal(rpcCalls, 0);
  assert.match(defaultAdminBlocked.failedTable?.error || "", /관리자만/);

  // 2) callerIsAdmin=true여도 rpcRestoreAtomic 미연결 + allowNonAtomicFallback 미지정 → 차단
  const noRpcBlocked = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    upsertTableRows: async () => {
      upsertCalls += 1;
      return null;
    },
  });
  assert.equal(noRpcBlocked.ok, false);
  assert.equal(noRpcBlocked.mode, "blocked");
  assert.equal(upsertCalls, 0);
  assert.match(noRpcBlocked.failedTable?.error || "", /원자적 복구 RPC/);
});

test("F06. 첨부파일 원본 복구 미리보기·확인문구·기존파일 확인·실패 재시도가 비공개 유류 권한과 덮어쓰기 방지를 유지한다", async () => {
  const validReceiptBlob = new Blob(["receipt-ok"], { type: "image/jpeg" });
  const validFuelBlob = new Blob(["fuel-private-ok"], { type: "image/jpeg" });
  const corruptedBlob = new Blob(["tampered"], { type: "image/jpeg" });

  const receiptHash = await computeBlobSha256(validReceiptBlob);
  const fuelHash = await computeBlobSha256(validFuelBlob);
  const originalCorruptHash = await computeBlobSha256(new Blob(["original"], { type: "image/jpeg" }));

  const manifestRaw = JSON.stringify({
    exported_at: "2026-12-16T00:00:00Z",
    files: [
      {
        file_name: "attachments/r1.jpg",
        bucket: "receipts",
        storage_path: "2026/r1.jpg",
        original_url: "https://demo.supabase.co/storage/v1/object/public/receipts/2026/r1.jpg",
        references: ["data.purchases[0].image_urls[0]"],
        size_bytes: validReceiptBlob.size,
        sha256: receiptHash,
        status: "saved",
      },
      {
        file_name: "attachments/fuel_f1.jpg",
        bucket: "fuel-receipts",
        storage_path: "fuel/f1/private.jpg",
        original_url: "supabase://fuel-receipts/fuel/f1/private.jpg",
        references: ["data.fuel_records[0].receipt_path"],
        size_bytes: validFuelBlob.size,
        sha256: fuelHash,
        status: "saved",
      },
      {
        file_name: "attachments/corrupt.jpg",
        bucket: "receipts",
        storage_path: "2026/corrupt.jpg",
        original_url: "",
        references: [],
        size_bytes: corruptedBlob.size,
        sha256: originalCorruptHash,
        status: "saved",
      },
      {
        file_name: "attachments/missing.jpg",
        bucket: "purchase-photos",
        storage_path: "2026/missing.jpg",
        original_url: "",
        references: [],
        size_bytes: 100,
        status: "saved",
      },
    ],
  });

  const parsedManifest = parseAttachmentManifestJson(manifestRaw);
  assert.equal(parsedManifest.ok, true);

  const localMap = new Map([
    ["attachments/r1.jpg", validReceiptBlob],
    ["attachments/fuel_f1.jpg", validFuelBlob],
    ["attachments/corrupt.jpg", corruptedBlob],
  ]);

  const preview = await prepareAttachmentRestorePreview({
    folderName: "ERP_첨부포함백업_20261216",
    exportedAt: parsedManifest.exportedAt,
    manifestFiles: parsedManifest.files,
    readLocalBlob: async (name) => localMap.get(name) || null,
  });

  assert.equal(preview.readyCount, 2);
  assert.equal(preview.issueCount, 2);
  assert.equal(preview.privateFuelCount, 1);

  const confirmText = formatAttachmentRestoreConfirmation(preview, (b) => `${b}B`);
  assert.match(confirmText, /fuel-receipts: 1개 \(비공개 버킷 권한 유지\)/);
  assert.match(confirmText, /덮어쓰지 않고 건너뛰며/);

  // checkStorageObjectExists: 2026/r1.jpg는 이미 존재, fuel/f1/private.jpg는 미존재
  const existsReceipt = await checkStorageObjectExists({
    storagePath: "2026/r1.jpg",
    listFolder: async (dirPath) => ({
      data: dirPath === "2026" ? [{ name: "r1.jpg" }] : [],
      error: null,
    }),
  });
  const existsFuel = await checkStorageObjectExists({
    storagePath: "fuel/f1/private.jpg",
    listFolder: async () => ({ data: [], error: null }),
  });
  assert.equal(existsReceipt, true);
  assert.equal(existsFuel, false);

  // 복구 실행: 기존 r1.jpg 건너뜀, 비공개 fuel/f1/private.jpg는 1차 실패 후 재시도 성공
  let fuelAttempt = 0;
  const uploadedOptions = [];
  const firstRun = await restoreBackupAttachments({
    manifestFiles: preview.readyEntries,
    readLocalBlob: async (name) => localMap.get(name) || null,
    checkRemoteExists: async (bucket, storagePath) => bucket === "receipts" && storagePath === "2026/r1.jpg",
    uploadToStorage: async (bucket, storagePath, _blob, options) => {
      uploadedOptions.push({ bucket, storagePath, upsert: options.upsert });
      if (bucket === "fuel-receipts") {
        fuelAttempt += 1;
        if (fuelAttempt === 1) return { error: { message: "temporary network error" } };
      }
      return { error: null };
    },
  });
  assert.equal(firstRun.skippedExistingCount, 1);
  assert.equal(firstRun.failedCount, 1);
  assert.deepEqual(firstRun.retryableKeys, ["fuel-receipts/fuel/f1/private.jpg"]);

  const retryRun = await restoreBackupAttachments({
    manifestFiles: preview.readyEntries,
    readLocalBlob: async (name) => localMap.get(name) || null,
    checkRemoteExists: async () => false,
    uploadToStorage: async (bucket, storagePath, _blob, options) => {
      uploadedOptions.push({ bucket, storagePath, upsert: options.upsert });
      return { error: null };
    },
    retryOnlyKeys: new Set(firstRun.retryableKeys),
  });
  assert.equal(retryRun.restoredCount, 1);
  assert.equal(retryRun.failedCount, 0);
  assert.equal(uploadedOptions.every((o) => o.upsert === false), true);
  assert.equal(uploadedOptions.some((o) => o.bucket === "fuel-receipts" && o.storagePath === "fuel/f1/private.jpg"), true);
});

test("F07. 검토용 원자적 복구 SQL 초안은 미구현 테이블의 조용한 성공을 예외(0A000)로 차단하고 반영 건수를 검증한다", () => {
  const sqlPath = path.join(rootDir, "supabase/review/restore_erp_backup_atomic_review.sql");
  const sql = fs.readFileSync(sqlPath, "utf8");

  assert.match(sql, /v_implemented_tables\s+constant\s+text\[\]/);
  assert.match(sql, /not\s*\(v_key\s*=\s*any\(v_implemented_tables\)\)/);
  assert.match(sql, /using\s+errcode\s*=\s*'0A000'/);
  assert.match(sql, /restored row count mismatch for table/);
});
