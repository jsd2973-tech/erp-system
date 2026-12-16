import type { SupabaseClient } from "@supabase/supabase-js";
import { toMaintenancePurchaseLink, toPurchase } from "../purchase/purchaseModel";

export type BackupTableSpec = {
  table: string;
  label: string;
  orderColumn: string;
  ascending: boolean;
  primaryKey: string;
  /** JSON 내보내기 시 사용할 키 (기존 v1 호환성 유지) */
  exportKey: string;
  /** 복구 시 호환 허용할 JSON 키 목록 (우선순위 순) */
  backupKeys: string[];
};

/**
 * 일반 업무 백업에서 의도적으로 제외하는 민감/인프라 테이블 목록.
 * - dispatch_push_config: VAPID private_key, worker_token 등 인증 비밀키 포함
 * - dispatch_push_devices: 브라우저 푸시 구독 인증키(p256dh, auth) 및 session_id 포함
 * - dispatch_push_notices / deliveries / preferences: 일시적 푸시 발송/알림 인프라 데이터
 * - dispatch_admin_users: auth.users UUID 매핑 테이블(계정 인증 인프라)
 */
export const EXCLUDED_SENSITIVE_TABLES: Array<{ table: string; reason: string }> = [
  { table: "dispatch_push_config", reason: "VAPID 비밀키 및 워커 인증 토큰 등 민감 정보 제외" },
  { table: "dispatch_push_devices", reason: "기기 푸시 구독 인증키 및 세션 식별자 제외" },
  { table: "dispatch_push_notices", reason: "일시적 푸시 알림 이력(인프라) 제외" },
  { table: "dispatch_push_deliveries", reason: "일시적 푸시 발송 큐(인프라) 제외" },
  { table: "dispatch_push_preferences", reason: "사용자별 푸시 수신 설정(인프라) 제외" },
  { table: "dispatch_admin_users", reason: "auth.users 연동 관리자 인증 매핑 테이블 제외" },
];

/**
 * 전체 업무 테이블 목록 (복구 시 FK 참조 순서를 고려한 위상 정렬 순서).
 * 기존 21개 ERP 테이블 + 누락됐던 13개 업무 테이블(도면·유류·배차/운행) = 총 34개 테이블.
 */
export const BACKUP_TABLE_SPECS: BackupTableSpec[] = [
  // 1) 기준정보 및 설비/도면
  { table: "vendors", label: "거래처", orderColumn: "code", ascending: true, primaryKey: "id", exportKey: "vendors", backupKeys: ["vendors"] },
  { table: "warehouse_groups", label: "창고그룹", orderColumn: "code", ascending: true, primaryKey: "id", exportKey: "warehouse_groups", backupKeys: ["warehouse_groups", "groups"] },
  { table: "warehouses", label: "창고", orderColumn: "code", ascending: true, primaryKey: "id", exportKey: "warehouses", backupKeys: ["warehouses"] },
  { table: "items", label: "품목", orderColumn: "code", ascending: true, primaryKey: "id", exportKey: "items", backupKeys: ["items"] },
  { table: "layout_hotspots", label: "도면좌표", orderColumn: "name", ascending: true, primaryKey: "id", exportKey: "layout_hotspots", backupKeys: ["layout_hotspots", "layoutHotspots"] },
  { table: "maintenance_equipment_items", label: "설비현황", orderColumn: "sort_order", ascending: true, primaryKey: "id", exportKey: "maintenance_equipment_items", backupKeys: ["maintenance_equipment_items"] },
  { table: "maintenance_equipment_history", label: "설비정비이력", orderColumn: "source_rank", ascending: true, primaryKey: "id", exportKey: "maintenance_equipment_history", backupKeys: ["maintenance_equipment_history"] },
  { table: "maintenance_equipment_settings", label: "설비설정", orderColumn: "id", ascending: true, primaryKey: "id", exportKey: "maintenance_equipment_settings", backupKeys: ["maintenance_equipment_settings"] },

  // 2) 구매·정비·카드·사진·일정·공지·권한·로그·휴지통
  { table: "purchases", label: "구매내역", orderColumn: "date", ascending: false, primaryKey: "id", exportKey: "purchases", backupKeys: ["purchases"] },
  { table: "maints", label: "정비내역", orderColumn: "date", ascending: false, primaryKey: "id", exportKey: "maints", backupKeys: ["maints"] },
  { table: "maintenance_purchase_links", label: "구매-정비연결", orderColumn: "created_at", ascending: false, primaryKey: "id", exportKey: "maintenance_purchase_links", backupKeys: ["maintenance_purchase_links", "maintenancePurchaseLinks"] },
  { table: "card_uses", label: "법인카드", orderColumn: "date", ascending: false, primaryKey: "id", exportKey: "card_uses", backupKeys: ["card_uses", "cardUses"] },
  { table: "permit_renewals", label: "인허가", orderColumn: "expiry_date", ascending: false, primaryKey: "id", exportKey: "permits", backupKeys: ["permit_renewals", "permits"] },
  { table: "vendor_accounts", label: "거래처계좌", orderColumn: "vendor_name", ascending: true, primaryKey: "id", exportKey: "vendor_accounts", backupKeys: ["vendor_accounts", "vendorAccounts"] },
  { table: "receipt_photos", label: "입고사진", orderColumn: "receipt_date", ascending: false, primaryKey: "id", exportKey: "receipt_photos", backupKeys: ["receipt_photos", "receiptPhotos"] },
  { table: "maintenance_photos", label: "정비사진", orderColumn: "maint_date", ascending: false, primaryKey: "id", exportKey: "maintenance_photos", backupKeys: ["maintenance_photos", "maintenancePhotos"] },
  { table: "maintenance_schedules", label: "정비일정", orderColumn: "schedule_date", ascending: false, primaryKey: "id", exportKey: "maintenance_schedules", backupKeys: ["maintenance_schedules", "maintenanceSchedules"] },
  { table: "update_notices", label: "업데이트공지", orderColumn: "notice_date", ascending: false, primaryKey: "id", exportKey: "update_notices", backupKeys: ["update_notices", "updateNotices"] },
  { table: "site_notices", label: "현장공지", orderColumn: "notice_date", ascending: false, primaryKey: "id", exportKey: "site_notices", backupKeys: ["site_notices", "siteNotices"] },
  { table: "user_permissions", label: "사용자권한", orderColumn: "email", ascending: true, primaryKey: "id", exportKey: "user_permissions", backupKeys: ["user_permissions", "userPermissions"] },
  { table: "activity_logs", label: "작업로그", orderColumn: "created_at", ascending: false, primaryKey: "id", exportKey: "activity_logs", backupKeys: ["activity_logs", "activityLogs"] },
  { table: "deleted_records", label: "휴지통", orderColumn: "deleted_at", ascending: false, primaryKey: "id", exportKey: "deleted_records", backupKeys: ["deleted_records", "deletedRecords"] },

  // 3) 유류 관리
  { table: "fuel_master_options", label: "유류기준정보", orderColumn: "id", ascending: true, primaryKey: "id", exportKey: "fuel_master_options", backupKeys: ["fuel_master_options", "fuelMasterOptions"] },
  { table: "fuel_records", label: "유류관리", orderColumn: "fuel_date", ascending: false, primaryKey: "id", exportKey: "fuel_records", backupKeys: ["fuel_records", "fuelRecords"] },

  // 4) 배차·운행·운송실적 (부모 → 자식 FK 순서)
  { table: "dispatch_customers", label: "배차거래처", orderColumn: "id", ascending: true, primaryKey: "id", exportKey: "dispatch_customers", backupKeys: ["dispatch_customers", "dispatchCustomers"] },
  { table: "dispatch_locations", label: "배차현장", orderColumn: "id", ascending: true, primaryKey: "id", exportKey: "dispatch_locations", backupKeys: ["dispatch_locations", "dispatchLocations"] },
  { table: "dispatch_items", label: "배차품목", orderColumn: "id", ascending: true, primaryKey: "id", exportKey: "dispatch_items", backupKeys: ["dispatch_items", "dispatchItems"] },
  { table: "dispatch_vehicles", label: "배차차량", orderColumn: "id", ascending: true, primaryKey: "id", exportKey: "dispatch_vehicles", backupKeys: ["dispatch_vehicles", "dispatchVehicles"] },
  { table: "dispatch_drivers", label: "배차기사", orderColumn: "id", ascending: true, primaryKey: "id", exportKey: "dispatch_drivers", backupKeys: ["dispatch_drivers", "dispatchDrivers"] },
  { table: "dispatch_orders", label: "배차지시", orderColumn: "dispatch_date", ascending: false, primaryKey: "id", exportKey: "dispatch_orders", backupKeys: ["dispatch_orders", "dispatchOrders"] },
  { table: "dispatch_order_vehicles", label: "배차차량배정", orderColumn: "created_at", ascending: true, primaryKey: "id", exportKey: "dispatch_order_vehicles", backupKeys: ["dispatch_order_vehicles", "dispatchOrderVehicles"] },
  { table: "dispatch_trips", label: "운행기록", orderColumn: "created_at", ascending: false, primaryKey: "id", exportKey: "dispatch_trips", backupKeys: ["dispatch_trips", "dispatchTrips"] },
  { table: "dispatch_trip_locations", label: "운행GPS위치", orderColumn: "captured_at", ascending: false, primaryKey: "id", exportKey: "dispatch_trip_locations", backupKeys: ["dispatch_trip_locations", "dispatchTripLocations"] },
  { table: "dispatch_trip_corrections", label: "운행정정이력", orderColumn: "corrected_at", ascending: false, primaryKey: "id", exportKey: "dispatch_trip_corrections", backupKeys: ["dispatch_trip_corrections", "dispatchTripCorrections"] },
];

export type BackupSupabaseReader = Pick<SupabaseClient, "from">;

export type FullBackupSnapshot = {
  backup_version: "taemyung-erp-v2";
  exported_at: string;
  exported_by: string;
  record_counts: Record<string, number>;
  excluded_tables: Array<{ table: string; reason: string }>;
  data: Record<string, unknown[]>;
};

export type BackupFetchResult = {
  rows: Record<string, unknown>[];
  expectedCount: number | null;
  pagesFetched: number;
};

/**
 * 서버 반환 한도(예: PostgREST max_rows=500)가 요청 pageSize(1000)보다 작더라도
 * 전체 데이터를 누락 없이 조회한다.
 * - 실제 반환된 행 수(rows.length) 기준으로 range 시작 위치를 이동한다.
 * - 빈 배열(rows.length === 0)을 받을 때까지 조회한다.
 * - 동일 페이지 반복(신규 PK 0건) 및 최대 페이지 초과 시 무한 반복을 즉시 차단한다.
 * - 서버가 exact count를 제공하는 경우 최종 조회 건수와 대조해 불일치 시 백업을 중단한다.
 */
export const fetchBackupTableAllRows = async (
  supabase: BackupSupabaseReader,
  spec: Pick<BackupTableSpec, "table" | "orderColumn" | "ascending" | "primaryKey">,
  pageSize = 1000,
  maxPages = 2000,
): Promise<Record<string, unknown>[]> => {
  const allRows: Record<string, unknown>[] = [];
  const seenIds = new Set<string>();
  let from = 0;
  let pagesFetched = 0;
  let expectedCount: number | null = null;

  while (true) {
    if (pagesFetched >= maxPages) {
      throw new Error(
        `${spec.table} 전체자료 조회가 최대 페이지 한도(${maxPages}회)를 초과하여 무한 조회를 중단했습니다.`,
      );
    }

    const to = from + pageSize - 1;
    const isFirstPage = pagesFetched === 0;
    let query = supabase
      .from(spec.table)
      .select("*", isFirstPage ? { count: "exact" } : undefined)
      .order(spec.orderColumn, { ascending: spec.ascending });

    if (spec.orderColumn !== spec.primaryKey) {
      query = query.order(spec.primaryKey, { ascending: spec.ascending });
    }

    const response = await query.range(from, to);
    const { data, error } = response;
    const count = "count" in response ? (response as { count?: number | null }).count : null;

    if (error) {
      throw new Error(`${spec.table} 전체자료 조회 실패: ${error.message}`);
    }

    if (isFirstPage && typeof count === "number" && Number.isFinite(count) && count >= 0) {
      expectedCount = count;
    }

    pagesFetched += 1;
    const rows = (data || []) as Record<string, unknown>[];
    if (rows.length === 0) break;

    let addedInPage = 0;
    for (const row of rows) {
      const pkVal = row[spec.primaryKey];
      const pkKey = pkVal !== undefined && pkVal !== null ? String(pkVal).trim() : "";
      if (pkKey) {
        if (seenIds.has(pkKey)) continue;
        seenIds.add(pkKey);
      }
      allRows.push(row);
      addedInPage += 1;
    }

    // 서버가 range를 무시하고 동일 페이지를 반복 반환하는 경우 무한 반복 방지
    if (addedInPage === 0) {
      throw new Error(
        `${spec.table} 조회 중 중복 페이지만 반복 반환되어 데이터 누락·무한 조회 방지를 위해 중단했습니다.`,
      );
    }

    from += rows.length;

    // 서버가 exact count를 알려줬고 정확히 도달했다면 불필요한 추가 요청 없이 종료하되,
    // 초과된 경우는 조회 중 데이터 변동으로 간주하여 아래 건수 대조에서 차단한다.
    if (expectedCount !== null && allRows.length >= expectedCount) {
      break;
    }
  }

  if (expectedCount !== null && allRows.length !== expectedCount) {
    throw new Error(
      `${spec.table} 전체 건수 불일치로 백업을 중단했습니다(서버 ${expectedCount}건 vs 조회 ${allRows.length}건). 잠시 후 다시 시도하세요.`,
    );
  }

  return allRows;
};

/**
 * React 메모리 상태 대신 DB에서 34개 업무 테이블 최신 전체 데이터를 직접 조회한다.
 * - activity_logs 300건 제한 없음
 * - 1개 테이블이라도 조회 실패 또는 건수 불일치 시 즉시 예외를 던져 불완전한 백업 생성을 방지한다.
 */
export const fetchFullBackupSnapshot = async (
  supabase: BackupSupabaseReader,
  exportedBy: string,
  pageSize = 1000,
): Promise<FullBackupSnapshot> => {
  const results = await Promise.all(
    BACKUP_TABLE_SPECS.map(async (spec) => {
      const rawRows = await fetchBackupTableAllRows(supabase, spec, pageSize);
      const normalized = spec.table === "purchases"
        ? rawRows.map(toPurchase)
        : spec.table === "maintenance_purchase_links"
          ? rawRows.map(toMaintenancePurchaseLink)
          : rawRows;
      return { spec, rows: normalized };
    }),
  );

  const recordCounts: Record<string, number> = {};
  const data: Record<string, unknown[]> = {};

  for (const { spec, rows } of results) {
    recordCounts[spec.table] = rows.length;
    data[spec.exportKey] = rows;
    if (spec.exportKey !== spec.table) {
      // permit_renewals 등 exportKey와 실제 테이블명이 다른 경우 양쪽 키 호환성 제공
      data[spec.table] = rows;
    }
  }

  return {
    backup_version: "taemyung-erp-v2",
    exported_at: new Date().toISOString(),
    exported_by: exportedBy || "",
    record_counts: recordCounts,
    excluded_tables: EXCLUDED_SENSITIVE_TABLES,
    data,
  };
};
