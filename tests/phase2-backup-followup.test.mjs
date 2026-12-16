import assert from "node:assert/strict";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import ts from "typescript";

const backupDir = new URL("../src/features/backup/", import.meta.url);
const purchaseDir = new URL("../src/features/purchase/", import.meta.url);
const maintDir = new URL("../src/features/maintenance/", import.meta.url);

const pid = process.pid;
const transpile = (source) => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;

const tempFiles = [];
const writeTranspiled = async (targetUrl, source) => {
  tempFiles.push(targetUrl);
  await writeFile(targetUrl, transpile(source));
  return pathToFileURL(targetUrl.pathname).href;
};

const purchaseModelName = `.p2f-purchaseModel-${pid}.mjs`;
const purchasePriceName = `.p2f-purchasePrice-${pid}.mjs`;
const maintPurchaseModelName = `.p2f-maintPurchaseModel-${pid}.mjs`;
const backupCatalogName = `.p2f-backupCatalog-${pid}.mjs`;
const backupAttachmentsName = `.p2f-backupAttachments-${pid}.mjs`;
const backupRestoreName = `.p2f-backupRestore-${pid}.mjs`;

await writeTranspiled(
  new URL(purchaseModelName, purchaseDir),
  await readFile(new URL("purchaseModel.ts", purchaseDir), "utf8"),
);
await writeTranspiled(
  new URL(purchasePriceName, purchaseDir),
  (await readFile(new URL("purchasePriceHistory.ts", purchaseDir), "utf8"))
    .replace('from "./purchaseModel"', `from "./${purchaseModelName}"`),
);
await writeTranspiled(
  new URL(maintPurchaseModelName, maintDir),
  (await readFile(new URL("maintenancePurchaseModel.ts", maintDir), "utf8"))
    .replace('from "../purchase/purchaseModel"', `from "../purchase/${purchaseModelName}"`)
    .replace('from "../purchase/purchasePriceHistory"', `from "../purchase/${purchasePriceName}"`),
);
const backupCatalogHref = await writeTranspiled(
  new URL(backupCatalogName, backupDir),
  (await readFile(new URL("backupCatalog.ts", backupDir), "utf8"))
    .replace('from "../purchase/purchaseModel"', `from "../purchase/${purchaseModelName}"`),
);
const backupAttachmentsHref = await writeTranspiled(
  new URL(backupAttachmentsName, backupDir),
  await readFile(new URL("backupAttachments.ts", backupDir), "utf8"),
);
const backupRestoreHref = await writeTranspiled(
  new URL(backupRestoreName, backupDir),
  (await readFile(new URL("backupRestore.ts", backupDir), "utf8"))
    .replace('from "../maintenance/maintenancePurchaseModel"', `from "../maintenance/${maintPurchaseModelName}"`)
    .replace('from "../purchase/purchaseModel"', `from "../purchase/${purchaseModelName}"`)
    .replace('from "./backupCatalog"', `from "./${backupCatalogName}"`),
);

const { fetchBackupTableAllRows, fetchFullBackupSnapshot } = await import(backupCatalogHref);
const {
  computeBlobSha256,
  computeSafeCleanupCandidates,
  formatCleanupConfirmation,
  restoreBackupAttachments,
} = await import(backupAttachmentsHref);
const {
  executeRestorePlan,
  parseBackupJson,
  validateAndPlanRestore,
} = await import(backupRestoreHref);

test.after(async () => {
  await Promise.all(tempFiles.map((file) => unlink(file).catch(() => {})));
});

const createCappedSupabase = ({ rowsByTable, serverCap = 1000, reportCount = true, failTable = "", overrideCount = null }) => ({
  from(table) {
    return {
      select(_cols, opts) {
        this._wantCount = opts?.count === "exact";
        return this;
      },
      order() { return this; },
      range(from, to) {
        if (table === failTable) {
          return Promise.resolve({ data: null, error: { message: `${table} db read failed` } });
        }
        const rows = rowsByTable[table] || [];
        const limit = Math.min(to - from + 1, serverCap);
        const slice = rows.slice(from, from + limit);
        const count = this._wantCount && reportCount
          ? (overrideCount !== null ? overrideCount : rows.length)
          : null;
        return Promise.resolve({ data: slice, count, error: null });
      },
    };
  },
});

test("01. 전체 1,250건 / 서버 반환 한도 500건에서도 누락 없이 1,250건 전체를 조회한다", async () => {
  const rows = Array.from({ length: 1250 }, (_, i) => ({ id: `row-${i + 1}`, date: "2026-11-10" }));
  const sb = createCappedSupabase({ rowsByTable: { purchases: rows }, serverCap: 500 });
  const result = await fetchBackupTableAllRows(sb, { table: "purchases", orderColumn: "date", ascending: false, primaryKey: "id" }, 1000);
  assert.equal(result.length, 1250);
  assert.equal(result[0].id, "row-1");
  assert.equal(result[1249].id, "row-1250");
});

test("02. 전체 2,350건 / 서버 반환 한도 1,000건에서 2,350건 전체를 조회한다", async () => {
  const rows = Array.from({ length: 2350 }, (_, i) => ({ id: `m-${i + 1}`, date: "2026-11-10" }));
  const sb = createCappedSupabase({ rowsByTable: { maints: rows }, serverCap: 1000 });
  const result = await fetchBackupTableAllRows(sb, { table: "maints", orderColumn: "date", ascending: false, primaryKey: "id" }, 1000);
  assert.equal(result.length, 2350);
});

test("03. 전체 5,250건(5,000건 이상) 조회 시 누락 없이 전체를 조회한다", async () => {
  const rows = Array.from({ length: 5250 }, (_, i) => ({ id: `log-${i + 1}`, created_at: "2026-11-11T00:00:00Z" }));
  const sb = createCappedSupabase({ rowsByTable: { activity_logs: rows }, serverCap: 500 });
  const result = await fetchBackupTableAllRows(sb, { table: "activity_logs", orderColumn: "created_at", ascending: false, primaryKey: "id" }, 1000);
  assert.equal(result.length, 5250);
});

test("04. 동일 날짜 및 동일 정렬값 경계에서도 보조 정렬(id)로 중복·누락 없이 조회한다", async () => {
  const rows = Array.from({ length: 1100 }, (_, i) => ({
    id: `same-date-${String(i + 1).padStart(4, "0")}`,
    date: "2026-11-11",
  }));
  const seenOrders = [];
  const sb = {
    from() {
      const orders = [];
      return {
        select() { return this; },
        order(col, opts) { orders.push({ col, asc: opts.ascending }); return this; },
        range(from, to) {
          seenOrders.push([...orders]);
          return Promise.resolve({ data: rows.slice(from, Math.min(to + 1, from + 500)), count: rows.length, error: null });
        },
      };
    },
  };
  const result = await fetchBackupTableAllRows(sb, { table: "purchases", orderColumn: "date", ascending: false, primaryKey: "id" }, 1000);
  assert.equal(result.length, 1100);
  assert.deepEqual(seenOrders[0], [{ col: "date", asc: false }, { col: "id", asc: false }]);
});

test("05. 서버가 range를 무시하고 동일 페이지를 반복 반환하면 무한 조회를 즉시 차단한다", async () => {
  const stuckPage = [{ id: "dup-1", date: "2026-11-10" }, { id: "dup-2", date: "2026-11-10" }];
  const sb = {
    from() {
      return {
        select() { return this; },
        order() { return this; },
        range() { return Promise.resolve({ data: stuckPage, count: null, error: null }); },
      };
    },
  };
  await assert.rejects(
    () => fetchBackupTableAllRows(sb, { table: "purchases", orderColumn: "date", ascending: false, primaryKey: "id" }, 1000),
    /중복 페이지만 반복 반환/,
  );
});

test("06. 백업 중 일부 테이블 조회 실패 시 전체 백업을 즉시 중단한다", async () => {
  const sb = createCappedSupabase({ rowsByTable: {}, failTable: "fuel_records" });
  await assert.rejects(
    () => fetchFullBackupSnapshot(sb, "admin@test.local"),
    /fuel_records 전체자료 조회 실패/,
  );
});

test("07. 백업 건수 불일치(서버 count 1,250건 vs 실제 500건) 감지 시 정상 완료를 차단한다", async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: `r-${i + 1}`, date: "2026-11-10" }));
  const sb = createCappedSupabase({ rowsByTable: { purchases: rows }, serverCap: 500, overrideCount: 1250 });
  await assert.rejects(
    () => fetchBackupTableAllRows(sb, { table: "purchases", orderColumn: "date", ascending: false, primaryKey: "id" }, 1000),
    /전체 건수 불일치/,
  );
});

test("08. 기존 v1 백업 파일(루트 평면 및 별칭 키) 복구 호환성을 유지한다", () => {
  const v1 = parseBackupJson(JSON.stringify({
    vendors: [{ id: "v1", code: "001", name: "거래처A" }],
    groups: [{ id: "g1", code: "01", name: "파쇄라인" }],
    permits: [{ id: "pm1", company: "태명", permit_name: "골재채취업", expiry_date: "2027-01-01" }],
    cardUses: [{ id: "c1", date: "2026-11-10", place: "주유소", amount: 30000 }],
  }));
  assert.equal(v1.ok, true);
  const plan = validateAndPlanRestore({ parsedTables: v1.tables, existingRowsByTable: {} });
  assert.equal(plan.valid, true);
  assert.equal(plan.totalRows, 4);
});

test("09. 신규 v2 백업 파일(도면·유류·배차 포함) 복구 호환성을 유지한다", () => {
  const v2 = parseBackupJson(JSON.stringify({
    backup_version: "taemyung-erp-v2",
    data: {
      layout_hotspots: [{ id: "hs1", page: "crusher", device: "pc", name: "1차 크러셔" }],
      fuel_master_options: [{ id: "fmo1", category: "vehicle", name: "81가1234" }],
      fuel_records: [{ id: "fr1", fuel_date: "2026-11-10", vehicle_number: "81가1234", source_fingerprint: "fp-1" }],
      dispatch_orders: [{ id: "ord1", dispatch_date: "2026-11-10" }],
      dispatch_trips: [{ id: "tr1", dispatch_order_id: "ord1", vehicle_id: "veh1", driver_id: "drv1", trip_no: 1 }],
      dispatch_vehicles: [{ id: "veh1", vehicle_number: "81가1234" }],
      dispatch_drivers: [{ id: "drv1", name: "김기사" }],
    },
  }));
  assert.equal(v2.ok, true);
  const plan = validateAndPlanRestore({ parsedTables: v2.tables, existingRowsByTable: {} });
  assert.equal(plan.valid, true);
  assert.equal(plan.totalRows, 7);
});

test("10. 기존 DB 연결(8개) + 복구 정비 연결(5개) 합계가 구매수량(10개)을 초과하면 복구를 차단한다", () => {
  const existingPurchase = {
    id: "p1", date: "2026-11-10", vendor: "태명", warehouse: "1호기",
    rows: [{ id: "pr1", item: "베어링", spec: "6204", qty: 10, price: 1000, supply: 10000, vat: 1000, total: 11000 }],
  };
  const existingMaint = { id: "m-existing", date: "2026-11-10", warehouse: "1호기", title: "기존정비", items: [{ id: "mr-ex", item: "베어링", qty: 8 }] };
  const existingLink = { id: "link-existing", maintenance_id: "m-existing", maintenance_row_id: "mr-ex", purchase_id: "p1", purchase_row_id: "pr1", item_name: "베어링", used_qty: 8 };

  const backup = parseBackupJson(JSON.stringify({
    data: {
      maints: [{ id: "m-backup", date: "2026-11-11", warehouse: "1호기", title: "복구정비", items: [{ id: "mr-bk", item: "베어링", qty: 5 }] }],
      maintenance_purchase_links: [
        { id: "link-backup", maintenance_id: "m-backup", maintenance_row_id: "mr-bk", purchase_id: "p1", purchase_row_id: "pr1", item_name: "베어링", used_qty: 5 },
      ],
    },
  }));

  const plan = validateAndPlanRestore({
    parsedTables: backup.tables,
    existingRowsByTable: {
      purchases: [existingPurchase],
      maints: [existingMaint],
      maintenance_purchase_links: [existingLink],
    },
  });
  assert.equal(plan.valid, false);
  assert.equal(plan.errors.some((e) => e.code === "quantity-exceeded" && e.message.includes("13") && e.message.includes("10")), true);
});

test("11. 기존 DB 연결 + 복구 연결 합계가 정비수량을 초과하면 복구를 차단한다", () => {
  const existingPurchase = {
    id: "p1", date: "2026-11-10", vendor: "태명", warehouse: "1호기",
    rows: [
      { id: "pr1", item: "베어링", spec: "6204", qty: 10, price: 1000, supply: 10000, vat: 1000, total: 11000 },
      { id: "pr2", item: "베어링", spec: "6204", qty: 10, price: 1000, supply: 10000, vat: 1000, total: 11000 },
    ],
  };
  const existingMaint = { id: "m1", date: "2026-11-10", warehouse: "1호기", title: "정비1", items: [{ id: "mr1", item: "베어링", qty: 4 }] };
  const existingLink = { id: "l1", maintenance_id: "m1", maintenance_row_id: "mr1", purchase_id: "p1", purchase_row_id: "pr1", item_name: "베어링", used_qty: 3 };

  const backup = parseBackupJson(JSON.stringify({
    data: {
      maintenance_purchase_links: [
        { id: "l2", maintenance_id: "m1", maintenance_row_id: "mr1", purchase_id: "p1", purchase_row_id: "pr2", item_name: "베어링", used_qty: 2 },
      ],
    },
  }));

  const plan = validateAndPlanRestore({
    parsedTables: backup.tables,
    existingRowsByTable: {
      purchases: [existingPurchase],
      maints: [existingMaint],
      maintenance_purchase_links: [existingLink],
    },
  });
  assert.equal(plan.valid, false);
  assert.equal(plan.errors.some((e) => e.code === "quantity-exceeded" && e.message.includes("정비수량")), true);
});

test("12. 동일한 기존 연결 ID를 수정(8→9)하는 경우 기존 수량과 중복 합산하지 않고 통과한다", () => {
  const existingPurchase = {
    id: "p1", date: "2026-11-10", vendor: "태명", warehouse: "1호기",
    rows: [{ id: "pr1", item: "베어링", spec: "6204", qty: 10, price: 1000, supply: 10000, vat: 1000, total: 11000 }],
  };
  const existingMaint = { id: "m1", date: "2026-11-10", warehouse: "1호기", title: "정비1", items: [{ id: "mr1", item: "베어링", qty: 9 }] };
  const existingLink = { id: "link-same", maintenance_id: "m1", maintenance_row_id: "mr1", purchase_id: "p1", purchase_row_id: "pr1", item_name: "베어링", used_qty: 8 };

  const backup = parseBackupJson(JSON.stringify({
    data: {
      maintenance_purchase_links: [
        { id: "link-same", maintenance_id: "m1", maintenance_row_id: "mr1", purchase_id: "p1", purchase_row_id: "pr1", item_name: "베어링", used_qty: 9 },
      ],
    },
  }));

  const plan = validateAndPlanRestore({
    parsedTables: backup.tables,
    existingRowsByTable: {
      purchases: [existingPurchase],
      maints: [existingMaint],
      maintenance_purchase_links: [existingLink],
    },
  });
  assert.equal(plan.valid, true);
});

test("13. 기존 DB와 다른 ID로 동일한 source_key가 충돌하면 복구를 차단하고 해결 안내를 제공한다", () => {
  const backup = parseBackupJson(JSON.stringify({
    data: {
      maintenance_equipment_items: [{ id: "eq-new", name: "크러셔", source_key: "sheet1:row5" }],
    },
  }));
  const plan = validateAndPlanRestore({
    parsedTables: backup.tables,
    existingRowsByTable: {
      maintenance_equipment_items: [{ id: "eq-existing", name: "크러셔", source_key: "sheet1:row5" }],
    },
  });
  assert.equal(plan.valid, false);
  assert.equal(plan.errors[0].code, "unique-conflict");
  assert.match(plan.errors[0].message, /source_key/);
  assert.ok(plan.errors[0].resolution);
});

test("14. 기존 DB와 다른 ID로 동일한 source_fingerprint가 충돌하면 복구를 차단한다", () => {
  const backup = parseBackupJson(JSON.stringify({
    data: {
      fuel_records: [{ id: "fuel-new", fuel_date: "2026-11-10", source_fingerprint: "fuel-abc12345" }],
    },
  }));
  const plan = validateAndPlanRestore({
    parsedTables: backup.tables,
    existingRowsByTable: {
      fuel_records: [{ id: "fuel-existing", fuel_date: "2026-11-10", source_fingerprint: "fuel-abc12345" }],
    },
  });
  assert.equal(plan.valid, false);
  assert.equal(plan.errors[0].code, "unique-conflict");
  assert.match(plan.errors[0].message, /source_fingerprint/);
});

test("15. 비원자적 순차 복구 도중 일부 테이블 저장 실패 시 반영 완료 테이블과 실패 테이블을 명확히 반환한다", async () => {
  const parsed = parseBackupJson(JSON.stringify({
    data: {
      vendors: [{ id: "v1", name: "거래처" }],
      items: [{ id: "i1", name: "품목" }],
    },
  }));
  const plan = validateAndPlanRestore({ parsedTables: parsed.tables, existingRowsByTable: {} });
  const result = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    allowNonAtomicFallback: true,
    upsertTableRows: async (table) => (table === "items" ? { message: "db error on items" } : null),
  });
  assert.equal(result.ok, false);
  assert.equal(result.mode, "sequential-upsert");
  assert.equal(result.appliedTables.length, 1);
  assert.equal(result.appliedTables[0].table, "vendors");
  assert.equal(result.failedTable?.table, "items");
});

test("16. 원자적 복구 RPC 미적용 상태(PGRST202)에서는 자동 비원자적 복구를 차단하고 DB 쓰기를 수행하지 않는다", async () => {
  const parsed = parseBackupJson(JSON.stringify({
    data: {
      vendors: [{ id: "v1", name: "거래처" }],
      items: [{ id: "i1", name: "품목" }],
    },
  }));
  const plan = validateAndPlanRestore({ parsedTables: parsed.tables, existingRowsByTable: {} });
  let fallbackCalls = 0;
  const result = await executeRestorePlan({
    plan,
    callerIsAdmin: true,
    rpcRestoreAtomic: async () => ({ error: { code: "PGRST202", message: "Could not find the function public.restore_erp_backup_atomic" } }),
    allowNonAtomicFallback: false,
    upsertTableRows: async () => { fallbackCalls += 1; return null; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.mode, "blocked");
  assert.equal(fallbackCalls, 0);
  assert.match(result.failedTable?.error || "", /원자적 복구 RPC/);
});

test("17. 존재하지 않는 외래키 참조(배차지시·운행기록·설비현황)를 사전 차단한다", () => {
  const parsed = parseBackupJson(JSON.stringify({
    data: {
      dispatch_trips: [{ id: "t1", dispatch_order_id: "missing-order", vehicle_id: "v1", driver_id: "d1", trip_no: 1 }],
      dispatch_trip_locations: [{ id: "loc1", trip_id: "missing-trip", event_type: "loading" }],
      maintenance_equipment_history: [{ id: "h1", equipment_item_id: "missing-eq" }],
    },
  }));
  const plan = validateAndPlanRestore({
    parsedTables: parsed.tables,
    existingRowsByTable: {
      maintenance_equipment_items: [{ id: "eq-real" }],
    },
  });
  assert.equal(plan.valid, false);
  assert.equal(plan.errors.filter((e) => e.code === "fk-missing").length, 3);
});

test("18. 첨부파일 복구 시 누락·크기 불일치·SHA-256 해시 불일치 손상 파일을 감지하여 업로드를 차단한다", async () => {
  const goodBlob = new Blob(["valid-image-bytes"], { type: "image/jpeg" });
  const goodHash = await computeBlobSha256(goodBlob);
  const tamperedBlob = new Blob(["tampered-image-by"], { type: "image/jpeg" }); // 동일 크기 17B지만 해시 다름

  const uploaded = [];
  const result = await restoreBackupAttachments({
    manifestFiles: [
      { file_name: "attachments/missing.jpg", bucket: "receipts", storage_path: "missing.jpg", original_url: "", references: [], size_bytes: 100, status: "saved" },
      { file_name: "attachments/wrong-size.jpg", bucket: "receipts", storage_path: "wrong-size.jpg", original_url: "", references: [], size_bytes: 999, status: "saved" },
      { file_name: "attachments/corrupted.jpg", bucket: "fuel-receipts", storage_path: "fuel/f1/corrupted.jpg", original_url: "", references: [], size_bytes: goodBlob.size, sha256: goodHash, status: "saved" },
      { file_name: "attachments/ok.jpg", bucket: "fuel-receipts", storage_path: "fuel/f1/ok.jpg", original_url: "", references: [], size_bytes: goodBlob.size, sha256: goodHash, status: "saved" },
    ],
    readLocalBlob: async (name) => {
      if (name.endsWith("missing.jpg")) return null;
      if (name.endsWith("wrong-size.jpg")) return goodBlob;
      if (name.endsWith("corrupted.jpg")) return tamperedBlob;
      return goodBlob;
    },
    checkRemoteExists: async () => false,
    uploadToStorage: async (bucket, path, _blob, opts) => {
      assert.equal(opts.upsert, false);
      uploaded.push(`${bucket}/${path}`);
      return { error: null };
    },
  });

  assert.equal(result.restoredFiles.length, 1);
  assert.deepEqual(uploaded, ["fuel-receipts/fuel/f1/ok.jpg"]);
  assert.equal(result.failedFiles.length, 3);
  assert.match(result.failedFiles[0].error || "", /누락/);
  assert.match(result.failedFiles[1].error || "", /크기 불일치/);
  assert.match(result.failedFiles[2].error || "", /SHA-256/);
});

test("19. 첨부파일 복구 시 이미 존재하는 원격 파일은 무단 덮어쓰기·중복 업로드하지 않는다", async () => {
  const blob = new Blob(["pdf-data"], { type: "application/pdf" });
  const uploadCalls = [];
  const result = await restoreBackupAttachments({
    manifestFiles: [
      { file_name: "attachments/exists.pdf", bucket: "receipts", storage_path: "exists.pdf", original_url: "", references: [], size_bytes: blob.size, status: "saved" },
      { file_name: "attachments/new.pdf", bucket: "maintenance-photos", storage_path: "new.pdf", original_url: "", references: [], size_bytes: blob.size, status: "saved" },
    ],
    readLocalBlob: async () => blob,
    checkRemoteExists: async (_b, path) => path === "exists.pdf",
    uploadToStorage: async (bucket, path, _blob, opts) => {
      assert.equal(opts.upsert, false);
      uploadCalls.push(`${bucket}/${path}`);
      return { error: null };
    },
  });

  assert.equal(result.skippedExistingFiles.length, 1);
  assert.equal(result.restoredFiles.length, 1);
  assert.deepEqual(uploadCalls, ["maintenance-photos/new.pdf"]);
});

test("20. 첨부파일 복구 중 일부 실패 시 실패 건만 선택적으로 재시도할 수 있다", async () => {
  const blob = new Blob(["audio-bytes"], { type: "audio/mp4" });
  const manifest = [
    { file_name: "attachments/a.m4a", bucket: "receipts", storage_path: "a.m4a", original_url: "", references: [], size_bytes: blob.size, status: "saved" },
    { file_name: "attachments/b.m4a", bucket: "purchase-photos", storage_path: "b.m4a", original_url: "", references: [], size_bytes: blob.size, status: "saved" },
  ];

  let attempt = 0;
  const firstRun = await restoreBackupAttachments({
    manifestFiles: manifest,
    readLocalBlob: async () => blob,
    checkRemoteExists: async () => false,
    uploadToStorage: async (_b, path) => {
      attempt += 1;
      if (path === "b.m4a" && attempt <= 2) return { error: { message: "temporary network error" } };
      return { error: null };
    },
  });

  assert.equal(firstRun.restoredFiles.length, 1);
  assert.equal(firstRun.failedFiles.length, 1);
  assert.deepEqual(firstRun.retryableKeys, ["purchase-photos/b.m4a"]);

  const retriedPaths = [];
  const retryRun = await restoreBackupAttachments({
    manifestFiles: manifest,
    retryOnlyKeys: new Set(firstRun.retryableKeys),
    readLocalBlob: async () => blob,
    checkRemoteExists: async () => false,
    uploadToStorage: async (bucket, path) => {
      retriedPaths.push(`${bucket}/${path}`);
      return { error: null };
    },
  });

  assert.equal(retryRun.restoredFiles.length, 1);
  assert.equal(retryRun.failedFiles.length, 0);
  assert.deepEqual(retriedPaths, ["purchase-photos/b.m4a"]);
});

test("21. 백업 조회가 불완전(snapshotComplete=false)한 상태에서는 첨부파일 삭제를 즉시 차단한다", () => {
  assert.throws(
    () => computeSafeCleanupCandidates({
      storageObjects: [{ bucket: "receipts", path: "old.jpg", size: 100, createdAt: "2026-01-01T00:00:00Z" }],
      snapshotData: {},
      snapshotComplete: false,
    }),
    /미사용 첨부파일 정리를 차단/,
  );
});

test("22. 미사용 첨부파일 정리는 휴지통·과거·단일/복수 URL·작성 중 초안 파일을 모두 보호하고 삭제 전 상세 목록을 표시한다", () => {
  const nowMs = Date.parse("2026-11-20T00:00:00Z");
  const oldDate = "2026-10-01T00:00:00Z";

  const result = computeSafeCleanupCandidates({
    nowMs,
    snapshotComplete: true,
    activeDraftUrls: ["https://demo.supabase.co/storage/v1/object/public/receipts/uploading-draft.jpg"],
    snapshotData: {
      card_uses: [{ id: "c1", image_url: "https://demo.supabase.co/storage/v1/object/public/receipts/single-url.jpg" }],
      purchases: [{ id: "p1", image_urls: ["https://demo.supabase.co/storage/v1/object/public/purchase-photos/multi-url.jpg"] }],
      deleted_records: [{ id: "d1", data: { image_url: "https://demo.supabase.co/storage/v1/object/public/receipts/trash-file.jpg" } }],
    },
    storageObjects: [
      { bucket: "receipts", path: "uploading-draft.jpg", size: 100, createdAt: oldDate },
      { bucket: "receipts", path: "single-url.jpg", size: 100, createdAt: oldDate },
      { bucket: "purchase-photos", path: "multi-url.jpg", size: 100, createdAt: oldDate },
      { bucket: "receipts", path: "trash-file.jpg", size: 100, createdAt: oldDate },
      { bucket: "receipts", path: "safe-to-delete.jpg", size: 2048, createdAt: oldDate },
    ],
  });

  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].path, "safe-to-delete.jpg");
  const confirmText = formatCleanupConfirmation(result.candidates, (b) => `${b}B`);
  assert.match(confirmText, /safe-to-delete\.jpg/);
  assert.match(confirmText, /2048B/);
});

test("23. 동일 백업 파일을 반복 복구해도 중복 레코드가 생성되지 않는다", async () => {
  const db = new Map();
  const raw = JSON.stringify({
    backup_version: "taemyung-erp-v2",
    data: {
      vendors: [{ id: "v1", code: "001", name: "태명" }],
      fuel_records: [{ id: "f1", fuel_date: "2026-11-10", source_fingerprint: "fp-same" }],
    },
  });

  // 1차 복구
  const p1 = parseBackupJson(raw);
  const plan1 = validateAndPlanRestore({ parsedTables: p1.tables, existingRowsByTable: {} });
  assert.equal(plan1.valid, true);
  assert.equal(plan1.totalInserts, 2);
  await executeRestorePlan({
    plan: plan1,
    callerIsAdmin: true,
    allowNonAtomicFallback: true,
    upsertTableRows: async (table, rows) => {
      rows.forEach((r) => db.set(`${table}:${r.id}`, r));
      return null;
    },
  });
  assert.equal(db.size, 2);

  // 2차 동일 백업 반복 복구
  const p2 = parseBackupJson(raw);
  const plan2 = validateAndPlanRestore({
    parsedTables: p2.tables,
    existingRowsByTable: {
      vendors: [db.get("vendors:v1")],
      fuel_records: [db.get("fuel_records:f1")],
    },
  });
  assert.equal(plan2.valid, true);
  assert.equal(plan2.totalInserts, 0);
  assert.equal(plan2.totalOverwrites, 2);
  await executeRestorePlan({
    plan: plan2,
    callerIsAdmin: true,
    allowNonAtomicFallback: true,
    upsertTableRows: async (table, rows) => {
      rows.forEach((r) => db.set(`${table}:${r.id}`, r));
      return null;
    },
  });
  assert.equal(db.size, 2);
});

test("24. 비관리자(callerIsAdmin=false)는 백업 복구를 실행할 수 없다", async () => {
  const parsed = parseBackupJson(JSON.stringify({ data: { vendors: [{ id: "v1", name: "A" }] } }));
  const plan = validateAndPlanRestore({ parsedTables: parsed.tables, existingRowsByTable: {} });
  let rpcCalled = 0;
  const result = await executeRestorePlan({
    plan,
    callerIsAdmin: false,
    rpcRestoreAtomic: async () => { rpcCalled += 1; return { error: null }; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.mode, "blocked");
  assert.equal(rpcCalled, 0);
  assert.match(result.failedTable?.error || "", /관리자만/);
});
