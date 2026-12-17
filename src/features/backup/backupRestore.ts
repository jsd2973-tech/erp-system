import { fromQuantityMilli, toQuantityMilli } from "../maintenance/maintenancePurchaseModel";
import { fromPurchase, normalizePurchaseReceiptStatus, toMaintenancePurchaseLink, toPurchase } from "../purchase/purchaseModel";
import type { Purchase } from "../purchase/purchaseTypes";
import { BACKUP_TABLE_SPECS, type BackupTableSpec } from "./backupCatalog";

export type RestoreValidationIssue = {
  table: string;
  code?: "format" | "duplicate-id" | "unique-conflict" | "check-constraint" | "fk-missing" | "quantity-exceeded" | "permission";
  message: string;
  resolution?: string;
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
  mode: "atomic-rpc" | "sequential-upsert" | "blocked";
  /** 네트워크/타임아웃 오류로 서버 실제 반영 여부를 확인할 수 없는 경우 true */
  outcomeUnknown?: boolean;
  appliedTables: Array<{ table: string; label: string; count: number }>;
  failedTable?: { table: string; label: string; error: string };
};

const asPlainRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const normText = (value: unknown): string => String(value ?? "").trim().toLowerCase();

export const ALLOWED_TRASH_SOURCE_TABLES = new Set<string>([
  "vendors",
  "warehouse_groups",
  "warehouses",
  "items",
  "purchases",
  "maints",
  "card_uses",
  "permit_renewals",
  "vendor_accounts",
  "receipt_photos",
  "maintenance_photos",
  "maintenance_schedules",
  "update_notices",
  "site_notices",
  "fuel_records",
  "dispatch_orders",
]);

/** numeric(14,3) 기준 소수점 3자리 초과 여부 검사 */
export const hasExcessiveDecimalScale = (value: unknown): boolean => {
  if (value === null || value === undefined || value === "") return false;
  const raw = String(value).replace(/,/g, "").trim();
  if (!raw) return false;
  const num = Number(raw);
  if (!Number.isFinite(num)) return true;
  if (/e/i.test(raw)) {
    return Math.abs(Math.round(num * 1000) - num * 1000) > 1e-6;
  }
  const dotIdx = raw.indexOf(".");
  if (dotIdx < 0) return false;
  const frac = raw.slice(dotIdx + 1).replace(/0+$/, "");
  return frac.length > 3;
};

type UniqueKeyExtractor = {
  keyName: string;
  extract: (row: Record<string, unknown>) => string | null;
};

/**
 * 테이블별 보조 UNIQUE 제약조건 추출기 (SQL 마이그레이션 및 앱 스키마 기준).
 * - 백업 JSON 내부 중복 및 기존 DB와의 다른 ID 간 충돌을 모두 사전 차단한다.
 */
export const TABLE_UNIQUE_KEY_EXTRACTORS: Record<string, UniqueKeyExtractor[]> = {
  maintenance_equipment_items: [
    { keyName: "source_key", extract: (r) => normText(r.source_key) || null },
  ],
  maintenance_equipment_history: [
    { keyName: "source_key", extract: (r) => normText(r.source_key) || null },
  ],
  fuel_records: [
    { keyName: "source_fingerprint", extract: (r) => normText(r.source_fingerprint) || null },
  ],
  fuel_master_options: [
    {
      keyName: "(category, name)",
      extract: (r) => {
        const c = normText(r.category);
        const n = normText(r.name);
        return c && n ? `${c}\u001f${n}` : null;
      },
    },
  ],
  maintenance_purchase_links: [
    {
      keyName: "(maintenance_id, maintenance_row_id, purchase_id, purchase_row_id)",
      extract: (r) => {
        const m = String(r.maintenance_id || "").trim();
        const mr = String(r.maintenance_row_id || "").trim();
        const p = String(r.purchase_id || "").trim();
        const pr = String(r.purchase_row_id || "").trim();
        return m && mr && p && pr ? `${m}\u001f${mr}\u001f${p}\u001f${pr}` : null;
      },
    },
  ],
  dispatch_vehicles: [
    { keyName: "vehicle_number", extract: (r) => normText(r.vehicle_number).replace(/\s+/g, "") || null },
  ],
  dispatch_drivers: [
    { keyName: "auth_user_id", extract: (r) => normText(r.auth_user_id) || null },
    {
      keyName: "assigned_vehicle_id(active)",
      extract: (r) => {
        const active = r.active === undefined ? true : Boolean(r.active);
        const vid = String(r.assigned_vehicle_id || "").trim();
        return active && vid ? vid : null;
      },
    },
  ],
  dispatch_customers: [
    { keyName: "normalized_name", extract: (r) => normText(r.normalized_name ?? r.name).replace(/\s+/g, " ") || null },
  ],
  dispatch_locations: [
    { keyName: "normalized_name", extract: (r) => normText(r.normalized_name ?? r.name).replace(/\s+/g, " ") || null },
  ],
  dispatch_items: [
    { keyName: "normalized_name", extract: (r) => normText(r.normalized_name ?? r.name).replace(/\s+/g, " ") || null },
  ],
  dispatch_order_vehicles: [
    {
      keyName: "(order_id, vehicle_id)",
      extract: (r) => {
        const o = String(r.order_id || "").trim();
        const v = String(r.vehicle_id || "").trim();
        return o && v ? `${o}\u001f${v}` : null;
      },
    },
  ],
  dispatch_trips: [
    {
      keyName: "(dispatch_order_id, vehicle_id, trip_no)",
      extract: (r) => {
        const o = String(r.dispatch_order_id || r.order_id || "").trim();
        const v = String(r.vehicle_id || "").trim();
        const t = r.trip_no !== undefined && r.trip_no !== null ? String(r.trip_no).trim() : "";
        return o && v && t ? `${o}\u001f${v}\u001f${t}` : null;
      },
    },
  ],
  dispatch_trip_locations: [
    {
      keyName: "(trip_id, event_type)",
      extract: (r) => {
        const t = String(r.trip_id || "").trim();
        const e = normText(r.event_type);
        return t && e ? `${t}\u001f${e}` : null;
      },
    },
  ],
  user_permissions: [
    { keyName: "email", extract: (r) => normText(r.email) || null },
  ],
  layout_hotspots: [
    {
      keyName: "(page, device, name)",
      extract: (r) => {
        const p = normText(r.page || "crusher");
        const d = normText(r.device);
        const n = normText(r.name);
        return d && n ? `${p}\u001f${d}\u001f${n}` : null;
      },
    },
  ],
};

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
 * 복구 실행 전 전체 데이터 형식·중복 ID·기존 DB 포함 고유키 충돌·제약조건·
 * 기존 DB와 병합된 최종 상태 기준 참조 무결성 및 구매·정비 연결 수량을 사전 검사하고
 * 테이블별 예상 변경(신규/덮어쓰기) 건수를 계산한다.
 */
export const validateAndPlanRestore = ({
  parsedTables,
  existingIdsByTable = {},
  existingRowsByTable = {},
  existingPurchases = [],
  existingMaintIds = new Set<string>(),
}: {
  parsedTables: Map<string, unknown>;
  existingIdsByTable?: Record<string, Set<string>>;
  existingRowsByTable?: Record<string, Record<string, unknown>[]>;
  existingPurchases?: Purchase[];
  existingMaintIds?: Set<string>;
}): RestorePlanResult => {
  const errors: RestoreValidationIssue[] = [];
  const warnings: RestoreValidationIssue[] = [];
  const tablePlans: RestoreTablePlan[] = [];
  const normalizedRowsByTable = new Map<string, Record<string, unknown>[]>();
  const backupIdsByTable = new Map<string, Set<string>>();

  const getExistingIdSet = (table: string, primaryKey: string): Set<string> => {
    const merged = new Set<string>(existingIdsByTable[table] || []);
    for (const row of existingRowsByTable[table] || []) {
      const pk = row[primaryKey];
      if (pk !== undefined && pk !== null && String(pk).trim()) {
        merged.add(String(pk).trim());
      }
    }
    return merged;
  };

  // 1) 테이블 형식·필수 PK·백업 내 중복 ID·보조 UNIQUE(백업 내부 + 기존 DB 간) 충돌 검사
  for (const spec of BACKUP_TABLE_SPECS) {
    if (!parsedTables.has(spec.table)) continue;
    const rawValue = parsedTables.get(spec.table);
    if (!Array.isArray(rawValue)) {
      errors.push({ table: spec.table, code: "format", message: `${spec.label}(${spec.table}) 데이터가 배열 형식이 아닙니다.` });
      continue;
    }

    const extractors = TABLE_UNIQUE_KEY_EXTRACTORS[spec.table] || [];
    // 기존 DB 행의 고유키 -> 기존 ID 매핑
    const existingUniqueToId = extractors.map((ext) => {
      const map = new Map<string, string>();
      for (const existingRow of existingRowsByTable[spec.table] || []) {
        const existingId = String(existingRow[spec.primaryKey] ?? "").trim();
        const keyVal = ext.extract(existingRow);
        if (existingId && keyVal) map.set(keyVal, existingId);
      }
      return map;
    });
    const backupUniqueToId = extractors.map(() => new Map<string, string>());

    const seenIds = new Set<string>();
    const validRows: Record<string, unknown>[] = [];

    rawValue.forEach((entry, index) => {
      const record = asPlainRecord(entry);
      if (!record) {
        errors.push({ table: spec.table, code: "format", message: `${spec.label} ${index + 1}번째 행이 객체 형식이 아닙니다.` });
        return;
      }

      const pkRaw = record[spec.primaryKey];
      const pk = pkRaw !== undefined && pkRaw !== null ? String(pkRaw).trim() : "";
      if (!pk) {
        errors.push({ table: spec.table, code: "format", message: `${spec.label} ${index + 1}번째 행에 필수 식별자(${spec.primaryKey})가 없습니다.` });
        return;
      }

      if (seenIds.has(pk)) {
        errors.push({ table: spec.table, code: "duplicate-id", message: `${spec.label}에 중복된 ID(${pk})가 포함되어 있습니다.` });
        return;
      }
      seenIds.add(pk);

      // 보조 UNIQUE 제약 사전 검사 (백업 내부 중복 + 기존 DB의 다른 ID와 충돌)
      let hasUniqueError = false;
      extractors.forEach((ext, extIdx) => {
        const keyVal = ext.extract(record);
        if (!keyVal) return;

        const prevBackupId = backupUniqueToId[extIdx].get(keyVal);
        if (prevBackupId && prevBackupId !== pk) {
          errors.push({
            table: spec.table,
            code: "unique-conflict",
            message: `${spec.label} 백업 파일 내부에서 고유키 ${ext.keyName}(${keyVal})가 서로 다른 ID(${prevBackupId}, ${pk})로 중복되었습니다.`,
            resolution: "백업 파일에서 중복된 고유키 행을 정리한 후 다시 복구하세요.",
          });
          hasUniqueError = true;
          return;
        }
        backupUniqueToId[extIdx].set(keyVal, pk);

        const existingDbId = existingUniqueToId[extIdx].get(keyVal);
        if (existingDbId && existingDbId !== pk) {
          errors.push({
            table: spec.table,
            code: "unique-conflict",
            message: `${spec.label}의 고유키 ${ext.keyName}(${keyVal})가 기존 DB 행(ID: ${existingDbId})과 다른 백업 ID(${pk})로 충돌합니다. 임의 덮어쓰기를 차단했습니다.`,
            resolution: "기존 DB와 백업 파일 중 유지할 레코드의 ID를 일치시키거나 충돌 행을 제외한 뒤 복구하세요.",
          });
          hasUniqueError = true;
        }
      });
      if (hasUniqueError) return;

      // purchases check 제약 사전 검사 (receipt_status = 'received' <-> received_date not null) + JSONB 행 ID·소수 3자리 검사
      if (spec.table === "purchases") {
        const receiptStatus = normalizePurchaseReceiptStatus(record.receipt_status ?? record.receiptStatus);
        const receivedDate = String(record.received_date ?? record.receivedDate ?? "").trim();
        if (receiptStatus === "received" && !receivedDate) {
          errors.push({
            table: spec.table,
            code: "check-constraint",
            message: `구매내역(${pk})은 수취완료 상태이지만 수취일(received_date)이 비어 있어 DB 제약조건에 위배됩니다.`,
          });
          return;
        }
        if (Array.isArray(record.rows)) {
          const rowIds = new Set<string>();
          for (const rawRow of record.rows) {
            const r = asPlainRecord(rawRow);
            const rid = String(r?.id || "").trim();
            if (!rid) continue;
            if (rowIds.has(rid)) {
              errors.push({
                table: spec.table,
                code: "duplicate-id",
                message: `구매내역(${pk}) 내부 품목 행 ID(${rid})가 중복되었습니다.`,
              });
              return;
            }
            rowIds.add(rid);
            if (hasExcessiveDecimalScale(r?.qty)) {
              errors.push({
                table: spec.table,
                code: "check-constraint",
                message: `구매내역(${pk}) 품목 행(${rid})의 수량(${String(r?.qty)})이 소수점 3자리(numeric(14,3))를 초과했습니다.`,
              });
              return;
            }
          }
        }
      }

      if (spec.table === "maints" && Array.isArray(record.items)) {
        const itemIds = new Set<string>();
        for (const rawItem of record.items) {
          const item = asPlainRecord(rawItem);
          const iid = String(item?.id || "").trim();
          if (!iid) continue;
          if (itemIds.has(iid)) {
            errors.push({
              table: spec.table,
              code: "duplicate-id",
              message: `정비내역(${pk}) 내부 품목 행 ID(${iid})가 중복되었습니다.`,
            });
            return;
          }
          itemIds.add(iid);
          if (hasExcessiveDecimalScale(item?.qty)) {
            errors.push({
              table: spec.table,
              code: "check-constraint",
              message: `정비내역(${pk}) 품목 행(${iid})의 수량(${String(item?.qty)})이 소수점 3자리(numeric(14,3))를 초과했습니다.`,
            });
            return;
          }
        }
      }

      if (spec.table === "maintenance_purchase_links" && hasExcessiveDecimalScale(record.used_qty)) {
        errors.push({
          table: spec.table,
          code: "check-constraint",
          message: `구매-정비연결(${pk})의 사용수량(${String(record.used_qty)})이 소수점 3자리(numeric(14,3))를 초과했습니다.`,
        });
        return;
      }

      if (spec.table === "layout_hotspots" && !/^\d+$/.test(pk)) {
        errors.push({
          table: spec.table,
          code: "check-constraint",
          message: `도면좌표(layout_hotspots)의 ID(${pk})는 양의 정수(bigint IDENTITY)여야 합니다.`,
        });
        return;
      }

      if (spec.table === "deleted_records") {
        const srcTable = String(record.source_table || "").trim();
        if (srcTable && !ALLOWED_TRASH_SOURCE_TABLES.has(srcTable)) {
          errors.push({
            table: spec.table,
            code: "check-constraint",
            message: `휴지통(${pk})의 source_table(${srcTable})이 허용 목록에 없습니다.`,
          });
          return;
        }
      }

      if (spec.table === "maintenance_equipment_settings" && pk !== "crusher") {
        errors.push({
          table: spec.table,
          code: "check-constraint",
          message: `설비설정(maintenance_equipment_settings)의 ID는 'crusher'만 허용됩니다(현재: ${pk}).`,
        });
        return;
      }

      validRows.push(normalizeRowForRestore(spec.table, record));
    });

    normalizedRowsByTable.set(spec.table, validRows);
    backupIdsByTable.set(spec.table, seenIds);

    if (validRows.length > 0) {
      const existingIds = getExistingIdSet(spec.table, spec.primaryKey);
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

  // user_permissions 복원 시 관리자 잠금 방지 사전 검사
  const incomingUserPerms = normalizedRowsByTable.get("user_permissions") || [];
  if (incomingUserPerms.length > 0) {
    warnings.push({
      table: "user_permissions",
      code: "permission",
      message: "사용자권한(user_permissions) 복원은 별도 확인(allow_user_permissions_restore) 및 관리자 계정 유지 검증이 필요합니다.",
    });
    const mergedPermById = new Map<string, string>();
    (existingRowsByTable.user_permissions || []).forEach((row) => {
      const id = String(row.id || "").trim();
      if (id) mergedPermById.set(id, normText(row.role));
    });
    incomingUserPerms.forEach((row) => {
      const id = String(row.id || "").trim();
      if (id) mergedPermById.set(id, normText(row.role));
    });
    const remainingAdmins = Array.from(mergedPermById.values()).filter((role) => role === "admin").length;
    if (remainingAdmins === 0) {
      errors.push({
        table: "user_permissions",
        code: "permission",
        message: "사용자권한(user_permissions) 복원 후 관리자(admin) 계정이 0명이 되어 관리자 잠금이 발생합니다.",
        resolution: "최소 1개 이상의 admin 권한 행이 유지되도록 백업을 확인한 뒤 복구하세요.",
      });
    }
  }

  if (!tablePlans.length && !errors.length) {
    errors.push({ table: "backup", code: "format", message: "복구할 업무 데이터가 백업 파일에 없습니다." });
  }

  // 2) 기존 DB + 백업 데이터를 ID 기준으로 병합한 "최종 상태" 기준 구매·정비 연결 검증
  const finalPurchasesById = new Map<string, Purchase>();
  existingPurchases.forEach((p) => finalPurchasesById.set(p.id, p));
  (existingRowsByTable.purchases || []).forEach((row) => {
    const p = toPurchase(row);
    if (p.id) finalPurchasesById.set(p.id, p);
  });
  (normalizedRowsByTable.get("purchases") || []).forEach((row) => {
    const p = toPurchase(row);
    if (p.id) finalPurchasesById.set(p.id, p);
  });

  const finalMaintsById = new Map<string, Record<string, unknown>>();
  (existingRowsByTable.maints || []).forEach((row) => {
    const id = String(row.id || "").trim();
    if (id) finalMaintsById.set(id, row);
  });
  (normalizedRowsByTable.get("maints") || []).forEach((row) => {
    const id = String(row.id || "").trim();
    if (id) finalMaintsById.set(id, row);
  });

  const combinedMaintIds = new Set<string>([
    ...existingMaintIds,
    ...getExistingIdSet("maints", "id"),
    ...(backupIdsByTable.get("maints") || []),
  ]);

  // 기존 DB 연결 + 백업 연결을 연결 ID 기준으로 병합 (동일 ID 덮어쓰기 시 중복 합산 방지)
  const finalLinksById = new Map<string, ReturnType<typeof toMaintenancePurchaseLink>>();
  (existingRowsByTable.maintenance_purchase_links || []).forEach((row) => {
    const link = toMaintenancePurchaseLink(row);
    if (link.id) finalLinksById.set(link.id, link);
  });
  const backupLinks = (normalizedRowsByTable.get("maintenance_purchase_links") || []).map(toMaintenancePurchaseLink);
  backupLinks.forEach((link) => {
    if (link.id) finalLinksById.set(link.id, link);
  });

  const touchedPurchaseIds = new Set<string>([
    ...(backupIdsByTable.get("purchases") || []),
    ...backupLinks.map((l) => l.purchase_id),
  ]);
  const touchedMaintIds = new Set<string>([
    ...(backupIdsByTable.get("maints") || []),
    ...backupLinks.map((l) => l.maintenance_id),
  ]);

  const relevantFinalLinks = Array.from(finalLinksById.values()).filter(
    (link) =>
      backupIdsByTable.get("maintenance_purchase_links")?.has(link.id)
      || touchedPurchaseIds.has(link.purchase_id)
      || touchedMaintIds.has(link.maintenance_id),
  );

  if (relevantFinalLinks.length) {
    const usedMilliByPurchaseRow = new Map<string, { milli: number; maintIds: Set<string> }>();
    const usedMilliByMaintRow = new Map<string, { milli: number; purchaseIds: Set<string> }>();

    for (const link of relevantFinalLinks) {
      const usedMilli = toQuantityMilli(link.used_qty);
      if (usedMilli <= 0) {
        errors.push({
          table: "maintenance_purchase_links",
          code: "quantity-exceeded",
          message: `구매-정비연결(${link.id})의 사용수량이 0 이하입니다.`,
        });
        continue;
      }

      if (!combinedMaintIds.has(link.maintenance_id)) {
        errors.push({
          table: "maintenance_purchase_links",
          code: "fk-missing",
          message: `구매-정비연결(${link.id})이 참조하는 정비(${link.maintenance_id})가 백업 및 현재 DB에 존재하지 않습니다.`,
        });
        continue;
      }

      const finalMaint = finalMaintsById.get(link.maintenance_id);
      const finalMaintItems = Array.isArray(finalMaint?.items) ? (finalMaint.items as Array<Record<string, unknown>>) : null;
      if (finalMaintItems && finalMaintItems.length > 0) {
        const maintRow = finalMaintItems.find((item) => String(item.id || "") === String(link.maintenance_row_id));
        if (!maintRow) {
          errors.push({
            table: "maintenance_purchase_links",
            code: "fk-missing",
            message: `구매-정비연결(${link.id})이 참조하는 정비 품목 행(${link.maintenance_id}/${link.maintenance_row_id})이 존재하지 않습니다.`,
          });
          continue;
        }
      }

      const purchase = finalPurchasesById.get(link.purchase_id);
      const purchaseRow = purchase?.rows?.find((r) => String(r.id) === String(link.purchase_row_id));
      if (!purchase || !purchaseRow) {
        errors.push({
          table: "maintenance_purchase_links",
          code: "fk-missing",
          message: `구매-정비연결(${link.id})이 참조하는 구매 품목 행(${link.purchase_id}/${link.purchase_row_id})이 존재하지 않습니다.`,
        });
        continue;
      }

      const pKey = `${link.purchase_id}\u001f${link.purchase_row_id}`;
      const pEntry = usedMilliByPurchaseRow.get(pKey) || { milli: 0, maintIds: new Set<string>() };
      pEntry.milli += usedMilli;
      pEntry.maintIds.add(link.maintenance_id);
      usedMilliByPurchaseRow.set(pKey, pEntry);

      const mKey = `${link.maintenance_id}\u001f${link.maintenance_row_id}`;
      const mEntry = usedMilliByMaintRow.get(mKey) || { milli: 0, purchaseIds: new Set<string>() };
      mEntry.milli += usedMilli;
      mEntry.purchaseIds.add(link.purchase_id);
      usedMilliByMaintRow.set(mKey, mEntry);
    }

    // 구매 행별 최종 사용량 합계 검증 (기존 DB + 복구 대상 병합 결과)
    for (const [key, entry] of usedMilliByPurchaseRow.entries()) {
      const [purchaseId, purchaseRowId] = key.split("\u001f");
      const purchase = finalPurchasesById.get(purchaseId);
      const purchaseRow = purchase?.rows?.find((r) => String(r.id) === purchaseRowId);
      if (!purchaseRow) continue;
      const purchaseQtyMilli = toQuantityMilli(purchaseRow.qty);
      if (entry.milli > purchaseQtyMilli) {
        errors.push({
          table: "maintenance_purchase_links",
          code: "quantity-exceeded",
          message: `구매(${purchaseId}) 품목 '${purchaseRow.item || purchaseRowId}'의 복구 후 최종 연결 수량(${fromQuantityMilli(entry.milli)})이 구매수량(${fromQuantityMilli(purchaseQtyMilli)})을 초과합니다. 관련 정비: ${Array.from(entry.maintIds).join(", ")}`,
        });
      }
    }

    // 정비 행별 최종 연결 수량 합계 검증
    for (const [key, entry] of usedMilliByMaintRow.entries()) {
      const [maintId, maintRowId] = key.split("\u001f");
      const finalMaint = finalMaintsById.get(maintId);
      const items = Array.isArray(finalMaint?.items) ? (finalMaint.items as Array<Record<string, unknown>>) : [];
      const maintRow = items.find((item) => String(item.id || "") === maintRowId);
      if (!maintRow) continue;
      const maintQtyMilli = toQuantityMilli(maintRow.qty);
      if (entry.milli > maintQtyMilli) {
        errors.push({
          table: "maintenance_purchase_links",
          code: "quantity-exceeded",
          message: `정비(${maintId}) 품목 '${String(maintRow.item || maintRowId)}'의 복구 후 최종 연결 수량(${fromQuantityMilli(entry.milli)})이 정비수량(${fromQuantityMilli(maintQtyMilli)})을 초과합니다. 관련 구매: ${Array.from(entry.purchaseIds).join(", ")}`,
        });
      }
    }
  }

  // 3) 배차·설비 외래키 참조 검사
  const combinedOrderIds = new Set<string>([
    ...getExistingIdSet("dispatch_orders", "id"),
    ...(backupIdsByTable.get("dispatch_orders") || []),
  ]);
  const combinedVehicleIds = new Set<string>([
    ...getExistingIdSet("dispatch_vehicles", "id"),
    ...(backupIdsByTable.get("dispatch_vehicles") || []),
  ]);
  const combinedDriverIds = new Set<string>([
    ...getExistingIdSet("dispatch_drivers", "id"),
    ...(backupIdsByTable.get("dispatch_drivers") || []),
  ]);

  for (const row of normalizedRowsByTable.get("dispatch_order_vehicles") || []) {
    const orderId = String(row.order_id || "").trim();
    if (orderId && !combinedOrderIds.has(orderId)) {
      errors.push({
        table: "dispatch_order_vehicles",
        code: "fk-missing",
        message: `배차차량배정(${String(row.id)})이 참조하는 배차지시(${orderId})가 존재하지 않습니다.`,
      });
    }
    const vehicleId = String(row.vehicle_id || "").trim();
    if (vehicleId && combinedVehicleIds.size > 0 && !combinedVehicleIds.has(vehicleId)) {
      errors.push({
        table: "dispatch_order_vehicles",
        code: "fk-missing",
        message: `배차차량배정(${String(row.id)})이 참조하는 배차차량(${vehicleId})이 존재하지 않습니다.`,
      });
    }
  }

  for (const row of normalizedRowsByTable.get("dispatch_trips") || []) {
    const orderId = String(row.dispatch_order_id || row.order_id || "").trim();
    if (orderId && !combinedOrderIds.has(orderId)) {
      errors.push({
        table: "dispatch_trips",
        code: "fk-missing",
        message: `운행기록(${String(row.id)})이 참조하는 배차지시(${orderId})가 존재하지 않습니다.`,
      });
    }
    const vehicleId = String(row.vehicle_id || "").trim();
    if (vehicleId && combinedVehicleIds.size > 0 && !combinedVehicleIds.has(vehicleId)) {
      errors.push({
        table: "dispatch_trips",
        code: "fk-missing",
        message: `운행기록(${String(row.id)})이 참조하는 배차차량(${vehicleId})이 존재하지 않습니다.`,
      });
    }
    const driverId = String(row.driver_id || "").trim();
    if (driverId && combinedDriverIds.size > 0 && !combinedDriverIds.has(driverId)) {
      errors.push({
        table: "dispatch_trips",
        code: "fk-missing",
        message: `운행기록(${String(row.id)})이 참조하는 배차기사(${driverId})가 존재하지 않습니다.`,
      });
    }
  }

  const combinedTripIds = new Set<string>([
    ...getExistingIdSet("dispatch_trips", "id"),
    ...(backupIdsByTable.get("dispatch_trips") || []),
  ]);
  for (const childTable of ["dispatch_trip_locations", "dispatch_trip_corrections"] as const) {
    for (const row of normalizedRowsByTable.get(childTable) || []) {
      const tripId = String(row.trip_id || "").trim();
      if (tripId && !combinedTripIds.has(tripId)) {
        errors.push({
          table: childTable,
          code: "fk-missing",
          message: `${childTable}(${String(row.id)})이 참조하는 운행기록(${tripId})이 존재하지 않습니다.`,
        });
      }
    }
  }

  const combinedEquipIds = new Set<string>([
    ...getExistingIdSet("maintenance_equipment_items", "id"),
    ...(backupIdsByTable.get("maintenance_equipment_items") || []),
  ]);
  for (const row of normalizedRowsByTable.get("maintenance_equipment_history") || []) {
    const equipId = String(row.equipment_item_id || "").trim();
    if (equipId && combinedEquipIds.size > 0 && !combinedEquipIds.has(equipId)) {
      errors.push({
        table: "maintenance_equipment_history",
        code: "fk-missing",
        message: `설비정비이력(${String(row.id)})이 참조하는 설비현황(${equipId})이 존재하지 않습니다.`,
      });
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

const isMissingRpcError = (error: { code?: string; message?: string } | null | undefined): boolean => {
  if (!error) return false;
  const code = String(error.code || "").toUpperCase();
  const msg = String(error.message || "").toLowerCase();
  return code === "PGRST202"
    || code === "42883"
    || msg.includes("could not find the function")
    || (msg.includes("restore_erp_backup_atomic") && msg.includes("does not exist"));
};

const isNetworkOrUncertainRpcError = (error: { code?: string; message?: string; status?: number } | null | undefined): boolean => {
  if (!error) return false;
  const status = typeof error.status === "number" ? error.status : 0;
  if (status === 502 || status === 503 || status === 504 || status === 408) return true;
  const code = String(error.code || "").toUpperCase();
  if (["FETCH_ERROR", "NETWORK_ERROR", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "ABORT_ERR"].includes(code)) {
    return true;
  }
  const msg = String(error.message || "").toLowerCase();
  return msg.includes("failed to fetch")
    || msg.includes("networkerror")
    || msg.includes("network error")
    || msg.includes("fetch failed")
    || msg.includes("load failed")
    || msg.includes("timed out")
    || msg.includes("timeout")
    || msg.includes("econnreset")
    || msg.includes("etimedout")
    || msg.includes("aborterror")
    || msg.includes("connection lost")
    || msg.includes("bad gateway")
    || msg.includes("gateway timeout");
};

export const executeRestorePlan = async ({
  plan,
  callerIsAdmin = false,
  rpcRestoreAtomic,
  allowNonAtomicFallback = false,
  upsertTableRows,
}: {
  plan: RestorePlanResult;
  callerIsAdmin?: boolean;
  rpcRestoreAtomic?: (
    payloadByTable: Record<string, Record<string, unknown>[]>,
  ) => PromiseLike<{
    data?: unknown;
    error: { code?: string; message: string; status?: number; details?: string } | null;
  }>;
  allowNonAtomicFallback?: boolean;
  upsertTableRows?: (table: string, rows: Record<string, unknown>[]) => PromiseLike<{ message: string } | null>;
}): Promise<RestoreExecutionResult> => {
  if (!callerIsAdmin) {
    return {
      ok: false,
      mode: "blocked",
      appliedTables: [],
      failedTable: {
        table: "permission",
        label: "권한 검증",
        error: "백업 복구는 관리자만 실행할 수 있습니다.",
      },
    };
  }

  if (!plan.valid) {
    return {
      ok: false,
      mode: "blocked",
      appliedTables: [],
      failedTable: {
        table: "validation",
        label: "사전 검증",
        error: plan.errors[0]?.message || "사전 검증에 실패하여 복구를 실행하지 않았습니다.",
      },
    };
  }

  // 1) 원자적 복구 RPC 경로 (기본 필수)
  if (rpcRestoreAtomic) {
    const payloadByTable: Record<string, Record<string, unknown>[]> = {};
    for (const entry of plan.tablePlans) {
      payloadByTable[entry.spec.table] = entry.rows;
    }

    let rpcResponse: { data?: unknown; error: { code?: string; message: string; status?: number; details?: string } | null };
    try {
      rpcResponse = await rpcRestoreAtomic(payloadByTable);
    } catch (thrownError: unknown) {
      const reason = thrownError instanceof Error ? thrownError.message : String(thrownError || "네트워크 예외");
      return {
        ok: false,
        mode: "atomic-rpc",
        outcomeUnknown: true,
        appliedTables: [],
        failedTable: {
          table: "restore_erp_backup_atomic",
          label: "네트워크 오류(반영 여부 확인 필요)",
          error: `네트워크 또는 통신 오류로 서버 복구 결과를 확인할 수 없습니다. 전체 롤백됐다고 단정할 수 없으므로 실제 DB 반영 여부를 반드시 먼저 확인하세요. (${reason})`,
        },
      };
    }

    const { data, error } = rpcResponse || { data: null, error: { message: "빈 RPC 응답" } };

    if (!error) {
      const responseRecord = asPlainRecord(data);
      if (!responseRecord || responseRecord.ok !== true) {
        return {
          ok: false,
          mode: "atomic-rpc",
          outcomeUnknown: true,
          appliedTables: [],
          failedTable: {
            table: "restore_erp_backup_atomic",
            label: "원자적 복구 응답 검증 실패",
            error: "원자적 복구 RPC가 정상 완료 신호(data.ok === true)를 반환하지 않아 복구 완료로 처리하지 않았습니다. 실제 DB 반영 여부를 확인하세요.",
          },
        };
      }

      const appliedCounts = asPlainRecord(responseRecord.applied ?? responseRecord.restored_counts);
      if (!appliedCounts) {
        return {
          ok: false,
          mode: "atomic-rpc",
          outcomeUnknown: true,
          appliedTables: [],
          failedTable: {
            table: "restore_erp_backup_atomic",
            label: "복구 반영 건수 누락",
            error: "원자적 복구 RPC 응답에 테이블별 실제 반영 건수(applied)가 없어 정상 완료로 처리하지 않았습니다. 실제 DB 반영 여부를 확인하세요.",
          },
        };
      }

      const mismatches: string[] = [];
      const appliedTables: Array<{ table: string; label: string; count: number }> = [];

      for (const entry of plan.tablePlans) {
        const expected = entry.rows.length;
        const rawActual = appliedCounts[entry.spec.table];
        const actual = typeof rawActual === "number" && Number.isFinite(rawActual) ? rawActual : null;
        if (actual === null) {
          mismatches.push(`${entry.spec.label}(${entry.spec.table}: 요청 ${expected}건 vs 반영 누락)`);
        } else if (actual !== expected) {
          mismatches.push(`${entry.spec.label}(${entry.spec.table}: 요청 ${expected}건 vs 실제 반영 ${actual}건)`);
          appliedTables.push({
            table: entry.spec.table,
            label: entry.spec.label,
            count: actual,
          });
        } else {
          appliedTables.push({
            table: entry.spec.table,
            label: entry.spec.label,
            count: actual,
          });
        }
      }

      if (mismatches.length > 0) {
        return {
          ok: false,
          mode: "atomic-rpc",
          outcomeUnknown: true,
          appliedTables,
          failedTable: {
            table: "restore_erp_backup_atomic",
            label: "복구 반영 건수 불일치",
            error: `요청 건수와 서버 실제 반영 건수가 일치하지 않아 정상 완료로 처리하지 않았습니다. 실제 DB 반영 여부를 확인하세요: ${mismatches.join(", ")}`,
          },
        };
      }

      return {
        ok: true,
        mode: "atomic-rpc",
        appliedTables,
      };
    }

    if (isMissingRpcError(error)) {
      if (!allowNonAtomicFallback || !upsertTableRows) {
        return {
          ok: false,
          mode: "blocked",
          appliedTables: [],
          failedTable: {
            table: "restore_erp_backup_atomic",
            label: "원자적 복구 RPC 미적용",
            error: "DB에 원자적 복구 RPC(restore_erp_backup_atomic)가 아직 적용되지 않았습니다. 부분 반영 위험을 방지하기 위해 비원자적 자동 복구를 차단했습니다.",
          },
        };
      }
      // 명시적으로 비원자적 폴백이 허용된 경우에만 아래 순차 저장으로 진행
    } else if (isNetworkOrUncertainRpcError(error)) {
      return {
        ok: false,
        mode: "atomic-rpc",
        outcomeUnknown: true,
        appliedTables: [],
        failedTable: {
          table: "restore_erp_backup_atomic",
          label: "네트워크 오류(반영 여부 확인 필요)",
          error: `네트워크 또는 응답 지연 오류로 서버 복구 결과를 확인할 수 없습니다. 전체 롤백됐다고 단정할 수 없으므로 실제 DB 반영 여부를 반드시 먼저 확인하세요. (${error.message})`,
        },
      };
    } else {
      // 서버가 명시적인 PostgreSQL 오류를 반환한 경우 단일 트랜잭션에 의해 전체 롤백됨
      return {
        ok: false,
        mode: "atomic-rpc",
        appliedTables: [],
        failedTable: {
          table: "restore_erp_backup_atomic",
          label: "원자적 복구 트랜잭션(서버 오류 · 롤백됨)",
          error: error.message,
        },
      };
    }
  } else if (!allowNonAtomicFallback) {
    return {
      ok: false,
      mode: "blocked",
      appliedTables: [],
      failedTable: {
        table: "restore_erp_backup_atomic",
        label: "원자적 복구 RPC 미연결",
        error: "원자적 복구 RPC(restore_erp_backup_atomic)가 연결되지 않아 비원자적 자동 복구를 차단했습니다.",
      },
    };
  }

  if (!upsertTableRows) {
    return {
      ok: false,
      mode: "blocked",
      appliedTables: [],
      failedTable: {
        table: "restore",
        label: "복구 실행기",
        error: "복구 실행 함수가 설정되지 않았습니다.",
      },
    };
  }

  // 2) 순차 테이블 저장 경로 (allowNonAtomicFallback=true로 명시 허용된 경우에만 실행)
  const appliedTables: Array<{ table: string; label: string; count: number }> = [];
  for (const entry of plan.tablePlans) {
    const error = await upsertTableRows(entry.spec.table, entry.rows);
    if (error) {
      return {
        ok: false,
        mode: "sequential-upsert",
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

  return { ok: true, mode: "sequential-upsert", appliedTables };
};
