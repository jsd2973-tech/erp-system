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

const purchaseModelName = `.p2-purchaseModel-${pid}.mjs`;
const purchasePriceName = `.p2-purchasePrice-${pid}.mjs`;
const maintPurchaseModelName = `.p2-maintPurchaseModel-${pid}.mjs`;
const maintSaveName = `.p2-maintSave-${pid}.mjs`;
const backupCatalogName = `.p2-backupCatalog-${pid}.mjs`;
const backupAttachmentsName = `.p2-backupAttachments-${pid}.mjs`;
const backupRestoreName = `.p2-backupRestore-${pid}.mjs`;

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
const maintSaveHref = await writeTranspiled(
  new URL(maintSaveName, maintDir),
  (await readFile(new URL("maintenanceSave.ts", maintDir), "utf8"))
    .replace('from "./maintenancePurchaseModel"', `from "./${maintPurchaseModelName}"`),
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

const { createUploadSessionGuard } = await import(maintSaveHref);
const {
  BACKUP_TABLE_SPECS,
  EXCLUDED_SENSITIVE_TABLES,
  fetchBackupTableAllRows,
  fetchFullBackupSnapshot,
} = await import(backupCatalogHref);
const {
  collectAllAttachmentReferences,
  computeSafeCleanupCandidates,
  downloadBackupAttachments,
} = await import(backupAttachmentsHref);
const {
  executeRestorePlan,
  formatRestorePlanSummary,
  parseBackupJson,
  validateAndPlanRestore,
} = await import(backupRestoreHref);

test.after(async () => {
  await Promise.all(tempFiles.map((file) => unlink(file).catch(() => {})));
});

test("1. 전체 백업은 배차·운행·유류·설비·도면 등 34개 업무 테이블을 포함하고 민감 키/푸시 테이블은 제외한다", () => {
  const includedTables = new Set(BACKUP_TABLE_SPECS.map((spec) => spec.table));
  const excludedTables = new Set(EXCLUDED_SENSITIVE_TABLES.map((item) => item.table));

  assert.equal(BACKUP_TABLE_SPECS.length, 34);
  for (const required of [
    "layout_hotspots",
    "fuel_master_options",
    "fuel_records",
    "dispatch_customers",
    "dispatch_locations",
    "dispatch_items",
    "dispatch_vehicles",
    "dispatch_drivers",
    "dispatch_orders",
    "dispatch_order_vehicles",
    "dispatch_trips",
    "dispatch_trip_locations",
    "dispatch_trip_corrections",
    "maintenance_equipment_items",
    "maintenance_equipment_history",
    "maintenance_equipment_settings",
    "activity_logs",
    "deleted_records",
  ]) {
    assert.equal(includedTables.has(required), true, `${required}가 전체 백업에 포함되어야 합니다.`);
  }

  for (const secretTable of ["dispatch_push_config", "dispatch_push_devices", "dispatch_admin_users"]) {
    assert.equal(includedTables.has(secretTable), false, `${secretTable}는 일반 백업에서 제외되어야 합니다.`);
    assert.equal(excludedTables.has(secretTable), true);
  }
});

test("2. 1,000건 초과 테이블과 작업로그(300건 초과)를 보조 정렬(id)로 누락 없이 전체 조회한다", async () => {
  const totalActivityLogs = 2350;
  const activityLogRows = Array.from({ length: totalActivityLogs }, (_, i) => ({
    id: `log-${String(i + 1).padStart(5, "0")}`,
    created_at: "2026-11-11T00:00:00Z", // 동일 시각 경계
    module: "구매",
    action: "등록",
  }));

  const recordedOrders = [];
  const mockSupabase = {
    from(table) {
      const orders = [];
      return {
        select() { return this; },
        order(column, opts) {
          orders.push({ column, ascending: opts.ascending });
          return this;
        },
        range(from, to) {
          if (table === "activity_logs") {
            recordedOrders.push([...orders]);
            return Promise.resolve({ data: activityLogRows.slice(from, to + 1), error: null });
          }
          if (table === "layout_hotspots" && from === 0) {
            return Promise.resolve({ data: [{ id: "hs-1", name: "1차 크러셔", left: 10, top: 20 }], error: null });
          }
          return Promise.resolve({ data: [], error: null });
        },
      };
    },
  };

  const singleTableRows = await fetchBackupTableAllRows(mockSupabase, {
    table: "activity_logs",
    orderColumn: "created_at",
    ascending: false,
    primaryKey: "id",
  }, 1000);
  assert.equal(singleTableRows.length, 2350);
  assert.deepEqual(recordedOrders[0], [
    { column: "created_at", ascending: false },
    { column: "id", ascending: false },
  ]);

  const snapshot = await fetchFullBackupSnapshot(mockSupabase, "admin@test.local", 1000);
  assert.equal(snapshot.backup_version, "taemyung-erp-v2");
  assert.equal(snapshot.record_counts.activity_logs, 2350);
  assert.equal(snapshot.data.activity_logs.length, 2350);
  assert.equal(snapshot.record_counts.layout_hotspots, 1);
});

test("3. 첨부파일 포함 백업은 공개 첨부와 유류 비공개 스토리지(fuel-receipts)를 모두 수집하고 실패 파일 사유를 기록한다", async () => {
  const snapshotData = {
    purchases: [{ id: "p1", image_urls: ["https://demo.supabase.co/storage/v1/object/public/receipts/purchase-1.jpg"] }],
    maints: [{ id: "m1", image_urls: ["https://demo.supabase.co/storage/v1/object/public/receipts/maint-1.pdf"] }],
    card_uses: [{ id: "c1", image_url: "https://demo.supabase.co/storage/v1/object/public/receipts/card-1.jpg" }],
    fuel_records: [
      { id: "f1", receipt_path: "fuel/f1/1700000-receipt.jpg", receipt_name: "주유영수증.jpg" },
      { id: "f2", receipt_path: "fuel/f2/missing.jpg", receipt_name: "누락영수증.jpg" },
    ],
  };

  const attachments = Array.from(collectAllAttachmentReferences(snapshotData).values());
  assert.equal(attachments.length, 5);
  assert.equal(attachments.filter((a) => a.kind === "private-storage" && a.bucket === "fuel-receipts").length, 2);

  const writtenFiles = new Map();
  const result = await downloadBackupAttachments({
    attachments,
    fetchPublicBlob: async (url) => {
      if (url.includes("maint-1.pdf")) throw new Error("HTTP 404");
      return new Blob(["public-content"]);
    },
    downloadPrivateBlob: async (bucket, path) => {
      assert.equal(bucket, "fuel-receipts");
      if (path.includes("missing.jpg")) throw new Error("Object not found");
      return new Blob(["private-fuel-receipt"]);
    },
    writeFile: async (fileName, blob) => {
      writtenFiles.set(fileName, blob.size);
    },
  });

  assert.equal(result.savedCount, 3);
  assert.equal(result.failedCount, 2);
  assert.equal(result.failedFiles.length, 2);
  assert.equal(result.failedFiles[0].error, "HTTP 404");
  assert.equal(result.failedFiles[1].bucket, "fuel-receipts");
  assert.equal(result.failedFiles[1].error, "Object not found");
  assert.equal(writtenFiles.size, 3);
});

test("4. 기존 v1 JSON 백업 호환성을 유지하고 테이블별 예상 변경(신규/덮어쓰기) 건수를 정확히 계산한다", () => {
  const legacyV1Json = JSON.stringify({
    backup_version: "taemyung-erp-v1",
    data: {
      groups: [{ id: "g1", code: "01", name: "파쇄라인" }],
      permits: [{ id: "pm1", company: "태명", permit_name: "골재채취업", expiry_date: "2027-01-01" }],
      cardUses: [{ id: "c1", date: "2026-11-10", place: "주유소", amount: 50000 }],
      purchases: [
        {
          id: "p1",
          date: "2026-11-10",
          vendor: "태명부품",
          warehouse: "파쇄라인 / 1호기",
          rows: [{ id: "pr1", item: "베어링", spec: "6204", qty: 5, price: 10000, supply: 50000, vat: 5000, total: 55000 }],
          supplyTotal: 50000,
          vatTotal: 5000,
          total: 55000,
          receiptStatus: "received",
          receivedDate: "2026-11-10",
        },
        {
          id: "p2",
          date: "2026-11-11",
          vendor: "신규거래처",
          warehouse: "파쇄라인 / 1호기",
          rows: [{ id: "pr2", item: "벨트", spec: "B-60", qty: 2, price: 20000, supply: 40000, vat: 4000, total: 44000 }],
          supplyTotal: 40000,
          vatTotal: 4000,
          total: 44000,
        },
      ],
    },
  });

  const parsed = parseBackupJson(legacyV1Json);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.tables.has("warehouse_groups"), true);
  assert.equal(parsed.tables.has("permit_renewals"), true);
  assert.equal(parsed.tables.has("card_uses"), true);

  const plan = validateAndPlanRestore({
    parsedTables: parsed.tables,
    existingIdsByTable: {
      warehouse_groups: new Set(["g1"]),
      purchases: new Set(["p1"]),
    },
  });

  assert.equal(plan.valid, true);
  assert.equal(plan.totalRows, 5);
  assert.equal(plan.totalOverwrites, 2); // g1, p1
  assert.equal(plan.totalInserts, 3); // pm1, c1, p2
  const summary = formatRestorePlanSummary(plan);
  assert.match(summary, /신규 3건/);
  assert.match(summary, /기존 덮어쓰기 2건/);
});

test("5. 복구 사전 검증은 중복 ID·제약조건 위반·참조 누락·연결 수량 초과를 DB 쓰기 전에 차단하고 부분 실패 시 내역을 보고한다", async () => {
  const brokenBackup = parseBackupJson(JSON.stringify({
    backup_version: "taemyung-erp-v2",
    data: {
      vendors: [
        { id: "v1", code: "001", name: "A" },
        { id: "v1", code: "002", name: "B" }, // 중복 ID
      ],
      purchases: [
        {
          id: "p1",
          date: "2026-11-10",
          vendor: "A",
          warehouse: "1호기",
          rows: [{ id: "pr1", item: "유압유", spec: "드럼", qty: 0.3, price: 100000, supply: 30000, vat: 3000, total: 33000 }],
          receipt_status: "received",
          received_date: "", // check 제약 위반
        },
      ],
      maints: [{ id: "m1", date: "2026-11-11", warehouse: "1호기", title: "정비" }],
      maintenance_purchase_links: [
        { id: "l1", maintenance_id: "m1", maintenance_row_id: "mr1", purchase_id: "p1", purchase_row_id: "pr1", item_name: "유압유", used_qty: 0.2 },
        { id: "l2", maintenance_id: "m1", maintenance_row_id: "mr2", purchase_id: "p1", purchase_row_id: "pr1", item_name: "유압유", used_qty: 0.2 }, // 0.4 > 0.3 초과
      ],
      dispatch_trips: [
        { id: "t1", order_id: "missing-order-id", status: "완료" }, // 존재하지 않는 배차 참조
      ],
    },
  }));
  assert.equal(brokenBackup.ok, true);

  const invalidPlan = validateAndPlanRestore({
    parsedTables: brokenBackup.tables,
    existingIdsByTable: {},
  });
  assert.equal(invalidPlan.valid, false);
  assert.equal(invalidPlan.errors.some((e) => e.table === "vendors" && e.message.includes("중복된 ID")), true);
  assert.equal(invalidPlan.errors.some((e) => e.table === "purchases" && e.message.includes("수취일")), true);
  assert.equal(invalidPlan.errors.some((e) => e.table === "dispatch_trips" && e.message.includes("배차지시")), true);

  let upsertCalled = 0;
  const blockedExec = await executeRestorePlan({
    plan: invalidPlan,
    callerIsAdmin: true,
    allowNonAtomicFallback: true,
    upsertTableRows: async () => {
      upsertCalled += 1;
      return null;
    },
  });
  assert.equal(blockedExec.ok, false);
  assert.equal(upsertCalled, 0); // 사전 검증 실패 시 DB 쓰기 0회

  // 정상 계획 실행 중 2번째 테이블에서 런타임 실패 시 반영 완료 테이블과 실패 테이블을 명확히 보고
  const validBackup = parseBackupJson(JSON.stringify({
    data: {
      vendors: [{ id: "v1", name: "거래처" }],
      items: [{ id: "i1", name: "품목" }],
    },
  }));
  const validPlan = validateAndPlanRestore({ parsedTables: validBackup.tables, existingIdsByTable: {} });
  assert.equal(validPlan.valid, true);
  const partialExec = await executeRestorePlan({
    plan: validPlan,
    callerIsAdmin: true,
    allowNonAtomicFallback: true,
    upsertTableRows: async (table) => (table === "items" ? { message: "rls violation" } : null),
  });
  assert.equal(partialExec.ok, false);
  assert.equal(partialExec.appliedTables.length, 1);
  assert.equal(partialExec.appliedTables[0].table, "vendors");
  assert.equal(partialExec.failedTable?.table, "items");
});

test("6. 미사용 첨부파일 정리는 휴지통·과거·현재 사용 파일과 7일 이내·불확실한 파일·유류 비공개 버킷을 삭제 후보에서 보호한다", () => {
  const nowMs = Date.parse("2026-11-20T00:00:00Z");
  const oldDate = "2026-11-01T00:00:00Z";
  const recentDate = "2026-11-18T00:00:00Z";

  const snapshotData = {
    purchases: [{ id: "p1", image_urls: ["https://demo.supabase.co/storage/v1/object/public/receipts/active.jpg"] }],
    deleted_records: [
      {
        id: "del-1",
        record_data: {
          image_urls: ["https://demo.supabase.co/storage/v1/object/public/receipts/in-trash.jpg"],
        },
      },
    ],
    fuel_records: [{ id: "f1", receipt_path: "fuel/f1/private.jpg" }],
  };

  const result = computeSafeCleanupCandidates({
    nowMs,
    snapshotData,
    storageObjects: [
      { bucket: "receipts", path: "active.jpg", size: 100, createdAt: oldDate }, // 현재 사용 중
      { bucket: "receipts", path: "in-trash.jpg", size: 200, createdAt: oldDate }, // 휴지통 참조 중
      { bucket: "receipts", path: "recent-orphan.jpg", size: 300, createdAt: recentDate }, // 7일 이내
      { bucket: "receipts", path: "uncertain-date.jpg", size: 400, createdAt: "" }, // 시각 불확실
      { bucket: "fuel-receipts", path: "fuel/f2/unreferenced.jpg", size: 500, createdAt: oldDate }, // 비공개 버킷 보호
      { bucket: "receipts", path: "truly-unused-old.jpg", size: 600, createdAt: oldDate }, // 유일한 정리 후보
    ],
  });

  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].path, "truly-unused-old.jpg");
  assert.equal(result.referenced, 2); // active.jpg, in-trash.jpg
  assert.equal(result.skippedUncertain, 3); // recent, uncertain-date, fuel-receipts
});

test("7. 1차 잔여 보완: 정비 첨부파일 업로드 도중 다른 정비로 전환하면 완료된 이전 업로드 URL이 혼입되지 않는다", async () => {
  const guard = createUploadSessionGuard();
  let formImageUrls = ["https://storage.example/receipts/old-a.jpg"];

  let resolveUpload;
  const slowUpload = new Promise((resolve) => { resolveUpload = resolve; });

  const capturedVersion = guard.capture();
  const uploadTask = (async () => {
    const urls = await slowUpload;
    if (!guard.isCurrent(capturedVersion)) return [];
    formImageUrls = [...formImageUrls, ...urls];
    return urls;
  })();

  // 업로드가 진행 중일 때 사용자가 다른 정비로 전환(invalidate + 새 폼 로드)
  guard.invalidate();
  formImageUrls = ["https://storage.example/receipts/new-b.jpg"];

  // 이전 업로드가 뒤늦게 완료됨
  resolveUpload(["https://storage.example/receipts/stale-uploaded.jpg"]);
  const returned = await uploadTask;

  assert.deepEqual(returned, []);
  assert.deepEqual(formImageUrls, ["https://storage.example/receipts/new-b.jpg"]);
});
