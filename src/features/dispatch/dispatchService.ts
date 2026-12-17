import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  DispatchCustomer,
  DispatchDriver,
  DispatchItem,
  DispatchLocation,
  DispatchOrder,
  DispatchOrderForm,
  DispatchVehicle,
} from "./dispatchTypes";

export type DispatchReadPermissions = {
  vehicles: boolean;
  drivers: boolean;
  orders: boolean;
  masters: boolean;
  trips: boolean;
};

const DISPATCH_PAGE_SIZE = 1000;
const DISPATCH_MAX_PAGES = 200;

export const fetchAllDispatchTableRows = async <T extends Record<string, unknown>>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  keyOf: (row: T) => string = (row) => String(row.id ?? ""),
): Promise<{ data: T[] | null; error: { message: string } | null }> => {
  const seen = new Map<string, T>();
  let offset = 0;
  let pageCount = 0;
  while (pageCount < DISPATCH_MAX_PAGES) {
    pageCount += 1;
    const { data, error } = await fetchPage(offset, offset + DISPATCH_PAGE_SIZE - 1);
    if (error) return { data: null, error };
    const rows = data || [];
    if (rows.length === 0) break;
    let newlyAdded = 0;
    for (const row of rows) {
      const key = keyOf(row);
      if (key) {
        if (!seen.has(key)) newlyAdded += 1;
        seen.set(key, row);
      } else {
        seen.set(`__idx_${offset}_${newlyAdded}`, row);
        newlyAdded += 1;
      }
    }
    if (newlyAdded === 0) break;
    offset += rows.length;
    if (rows.length < DISPATCH_PAGE_SIZE && offset >= rows.length && rows.length < 500) {
      // 서버가 페이지 크기보다 적게 반환하더라도 500/1000 단위 cap일 수 있으므로 빈 페이지까지 확인한다.
      // 단, 명백히 소량(500 미만)이면 불필요한 추가 요청을 생략한다.
      break;
    }
  }
  return { data: [...seen.values()], error: null };
};

export const loadDispatchPageData = (supabase: SupabaseClient, permissions: DispatchReadPermissions) => {
  const skipped = Promise.resolve({ data: null, error: null });
  return Promise.all([
    permissions.vehicles
      ? fetchAllDispatchTableRows((from, to) =>
        supabase.from("dispatch_vehicles").select("*").order("vehicle_number", { ascending: true }).order("id", { ascending: true }).range(from, to))
      : skipped,
    permissions.drivers
      ? fetchAllDispatchTableRows((from, to) =>
        supabase.from("dispatch_drivers").select("*").order("name", { ascending: true }).order("id", { ascending: true }).range(from, to))
      : skipped,
    permissions.orders
      ? fetchAllDispatchTableRows((from, to) =>
        supabase.from("dispatch_orders").select("*").order("dispatch_date", { ascending: false }).order("created_at", { ascending: false }).order("id", { ascending: false }).range(from, to))
      : skipped,
    permissions.orders
      ? fetchAllDispatchTableRows((from, to) =>
        supabase.from("dispatch_order_vehicles").select("*").order("created_at", { ascending: false }).order("id", { ascending: false }).range(from, to),
      (row) => String(row.id || `${row.order_id}:${row.vehicle_id}`))
      : skipped,
    permissions.masters
      ? fetchAllDispatchTableRows((from, to) =>
        supabase.from("dispatch_customers").select("*").order("name", { ascending: true }).order("id", { ascending: true }).range(from, to))
      : skipped,
    permissions.masters
      ? fetchAllDispatchTableRows((from, to) =>
        supabase.from("dispatch_locations").select("*").order("name", { ascending: true }).order("id", { ascending: true }).range(from, to))
      : skipped,
    permissions.masters
      ? fetchAllDispatchTableRows((from, to) =>
        supabase.from("dispatch_items").select("*").order("name", { ascending: true }).order("id", { ascending: true }).range(from, to))
      : skipped,
    permissions.trips
      ? fetchAllDispatchTableRows((from, to) =>
        supabase.from("dispatch_trips").select("*").order("created_at", { ascending: false }).order("id", { ascending: false }).range(from, to))
      : skipped,
    permissions.trips
      ? fetchAllDispatchTableRows((from, to) =>
        supabase.from("dispatch_trip_locations").select("*").order("captured_at", { ascending: false }).order("id", { ascending: false }).range(from, to))
      : skipped,
  ]).then(([vehicles, drivers, orders, assignments, customers, locations, items, trips, tripLocations]) => ({
    vehicles, drivers, orders, assignments, customers, locations, items, trips, tripLocations,
  }));
};

export const upsertDispatchVehicle = (supabase: SupabaseClient, record: DispatchVehicle) => supabase.from("dispatch_vehicles").upsert(record);
export const upsertDispatchDriver = (supabase: SupabaseClient, record: DispatchDriver) => supabase.from("dispatch_drivers").upsert(record);
export const updateDispatchVehicleCompany = (supabase: SupabaseClient, id: string, companyName: string) =>
  supabase.from("dispatch_vehicles").update({ company_name: companyName }).eq("id", id);
export const insertDispatchVehicle = (supabase: SupabaseClient, record: DispatchVehicle) => supabase.from("dispatch_vehicles").insert(record);
export const insertDispatchDriver = (supabase: SupabaseClient, record: DispatchDriver) => supabase.from("dispatch_drivers").insert(record);
export const updateDispatchDriver = (supabase: SupabaseClient, id: string, record: Partial<DispatchDriver>) =>
  supabase.from("dispatch_drivers").update(record).eq("id", id);
export const upsertDispatchCustomer = (supabase: SupabaseClient, record: DispatchCustomer) => supabase.from("dispatch_customers").upsert(record);
export const upsertDispatchLocation = (supabase: SupabaseClient, record: DispatchLocation) => supabase.from("dispatch_locations").upsert(record);
export const upsertDispatchItem = (supabase: SupabaseClient, record: DispatchItem) => supabase.from("dispatch_items").upsert(record);
export const insertDispatchCustomer = (supabase: SupabaseClient, record: DispatchCustomer) => supabase.from("dispatch_customers").insert(record);
export const insertDispatchItem = (supabase: SupabaseClient, record: DispatchItem) => supabase.from("dispatch_items").insert(record);
export const insertDispatchLocations = (supabase: SupabaseClient, records: DispatchLocation[]) => supabase.from("dispatch_locations").insert(records);
export const saveDispatchOrderWithAssignments = (supabase: SupabaseClient, order: DispatchOrder, assignments: DispatchOrderForm["assignments"]) =>
  supabase.rpc("save_dispatch_order_with_assignments", { p_order: order, p_assignments: assignments });
export const deleteDispatchOrder = (supabase: SupabaseClient, orderId: string) => supabase.rpc("delete_dispatch_order", { p_order_id: orderId });
export const restoreDispatchOrder = (supabase: SupabaseClient, orderId: string) => supabase.rpc("restore_dispatch_order", { p_order_id: orderId });
export const permanentlyDeleteDispatchOrder = (supabase: SupabaseClient, orderId: string) => supabase.rpc("permanently_delete_dispatch_order", { p_order_id: orderId });
