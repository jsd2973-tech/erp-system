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
    `${path.basename(relativePath, ".ts")}.phase4.tmp.mjs`,
  );
  fs.writeFileSync(outPath, outputText, "utf8");
  createdFiles.push(outPath);
  return outPath;
};

const atomicClientPath = transpileToMjs("src/features/integrity/atomicErpClient.ts");
const purchaseModelPath = transpileToMjs("src/features/purchase/purchaseModel.ts");

const {
  isAtomicErpEnabled,
  createAtomicRequestId,
  formatAtomicRpcError,
  executeAtomicPurchaseSave,
  executeAtomicMaintenanceSaveRpc,
  executeAtomicMoveToTrash,
  executeAtomicRestoreFromTrash,
} = await import(pathToFileURL(atomicClientPath).href);
const { toPurchase } = await import(pathToFileURL(purchaseModelPath).href);

test.after(() => {
  for (const file of createdFiles) {
    try {
      fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }
});

test("P4-01. 기능 플래그 VITE_ENABLE_ATOMIC_ERP는 기본값이 false이며 명시적 'true'일 때만 활성화된다", () => {
  assert.equal(isAtomicErpEnabled(undefined), false);
  assert.equal(isAtomicErpEnabled(""), false);
  assert.equal(isAtomicErpEnabled("false"), false);
  assert.equal(isAtomicErpEnabled("1"), false);
  assert.equal(isAtomicErpEnabled("true"), true);
  assert.equal(isAtomicErpEnabled("TRUE"), true);
  assert.match(createAtomicRequestId("purchase"), /^purchase-/);
});

test("P4-02. 구매 저장은 플래그 OFF에서 기존 경로를 유지하고, ON에서 save_purchase_safe를 호출하며 상태·버전을 보존한다", async () => {
  let rpcCalls = 0;
  let legacyCalls = 0;

  // OFF -> legacy 경로
  const offRes = await executeAtomicPurchaseSave({
    enabled: false,
    purchaseDbPayload: { id: "p1" },
    isNew: true,
    expectedVersion: null,
    requestId: "req-1",
    rpcSavePurchaseSafe: async () => { rpcCalls += 1; return { data: null, error: null }; },
    legacySave: async () => { legacyCalls += 1; return { data: { id: "p1", payment_status: "paid" }, error: null }; },
  });
  assert.equal(offRes.ok, true);
  assert.equal(offRes.mode, "legacy");
  assert.equal(rpcCalls, 0);
  assert.equal(legacyCalls, 1);

  // ON -> save_purchase_safe RPC 경로
  let capturedArgs = null;
  const onRes = await executeAtomicPurchaseSave({
    enabled: true,
    purchaseDbPayload: { id: "p1", vendor: "태명", supplytotal: 1000, vattotal: 100 },
    isNew: false,
    expectedVersion: 3,
    requestId: "req-edit-1",
    rpcSavePurchaseSafe: async (args) => {
      rpcCalls += 1;
      capturedArgs = args;
      return {
        data: {
          ok: true,
          id: "p1",
          row_version: 4,
          purchase: {
            id: "p1",
            vendor: "태명",
            payment_status: "paid",
            paid_date: "2026-12-01",
            receipt_status: "received",
            received_date: "2026-12-01",
            tax_invoice_received: true,
            row_version: 4,
          },
        },
        error: null,
      };
    },
    legacySave: async () => { legacyCalls += 1; return { data: null, error: null }; },
  });
  assert.equal(onRes.ok, true);
  assert.equal(onRes.mode, "atomic");
  assert.equal(rpcCalls, 1);
  assert.equal(legacyCalls, 1); // legacy 추가 호출 0회
  assert.equal(capturedArgs.p_is_new, false);
  assert.equal(capturedArgs.p_expected_version, 3);
  assert.equal(capturedArgs.p_request_id, "req-edit-1");

  const mapped = toPurchase(onRes.data);
  assert.equal(mapped.row_version, 4);
  assert.equal(mapped.paymentStatus, "paid");
  assert.equal(mapped.receiptStatus, "received");
  assert.equal(mapped.taxInvoiceReceived, true);
});

test("P4-03. 플래그 ON 상태에서 RPC 오류·미적용·네트워크 유실 시 기존 저장 방식으로 절대 자동 폴백하지 않는다", async () => {
  let legacyCalls = 0;

  const missingRpc = await executeAtomicPurchaseSave({
    enabled: true,
    purchaseDbPayload: { id: "p1" },
    isNew: true,
    expectedVersion: null,
    requestId: "req-missing",
    rpcSavePurchaseSafe: async () => ({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function public.save_purchase_safe" },
    }),
    legacySave: async () => { legacyCalls += 1; return { data: { id: "p1" }, error: null }; },
  });
  assert.equal(missingRpc.ok, false);
  assert.equal(legacyCalls, 0);
  assert.match(missingRpc.message, /자동 전환하지 않았습니다/);

  const networkLost = await executeAtomicPurchaseSave({
    enabled: true,
    purchaseDbPayload: { id: "p1" },
    isNew: true,
    expectedVersion: null,
    requestId: "req-net",
    rpcSavePurchaseSafe: async () => { throw new Error("TypeError: Failed to fetch"); },
    legacySave: async () => { legacyCalls += 1; return { data: { id: "p1" }, error: null }; },
  });
  assert.equal(networkLost.ok, false);
  assert.equal(networkLost.uncertainOutcome, true);
  assert.equal(legacyCalls, 0);
  assert.match(networkLost.message, /자동 재전송하지 않았습니다/);

  assert.match(formatAtomicRpcError("구매 저장", { code: "40001", message: "version_conflict" }), /먼저 수정/);
  assert.match(formatAtomicRpcError("구매 저장", { code: "40001", message: "deleted_conflict" }), /이미 삭제한 자료/);
  assert.match(formatAtomicRpcError("구매 저장", { code: "23505", message: "idempotency_conflict" }), /다른 내용/);
});

test("P4-04. 정비+구매연결 통합 저장은 플래그 ON에서 단일 RPC를 호출하고 실패 시 legacy로 폴백하지 않는다", async () => {
  let legacyCalls = 0;
  let rpcCalls = 0;

  const okRes = await executeAtomicMaintenanceSaveRpc({
    enabled: true,
    maintDbPayload: { id: "m1", title: "크러셔 정비", supplyTotal: 1000, vatTotal: 100 },
    linksDbPayload: [{ maintenance_row_id: "mr1", purchase_id: "p1", purchase_row_id: "pr1", used_qty: 2 }],
    isNew: true,
    expectedVersion: null,
    requestId: "req-m1",
    rpcSaveMaintenanceWithLinks: async () => {
      rpcCalls += 1;
      return {
        data: {
          ok: true,
          id: "m1",
          row_version: 1,
          maintenance: { id: "m1", title: "크러셔 정비", row_version: 1 },
          links: [{ id: "l1", maintenance_id: "m1", purchase_id: "p1", used_qty: 2 }],
          idempotent_replay: true,
        },
        error: null,
      };
    },
    legacySave: async () => { legacyCalls += 1; return { ok: true, data: null, links: [] }; },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.idempotentReplay, true);
  assert.equal(rpcCalls, 1);
  assert.equal(legacyCalls, 0);

  const failRes = await executeAtomicMaintenanceSaveRpc({
    enabled: true,
    maintDbPayload: { id: "m2" },
    linksDbPayload: [],
    isNew: false,
    expectedVersion: 1,
    requestId: "req-m2",
    rpcSaveMaintenanceWithLinks: async () => ({
      data: null,
      error: { code: "23514", message: "구매수량 초과" },
    }),
    legacySave: async () => { legacyCalls += 1; return { ok: true, data: null, links: [] }; },
  });
  assert.equal(failRes.ok, false);
  assert.equal(legacyCalls, 0);
});

test("P4-05. 휴지통 이동·복원은 플래그 OFF/ON 양쪽 동작하고 ON 실패 시 legacy 폴백하지 않는다", async () => {
  let legacyTrashCalls = 0;
  let legacyRestoreCalls = 0;

  const offTrash = await executeAtomicMoveToTrash({
    enabled: false,
    sourceTable: "purchases",
    module: "구매",
    recordId: "p1",
    title: "t",
    detail: "d",
    rpcMoveToTrash: async () => ({ data: { ok: true }, error: null }),
    legacyMoveToTrash: async () => { legacyTrashCalls += 1; return { ok: true }; },
  });
  assert.equal(offTrash.ok, true);
  assert.equal(offTrash.mode, "legacy");
  assert.equal(legacyTrashCalls, 1);

  const onTrashFail = await executeAtomicMoveToTrash({
    enabled: true,
    sourceTable: "purchases",
    module: "구매",
    recordId: "p1",
    title: "t",
    detail: "d",
    rpcMoveToTrash: async () => ({ data: null, error: { code: "23503", message: "연결된 정비 남음" } }),
    legacyMoveToTrash: async () => { legacyTrashCalls += 1; return { ok: true }; },
  });
  assert.equal(onTrashFail.ok, false);
  assert.equal(legacyTrashCalls, 1);

  const onRestoreFail = await executeAtomicRestoreFromTrash({
    enabled: true,
    trashId: "tr-1",
    rpcRestoreFromTrash: async () => ({ data: null, error: { code: "23514", message: "구매수량 소진" } }),
    legacyRestoreFromTrash: async () => { legacyRestoreCalls += 1; return { ok: true }; },
  });
  assert.equal(onRestoreFail.ok, false);
  assert.equal(legacyRestoreCalls, 0);
});

test("P4-06. 3차 보완 SQL은 authenticated EXECUTE 권한·created_by 소유자 검증·p_is_new NULL 차단을 포함한다", () => {
  const sql = fs.readFileSync(
    path.join(rootDir, "supabase/review/phase3_01_purchase_maintenance_integrity_review.sql"),
    "utf8",
  );
  assert.match(sql, /grant execute on function private\.erp_check_idempotency\(text, text, text, text\) to authenticated/);
  assert.match(sql, /grant execute on function private\.erp_store_idempotency\(text, text, text, text, jsonb\) to authenticated/);
  assert.match(sql, /v_rec\.created_by is distinct from v_caller_uid/);
  assert.match(sql, /if p_is_new is null then/);
});
