import { numericValue } from "../purchase/purchaseModel";
import { normalizePurchasePriceText } from "../purchase/purchasePriceHistory";
import type { MaintenancePurchaseLink, Purchase, PurchaseRow } from "../purchase/purchaseTypes";
import type { MaintItem } from "./maintenanceTypes";

const QUANTITY_SCALE = 1000;

export const toQuantityMilli = (value: unknown): number => {
  const num = numericValue(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * QUANTITY_SCALE);
};

export const fromQuantityMilli = (milli: number): number => milli / QUANTITY_SCALE;

export type PurchaseRowEditViolation =
  | { reason: "linked-row-removed" }
  | { reason: "quantity-below-used"; itemName: string; usedQty: number }
  | { reason: "item-name-changed" };

export type MaintenanceSaveLinkValidation =
  | { valid: true }
  | { valid: false; reason: "invalid-maintenance-row"; message: string }
  | { valid: false; reason: "linked-item-name-changed"; message: string }
  | { valid: false; reason: "maintenance-row-quantity-exceeded"; itemName: string; linkedQty: number; maintenanceQty: number; message: string }
  | { valid: false; reason: "purchase-row-not-found"; purchaseId: string; purchaseRowId: string; message: string }
  | { valid: false; reason: "purchase-quantity-exceeded"; itemName: string; usedQty: number; purchaseQty: number; message: string };

export const getMaintenancePurchaseUsage = (links: MaintenancePurchaseLink[]) => {
  const usageMilli = new Map<string, number>();
  links.forEach((link) => {
    const key = link.purchase_id + "\u001f" + link.purchase_row_id;
    usageMilli.set(key, (usageMilli.get(key) || 0) + toQuantityMilli(link.used_qty));
  });
  const usage = new Map<string, number>();
  usageMilli.forEach((milli, key) => {
    usage.set(key, fromQuantityMilli(milli));
  });
  return usage;
};

export const validateLinkedPurchaseRowsForEdit = ({
  purchaseId,
  rows,
  links,
}: {
  purchaseId: string;
  rows: PurchaseRow[];
  links: MaintenancePurchaseLink[];
}): PurchaseRowEditViolation | null => {
  const linkedRows = links.filter((link) => link.purchase_id === purchaseId);
  if (!linkedRows.length) return null;

  const nextRowsById = new Map(rows.map((row) => [String(row.id), row]));
  if (linkedRows.some((link) => !nextRowsById.has(link.purchase_row_id))) {
    return { reason: "linked-row-removed" };
  }

  const usedMilliByRow = new Map<string, number>();
  linkedRows.forEach((link) => {
    usedMilliByRow.set(
      link.purchase_row_id,
      (usedMilliByRow.get(link.purchase_row_id) || 0) + toQuantityMilli(link.used_qty),
    );
  });
  for (const [rowId, usedMilli] of usedMilliByRow.entries()) {
    const nextRow = nextRowsById.get(rowId);
    if (nextRow && usedMilli > toQuantityMilli(nextRow.qty)) {
      return {
        reason: "quantity-below-used",
        itemName: nextRow.item || "구매 품목",
        usedQty: fromQuantityMilli(usedMilli),
      };
    }
  }

  const changedName = linkedRows.some((link) => {
    const nextRow = nextRowsById.get(link.purchase_row_id);
    return Boolean(nextRow) &&
      normalizePurchasePriceText(nextRow!.item) !== normalizePurchasePriceText(link.item_name);
  });
  return changedName ? { reason: "item-name-changed" } : null;
};

export const validateMaintenanceSaveLinks = ({
  validItems,
  nextLinks,
  otherMaintenanceLinks,
  purchases,
}: {
  validItems: MaintItem[];
  nextLinks: MaintenancePurchaseLink[];
  otherMaintenanceLinks: MaintenancePurchaseLink[];
  purchases: Purchase[];
}): MaintenanceSaveLinkValidation => {
  const validRowIds = new Set(validItems.map((row) => row.id));
  const invalidLinks = nextLinks.filter((link) => !validRowIds.has(link.maintenance_row_id));
  if (invalidLinks.length) {
    return {
      valid: false,
      reason: "invalid-maintenance-row",
      message: "구매품목이 연결된 정비 행은 먼저 연결을 해제한 후 삭제하거나 품목을 변경하세요.",
    };
  }

  const changedLinkedItems = nextLinks.filter((link) => {
    const maintenanceRow = validItems.find((row) => row.id === link.maintenance_row_id);
    if (!maintenanceRow) return false;
    return normalizePurchasePriceText(maintenanceRow.item)
      !== normalizePurchasePriceText(link.item_name);
  });
  if (changedLinkedItems.length) {
    return {
      valid: false,
      reason: "linked-item-name-changed",
      message: "구매품목이 연결된 정비 행의 품목명은 변경할 수 없습니다. 규격은 달라도 연결할 수 있습니다.",
    };
  }

  const rowUsageMilli = new Map<string, number>();
  nextLinks.forEach((link) => {
    rowUsageMilli.set(
      link.maintenance_row_id,
      (rowUsageMilli.get(link.maintenance_row_id) || 0) + toQuantityMilli(link.used_qty),
    );
  });
  for (const row of validItems) {
    const linkedMilli = rowUsageMilli.get(row.id) || 0;
    const rowQtyMilli = toQuantityMilli(row.qty);
    if (linkedMilli > rowQtyMilli) {
      const linkedQty = fromQuantityMilli(linkedMilli);
      const maintenanceQty = fromQuantityMilli(rowQtyMilli);
      return {
        valid: false,
        reason: "maintenance-row-quantity-exceeded",
        itemName: row.item || "정비 품목",
        linkedQty,
        maintenanceQty,
        message: `${row.item || "정비 품목"}의 구매 연결수량(${linkedQty})이 정비 수량(${maintenanceQty})을 초과합니다.`,
      };
    }
  }

  if (!nextLinks.length) return { valid: true };

  // 현재 정비 등록/수정과 직접 관련된 구매 행만 검증하여 무관한 과거 고아 연결로 인한 전체 차단을 방지한다.
  const touchedPurchaseKeys = new Set(
    nextLinks.map((link) => `${link.purchase_id}\u001f${link.purchase_row_id}`),
  );
  const purchaseUsageMilli = new Map<string, number>();
  otherMaintenanceLinks.forEach((link) => {
    const key = `${link.purchase_id}\u001f${link.purchase_row_id}`;
    if (!touchedPurchaseKeys.has(key)) return;
    purchaseUsageMilli.set(key, (purchaseUsageMilli.get(key) || 0) + toQuantityMilli(link.used_qty));
  });
  nextLinks.forEach((link) => {
    const key = `${link.purchase_id}\u001f${link.purchase_row_id}`;
    purchaseUsageMilli.set(key, (purchaseUsageMilli.get(key) || 0) + toQuantityMilli(link.used_qty));
  });

  for (const key of touchedPurchaseKeys) {
    const [purchaseId, purchaseRowId] = key.split("\u001f");
    const purchase = purchases.find((item) => item.id === purchaseId);
    const purchaseRow = purchase?.rows.find((row) => String(row.id) === purchaseRowId);
    if (!purchase || !purchaseRow) {
      return {
        valid: false,
        reason: "purchase-row-not-found",
        purchaseId,
        purchaseRowId,
        message: "연결된 구매 품목을 찾지 못했습니다. 구매내역을 확인한 후 다시 저장하세요.",
      };
    }
    const usedMilli = purchaseUsageMilli.get(key) || 0;
    const purchaseQtyMilli = toQuantityMilli(purchaseRow.qty);
    if (usedMilli > purchaseQtyMilli) {
      const usedQty = fromQuantityMilli(usedMilli);
      const purchaseQty = fromQuantityMilli(purchaseQtyMilli);
      return {
        valid: false,
        reason: "purchase-quantity-exceeded",
        itemName: purchaseRow.item || "구매 품목",
        usedQty,
        purchaseQty,
        message: `${purchaseRow.item || "구매 품목"}의 정비 연결수량(${usedQty})이 구매수량(${purchaseQty})을 초과합니다.`,
      };
    }
  }

  return { valid: true };
};

