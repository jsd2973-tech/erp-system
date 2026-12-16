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
    `${path.basename(relativePath, ".ts")}.phase3.tmp.mjs`,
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

const {
  ALLOWED_TRASH_SOURCE_TABLES,
  hasExcessiveDecimalScale,
  parseBackupJson,
  validateAndPlanRestore,
} = await import(pathToFileURL(backupRestorePath).href);

test.after(() => {
  for (const file of createdFiles) {
    try {
      fs.unlinkSync(file);
    } catch {
      // ignore cleanup
    }
  }
});

test("P3-01. numeric(14,3) 소수점 3자리 초과 수량(0.1234)을 사전 차단하고 0.1+0.2=0.3은 허용한다", () => {
  assert.equal(hasExcessiveDecimalScale(0.1), false);
  assert.equal(hasExcessiveDecimalScale("0.123"), false);
  assert.equal(hasExcessiveDecimalScale("0.1230"), false);
  assert.equal(hasExcessiveDecimalScale("0.1234"), true);

  const badParsed = parseBackupJson(JSON.stringify({
    data: {
      purchases: [{ id: "p1", date: "2026-12-01", rows: [{ id: "pr1", item: "볼트", qty: 1.1234 }] }],
    },
  }));
  const badPlan = validateAndPlanRestore({ parsedTables: badParsed.tables, existingRowsByTable: {} });
  assert.equal(badPlan.valid, false);
  assert.match(badPlan.errors[0].message, /소수점 3자리/);
});

test("P3-02. purchases.rows 및 maints.items 내부 중복 행 ID를 사전 차단한다", () => {
  const parsed = parseBackupJson(JSON.stringify({
    data: {
      purchases: [{ id: "p1", date: "2026-12-01", rows: [{ id: "dup", qty: 1 }, { id: "dup", qty: 2 }] }],
      maints: [{ id: "m1", date: "2026-12-01", items: [{ id: "mdup", qty: 1 }, { id: "mdup", qty: 1 }] }],
    },
  }));
  const plan = validateAndPlanRestore({ parsedTables: parsed.tables, existingRowsByTable: {} });
  assert.equal(plan.valid, false);
  assert.equal(plan.errors.some((e) => e.table === "purchases" && e.code === "duplicate-id"), true);
  assert.equal(plan.errors.some((e) => e.table === "maints" && e.code === "duplicate-id"), true);
});

test("P3-03. layout_hotspots 비정수 ID 및 (page,device,name) 고유키 충돌을 사전 차단한다", () => {
  const badIdParsed = parseBackupJson(JSON.stringify({
    data: {
      layout_hotspots: [{ id: "not-bigint", page: "crusher", device: "pc", name: "1호기" }],
    },
  }));
  const badIdPlan = validateAndPlanRestore({ parsedTables: badIdParsed.tables, existingRowsByTable: {} });
  assert.equal(badIdPlan.valid, false);
  assert.match(badIdPlan.errors[0].message, /양의 정수/);

  const conflictParsed = parseBackupJson(JSON.stringify({
    data: {
      layout_hotspots: [{ id: 20, page: "crusher", device: "pc", name: "1호기" }],
    },
  }));
  const conflictPlan = validateAndPlanRestore({
    parsedTables: conflictParsed.tables,
    existingRowsByTable: {
      layout_hotspots: [{ id: 10, page: "crusher", device: "pc", name: "1호기" }],
    },
  });
  assert.equal(conflictPlan.valid, false);
  assert.equal(conflictPlan.errors[0].code, "unique-conflict");
});

test("P3-04. deleted_records.source_table 허용 목록 외 테이블은 사전 차단한다", () => {
  assert.equal(ALLOWED_TRASH_SOURCE_TABLES.has("purchases"), true);
  assert.equal(ALLOWED_TRASH_SOURCE_TABLES.has("dispatch_push_config"), false);

  const parsed = parseBackupJson(JSON.stringify({
    data: {
      deleted_records: [{ id: "tr-1", source_table: "dispatch_push_config", record_id: "x", data: {} }],
    },
  }));
  const plan = validateAndPlanRestore({ parsedTables: parsed.tables, existingRowsByTable: {} });
  assert.equal(plan.valid, false);
  assert.match(plan.errors[0].message, /허용 목록/);
});

test("P3-05. user_permissions 복원 시 관리자 계정이 0명이 되는 관리자 잠금을 사전 차단한다", () => {
  const lockoutParsed = parseBackupJson(JSON.stringify({
    data: {
      user_permissions: [{ id: "u1", email: "admin@tm.co.kr", role: "field" }],
    },
  }));
  const lockoutPlan = validateAndPlanRestore({
    parsedTables: lockoutParsed.tables,
    existingRowsByTable: {
      user_permissions: [{ id: "u1", email: "admin@tm.co.kr", role: "admin" }],
    },
  });
  assert.equal(lockoutPlan.valid, false);
  assert.equal(lockoutPlan.errors.some((e) => e.table === "user_permissions" && e.code === "permission"), true);
  assert.equal(lockoutPlan.warnings.some((w) => w.table === "user_permissions"), true);
});

test("P3-06. dispatch_vehicles 공백 제거 정규화 및 활성 dispatch_drivers 차량 중복 배정을 사전 차단한다", () => {
  const parsed = parseBackupJson(JSON.stringify({
    data: {
      dispatch_vehicles: [{ id: "v2", vehicle_number: "충남 80 아 1234" }],
      dispatch_drivers: [{ id: "d2", name: "기사2", active: true, assigned_vehicle_id: "v1" }],
    },
  }));
  const plan = validateAndPlanRestore({
    parsedTables: parsed.tables,
    existingRowsByTable: {
      dispatch_vehicles: [{ id: "v1", vehicle_number: "충남80아1234" }],
      dispatch_drivers: [{ id: "d1", name: "기사1", active: true, assigned_vehicle_id: "v1" }],
    },
  });
  assert.equal(plan.valid, false);
  assert.equal(plan.errors.some((e) => e.table === "dispatch_vehicles" && e.code === "unique-conflict"), true);
  assert.equal(plan.errors.some((e) => e.table === "dispatch_drivers" && e.code === "unique-conflict"), true);
});
