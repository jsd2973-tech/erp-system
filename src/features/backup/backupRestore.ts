import { fromQuantityMilli, toQuantityMilli } from "../maintenance/maintenancePurchaseModel";
import { fromPurchase, normalizePurchaseReceiptStatus, toMaintenancePurchaseLink, toPurchase } from "../purchase/purchaseModel";
import type { Purchase } from "../purchase/purchaseTypes";
import { BACKUP_TABLE_SPECS, type BackupTableSpec } from "./backupCatalog";

export type RestoreValidationIssue = {
  table: string;
  message: string;
};

export type RestoreTablePlan = {
  spec: BackupTableSpec;
  rows: Record<string, unknown>[];
  totalRows: number;
  insertCount: number;
  overwriteCount: number;
};

export type RestorePlanResult = {
  valid: boolean;
  errors: RestoreValidationIssue[];
  warnings: RestoreValidationIssue[];
  tablePlans: RestoreTablePlan[];
  totalRows: number;
  totalInserts: number;
  totalOverwrites: number;
};

export type RestoreExecutionResult = {
  ok: boolean;
  appliedTables: Array<{ table: string; label: string; count: number }>;
  failedTable?: { table: string; label: string; error: string };
};

const asPlainRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

/**
 * 기존 v1 백업 JSON(루트 평면 구조 또는 { backup_version: "taemyung-erp-v1", data })과
 * 신규 v2 백업 JSON 모두를 호환 파싱한다.
 */
export const parseBackupJson = (rawText: string): {
  ok: true;
  version: string;
  tables: Map<string, unknown>;
} | {
  ok: false;
  error: string;
} => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const message = error instanceof Error ? error.message : "JSON 파싱 실패";
    return { ok: false, error: `백업 JSON 형식이 올바르지 않습니다: ${message}` };
  }

  const root = asPlainRecord(parsed);
  if (!root) {
    return { ok: false, error: "백업 파일의 최상위 구조는 JSON 객체여야 합니다." };
  }

  const dataObj = asPlainRecord(root.data) || root;
  const version = typeof root.backup_version === "string" ? root.backup_version : "legacy-v1";
  const tables = new Map<string, unknown>();

  for (const spec of BACKUP_TABLE_SPECS) {
    for (const candidateKey of spec.backupKeys) {
      if (candidateKey in dataObj && dataObj[candidateKey] !== undefined) {
        tables.set(spec.table, dataObj[candidateKey]);
        break;
      }
    }
  }

  return { ok: true, version, tables };
};

export const normalizeRowForRestore = (
  table: string,
  row: Record<string, unknown>,
): Record<string, unknown> => {
  if (table === "purchases") {
    return fromPurchase(toPurchase(row));
  }
  if (table === "maintenance_purchase_links") {
    const link = toMaintenancePurchaseLink(row);
    return {
      id: link.id,
      maintenance_id: link.maintenance_id,
      maintenance_row_id: link.maintenance_row_id,
      purchase_id: link.purchase_id,
      purchase_row_id: link.purchase_row_id,
      item_name: link.item_name,
      spec: link.spec,
      used_qty: link.used_qty,
      unit_price_snapshot: link.unit_price_snapshot,
      purchase_date_snapshot: link.purchase_date_snapshot,
      vendor_snapshot: link.vendor_snapshot,
      maintenance_date_snapshot: link.maintenance_date_snapshot,
      maintenance_equipment_snapshot: link.maintenance_equipment_snapshot,
      maintenance_title_snapshot: link.maintenance_title_snapshot,
      created_by: row.created_by ?? null,
      created_at: row.created_at ?? new Date().toISOString(),
    };
  }
  return row;
};

/**
 * 복구 실행 전 전체 데이터 형식·중복 ID·제약조건·참조 무결성·연결 수량을 사전 검사하고
 * 테이블별 예상 변경(신규/덮어쓰기) 건수를 계산한다.
 */
export const validateAndPlanRestore = ({
  parsedTables,
  existingIdsByTable,
  existingPurchases = [],
  existingMaintIds = new Set<string>(),
}: {
  parsedTables: Map<string, unknown>;
  existingIdsByTable: Record<string, Set<string>>;
  existingPurchases?: Purchase[];
  existingMaintIds?: Set<string>;
}): RestorePlanResult => {
  const errors: RestoreValidationIssue[] = [];
  const warnings: RestoreValidationIssue[] = [];
  const tablePlans: RestoreTablePlan[] = [];
  const normalizedRowsByTable = new Map<string, Record<string, unknown>[]>();
  const backupIdsByTable = new Map<string, Set<string>>();

  // 1) 테이블 형식·필수 PK·중복 ID·고유키 검사
  for (const spec of BACKUP_TABLE_SPECS) {
    if (!parsedTables.has(spec.table)) continue;
    const rawValue = parsedTables.get(spec.table);
    if (!Array.isArray(rawValue)) {
      errors.push({ table: spec.table, message: `${spec.label}(${spec.table}) 데이터가 배열 형식이 아닙니다.` });
      continue;
    }

    const seenIds = new Set<string>();
    const seenSecondaryKeys = new Set<string>();
    const validRows: Record<string, unknown>[] = [];

    rawValue.forEach((entry, index) => {
      const record = asPlainRecord(entry);
      if (!record) {
        errors.push({ table: spec.table, message: `${spec.label} ${index + 1}번째 행이 객체 형식이 아닙니다.` });
        return;
      }

      const pkRaw = record[spec.primaryKey];
      const pk = pkRaw !== undefined && pkRaw !== null ? String(pkRaw).trim() : "";
      if (!pk) {
        errors.push({ table: spec.table, message: `${spec.label} ${index + 1}번째 행에 필수 식별자(${spec.primaryKey})가 없습니다.` });
        return;
      }

      if (seenIds.has(pk)) {
        errors.push({ table: spec.table, message: `${spec.label}에 중복된 ID(${pk})가 포함되어 있습니다.` });
        return;
      }
      seenIds.add(pk);

      // 보조 UNIQUE 제약 사전 검사
      if (spec.table === "maintenance_equipment_items" || spec.table === "maintenance_equipment_history") {
        const sourceKey = String(record.source_key || "").trim();
        if (sourceKey) {
          if (seenSecondaryKeys.has(sourceKey)) {
            errors.push({ table: spec.table, message: `${spec.label}에 중복된 source_key(${sourceKey})가 포함되어 있습니다.` });
            return;
          }
          seenSecondaryKeys.add(sourceKey);
        }
      }
      if (spec.table === "fuel_records") {
        const fp = String(record.source_fingerprint || "").trim();
        if (fp) {
          if (seenSecondaryKeys.has(fp)) {
            errors.push({ table: spec.table, message: `${spec.label}에 중복된 source_fingerprint(${fp})가 포함되어 있습니다.` });
            return;
          }
          seenSecondaryKeys.add(fp);
        }
      }
      if (spec.table === "maintenance_purchase_links") {
        const compositeKey = [
          String(record.maintenance_id || ""),
          String(record.maintenance_row_id || ""),
          String(record.purchase_id || ""),
          String(record.purchase_row_id || ""),
        ].join("\u001f");
        if (seenSecondaryKeys.has(compositeKey)) {
          errors.push({ table: spec.table, message: `구매-정비연결에 중복 연결 키가 포함되어 있습니다. (id: ${pk})` });
          return;
        }
        seenSecondaryKeys.add(compositeKey);
      }

      // purchases check 제약 사전 검사 (receipt_status = 'received' <-> received_date not null)
      if (spec.table === "purchases") {
        const receiptStatus = normalizePurchaseReceiptStatus(record.receipt_status ?? record.receiptStatus);
        const receivedDate = String(record.received_date ?? record.receivedDate ?? "").trim();
        if (receiptStatus === "received" && !receivedDate) {
          errors.push({
            table: spec.table,
            message: `구매내역(${pk})은 수취완료 상태이지만 수취일(received_date)이 비어 있어 DB 제약조건에 위배됩니다.`,
          });
          return;
        }
      }

      validRows.push(normalizeRowForRestore(spec.table, record));
    });

    normalizedRowsByTable.set(spec.table, validRows);
    backupIdsByTable.set(spec.table, seenIds);

    if (validRows.length > 0) {
      const existingIds = existingIdsByTable[spec.table] || new Set<string>();
      let overwriteCount = 0;
      for (const id of seenIds) {
        if (existingIds.has(id)) overwriteCount += 1;
      }
      tablePlans.push({
        spec,
        rows: validRows,
        totalRows: validRows.length,
        insertCount: validRows.length - overwriteCount,
        overwriteCount,
      });
    }
  }

  if (!tablePlans.length && !errors.length) {
    errors.push({ table: "backup", message: "복구할 업무 데이터가 백업 파일에 없습니다." });
  }

  // 2) 참조 무결성 및 구매-정비 연결 수량 검사
  const backupPurchasesById = new Map<string, Purchase>();
  (normalizedRowsByTable.get("purchases") || []).forEach((row) => {
    const p = toPurchase(row);
    backupPurchasesById.set(p.id, p);
  });
  const combinedPurchasesById = new Map<string, Purchase>();
  existingPurchases.forEach((p) => combinedPurchasesById.set(p.id, p));
  backupPurchasesById.forEach((p, id) => combinedPurchasesById.set(id, p));

  const combinedMaintIds = new Set<string>([
    ...existingMaintIds,
    ...(existingIdsByTable.maints || []),
    ...(backupIdsByTable.get("maints") || []),
  ]);

  const backupLinks = normalizedRowsByTable.get("maintenance_purchase_links") || [];
  if (backupLinks.length) {
    const usedMilliByPurchaseRow = new Map<string, number>();

    for (const row of backupLinks) {
      const link = toMaintenancePurchaseLink(row);
      const usedMilli = toQuantityMilli(link.used_qty);
      if (usedMilli <= 0) {
        errors.push({
          table: "maintenance_purchase_links",
          message: `구매-정비연결(${link.id})의 사용수량이 0 이하입니다.`,
        });
        continue;
      }
      if (!combinedMaintIds.has(link.maintenance_id)) {
        errors.push({
          table: "maintenance_purchase_links",
          message: `구매-정비연결(${link.id})이 참조하는 정비(${link.maintenance_id})가 백업 및 현재 DB에 존재하지 않습니다.`,
        });
        continue;
      }
      const purchase = combinedPurchasesById.get(link.purchase_id);
      const purchaseRow = purchase?.rows?.find((r) => String(r.id) === String(link.purchase_row_id));
      if (!purchase || !purchaseRow) {
        errors.push({
          table: "maintenance_purchase_links",
          message: `구매-정비연결(${link.id})이 참조하는 구매 행(${link.purchase_id}/${link.purchase_row_id})이 존재하지 않습니다.`,
        });
        continue;
      }

      const key = `${link.purchase_id}\u001f${link.purchase_row_id}`;
      usedMilliByPurchaseRow.set(key, (usedMilliByPurchaseRow.get(key) || 0) + usedMilli);
    }

    for (const [key, usedMilli] of usedMilliByPurchaseRow.entries()) {
      const [purchaseId, purchaseRowId] = key.split("\u001f");
      const purchase = combinedPurchasesById.get(purchaseId);
      const purchaseRow = purchase?.rows?.find((r) => String(r.id) === purchaseRowId);
      if (!purchaseRow) continue;
      const purchaseQtyMilli = toQuantityMilli(purchaseRow.qty);
      if (usedMilli > purchaseQtyMilli) {
        errors.push({
          table: "maintenance_purchase_links",
          message: `구매 품목(${purchaseRow.item || purchaseRowId})의 백업 연결 수량 합계(${fromQuantityMilli(usedMilli)})가 구매수량(${fromQuantityMilli(purchaseQtyMilli)})을 초과합니다.`,
        });
      }
    }
  }

  // 배차 FK 참조 검사
  const combinedOrderIds = new Set<string>([
    ...(existingIdsByTable.dispatch_orders || []),
    ...(backupIdsByTable.get("dispatch_orders") || []),
  ]);
  for (const childTable of ["dispatch_order_vehicles", "dispatch_trips"] as const) {
    for (const row of normalizedRowsByTable.get(childTable) || []) {
      const orderId = String(row.order_id || "").trim();
      if (orderId && !combinedOrderIds.has(orderId)) {
        errors.push({
          table: childTable,
          message: `${childTable}(${String(row.id)})이 참조하는 배차지시(${orderId})가 존재하지 않습니다.`,
        });
      }
    }
  }

  const combinedTripIds = new Set<string>([
    ...(existingIdsByTable.dispatch_trips || []),
    ...(backupIdsByTable.get("dispatch_trips") || []),
  ]);
  for (const childTable of ["dispatch_trip_locations", "dispatch_trip_corrections"] as const) {
    for (const row of normalizedRowsByTable.get(childTable) || []) {
      const tripId = String(row.trip_id || "").trim();
      if (tripId && !combinedTripIds.has(tripId)) {
        errors.push({
          table: childTable,
          message: `${childTable}(${String(row.id)})이 참조하는 운행기록(${tripId})이 존재하지 않습니다.`,
        });
      }
    }
  }

  const totalRows = tablePlans.reduce((sum, plan) => sum + plan.totalRows, 0);
  const totalInserts = tablePlans.reduce((sum, plan) => sum + plan.insertCount, 0);
  const totalOverwrites = tablePlans.reduce((sum, plan) => sum + plan.overwriteCount, 0);

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    tablePlans,
    totalRows,
    totalInserts,
    totalOverwrites,
  };
};

export const formatRestorePlanSummary = (plan: RestorePlanResult): string => {
  const header = `복구 대상 총 ${plan.totalRows}건 (신규 ${plan.totalInserts}건 · 기존 덮어쓰기 ${plan.totalOverwrites}건, 기존 데이터 삭제 없음)`;
  const lines = plan.tablePlans.map(
    (entry) => `- ${entry.spec.label}(${entry.spec.table}): 총 ${entry.totalRows}건 (신규 ${entry.insertCount}, 덮어쓰기 ${entry.overwriteCount})`,
  );
  return `${header}\n\n${lines.join("\n")}`;
};

export const executeRestorePlan = async ({
  plan,
  upsertTableRows,
}: {
  plan: RestorePlanResult;
  upsertTableRows: (table: string, rows: Record<string, unknown>[]) => PromiseLike<{ message: string } | null>;
}): Promise<RestoreExecutionResult> => {
  if (!plan.valid) {
    return {
      ok: false,
      appliedTables: [],
      failedTable: {
        table: "validation",
        label: "사전 검증",
        error: plan.errors[0]?.message || "사전 검증에 실패하여 복구를 실행하지 않았습니다.",
      },
    };
  }

  const appliedTables: Array<{ table: string; label: string; count: number }> = [];

  for (const entry of plan.tablePlans) {
    const error = await upsertTableRows(entry.spec.table, entry.rows);
    if (error) {
      return {
        ok: false,
        appliedTables,
        failedTable: {
          table: entry.spec.table,
          label: entry.spec.label,
          error: error.message,
        },
      };
    }
    appliedTables.push({
      table: entry.spec.table,
      label: entry.spec.label,
      count: entry.rows.length,
    });
  }

  return { ok: true, appliedTables };
};
