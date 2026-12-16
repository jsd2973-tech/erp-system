import assert from "node:assert/strict";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import ts from "typescript";

const purchaseDir = new URL("../src/features/purchase/", import.meta.url);
const maintDir = new URL("../src/features/maintenance/", import.meta.url);
const appSourcePath = new URL("../src/App.tsx", import.meta.url);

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

const purchaseModelName = `.p1-purchaseModel-${pid}.mjs`;
const purchasePriceName = `.p1-purchasePrice-${pid}.mjs`;
const purchaseServiceName = `.p1-purchaseService-${pid}.mjs`;
const maintModelName = `.p1-maintModel-${pid}.mjs`;
const maintPurchaseModelName = `.p1-maintPurchaseModel-${pid}.mjs`;
const maintSaveName = `.p1-maintSave-${pid}.mjs`;
const maintScheduleName = `.p1-maintSchedule-${pid}.mjs`;
const maintServiceName = `.p1-maintService-${pid}.mjs`;
const purchaseImportName = `.p1-purchaseImport-${pid}.mjs`;

const purchaseModelHref = await writeTranspiled(
  new URL(purchaseModelName, purchaseDir),
  await readFile(new URL("purchaseModel.ts", purchaseDir), "utf8"),
);
await writeTranspiled(
  new URL(purchasePriceName, purchaseDir),
  (await readFile(new URL("purchasePriceHistory.ts", purchaseDir), "utf8"))
    .replace('from "./purchaseModel"', `from "./${purchaseModelName}"`),
);
const purchaseServiceHref = await writeTranspiled(
  new URL(purchaseServiceName, purchaseDir),
  (await readFile(new URL("purchaseService.ts", purchaseDir), "utf8"))
    .replace('from "./purchaseModel"', `from "./${purchaseModelName}"`),
);
const maintModelHref = await writeTranspiled(
  new URL(maintModelName, maintDir),
  await readFile(new URL("maintenanceModel.ts", maintDir), "utf8"),
);
const maintPurchaseModelHref = await writeTranspiled(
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
const maintScheduleHref = await writeTranspiled(
  new URL(maintScheduleName, maintDir),
  await readFile(new URL("maintenanceSchedule.ts", maintDir), "utf8"),
);
const maintServiceHref = await writeTranspiled(
  new URL(maintServiceName, maintDir),
  await readFile(new URL("maintenanceService.ts", maintDir), "utf8"),
);
const purchaseImportHref = await writeTranspiled(
  new URL(purchaseImportName, purchaseDir),
  (await readFile(new URL("purchaseExcelImport.ts", purchaseDir), "utf8"))
    .replace('from "../maintenance/maintenancePurchaseModel"', `from "../maintenance/${maintPurchaseModelName}"`)
    .replace('from "./purchaseModel"', `from "./${purchaseModelName}"`)
    .replace('from "./purchasePriceHistory"', `from "./${purchasePriceName}"`),
);

const {
  createPurchaseReceiptReconciler,
  fromPurchaseEditableFields,
  toPurchase,
} = await import(purchaseModelHref);
const { createPurchaseService } = await import(purchaseServiceHref);
const { validateMaintenancePurchaseLinkQuantity } = await import(maintModelHref);
const { validateMaintenanceSaveLinks } = await import(maintPurchaseModelHref);
const { executeMaintenanceSave, prepareNewMaintenanceEntry, upsertMaintenanceInList } = await import(maintSaveHref);
const { completeMaintenanceSchedule } = await import(maintScheduleHref);
const { createMaintenanceService } = await import(maintServiceHref);
const { planPurchaseExcelImport, executePurchaseExcelImport } = await import(purchaseImportHref);

test.after(async () => {
  await Promise.all(tempFiles.map((file) => unlink(file).catch(() => {})));
});

const makePurchase = (id, rows, patch = {}) => ({
  id,
  date: "2026-11-10",
  vendor: "태명부품",
  warehouse: "파쇄라인 / 1호기",
  rows,
  supplyTotal: rows.reduce((sum, r) => sum + Number(r.supply || 0), 0),
  vatTotal: rows.reduce((sum, r) => sum + Number(r.vat || 0), 0),
  total: rows.reduce((sum, r) => sum + Number(r.total || 0), 0),
  itemSummary: rows[0]?.item || "",
  taxInvoiceReceived: false,
  paymentStatus: "unpaid",
  paidDate: "",
  receiptStatus: "unreceived",
  receivedDate: "",
  image_url: "",
  image_urls: [],
  ...patch,
});

const makeLink = (patch = {}) => ({
  id: "link-1",
  maintenance_id: "maint-other",
  maintenance_row_id: "mrow-1",
  purchase_id: "purchase-1",
  purchase_row_id: "prow-1",
  item_name: "베어링",
  spec: "6204",
  used_qty: 1,
  unit_price_snapshot: 10000,
  purchase_date_snapshot: "2026-11-10",
  vendor_snapshot: "태명부품",
  maintenance_date_snapshot: "2026-11-11",
  maintenance_equipment_snapshot: "파쇄라인 / 1호기",
  maintenance_title_snapshot: "베어링 교체",
  ...patch,
});

test("1·2·11. 신규 정비 저장 후 구매연결 실패 시 동일 ID·입력값·첨부파일을 유지하고 재시도 시 중복 생성·로그 중복 없이 완료된다(현장직원 포함)", async () => {
  let idCounter = 0;
  const savedPayloads = [];
  const activityLogs = [];
  let maintsList = [];
  let linkAttempt = 0;
  let pendingSaved = null;
  let editingMaintId = ""; // 신규 등록 상태 유지 (현장직원 수정 권한 제한에 영향받지 않음)

  const maintForm = {
    date: "2026-11-11",
    warehouse: "파쇄라인 / 1호기",
    manager: "현장기사",
    title: "컨베이어 롤러 교체",
    detail: "하부 롤러 베어링 파손 교체",
    cost: "22000",
    image_urls: ["https://storage.example/receipts/photo-1.jpg", "https://storage.example/receipts/photo-2.jpg"],
  };
  const validItems = [
    { id: "mrow-new-1", item: "베어링", spec: "6204", qty: 2, price: 10000, supply: 20000, vat: 2000, total: 22000 },
  ];
  const draftLinks = [
    makeLink({ id: "", maintenance_id: "", maintenance_row_id: "mrow-new-1", used_qty: 2 }),
  ];
  const purchases = [
    makePurchase("purchase-1", [
      { id: "prow-1", item: "베어링", spec: "6204", qty: 5, price: 10000, supply: 50000, vat: 5000, total: 55000 },
    ]),
  ];

  // 1차 시도: 본문 저장 성공, 구매연결 저장 실패
  const firstResult = await executeMaintenanceSave({
    editingMaintId,
    pendingSaved,
    maintForm,
    equipmentFields: {},
    validItems,
    maintPurchaseLinksDraft: draftLinks,
    maintenancePurchaseLinks: [],
    purchases,
    supplyTotal: 20000,
    vatTotal: 2000,
    total: 22000,
    today: "2026-11-11",
    linkingMaintenancePhotoId: "",
    createId: () => `maint-generated-${++idCounter}`,
    saveMaintenance: async (payload) => {
      savedPayloads.push(payload);
      return { error: null };
    },
    onMaintenanceSaved: (payload, nextPending) => {
      pendingSaved = nextPending;
      maintsList = upsertMaintenanceInList(maintsList, payload);
    },
    syncPurchaseLinks: async () => {
      linkAttempt += 1;
      return linkAttempt >= 2;
    },
    addActivityLog: async (entry) => {
      activityLogs.push(entry);
    },
    onActivityLogged: (loggedPending) => {
      pendingSaved = loggedPending;
    },
    markMaintenancePhotoProcessed: async () => true,
    formatMoney: (value) => String(value),
  });

  assert.equal(firstResult.ok, false);
  assert.equal(firstResult.stage, "links");
  assert.equal(idCounter, 1);
  assert.equal(pendingSaved?.id, "maint-generated-1");
  assert.equal(pendingSaved?.wasEditing, false);
  assert.equal(editingMaintId, ""); // 신규 상태 유지
  assert.equal(activityLogs.length, 0); // 연결 실패 시 작업로그 미기록
  assert.equal(maintsList.length, 1);
  // 입력값과 첨부파일이 그대로 보존됨
  assert.equal(maintForm.title, "컨베이어 롤러 교체");
  assert.deepEqual(maintForm.image_urls, [
    "https://storage.example/receipts/photo-1.jpg",
    "https://storage.example/receipts/photo-2.jpg",
  ]);

  // 2차 재시도: 동일 ID로 본문 갱신 및 연결 성공
  const secondResult = await executeMaintenanceSave({
    editingMaintId,
    pendingSaved,
    maintForm,
    equipmentFields: {},
    validItems,
    maintPurchaseLinksDraft: draftLinks,
    maintenancePurchaseLinks: [],
    purchases,
    supplyTotal: 20000,
    vatTotal: 2000,
    total: 22000,
    today: "2026-11-11",
    linkingMaintenancePhotoId: "",
    createId: () => `maint-generated-${++idCounter}`,
    saveMaintenance: async (payload) => {
      savedPayloads.push(payload);
      return { error: null };
    },
    onMaintenanceSaved: (payload, nextPending) => {
      pendingSaved = nextPending;
      maintsList = upsertMaintenanceInList(maintsList, payload);
    },
    syncPurchaseLinks: async () => {
      linkAttempt += 1;
      return linkAttempt >= 2;
    },
    addActivityLog: async (entry) => {
      activityLogs.push(entry);
    },
    onActivityLogged: (loggedPending) => {
      pendingSaved = loggedPending;
    },
    markMaintenancePhotoProcessed: async () => true,
    formatMoney: (value) => String(value),
  });

  assert.equal(secondResult.ok, true);
  assert.equal(secondResult.wasEditing, false);
  assert.equal(secondResult.skippedMaintenanceWrite, true); // 입력값 미변경 시 본문 재저장 생략
  assert.equal(idCounter, 1); // 새 ID 발급 없음
  assert.equal(savedPayloads.length, 1); // 1차 저장 후 재시도에서는 본문 재저장 없음
  assert.equal(savedPayloads[0].id, "maint-generated-1");
  assert.equal(maintsList.length, 1); // 중복 행 없음
  assert.equal(activityLogs.length, 1); // 작업로그 1회만 기록
  assert.equal(activityLogs[0].action, "등록");
  assert.equal(activityLogs[0].target_id, "maint-generated-1");
});

test("3·4. 정비일정 중복 완료 처리 시 DB 충돌 방지로 기존 정비내역(금액·품목·사진·상세)을 덮어쓰지 않고 보존한다", async () => {
  const existingRecord = {
    id: "schedule-maint-sch-1",
    date: "2026-11-10",
    warehouse: "파쇄라인 / 1호기",
    manager: "김기사",
    title: "조크러셔 라이너 교체",
    detail: "이미 입력된 상세 작업 내용",
    cost: 1650000,
    items: [{ id: "i1", item: "라이너", spec: "42x30", qty: 1, price: 1500000, supply: 1500000, vat: 150000, total: 1650000 }],
    supplyTotal: 1500000,
    vatTotal: 150000,
    total: 1650000,
    image_urls: ["https://storage.example/receipts/existing.jpg"],
  };

  // DB 상태를 시뮬레이션하는 Supabase 목업 (ON CONFLICT DO NOTHING)
  const dbMaints = new Map([[existingRecord.id, existingRecord]]);
  const upsertOptionsLog = [];
  const maintService = createMaintenanceService({
    from(table) {
      assert.equal(table, "maints");
      return {
        upsert(row, options) {
          upsertOptionsLog.push(options);
          return {
            select() {
              if (options?.ignoreDuplicates && dbMaints.has(row.id)) {
                return Promise.resolve({ data: [], error: null });
              }
              dbMaints.set(row.id, row);
              return Promise.resolve({ data: [row], error: null });
            },
          };
        },
        select() {
          return {
            eq(_col, id) {
              return {
                maybeSingle() {
                  return Promise.resolve({ data: dbMaints.get(id) || null, error: null });
                },
              };
            },
          };
        },
      };
    },
    storage: {},
  });

  // 로컬 메모리가 비어 있어도(다른 기기에서 이미 완료한 상황) 기존 DB 행을 덮어쓰지 않아야 한다.
  const result = await completeMaintenanceSchedule({
    item: {
      id: "sch-1",
      schedule_date: "2026-11-11",
      equipment_name: "파쇄라인 / 1호기",
      worker_name: "이관리",
      work_detail: "정기점검",
      memo: "일정 메모",
    },
    status: "완료",
    today: "2026-11-11",
    userEmail: "admin@test.local",
    updateScheduleStatus: async () => ({ error: null }),
    insertMaintenanceIfAbsent: (m) => maintService.insertMaintenanceIfAbsent(m),
    fetchMaintenanceById: (id) => maintService.fetchMaintenanceById(id),
  });

  assert.equal(result.ok, true);
  assert.equal(result.maintenanceAction, "preserved");
  assert.deepEqual(upsertOptionsLog[0], { onConflict: "id", ignoreDuplicates: true });
  assert.equal(result.maintenance.cost, 1650000);
  assert.equal(result.maintenance.detail, "이미 입력된 상세 작업 내용");
  assert.equal(result.maintenance.items.length, 1);
  assert.deepEqual(result.maintenance.image_urls, ["https://storage.example/receipts/existing.jpg"]);

  // 부분 실패(일정 완료 저장 후 정비 등록 실패) 시 정확한 안내 메시지 반환
  const partialFail = await completeMaintenanceSchedule({
    item: { id: "sch-2", schedule_date: "2026-11-11", equipment_name: "2호기", work_detail: "점검" },
    status: "완료",
    today: "2026-11-11",
    userEmail: "admin@test.local",
    updateScheduleStatus: async () => ({ error: null }),
    insertMaintenanceIfAbsent: async () => ({ data: null, error: { message: "network timeout" } }),
    fetchMaintenanceById: async () => ({ data: null, error: null }),
  });
  assert.equal(partialFail.ok, false);
  assert.equal(partialFail.statusUpdated, true);
  assert.equal(partialFail.stage, "insert");
  assert.match(partialFail.message, /완료로 저장되었지만/);
});

test("5·6·7. 무관한 고아 연결이 있어도 신규 저장이 차단되지 않으며, 수량 초과 차단 및 소수점 0.1 + 0.2 = 0.3을 정확히 처리한다", () => {
  const orphanLink = makeLink({
    id: "orphan-1",
    maintenance_id: "maint-old",
    purchase_id: "deleted-purchase",
    purchase_row_id: "deleted-row",
    used_qty: 99,
  });

  const purchases = [
    makePurchase("purchase-oil", [
      { id: "oil-row-1", item: "유압유", spec: "드럼", qty: 0.3, price: 300000, supply: 90000, vat: 9000, total: 99000 },
    ]),
  ];

  // (5) 구매연결 없는 신규 정비는 무관한 고아 연결이 있어도 통과
  const noLinkValidation = validateMaintenanceSaveLinks({
    validItems: [{ id: "m1", item: "벨트", spec: "B-60", qty: 1, price: 10000, supply: 10000, vat: 1000, total: 11000 }],
    nextLinks: [],
    otherMaintenanceLinks: [orphanLink],
    purchases,
  });
  assert.equal(noLinkValidation.valid, true);

  // (7) 소수점 0.1 + 0.2 = 0.3 정확히 허용 (IEEE-754 0.30000000000000004 오차 방지)
  const otherOilLink = makeLink({
    id: "oil-link-other",
    maintenance_id: "maint-prev",
    purchase_id: "purchase-oil",
    purchase_row_id: "oil-row-1",
    item_name: "유압유",
    spec: "드럼",
    used_qty: 0.1,
  });
  const decimalOk = validateMaintenanceSaveLinks({
    validItems: [{ id: "m-oil", item: "유압유", spec: "드럼", qty: 0.2, price: 300000, supply: 60000, vat: 6000, total: 66000 }],
    nextLinks: [
      makeLink({
        id: "",
        maintenance_id: "maint-new",
        maintenance_row_id: "m-oil",
        purchase_id: "purchase-oil",
        purchase_row_id: "oil-row-1",
        item_name: "유압유",
        spec: "드럼",
        used_qty: 0.2,
      }),
    ],
    otherMaintenanceLinks: [orphanLink, otherOilLink],
    purchases,
  });
  assert.equal(decimalOk.valid, true);

  const modalDecimalOk = validateMaintenancePurchaseLinkQuantity({
    usedQty: 0.2,
    maintenanceQty: 0.3,
    remainingQty: 0.2,
    linkedQtyForMaintenanceRow: 0.1,
  });
  assert.equal(modalDecimalOk.valid, true);

  // (6-A) 구매수량 초과 차단 (기존 0.1 + 신규 0.201 = 0.301 > 0.3)
  const purchaseOverflow = validateMaintenanceSaveLinks({
    validItems: [{ id: "m-oil", item: "유압유", spec: "드럼", qty: 0.3, price: 300000, supply: 90000, vat: 9000, total: 99000 }],
    nextLinks: [
      makeLink({
        id: "",
        maintenance_id: "maint-new",
        maintenance_row_id: "m-oil",
        purchase_id: "purchase-oil",
        purchase_row_id: "oil-row-1",
        item_name: "유압유",
        spec: "드럼",
        used_qty: 0.201,
      }),
    ],
    otherMaintenanceLinks: [otherOilLink],
    purchases,
  });
  assert.equal(purchaseOverflow.valid, false);
  assert.equal(purchaseOverflow.reason, "purchase-quantity-exceeded");

  // (6-B) 정비 품목 수량 초과 차단 (정비 0.2 < 연결 0.25)
  const maintOverflow = validateMaintenanceSaveLinks({
    validItems: [{ id: "m-oil", item: "유압유", spec: "드럼", qty: 0.2, price: 300000, supply: 60000, vat: 6000, total: 66000 }],
    nextLinks: [
      makeLink({
        id: "",
        maintenance_id: "maint-new",
        maintenance_row_id: "m-oil",
        purchase_id: "purchase-oil",
        purchase_row_id: "oil-row-1",
        item_name: "유압유",
        spec: "드럼",
        used_qty: 0.25,
      }),
    ],
    otherMaintenanceLinks: [],
    purchases,
  });
  assert.equal(maintOverflow.valid, false);
  assert.equal(maintOverflow.reason, "maintenance-row-quantity-exceeded");
});

test("8·9. 구매 수정 시 지급·수취·세금계산서 상태 컬럼을 전송하지 않아 다른 사용자의 상태 변경을 보존하고 DB 반환값과 동기화한다", async () => {
  // DB에는 다른 사용자가 이미 지급완료 + 수취완료 + 세금계산서 수령으로 변경한 상태
  const dbRow = {
    id: "purchase-edit-1",
    date: "2026-11-10",
    vendor: "태명부품",
    warehouse: "1호기",
    rows: [{ id: "r1", item: "베어링", spec: "6204", qty: 2, price: 10000, supply: 20000, vat: 2000, total: 22000 }],
    supplytotal: 20000,
    vattotal: 2000,
    total: 22000,
    itemsummary: "베어링",
    payment_status: "paid",
    paid_date: "2026-11-11",
    receipt_status: "received",
    received_date: "2026-11-11",
    tax_invoice_received: true,
    image_url: "",
    image_urls: [],
  };

  let capturedUpdatePayload = null;
  const service = createPurchaseService({
    from(table) {
      assert.equal(table, "purchases");
      return {
        update(fields) {
          capturedUpdatePayload = fields;
          Object.assign(dbRow, fields);
          return {
            eq(_col, id) {
              assert.equal(id, dbRow.id);
              return {
                select() {
                  return {
                    single() {
                      return Promise.resolve({ data: { ...dbRow }, error: null });
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  });

  // 편집자는 오래된 상태(unpaid, unreceived, taxInvoiceReceived=false)를 들고 품목 금액만 수정
  const staleEditedPurchase = makePurchase("purchase-edit-1", [
    { id: "r1", item: "베어링", spec: "6204-2RS", qty: 3, price: 10000, supply: 30000, vat: 3000, total: 33000 },
  ], {
    paymentStatus: "unpaid",
    paidDate: "",
    receiptStatus: "unreceived",
    receivedDate: "",
    taxInvoiceReceived: false,
  });

  const editableFields = fromPurchaseEditableFields(staleEditedPurchase);
  assert.equal("payment_status" in editableFields, false);
  assert.equal("paid_date" in editableFields, false);
  assert.equal("receipt_status" in editableFields, false);
  assert.equal("received_date" in editableFields, false);
  assert.equal("tax_invoice_received" in editableFields, false);

  const reconciler = createPurchaseReceiptReconciler();
  const loadRevision = reconciler.getRevision();
  const res = await service.updatePurchaseDetails(staleEditedPurchase);
  assert.equal(res.error, null);
  assert.equal("payment_status" in capturedUpdatePayload, false);

  const synced = reconciler.reconcile([toPurchase(res.data)], loadRevision)[0];
  assert.equal(synced.total, 33000);
  assert.equal(synced.paymentStatus, "paid");
  assert.equal(synced.paidDate, "2026-11-11");
  assert.equal(synced.receiptStatus, "received");
  assert.equal(synced.receivedDate, "2026-11-11");
  assert.equal(synced.taxInvoiceReceived, true);
});

test("10·11. 구매 엑셀 재업로드 시 기존 연결 purchase_row_id와 상태를 보존하고, 삭제·수량 축소·복수행 모호 매칭은 안전하게 중단한다", async () => {
  const existingPurchase = makePurchase("purchase-import-2026-11-10-1-abc", [
    { id: "stable-row-1", item: "베어링", spec: "6204", qty: 5, price: 10000, supply: 50000, vat: 5000, total: 55000 },
    { id: "stable-row-2", item: "벨트", spec: "B-60", qty: 3, price: 20000, supply: 60000, vat: 6000, total: 66000 },
  ], {
    paymentStatus: "paid",
    paidDate: "2026-11-11",
    receiptStatus: "received",
    receivedDate: "2026-11-11",
    taxInvoiceReceived: true,
  });

  const links = [
    makeLink({
      purchase_id: existingPurchase.id,
      purchase_row_id: "stable-row-1",
      item_name: "베어링",
      used_qty: 3,
    }),
  ];

  // (A) 동일 엑셀 반복 업로드: 기존 row ID 100% 보존 + 상태 보존 + updateExistingPurchase 사용
  const identicalIncoming = makePurchase(existingPurchase.id, [
    { id: "temp-new-1", item: "베어링", spec: "6204", qty: 5, price: 10000, supply: 50000, vat: 5000, total: 55000 },
    { id: "temp-new-2", item: "벨트", spec: "B-60", qty: 3, price: 20000, supply: 60000, vat: 6000, total: 66000 },
  ]);
  const repeatPlan = planPurchaseExcelImport({
    incomingPurchases: [identicalIncoming],
    existingPurchases: [existingPurchase],
    maintenancePurchaseLinks: links,
    createRowId: () => "generated-unused",
  });
  assert.equal(repeatPlan.blocked.length, 0);
  assert.equal(repeatPlan.toCreate.length, 0);
  assert.equal(repeatPlan.toUpdate.length, 1);
  assert.deepEqual(repeatPlan.toUpdate[0].rows.map((r) => r.id), ["stable-row-1", "stable-row-2"]);
  assert.equal(repeatPlan.toUpdate[0].paymentStatus, "paid");
  assert.equal(repeatPlan.toUpdate[0].receiptStatus, "received");
  assert.equal(repeatPlan.toUpdate[0].taxInvoiceReceived, true);

  const updatedViaDetails = [];
  const execResult = await executePurchaseExcelImport({
    plan: repeatPlan,
    skippedRows: 2,
    insertNewPurchasesChunk: async (chunk) => ({ data: chunk.map((p) => ({ id: p.id })), error: null }),
    updateExistingPurchase: async (p) => {
      updatedViaDetails.push(p);
      return { error: null };
    },
  });
  assert.equal(execResult.succeededCount, 1);
  assert.equal(execResult.updatedCount, 1);
  assert.equal(execResult.skippedRows, 2);
  assert.equal(updatedViaDetails.length, 1);

  // (B) 연결 품목 수량을 사용량(3) 미만(2)으로 축소 시 반영 중단
  const reducedIncoming = makePurchase(existingPurchase.id, [
    { id: "temp-1", item: "베어링", spec: "6204", qty: 2, price: 10000, supply: 20000, vat: 2000, total: 22000 },
    { id: "temp-2", item: "벨트", spec: "B-60", qty: 3, price: 20000, supply: 60000, vat: 6000, total: 66000 },
  ]);
  const reducedPlan = planPurchaseExcelImport({
    incomingPurchases: [reducedIncoming],
    existingPurchases: [existingPurchase],
    maintenancePurchaseLinks: links,
    createRowId: () => "gen-id",
  });
  assert.equal(reducedPlan.toUpdate.length, 0);
  assert.equal(reducedPlan.blocked.length, 1);
  assert.match(reducedPlan.blocked[0].reason, /3개/);

  // (C) 연결 품목 삭제 시 반영 중단
  const deletedIncoming = makePurchase(existingPurchase.id, [
    { id: "temp-2", item: "벨트", spec: "B-60", qty: 3, price: 20000, supply: 60000, vat: 6000, total: 66000 },
  ]);
  const deletedPlan = planPurchaseExcelImport({
    incomingPurchases: [deletedIncoming],
    existingPurchases: [existingPurchase],
    maintenancePurchaseLinks: links,
    createRowId: () => "gen-id",
  });
  assert.equal(deletedPlan.toUpdate.length, 0);
  assert.equal(deletedPlan.blocked.length, 1);
  assert.match(deletedPlan.blocked[0].reason, /누락/);

  // (D) 동일 품목명 복수 행으로 안전 매칭 불가 시 추측 매칭 금지 및 반영 중단
  const multiRowExisting = makePurchase("purchase-import-multi", [
    { id: "dup-1", item: "볼트", spec: "M10", qty: 10, price: 500, supply: 5000, vat: 500, total: 5500 },
    { id: "dup-2", item: "볼트", spec: "M12", qty: 10, price: 600, supply: 6000, vat: 600, total: 6600 },
  ]);
  const multiRowChangedIncoming = makePurchase("purchase-import-multi", [
    { id: "new-1", item: "볼트", spec: "M10", qty: 12, price: 500, supply: 6000, vat: 600, total: 6600 },
    { id: "new-2", item: "볼트", spec: "M12", qty: 10, price: 600, supply: 6000, vat: 600, total: 6600 },
  ]);
  const multiPlan = planPurchaseExcelImport({
    incomingPurchases: [multiRowChangedIncoming],
    existingPurchases: [multiRowExisting],
    maintenancePurchaseLinks: [
      makeLink({ purchase_id: "purchase-import-multi", purchase_row_id: "dup-1", item_name: "볼트", used_qty: 5 }),
    ],
    createRowId: () => "gen-id",
  });
  assert.equal(multiPlan.toUpdate.length, 0);
  assert.equal(multiPlan.blocked.length, 1);
  assert.match(multiPlan.blocked[0].reason, /복수 행/);
});

test("12. HomeDashboard는 역할 분기(field/office/admin) 조기 반환 이전에 모든 React Hook을 무조건 호출한다", async () => {
  const sourceText = await readFile(appSourcePath, "utf8");
  const sourceFile = ts.createSourceFile("App.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  let homeDashboardNode = null;
  const findHomeDashboard = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "HomeDashboard") {
      homeDashboardNode = node;
      return;
    }
    ts.forEachChild(node, findHomeDashboard);
  };
  findHomeDashboard(sourceFile);
  assert.ok(homeDashboardNode && homeDashboardNode.body, "HomeDashboard 함수를 찾을 수 있어야 합니다.");

  const hookCallPositions = [];
  let firstReturnPos = Number.POSITIVE_INFINITY;

  const inspectTopLevel = (node) => {
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      return; // 내부 콜백 함수는 제외
    }
    if (ts.isReturnStatement(node)) {
      firstReturnPos = Math.min(firstReturnPos, node.getStart(sourceFile));
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const callee = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : "";
      if (/^use[A-Z]/.test(callee)) {
        hookCallPositions.push({ callee, pos: node.getStart(sourceFile) });
      }
    }
    ts.forEachChild(node, inspectTopLevel);
  };

  homeDashboardNode.body.statements.forEach(inspectTopLevel);
  assert.ok(hookCallPositions.length >= 1, "HomeDashboard에 최소 1개 이상의 Hook이 존재해야 합니다.");
  assert.ok(Number.isFinite(firstReturnPos), "HomeDashboard에 return 문이 존재해야 합니다.");

  for (const hook of hookCallPositions) {
    assert.ok(
      hook.pos < firstReturnPos,
      `${hook.callee} Hook이 조기 return 이전에 호출되어야 합니다.`,
    );
  }
});

test("보완1. 정비 연결 실패 후 입력값 미변경 시 본문 재저장 없이 연결만 재시도하고, 입력값 변경 시 동일 ID로 변경사항을 반영한다", async () => {
  let idCounter = 0;
  let pendingSaved = null;
  let linkAttempt = 0;
  const dbMaints = new Map();
  const savedPayloads = [];
  const activityLogs = [];

  const purchases = [
    makePurchase("purchase-1", [
      { id: "prow-1", item: "베어링", spec: "6204", qty: 5, price: 10000, supply: 50000, vat: 5000, total: 55000 },
    ]),
  ];
  const baseForm = {
    date: "2026-11-11",
    warehouse: "파쇄라인 / 1호기",
    manager: "현장기사",
    title: "롤러 정비",
    detail: "초기 내용",
    cost: "22000",
    image_urls: ["https://storage.example/receipts/photo-a.jpg"],
  };
  const validItems = [
    { id: "mrow-1", item: "베어링", spec: "6204", qty: 2, price: 10000, supply: 20000, vat: 2000, total: 22000 },
  ];
  const draftLinks = [
    makeLink({ id: "", maintenance_id: "", maintenance_row_id: "mrow-1", used_qty: 2 }),
  ];

  // 1차 시도: 본문 저장 성공, 연결 실패
  const attempt1 = await executeMaintenanceSave({
    editingMaintId: "",
    pendingSaved,
    maintForm: baseForm,
    equipmentFields: {},
    validItems,
    maintPurchaseLinksDraft: draftLinks,
    maintenancePurchaseLinks: [],
    purchases,
    supplyTotal: 20000,
    vatTotal: 2000,
    total: 22000,
    today: "2026-11-11",
    linkingMaintenancePhotoId: "",
    createId: () => `maint-retry-${++idCounter}`,
    saveMaintenance: async (payload) => {
      savedPayloads.push(payload);
      dbMaints.set(payload.id, payload);
      return { error: null };
    },
    onMaintenanceSaved: (_payload, nextPending) => { pendingSaved = nextPending; },
    syncPurchaseLinks: async () => {
      linkAttempt += 1;
      return linkAttempt === 2;
    },
    addActivityLog: async (entry) => { activityLogs.push(entry); },
    onActivityLogged: (loggedPending) => { pendingSaved = loggedPending; },
    markMaintenancePhotoProcessed: async () => true,
    formatMoney: (value) => String(value),
  });

  assert.equal(attempt1.ok, false);
  assert.equal(savedPayloads.length, 1);

  // 그사이 다른 사용자가 DB의 정비 본문 detail을 수정함
  const concurrentUserEdit = { ...dbMaints.get("maint-retry-1"), detail: "관리자가 보완한 상세내용" };
  dbMaints.set("maint-retry-1", concurrentUserEdit);

  // 2차 시도(입력값 미변경): 본문 재저장 생략 → 다른 사용자의 수정사항이 덮어쓰이지 않음
  const attempt2 = await executeMaintenanceSave({
    editingMaintId: "",
    pendingSaved,
    maintForm: baseForm,
    equipmentFields: {},
    validItems,
    maintPurchaseLinksDraft: draftLinks,
    maintenancePurchaseLinks: [],
    purchases,
    supplyTotal: 20000,
    vatTotal: 2000,
    total: 22000,
    today: "2026-11-11",
    linkingMaintenancePhotoId: "",
    createId: () => `maint-retry-${++idCounter}`,
    saveMaintenance: async (payload) => {
      savedPayloads.push(payload);
      dbMaints.set(payload.id, payload);
      return { error: null };
    },
    onMaintenanceSaved: (_payload, nextPending) => { pendingSaved = nextPending; },
    syncPurchaseLinks: async () => {
      linkAttempt += 1;
      return linkAttempt === 2;
    },
    addActivityLog: async (entry) => { activityLogs.push(entry); },
    onActivityLogged: (loggedPending) => { pendingSaved = loggedPending; },
    markMaintenancePhotoProcessed: async () => true,
    formatMoney: (value) => String(value),
  });

  assert.equal(attempt2.ok, true);
  assert.equal(attempt2.skippedMaintenanceWrite, true);
  assert.equal(savedPayloads.length, 1);
  assert.equal(dbMaints.get("maint-retry-1").detail, "관리자가 보완한 상세내용");

  // 별도 시나리오: 연결 실패 후 사용자가 입력값·첨부파일을 수정하고 재시도하면 동일 ID로 본문 변경사항을 반영한다
  let pendingEdited = null;
  let editedLinkAttempt = 0;
  const editedSaves = [];
  const editedLogs = [];

  const failFirst = await executeMaintenanceSave({
    editingMaintId: "",
    pendingSaved: pendingEdited,
    maintForm: baseForm,
    equipmentFields: {},
    validItems,
    maintPurchaseLinksDraft: draftLinks,
    maintenancePurchaseLinks: [],
    purchases,
    supplyTotal: 20000,
    vatTotal: 2000,
    total: 22000,
    today: "2026-11-11",
    linkingMaintenancePhotoId: "",
    createId: () => `maint-edited-${++idCounter}`,
    saveMaintenance: async (payload) => { editedSaves.push(payload); return { error: null }; },
    onMaintenanceSaved: (_payload, nextPending) => { pendingEdited = nextPending; },
    syncPurchaseLinks: async () => (++editedLinkAttempt >= 2),
    addActivityLog: async (entry) => { editedLogs.push(entry); },
    onActivityLogged: (loggedPending) => { pendingEdited = loggedPending; },
    markMaintenancePhotoProcessed: async () => true,
    formatMoney: (value) => String(value),
  });
  assert.equal(failFirst.ok, false);

  const modifiedForm = {
    ...baseForm,
    detail: "사용자가 보완한 상세내용",
    image_urls: [...baseForm.image_urls, "https://storage.example/receipts/photo-b.jpg"],
  };
  const retryAfterEdit = await executeMaintenanceSave({
    editingMaintId: "",
    pendingSaved: pendingEdited,
    maintForm: modifiedForm,
    equipmentFields: {},
    validItems,
    maintPurchaseLinksDraft: draftLinks,
    maintenancePurchaseLinks: [],
    purchases,
    supplyTotal: 20000,
    vatTotal: 2000,
    total: 22000,
    today: "2026-11-11",
    linkingMaintenancePhotoId: "",
    createId: () => `maint-edited-${++idCounter}`,
    saveMaintenance: async (payload) => { editedSaves.push(payload); return { error: null }; },
    onMaintenanceSaved: (_payload, nextPending) => { pendingEdited = nextPending; },
    syncPurchaseLinks: async () => (++editedLinkAttempt >= 2),
    addActivityLog: async (entry) => { editedLogs.push(entry); },
    onActivityLogged: (loggedPending) => { pendingEdited = loggedPending; },
    markMaintenancePhotoProcessed: async () => true,
    formatMoney: (value) => String(value),
  });

  assert.equal(retryAfterEdit.ok, true);
  assert.equal(retryAfterEdit.skippedMaintenanceWrite, false);
  assert.equal(editedSaves.length, 2);
  assert.equal(editedSaves[0].id, editedSaves[1].id);
  assert.equal(editedSaves[1].detail, "사용자가 보완한 상세내용");
  assert.deepEqual(editedSaves[1].image_urls, [
    "https://storage.example/receipts/photo-a.jpg",
    "https://storage.example/receipts/photo-b.jpg",
  ]);
  assert.equal(editedLogs.length, 1);
  assert.equal(editedLogs[0].action, "등록");
});

test("보완2. 구매 엑셀 500건 단위 대량등록 중 일부 묶음 실패 시 성공·실패·제외·미처리 건수를 정확히 집계하고 재업로드 시 중복 등록을 방지한다", async () => {
  const allIncoming = Array.from({ length: 1200 }, (_, i) =>
    makePurchase(`purchase-bulk-${i + 1}`, [
      { id: `r-${i + 1}`, item: `품목-${i + 1}`, spec: "규격", qty: 1, price: 1000, supply: 1000, vat: 100, total: 1100 },
    ]),
  );

  const dbPurchases = new Map();
  let chunkCallCount = 0;

  const firstPlan = planPurchaseExcelImport({
    incomingPurchases: allIncoming,
    existingPurchases: [],
    maintenancePurchaseLinks: [],
    createRowId: () => "gen",
  });
  assert.equal(firstPlan.toCreate.length, 1200);

  // 1차 업로드: 1묶음(500건) 성공, 2묶음(500건) 실패 → 3묶음(200건) 미처리
  const firstRun = await executePurchaseExcelImport({
    plan: firstPlan,
    skippedRows: 3,
    chunkSize: 500,
    insertNewPurchasesChunk: async (chunk) => {
      chunkCallCount += 1;
      if (chunkCallCount === 2) {
        return { data: null, error: { message: "statement timeout" } };
      }
      const inserted = [];
      for (const p of chunk) {
        if (!dbPurchases.has(p.id)) {
          dbPurchases.set(p.id, p);
          inserted.push({ id: p.id });
        }
      }
      return { data: inserted, error: null };
    },
    updateExistingPurchase: async () => ({ error: null }),
  });

  assert.equal(firstRun.createdCount, 500);
  assert.equal(firstRun.succeededCount, 500);
  assert.equal(firstRun.failedCount, 500);
  assert.equal(firstRun.unprocessedCount, 200);
  assert.equal(firstRun.skippedRows, 3);
  assert.equal(firstRun.errors.length, 1);
  assert.equal(dbPurchases.size, 500);

  // 2차 동일 엑셀 재업로드: 이미 DB에 저장된 500건은 기존 수정 경로, 나머지 700건만 신규 등록 → 총 1200건(중복 0)
  const retryPlan = planPurchaseExcelImport({
    incomingPurchases: allIncoming,
    existingPurchases: Array.from(dbPurchases.values()),
    maintenancePurchaseLinks: [],
    createRowId: () => "gen",
  });
  assert.equal(retryPlan.toUpdate.length, 500);
  assert.equal(retryPlan.toCreate.length, 700);

  const retryRun = await executePurchaseExcelImport({
    plan: retryPlan,
    skippedRows: 3,
    chunkSize: 500,
    insertNewPurchasesChunk: async (chunk) => {
      const inserted = [];
      for (const p of chunk) {
        if (!dbPurchases.has(p.id)) {
          dbPurchases.set(p.id, p);
          inserted.push({ id: p.id });
        }
      }
      return { data: inserted, error: null };
    },
    updateExistingPurchase: async () => ({ error: null }),
  });

  assert.equal(retryRun.createdCount, 700);
  assert.equal(retryRun.updatedCount, 500);
  assert.equal(retryRun.succeededCount, 1200);
  assert.equal(retryRun.failedCount, 0);
  assert.equal(retryRun.unprocessedCount, 0);
  assert.equal(dbPurchases.size, 1200);
});

test("보완3. 구매 엑셀 신규 등록 시 조회 이후 다른 사용자가 먼저 등록한 구매 건은 덮어쓰지 않고 기존 상태·정비연결을 보호하며 충돌로 구분 안내한다", async () => {
  // 조회 시점에는 없었으나, 저장 직전 다른 사용자가 먼저 등록하고 지급·수취·세금계산서·정비연결까지 완료한 구매 건
  const concurrentlyCreatedRow = {
    id: "purchase-race-1",
    date: "2026-11-10",
    vendor: "태명부품",
    warehouse: "1호기",
    rows: [{ id: "existing-linked-row-id", item: "베어링", spec: "6204", qty: 5, price: 10000, supply: 50000, vat: 5000, total: 55000 }],
    supplytotal: 50000,
    vattotal: 5000,
    total: 55000,
    itemsummary: "베어링",
    payment_status: "paid",
    paid_date: "2026-11-11",
    receipt_status: "received",
    received_date: "2026-11-11",
    tax_invoice_received: true,
    image_url: "",
    image_urls: [],
  };

  const dbTable = new Map([[concurrentlyCreatedRow.id, concurrentlyCreatedRow]]);
  const capturedUpsertOptions = [];
  const purchaseService = createPurchaseService({
    from(table) {
      assert.equal(table, "purchases");
      return {
        upsert(rows, options) {
          capturedUpsertOptions.push(options);
          return {
            select(columns) {
              assert.equal(columns, "id");
              const inserted = [];
              for (const row of rows) {
                if (options?.ignoreDuplicates && dbTable.has(row.id)) continue;
                dbTable.set(row.id, row);
                inserted.push({ id: row.id });
              }
              return Promise.resolve({ data: inserted, error: null });
            },
          };
        },
      };
    },
  });

  const plan = planPurchaseExcelImport({
    incomingPurchases: [
      makePurchase("purchase-race-1", [
        { id: "new-temp-row-id", item: "베어링", spec: "6204", qty: 5, price: 10000, supply: 50000, vat: 5000, total: 55000 },
      ]),
      makePurchase("purchase-truly-new-2", [
        { id: "new-row-2", item: "벨트", spec: "B-60", qty: 2, price: 20000, supply: 40000, vat: 4000, total: 44000 },
      ]),
    ],
    existingPurchases: [], // 조회 시점에는 두 건 모두 존재하지 않았음
    maintenancePurchaseLinks: [],
    createRowId: () => "gen",
  });

  const result = await executePurchaseExcelImport({
    plan,
    skippedRows: 0,
    insertNewPurchasesChunk: (chunk) => purchaseService.insertNewPurchasesChunkIfAbsent(chunk),
    updateExistingPurchase: async () => ({ error: null }),
  });

  assert.deepEqual(capturedUpsertOptions[0], { onConflict: "id", ignoreDuplicates: true });
  assert.equal(result.createdCount, 1); // 진짜 신규 1건만 등록
  assert.equal(result.conflicts.length, 1); // 동시 충돌 1건 별도 구분
  assert.equal(result.conflicts[0].purchaseId, "purchase-race-1");
  assert.match(result.conflicts[0].reason, /충돌/);
  assert.equal(result.failedCount, 0);

  // 먼저 등록된 구매 건의 지급·수취·세금계산서 상태 및 기존 정비연결용 purchase_row_id가 100% 보존됨
  const protectedRow = dbTable.get("purchase-race-1");
  assert.equal(protectedRow.payment_status, "paid");
  assert.equal(protectedRow.paid_date, "2026-11-11");
  assert.equal(protectedRow.receipt_status, "received");
  assert.equal(protectedRow.received_date, "2026-11-11");
  assert.equal(protectedRow.tax_invoice_received, true);
  assert.equal(protectedRow.rows[0].id, "existing-linked-row-id");
});

test("보완4. 정비 연결 실패 후 다른 정비사진을 불러올 때 사용자 확인을 거쳐 이전 pendingSavedMaint·구매연결·첨부파일을 완전 분리하고 새 정비 ID로 저장한다", async () => {
  let idCounter = 0;
  const dbMaints = new Map();
  let pendingSaved = null;
  let linkShouldSucceed = false;

  const purchases = [
    makePurchase("purchase-1", [
      { id: "prow-1", item: "베어링", spec: "6204", qty: 5, price: 10000, supply: 50000, vat: 5000, total: 55000 },
    ]),
  ];

  // 1) 이전 정비 저장: 본문 성공, 구매연결 실패 → pendingSaved.id = "maint-seq-1"
  const oldDraftLinks = [
    makeLink({ id: "", maintenance_id: "", maintenance_row_id: "old-row-1", used_qty: 1 }),
  ];
  const failFirst = await executeMaintenanceSave({
    editingMaintId: "",
    pendingSaved,
    maintForm: {
      date: "2026-11-11",
      warehouse: "1호기",
      manager: "관리자",
      title: "기존 정비",
      detail: "기존 정비 상세",
      cost: "11000",
      image_urls: ["https://storage.example/receipts/old-photo.jpg"],
    },
    equipmentFields: {},
    validItems: [
      { id: "old-row-1", item: "베어링", spec: "6204", qty: 1, price: 10000, supply: 10000, vat: 1000, total: 11000 },
    ],
    maintPurchaseLinksDraft: oldDraftLinks,
    maintenancePurchaseLinks: [],
    purchases,
    supplyTotal: 10000,
    vatTotal: 1000,
    total: 11000,
    today: "2026-11-11",
    linkingMaintenancePhotoId: "photo-old",
    createId: () => `maint-seq-${++idCounter}`,
    saveMaintenance: async (payload) => {
      dbMaints.set(payload.id, payload);
      return { error: null };
    },
    onMaintenanceSaved: (_payload, nextPending) => { pendingSaved = nextPending; },
    syncPurchaseLinks: async () => linkShouldSucceed,
    addActivityLog: async () => {},
    onActivityLogged: (logged) => { pendingSaved = logged; },
    markMaintenancePhotoProcessed: async () => true,
    formatMoney: (value) => String(value),
  });
  assert.equal(failFirst.ok, false);
  assert.equal(pendingSaved?.id, "maint-seq-1");

  // 2) 사용자가 다른 정비사진 반영 클릭 후 '취소' 선택 → 기존 재시도 상태 유지
  const confirmMessages = [];
  const cancelledTransition = prepareNewMaintenanceEntry({
    hasUnsavedOrPending: true,
    pendingSavedMaint: pendingSaved,
    confirmReplace: (message) => {
      confirmMessages.push(message);
      return false;
    },
    nextForm: {
      date: "2026-11-12",
      warehouse: "2호기",
      manager: "관리자",
      title: "긴급 정비",
      detail: "새 정비사진 메모",
      cost: "",
      image_urls: ["https://storage.example/receipts/new-photo.jpg"],
    },
    nextItems: [{ id: "empty-row", item: "", spec: "", qty: "", price: "", supply: 0, vat: 0, total: 0 }],
    linkingMaintenancePhotoId: "photo-new",
  });
  assert.equal(cancelledTransition.proceeded, false);
  assert.match(confirmMessages[0], /재시도가 대기 중인 정비내역/);

  // 3) 사용자가 '확인' 선택 → pendingSavedMaint·maintPurchaseLinksDraft·기존 첨부파일 모두 초기화
  const confirmedTransition = prepareNewMaintenanceEntry({
    hasUnsavedOrPending: true,
    pendingSavedMaint: pendingSaved,
    confirmReplace: () => true,
    nextForm: {
      date: "2026-11-12",
      warehouse: "2호기",
      manager: "관리자",
      title: "긴급 정비",
      detail: "새 정비사진 메모",
      cost: "",
      image_urls: ["https://storage.example/receipts/new-photo.jpg"],
    },
    nextItems: [{ id: "new-empty-row", item: "", spec: "", qty: "", price: "", supply: 0, vat: 0, total: 0 }],
    linkingMaintenancePhotoId: "photo-new",
  });
  assert.equal(confirmedTransition.proceeded, true);
  assert.equal(confirmedTransition.nextState.pendingSavedMaint, null);
  assert.deepEqual(confirmedTransition.nextState.maintPurchaseLinksDraft, []);
  assert.equal(confirmedTransition.nextState.editingMaintId, "");
  assert.equal(confirmedTransition.nextState.linkingMaintenancePhotoId, "photo-new");
  assert.deepEqual(confirmedTransition.nextState.maintForm.image_urls, [
    "https://storage.example/receipts/new-photo.jpg",
  ]);

  // 4) 전환된 새 정비사진 등록을 저장하면 이전 ID(maint-seq-1)를 덮어쓰지 않고 새 ID(maint-seq-2)로 생성된다
  linkShouldSucceed = true;
  const savedNew = await executeMaintenanceSave({
    editingMaintId: confirmedTransition.nextState.editingMaintId,
    pendingSaved: confirmedTransition.nextState.pendingSavedMaint,
    maintForm: confirmedTransition.nextState.maintForm,
    equipmentFields: {},
    validItems: [],
    maintPurchaseLinksDraft: confirmedTransition.nextState.maintPurchaseLinksDraft,
    maintenancePurchaseLinks: [],
    purchases,
    supplyTotal: 0,
    vatTotal: 0,
    total: 0,
    today: "2026-11-12",
    linkingMaintenancePhotoId: confirmedTransition.nextState.linkingMaintenancePhotoId,
    createId: () => `maint-seq-${++idCounter}`,
    saveMaintenance: async (payload) => {
      dbMaints.set(payload.id, payload);
      return { error: null };
    },
    onMaintenanceSaved: () => {},
    syncPurchaseLinks: async () => true,
    addActivityLog: async () => {},
    onActivityLogged: () => {},
    markMaintenancePhotoProcessed: async () => true,
    formatMoney: (value) => String(value),
  });

  assert.equal(savedNew.ok, true);
  assert.equal(savedNew.payload.id, "maint-seq-2");
  assert.equal(dbMaints.size, 2);
  assert.equal(dbMaints.get("maint-seq-1").title, "기존 정비");
  assert.deepEqual(dbMaints.get("maint-seq-1").image_urls, ["https://storage.example/receipts/old-photo.jpg"]);
  assert.equal(dbMaints.get("maint-seq-2").title, "긴급 정비");
  assert.deepEqual(dbMaints.get("maint-seq-2").image_urls, ["https://storage.example/receipts/new-photo.jpg"]);

  // 5) App.tsx의 applyMaintenancePhotoToMaint와 registerEquipmentMaintenance 모두 prepareNewMaintenanceEntry + clearMaintForm을 사용하는지 검증
  const appSource = await readFile(appSourcePath, "utf8");
  const photoFnMatch = appSource.match(/const applyMaintenancePhotoToMaint = [\s\S]*?^  \};/m);
  const equipFnMatch = appSource.match(/const registerEquipmentMaintenance = [\s\S]*?^  \};/m);
  assert.ok(photoFnMatch && photoFnMatch[0].includes("prepareNewMaintenanceEntry") && photoFnMatch[0].includes("clearMaintForm()"));
  assert.ok(equipFnMatch && equipFnMatch[0].includes("prepareNewMaintenanceEntry") && equipFnMatch[0].includes("clearMaintForm()"));
});
