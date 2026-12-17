import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const rootDir = process.cwd();
const createdFiles = [];

const transpileToMjs = (relativePath, rewrites = []) => {
  const sourcePath = path.join(rootDir, relativePath);
  let source = fs.readFileSync(sourcePath, "utf8");
  for (const [from, to] of rewrites) {
    source = source.replace(from, to);
  }
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: sourcePath,
  });
  const outPath = path.join(
    path.dirname(sourcePath),
    `${path.basename(relativePath, ".ts")}.phase6.${process.pid}.tmp.mjs`,
  );
  fs.writeFileSync(outPath, outputText, "utf8");
  createdFiles.push(outPath);
  return outPath;
};

const fuelModelPath = transpileToMjs("src/features/fuel/fuelModel.ts");
const cardOcrPath = transpileToMjs("src/features/card/receiptOcr.ts");
const fuelReceiptOcrPath = transpileToMjs("src/features/fuel/fuelReceiptOcr.ts", [
  ['from "../card/receiptOcr.js"', `from "../card/${path.basename(cardOcrPath)}"`],
]);
const dispatchUtilsPath = transpileToMjs("src/features/dispatch/dispatchUtils.ts");
const transportResultsPath = transpileToMjs("src/features/dispatch/transportResults.ts", [
  ['from "./dispatchUtils"', `from "./${path.basename(dispatchUtilsPath)}"`],
]);
const dispatchModelPath = transpileToMjs("src/features/dispatch/dispatchModel.ts", [
  ['from "./dispatchUtils"', `from "./${path.basename(dispatchUtilsPath)}"`],
]);
const dispatchServicePath = transpileToMjs("src/features/dispatch/dispatchService.ts");
const maintModelPath = transpileToMjs("src/features/maintenance/maintenanceModel.ts");
const receiptOcrApiPath = transpileToMjs("api/receipt-ocr.ts", [
  ['from "../src/features/card/receiptOcr.js"', `from "../src/features/card/${path.basename(cardOcrPath)}"`],
  ['from "../src/features/fuel/fuelReceiptOcr.js"', `from "../src/features/fuel/${path.basename(fuelReceiptOcrPath)}"`],
]);
const g2bApiPath = transpileToMjs("api/g2b.ts");
const lhApiPath = transpileToMjs("api/lh.ts");

const fuelModel = await import(pathToFileURL(fuelModelPath).href);
const fuelReceiptOcr = await import(pathToFileURL(fuelReceiptOcrPath).href);
const transportResults = await import(pathToFileURL(transportResultsPath).href);
const dispatchModel = await import(pathToFileURL(dispatchModelPath).href);
const dispatchService = await import(pathToFileURL(dispatchServicePath).href);
const maintModel = await import(pathToFileURL(maintModelPath).href);
const receiptOcrApi = await import(pathToFileURL(receiptOcrApiPath).href);
const g2bApi = await import(pathToFileURL(g2bApiPath).href);
const lhApi = await import(pathToFileURL(lhApiPath).href);

test.after(() => {
  for (const file of createdFiles) {
    try {
      fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }
});

test("P6-01. 유류 단가 부가세 포함/별도 구분 및 합계만 입력 시 공급가액·부가세 역산이 일치한다", () => {
  // 부가세 별도 단가 (기존 기본값 유지)
  assert.deepEqual(fuelModel.calculateFuelAmounts(100, 1500, "exclusive"), {
    supply: 150000,
    vat: 15000,
    total: 165000,
  });

  // 부가세 포함 주유소 표시단가 (이중 부가세 방지)
  assert.deepEqual(fuelModel.calculateFuelAmounts(100, 1650, "inclusive"), {
    supply: 150000,
    vat: 15000,
    total: 165000,
  });

  // OCR 저장 이력으로부터 VAT 포함 단가 자동 추론
  assert.equal(
    fuelModel.inferFuelUnitPriceVatMode({ quantity: 100, unit_price: 1650, supply_amount: 150000, total_amount: 165000 }),
    "inclusive",
  );
  assert.equal(
    fuelModel.inferFuelUnitPriceVatMode({ quantity: 100, unit_price: 1500, supply_amount: 150000, total_amount: 165000 }),
    "exclusive",
  );

  // 합계금액만 직접 입력 시 supply + vat === total 보장
  const totalOnly = fuelModel.resolveFuelEntryAmounts({
    quantity: 30,
    unitPrice: 1650,
    vatMode: "exclusive",
    totalText: "50,000",
  });
  assert.equal(totalOnly.total, 50000);
  assert.equal(totalOnly.supply + totalOnly.vat, 50000);
});

test("P6-02. 유류 OCR contextQuantityForUnitPrice는 유가 변동 시 임의 소수 수량을 조작하지 않는다", () => {
  // 유가 변동(실제 1700원인데 직전 저장 단가 1650원) -> 50000 / 1650 = 30.30303... -> 조작 차단!
  const priceChanged = fuelReceiptOcr.reconcileFuelReceiptOcr(
    { totalAmount: 50000, quantity: undefined, unitPrice: undefined },
    [1650],
  );
  assert.equal(priceChanged.quantity, undefined);

  // 정확한 2자리/정수 나눗셈 (324,000 / 1,800 = 180)은 기존처럼 복원 허용
  const exactMatch = fuelReceiptOcr.reconcileFuelReceiptOcr(
    { supplyAmount: 324000, quantity: 170, unitPrice: 0 },
    [1800],
  );
  assert.equal(exactMatch.quantity, 180);
  assert.equal(exactMatch.unitPrice, 1800);
});

test("P6-03. 유류 엑셀 임포트는 동일 일자·차량·금액 2회 주유를 서로 다른 결정적 지문으로 보존하며 재업로드 시 중복을 방지한다", () => {
  const source = fs.readFileSync(path.join(rootDir, "src/features/fuel/fuelImport.ts"), "utf8");
  assert.match(source, /const occurrenceCounts = new Map<string, number>\(\)/);
  assert.match(source, /occurrence === 1 \? baseFingerprint : `\$\{baseFingerprint\}\|#\$\{occurrence\}`/);

  const base = "남세종농협주유소|2026-12-16|공장|경유|88구1166|1|30|1650|45455|4545|50000";
  const fp1 = fuelModel.fingerprintFuelSource(base);
  const fp2 = fuelModel.fingerprintFuelSource(`${base}|#2`);
  const fp2Repeat = fuelModel.fingerprintFuelSource(`${base}|#2`);
  assert.notEqual(fp1, fp2);
  assert.equal(fp2, fp2Repeat);
});

test("P6-04. 취소·휴지통 배차의 완료 운행은 운송실적과 대시보드 KPI에서 제외되고, buildDailySummary는 실제 최신 활동을 반환한다", () => {
  const orders = [
    { id: "o-active", dispatch_date: "2026-12-16", vendor_id: "v1", vendor_name: "A사", item_id: "i1", item_name: "골재", status: "진행중", deleted_at: null },
    { id: "o-cancel", dispatch_date: "2026-12-16", vendor_id: "v2", vendor_name: "B사", item_id: "i1", item_name: "골재", status: "취소", deleted_at: null },
    { id: "o-trash", dispatch_date: "2026-12-16", vendor_id: "v3", vendor_name: "C사", item_id: "i1", item_name: "골재", status: "완료", deleted_at: "2026-12-16T10:00:00Z" },
  ];
  const trips = [
    { id: "t1", dispatch_order_id: "o-active", vehicle_id: "veh1", driver_id: "d1", trip_no: 1, status: "완료", actual_volume: 15, created_at: "2026-12-16T00:00:00Z", loading_completed_at: "2026-12-16T00:30:00Z", unloading_completed_at: "2026-12-16T01:00:00Z" },
    { id: "t1", dispatch_order_id: "o-active", vehicle_id: "veh1", driver_id: "d1", trip_no: 1, status: "완료", actual_volume: 15, created_at: "2026-12-16T00:00:00Z", loading_completed_at: "2026-12-16T00:30:00Z", unloading_completed_at: "2026-12-16T01:00:00Z" },
    { id: "t2", dispatch_order_id: "o-cancel", vehicle_id: "veh2", driver_id: "d2", trip_no: 1, status: "완료", actual_volume: 20, created_at: "2026-12-16T00:00:00Z", loading_completed_at: "2026-12-16T00:30:00Z", unloading_completed_at: "2026-12-16T01:30:00Z" },
    { id: "t3", dispatch_order_id: "o-trash", vehicle_id: "veh3", driver_id: "d3", trip_no: 1, status: "완료", actual_volume: 25, created_at: "2026-12-16T00:00:00Z", loading_completed_at: "2026-12-16T00:30:00Z", unloading_completed_at: "2026-12-16T02:00:00Z" },
  ];

  const result = transportResults.summarizeResults(trips, orders, "2026-12-16", "2026-12-16");
  assert.equal(result.rows.length, 1);
  assert.equal(result.volume, 15);

  const overview = dispatchModel.summarizeDispatchOverview(
    [orders[0], orders[1]],
    trips,
    "2026-12-16",
    new Set(["o-trash"]),
  );
  assert.equal(overview.actualVolumeToday, 15);
  assert.equal(overview.today, 1);

  // buildDailySummary: 1회차 하차(09:00) 후 2회차 상차(10:30) -> 최신 활동은 "상차완료"
  const daily = dispatchModel.buildDailySummary("d1", "홍길동", "88구1166", [
    { id: "trip-1", dispatch_order_id: "o1", vehicle_id: "v1", driver_id: "d1", trip_no: 1, status: "완료", actual_volume: 15, created_at: "2026-12-16T08:00:00+09:00", loading_completed_at: "2026-12-16T08:30:00+09:00", unloading_completed_at: "2026-12-16T09:00:00+09:00" },
    { id: "trip-2", dispatch_order_id: "o1", vehicle_id: "v1", driver_id: "d1", trip_no: 2, status: "진행중", actual_volume: 0, created_at: "2026-12-16T10:00:00+09:00", loading_completed_at: "2026-12-16T10:30:00+09:00", unloading_completed_at: null },
  ]);
  assert.equal(daily.lastActivityLabel, "상차완료");
  assert.equal(daily.lastActivityAt, "2026-12-16T10:30:00+09:00");
});

test("P6-05. dispatchService.fetchAllDispatchTableRows는 서버 500행 반환 한도에서도 1,250행을 누락 없이 모두 조회한다", async () => {
  const allRows = Array.from({ length: 1250 }, (_, idx) => ({ id: `row-${String(idx + 1).padStart(4, "0")}` }));
  const { data, error } = await dispatchService.fetchAllDispatchTableRows(async (from, to) => {
    const serverMax = 500;
    const end = Math.min(to + 1, from + serverMax);
    return { data: allRows.slice(from, end), error: null };
  });
  assert.equal(error, null);
  assert.equal(data.length, 1250);
});

test("P6-06. api/receipt-ocr.ts는 임의의 *.vercel.app CORS를 차단하고 사용자별 분당 호출 한도를 적용한다", () => {
  assert.equal(receiptOcrApi.isAllowedOrigin("https://taemyung-erp.vercel.app"), true);
  assert.equal(receiptOcrApi.isAllowedOrigin("https://taemyung-erp-git-fix-test.vercel.app"), true);
  assert.equal(receiptOcrApi.isAllowedOrigin("http://localhost:5173"), true);
  assert.equal(receiptOcrApi.isAllowedOrigin("https://evil-attacker.vercel.app"), false);
  assert.equal(receiptOcrApi.isAllowedOrigin("https://example.com"), false);

  receiptOcrApi.resetOcrRateLimits();
  const baseTime = 1_700_000_000_000;
  for (let i = 0; i < 20; i += 1) {
    assert.equal(receiptOcrApi.checkOcrRateLimit("user-1", baseTime + i * 100).allowed, true);
  }
  const blocked = receiptOcrApi.checkOcrRateLimit("user-1", baseTime + 5000);
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /분당 OCR 호출 한도/);
});

test("P6-07. api/g2b.ts와 api/lh.ts는 비로그인 조회를 유지하면서 IP별 과도한 호출을 제한하고 LH partial 응답은 캐시하지 않는다", () => {
  g2bApi.resetG2bRateLimits();
  lhApi.resetLhRateLimits();
  const now = 1_700_000_000_000;
  for (let i = 0; i < 30; i += 1) {
    assert.equal(g2bApi.checkG2bRateLimit("1.2.3.4", now + i * 10).allowed ?? g2bApi.checkG2bRateLimit("9.9.9.9", now + i * 10), true);
    assert.equal(lhApi.checkLhRateLimit("1.2.3.4", now + i * 10), true);
  }
  assert.equal(g2bApi.checkG2bRateLimit("1.2.3.4", now + 1000), false);
  assert.equal(lhApi.checkLhRateLimit("1.2.3.4", now + 1000), false);

  const lhSource = fs.readFileSync(path.join(rootDir, "api/lh.ts"), "utf8");
  assert.match(lhSource, /status === 200 && cacheable \? "s-maxage=300, stale-while-revalidate=600" : "no-store"/);
  assert.match(lhSource, /\}, 200, !partial\);/);
});

test("P6-08. 정비 품목 콤마 포함 금액 입력이 정상 계산되고 부가세 0원 템플릿 복사 시 0원이 유지된다", () => {
  const initial = [{ id: "m1", item: "베어링", spec: "", qty: "1,000", price: "2,500", supply: 0, vat: 0, total: 0 }];
  const updated = maintModel.updateMaintenanceItem(initial, 0, "price", "2,500");
  assert.equal(updated[0].supply, 2500000);
  assert.equal(updated[0].vat, 250000);
  assert.equal(updated[0].total, 2750000);

  const copied = maintModel.buildMaintenanceTemplateData(
    {
      id: "tpl-1",
      date: "2026-12-16",
      warehouse: "크러셔",
      manager: "담당자",
      title: "면세 정비",
      detail: "",
      cost: 100000,
      items: [{ id: "old-1", item: "면세자재", spec: "", qty: 1, price: 100000, supply: 100000, vat: 0, total: 100000 }],
    },
    () => "new-row-1",
  );
  assert.equal(copied.items[0].vat, 0);
  assert.equal(copied.items[0].total, 100000);
});

test("P6-09. App.tsx PDF Object URL 정리, 콤마 금액 파싱, 비동기 레이스 가드 및 6차 보안 검토·원복 SQL을 검증한다", () => {
  const appSource = fs.readFileSync(path.join(rootDir, "src/App.tsx"), "utf8");
  assert.equal(appSource.includes("const url = URL.createObjectURL(file);"), true);
  assert.equal(appSource.includes("openLocalPdfFile(file,"), true);
  assert.match(appSource, /revokePdfObjectUrl\(\)/);
  assert.match(appSource, /loadAllGenerationRef\.current/);

  const cardSource = fs.readFileSync(path.join(rootDir, "src/features/card/useCardModule.ts"), "utf8");
  assert.match(cardSource, /replace\(\/,\/g,\s*""\)/);

  const masterSource = fs.readFileSync(path.join(rootDir, "src/features/master-data/useMasterDataModule.ts"), "utf8");
  assert.match(masterSource, /replace\(\/,\/g,\s*""\)/);

  const reviewSql = fs.readFileSync(
    path.join(rootDir, "supabase/review/phase6_01_security_push_and_equipment_rls_review.sql"),
    "utf8",
  );
  const rollbackSql = fs.readFileSync(
    path.join(rootDir, "supabase/review/phase6_99_security_rollback_review.sql"),
    "utf8",
  );
  assert.match(reviewSql, /SECURITY DEFINER/);
  assert.match(reviewSql, /app\.erp_restore_in_progress/);
  assert.match(reviewSql, /maint_new/);
  assert.match(rollbackSql, /DROP FUNCTION IF EXISTS private\.erp_dispatch_push_recipients/);
});
