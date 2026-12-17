import type { SupabaseClient } from "@supabase/supabase-js";
import {
  normalizeDispatchTrip,
  normalizeDispatchTripLocation,
  type DispatchStatusOrder,
} from "./dispatchModel";
import type { DispatchTrip, DispatchTripLocation } from "./dispatchTypes";

const nextDate = (date: string) => {
  const value = new Date(`${date}T12:00:00+09:00`);
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
};

export type DispatchStatusSnapshot = {
  trips: DispatchTrip[];
  orders: DispatchStatusOrder[];
  tripLocations: DispatchTripLocation[];
};

import { fetchAllDispatchTableRows } from "./dispatchService";

export const loadDispatchStatusSnapshot = async (supabase: SupabaseClient, today: string): Promise<DispatchStatusSnapshot> => {
  const tomorrow = nextDate(today);
  const [tripResult, orderResult, tripLocationResult] = await Promise.all([
    fetchAllDispatchTableRows((from, to) =>
      supabase
        .from("dispatch_trips")
        .select("*")
        .gte("created_at", `${today}T00:00:00+09:00`)
        .lt("created_at", `${tomorrow}T00:00:00+09:00`)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to)),
    fetchAllDispatchTableRows((from, to) =>
      supabase
        .from("dispatch_orders")
        .select("id,vendor_name,item_name,loading_location,unloading_location,status,total_volume,estimated_trip_count,deleted_at")
        .eq("dispatch_date", today)
        .neq("status", "취소")
        .is("deleted_at", null)
        .order("id", { ascending: true })
        .range(from, to)),
    fetchAllDispatchTableRows((from, to) =>
      supabase
        .from("dispatch_trip_locations")
        .select("*")
        .gte("captured_at", `${today}T00:00:00+09:00`)
        .lt("captured_at", `${tomorrow}T00:00:00+09:00`)
        .order("captured_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to)),
  ]);
  const loadError = tripResult.error || orderResult.error || tripLocationResult.error;
  if (loadError) throw new Error(`운행현황을 불러오지 못했습니다. (${loadError.message})`);

  const activeOrderRows = (orderResult.data || []).filter((row) => String(row.status || "") !== "취소" && !row.deleted_at);
  const activeOrderIds = activeOrderRows.map((row) => String(row.id));

  // 오늘 활성 배차 ID 기준으로 100건씩 청크 조회하여 1,000행 제한 누락 방지
  const assignments: Array<{ order_id: unknown; vehicle_id: unknown; driver_id: unknown }> = [];
  for (let i = 0; i < activeOrderIds.length; i += 100) {
    const chunk = activeOrderIds.slice(i, i + 100);
    const { data, error } = await fetchAllDispatchTableRows(
      (from, to) =>
        supabase
          .from("dispatch_order_vehicles")
          .select("id,order_id,vehicle_id,driver_id")
          .in("order_id", chunk)
          .order("id", { ascending: true })
          .range(from, to),
      (row) => String(row.id || `${row.order_id}:${row.vehicle_id}`),
    );
    if (error) throw new Error(`운행현황 배정 정보를 불러오지 못했습니다. (${error.message})`);
    if (data) assignments.push(...data);
  }

  const normalizedTrips = (tripResult.data || []).map((row) => normalizeDispatchTrip(row));
  const activeOrderIdSet = new Set(activeOrderIds);
  const extraOrderIds = [...new Set(normalizedTrips.map((trip) => trip.dispatch_order_id).filter((id) => id && !activeOrderIdSet.has(id)))];
  const excludedOrderIdSet = new Set<string>();
  for (let i = 0; i < extraOrderIds.length; i += 100) {
    const { data, error } = await supabase
      .from("dispatch_orders")
      .select("id,status,deleted_at")
      .in("id", extraOrderIds.slice(i, i + 100));
    if (error) throw new Error(`운행 배차 상태를 확인하지 못했습니다. (${error.message})`);
    (data || []).forEach((row) => {
      if (String(row.status || "") === "취소" || Boolean(row.deleted_at)) {
        excludedOrderIdSet.add(String(row.id));
      }
    });
  }

  const orders = activeOrderRows.map((row) => {
    const orderAssignments = assignments.filter((assignment) => String(assignment.order_id) === String(row.id));
    return {
      id: String(row.id),
      vendor_name: String(row.vendor_name || ""),
      item_name: String(row.item_name || ""),
      loading_location: String(row.loading_location || ""),
      unloading_location: String(row.unloading_location || ""),
      status: String(row.status || ""),
      total_volume: Number(row.total_volume || 0),
      estimated_trip_count: Number(row.estimated_trip_count || 0),
      assignments: orderAssignments.map((assignment) => ({ vehicle_id: String(assignment.vehicle_id), driver_id: assignment.driver_id ? String(assignment.driver_id) : null })),
      vehicle_ids: orderAssignments.map((assignment) => String(assignment.vehicle_id)),
    } satisfies DispatchStatusOrder;
  });

  const validTrips = normalizedTrips.filter((trip) => !excludedOrderIdSet.has(trip.dispatch_order_id));
  return {
    orders,
    trips: validTrips,
    tripLocations: (tripLocationResult.data || []).map((row) => normalizeDispatchTripLocation(row)),
  };
};
