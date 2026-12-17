import { validateLinkedPurchaseRowsForEdit, toQuantityMilli } from "../maintenance/maintenancePurchaseModel";
import { getPurchaseReceiptFields, numericValue } from "./purchaseModel";
import { normalizePurchasePriceText } from "./purchasePriceHistory";
import type { MaintenancePurchaseLink, Purchase, PurchaseRow } from "./purchaseTypes";

export type PurchaseExcelImportIssue = {
  purchaseId: string;
  date: string;
  vendor: string;
  reason: string;
};

export type PurchaseExcelImportPlan = {
  toCreate: Purchase[];
  toUpdate: Purchase[];
  blocked: PurchaseExcelImportIssue[];
};

export type PurchaseExcelImportExecutionResult = {
  createdCount: number;
  updatedCount: number;
  succeededCount: number;
  skippedRows: number;
  failedCount: number;
  unprocessedCount: number;
  blocked: PurchaseExcelImportIssue[];
  conflicts: PurchaseExcelImportIssue[];
  errors: PurchaseExcelImportIssue[];
};

const exactRowFingerprint = (row: PurchaseRow) => [
  normalizePurchasePriceText(row.item),
  normalizePurchasePriceText(row.spec),
  toQuantityMilli(row.qty),
  Math.round(numericValue(row.price) * 1000),
  Math.round(numericValue(row.supply)),
  Math.round(numericValue(row.vat)),
  Math.round(numericValue(row.total)),
].join("\u001f");

type RowResolutionResult =
  | { ok: true; rows: PurchaseRow[] }
  | { ok: false; reason: string };

/**
 * 기존 구매내역 재업로드 시 purchase_row_id를 안전하게 보존한다.
 * - 동일 엑셀 반복 업로드(행 수·순서·내용 완전 일치)는 기존 행 ID를 1:1 그대로 유지한다.
 * - 변경이 있는 경우, 기존/신규 양쪽에서 품목명이 유일(1건)한 행만 ID를 보존한다.
 * - 동일 품목명이 복수 행으로 존재해 품목명·규격·수량만으로 추측해야 하는 경우,
 *   정비 연결이 있는 구매 건은 불확실한 자동 매칭을 하지 않고 반영을 중단한다.
 */
const resolveRowsForReupload = ({
  existingPurchase,
  incomingRows,
  purchaseLinks,
  createRowId,
}: {
  existingPurchase: Purchase;
  incomingRows: PurchaseRow[];
  purchaseLinks: MaintenancePurchaseLink[];
  createRowId: () => string;
}): RowResolutionResult => {
  const existingRows = existingPurchase.rows || [];
  const linkedRowIds = new Set(purchaseLinks.map((link) => String(link.purchase_row_id)));

  // 1) 완전 동일 재업로드 (위치·품목·규격·수량·단가·금액 100% 일치)
  const isExactPositionalMatch =
    existingRows.length === incomingRows.length
    && existingRows.every((existingRow, index) =>
      exactRowFingerprint(existingRow) === exactRowFingerprint(incomingRows[index]),
    );

  let resolvedRows: PurchaseRow[];
  if (isExactPositionalMatch) {
    resolvedRows = incomingRows.map((row, index) => ({
      ...row,
      id: String(existingRows[index].id || createRowId()),
    }));
  } else {
    // 2) 변경이 있는 경우: 양쪽 모두에서 품목명이 유일(1회)한 경우에만 안전하게 ID 보존
    const existingCountByItem = new Map<string, number>();
    const existingSingleByItem = new Map<string, PurchaseRow>();
    existingRows.forEach((row) => {
      const key = normalizePurchasePriceText(row.item);
      if (!key) return;
      const count = (existingCountByItem.get(key) || 0) + 1;
      existingCountByItem.set(key, count);
      if (count === 1) existingSingleByItem.set(key, row);
      else existingSingleByItem.delete(key);
    });

    const incomingCountByItem = new Map<string, number>();
    incomingRows.forEach((row) => {
      const key = normalizePurchasePriceText(row.item);
      if (!key) return;
      incomingCountByItem.set(key, (incomingCountByItem.get(key) || 0) + 1);
    });

    // 정비에 연결된 기존 행이 안전하게 1:1 매칭 가능한지 먼저 검사
    for (const existingRow of existingRows) {
      const existingRowId = String(existingRow.id || "");
      if (!linkedRowIds.has(existingRowId)) continue;

      const itemKey = normalizePurchasePriceText(existingRow.item);
      const existingCount = existingCountByItem.get(itemKey) || 0;
      const incomingCount = incomingCountByItem.get(itemKey) || 0;

      if (incomingCount === 0) {
        return {
          ok: false,
          reason: `정비에 연결된 품목(${existingRow.item || "품목"})이 엑셀에서 누락되어 반영을 중단했습니다.`,
        };
      }
      if (existingCount !== 1 || incomingCount !== 1) {
        return {
          ok: false,
          reason: `정비에 연결된 품목(${existingRow.item || "품목"})이 복수 행으로 존재하여 안전한 연결 ID 매칭이 불가능하므로 반영을 중단했습니다.`,
        };
      }
    }

    // 연결 링크가 존재하지만 기존 구매 행 자체에 없는 고아 링크 보호
    const existingRowIdSet = new Set(existingRows.map((row) => String(row.id || "")));
    const missingFromExisting = purchaseLinks.find((link) => !existingRowIdSet.has(String(link.purchase_row_id)));
    if (missingFromExisting) {
      return {
        ok: false,
        reason: `기존 정비 연결(${missingFromExisting.item_name || "품목"})에 해당하는 구매 행을 확인할 수 없어 반영을 중단했습니다.`,
      };
    }

    resolvedRows = incomingRows.map((row) => {
      const itemKey = normalizePurchasePriceText(row.item);
      const existingSingle = existingSingleByItem.get(itemKey);
      const incomingCount = incomingCountByItem.get(itemKey) || 0;
      if (existingSingle && incomingCount === 1) {
        return { ...row, id: String(existingSingle.id) };
      }
      return { ...row, id: createRowId() };
    });
  }

  // 3) 정비 연결 무결성 최종 검증 (연결 품목 삭제·품목명 변경·사용량 미만 수량 축소 차단)
  const violation = validateLinkedPurchaseRowsForEdit({
    purchaseId: existingPurchase.id,
    rows: resolvedRows,
    links: purchaseLinks,
  });
  if (violation?.reason === "linked-row-removed") {
    return {
      ok: false,
      reason: "정비에 연결된 품목 행이 삭제되거나 ID가 변경되어 반영을 중단했습니다.",
    };
  }
  if (violation?.reason === "quantity-below-used") {
    return {
      ok: false,
      reason: `${violation.itemName}은 정비에 ${violation.usedQty}개가 연결되어 있어 수량을 ${violation.usedQty}개 미만으로 줄일 수 없습니다.`,
    };
  }
  if (violation?.reason === "item-name-changed") {
    return {
      ok: false,
      reason: "정비에 연결된 구매 품목의 품목명이 변경되어 반영을 중단했습니다.",
    };
  }

  return { ok: true, rows: resolvedRows };
};

export const planPurchaseExcelImport = ({
  incomingPurchases,
  existingPurchases,
  maintenancePurchaseLinks,
  createRowId,
}: {
  incomingPurchases: Purchase[];
  existingPurchases: Purchase[];
  maintenancePurchaseLinks: MaintenancePurchaseLink[];
  createRowId: () => string;
}): PurchaseExcelImportPlan => {
  const existingById = new Map(existingPurchases.map((purchase) => [purchase.id, purchase]));
  const linksByPurchaseId = new Map<string, MaintenancePurchaseLink[]>();
  maintenancePurchaseLinks.forEach((link) => {
    const list = linksByPurchaseId.get(link.purchase_id) || [];
    list.push(link);
    linksByPurchaseId.set(link.purchase_id, list);
  });

  const toCreate: Purchase[] = [];
  const toUpdate: Purchase[] = [];
  const blocked: PurchaseExcelImportIssue[] = [];

  for (const incoming of incomingPurchases) {
    const existing = existingById.get(incoming.id);
    if (!existing) {
      toCreate.push({
        ...incoming,
        rows: (incoming.rows || []).map((row) => ({ ...row, id: row.id || createRowId() })),
      });
      continue;
    }

    const purchaseLinks = linksByPurchaseId.get(existing.id) || [];
    const resolution = resolveRowsForReupload({
      existingPurchase: existing,
      incomingRows: incoming.rows || [],
      purchaseLinks,
      createRowId,
    });

    if (!resolution.ok) {
      blocked.push({
        purchaseId: existing.id,
        date: incoming.date || existing.date || "",
        vendor: incoming.vendor || existing.vendor || "",
        reason: resolution.reason,
      });
      continue;
    }

    toUpdate.push({
      ...incoming,
      id: existing.id,
      rows: resolution.rows,
      taxInvoiceReceived: Boolean(existing.taxInvoiceReceived),
      paymentStatus: existing.paymentStatus || "unpaid",
      paidDate: existing.paidDate || "",
      ...getPurchaseReceiptFields(existing),
      image_urls: [...(existing.image_urls || [])],
      image_url: existing.image_url || "",
    });
  }

  return { toCreate, toUpdate, blocked };
};

export const executePurchaseExcelImport = async ({
  plan,
  skippedRows,
  chunkSize = 500,
  insertNewPurchasesChunk,
  updateExistingPurchase,
}: {
  plan: PurchaseExcelImportPlan;
  skippedRows: number;
  chunkSize?: number;
  insertNewPurchasesChunk: (
    purchases: Purchase[],
  ) => PromiseLike<{ data: Array<{ id: string }> | null; error: { message: string } | null }>;
  updateExistingPurchase: (purchase: Purchase) => PromiseLike<{ error: { message: string } | null }>;
}): Promise<PurchaseExcelImportExecutionResult> => {
  let createdCount = 0;
  let updatedCount = 0;
  let failedCount = 0;
  let unprocessedCount = 0;
  const conflicts: PurchaseExcelImportIssue[] = [];
  const errors: PurchaseExcelImportIssue[] = [];

  // 신규 등록은 500건 단위 ON CONFLICT (id) DO NOTHING RETURNING id로 실행하여
  // (1) 조회 이후 타 사용자가 먼저 등록한 구매 건(상태·정비연결 포함)을 덮어쓰지 않고 보호하며
  // (2) 일부 묶음이 실패해도 이미 성공한 건수와 실패·미처리 건수를 정확하게 구분 집계한다.
  for (let index = 0; index < plan.toCreate.length; index += chunkSize) {
    const chunk = plan.toCreate.slice(index, index + chunkSize);
    const { data, error } = await insertNewPurchasesChunk(chunk);

    if (error) {
      failedCount += chunk.length;
      errors.push({
        purchaseId: `batch-create-${index}`,
        date: chunk[0]?.date || "",
        vendor: `신규 ${index + 1}~${index + chunk.length}번째(${chunk.length}건)`,
        reason: error.message,
      });
      unprocessedCount += plan.toCreate.length - (index + chunk.length);
      break;
    }

    const insertedIds = new Set((data || []).map((row) => String(row.id)));
    for (const purchase of chunk) {
      if (insertedIds.has(purchase.id)) {
        createdCount += 1;
      } else {
        conflicts.push({
          purchaseId: purchase.id,
          date: purchase.date || "",
          vendor: purchase.vendor || "",
          reason: "조회 이후 다른 사용자가 먼저 등록한 구매 건과 충돌하여 기존 상태·정비연결 보호를 위해 덮어쓰지 않았습니다.",
        });
      }
    }
  }

  // 기존 구매건은 상태 컬럼(payment_status, paid_date, receipt_status, received_date, tax_invoice_received)을
  // 덮어쓰지 않는 updatePurchaseDetails 경로로 개별 반영한다.
  for (const purchase of plan.toUpdate) {
    const { error } = await updateExistingPurchase(purchase);
    if (error) {
      failedCount += 1;
      errors.push({
        purchaseId: purchase.id,
        date: purchase.date || "",
        vendor: purchase.vendor || "",
        reason: error.message,
      });
    } else {
      updatedCount += 1;
    }
  }

  return {
    createdCount,
    updatedCount,
    succeededCount: createdCount + updatedCount,
    skippedRows,
    failedCount,
    unprocessedCount,
    blocked: plan.blocked,
    conflicts,
    errors,
  };
};
