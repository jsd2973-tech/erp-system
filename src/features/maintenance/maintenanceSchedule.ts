import type { Maint } from "./maintenanceTypes";

export type ScheduleCompletionInput = {
  id: string;
  schedule_date?: string;
  equipment_name?: string;
  worker_name?: string;
  work_detail?: string;
  memo?: string;
};

export type CompleteMaintenanceScheduleParams = {
  item: ScheduleCompletionInput;
  status: string;
  today: string;
  userEmail: string;
  updateScheduleStatus: (scheduleId: string, status: string) => PromiseLike<{ error: { message: string } | null }>;
  insertMaintenanceIfAbsent: (
    maintenance: Maint,
  ) => PromiseLike<{ data: unknown[] | null; error: { code?: string; message: string } | null }>;
  fetchMaintenanceById: (
    maintenanceId: string,
  ) => PromiseLike<{ data: unknown | null; error: { message: string } | null }>;
};

export type CompleteMaintenanceScheduleResult =
  | { ok: true; statusUpdated: true; maintenanceAction: "none" }
  | {
    ok: true;
    statusUpdated: true;
    maintenanceAction: "created" | "preserved";
    maintenance: Maint;
    toastMessage: string;
  }
  | {
    ok: false;
    statusUpdated: boolean;
    stage: "schedule" | "insert" | "verify";
    message: string;
  };

export const buildScheduleMaintenanceId = (scheduleId: string) => `schedule-maint-${scheduleId}`;

export const completeMaintenanceSchedule = async ({
  item,
  status,
  today,
  userEmail,
  updateScheduleStatus,
  insertMaintenanceIfAbsent,
  fetchMaintenanceById,
}: CompleteMaintenanceScheduleParams): Promise<CompleteMaintenanceScheduleResult> => {
  const { error: scheduleError } = await updateScheduleStatus(item.id, status);
  if (scheduleError) {
    return {
      ok: false,
      statusUpdated: false,
      stage: "schedule",
      message: `정비일정 상태 변경 실패: ${scheduleError.message}`,
    };
  }

  if (status !== "완료") {
    return { ok: true, statusUpdated: true, maintenanceAction: "none" };
  }

  const maintId = buildScheduleMaintenanceId(item.id);
  const newMaint: Maint = {
    id: maintId,
    date: item.schedule_date || today,
    warehouse: item.equipment_name || "",
    manager: item.worker_name || userEmail || "",
    title: item.work_detail || "정비일정 완료",
    detail: item.memo || item.work_detail || "",
    cost: 0,
    items: [],
    supplyTotal: 0,
    vatTotal: 0,
    total: 0,
    image_urls: [],
  };

  // 로컬 메모리 상태만으로 판단하지 않고 DB 중복 충돌 방지(ON CONFLICT DO NOTHING)로 기존 정비내역을 보호한다.
  const { data: insertedRows, error: insertError } = await insertMaintenanceIfAbsent(newMaint);
  const isDuplicateConflict = insertError?.code === "23505";
  if (insertError && !isDuplicateConflict) {
    return {
      ok: false,
      statusUpdated: true,
      stage: "insert",
      message: `정비일정 상태는 완료로 저장되었지만 정비조회 자동등록에 실패했습니다: ${insertError.message}`,
    };
  }

  const created = !isDuplicateConflict && Array.isArray(insertedRows) && insertedRows.length > 0;

  // 완료 처리 후 실제 DB에 저장된 정비내역을 다시 확인하여 기존 금액·품목·사진·상세내용을 보존한다.
  const { data: verifiedData, error: verifyError } = await fetchMaintenanceById(maintId);
  if (verifyError || !verifiedData) {
    return {
      ok: false,
      statusUpdated: true,
      stage: "verify",
      message: verifyError
        ? `정비일정은 완료 처리되었지만 정비내역 저장 확인에 실패했습니다: ${verifyError.message}`
        : "정비일정은 완료 처리되었지만 저장된 정비내역을 확인하지 못했습니다. 정비조회를 새로고침하여 확인하세요.",
    };
  }

  const verifiedMaintenance = verifiedData as Maint;
  return {
    ok: true,
    statusUpdated: true,
    maintenanceAction: created ? "created" : "preserved",
    maintenance: verifiedMaintenance,
    toastMessage: created
      ? "정비일정을 완료 처리하고 정비조회에 자동 등록했습니다."
      : "정비일정을 완료 처리했습니다. 기존 정비내역이 이미 있어 기존 내용을 그대로 유지했습니다.",
  };
};
