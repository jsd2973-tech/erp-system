import type { MaintenancePurchaseLink, Purchase } from "../purchase/purchaseTypes";
import { validateMaintenanceSaveLinks } from "./maintenancePurchaseModel";
import type { Maint, MaintItem, MaintenanceForm } from "./maintenanceTypes";

export type PendingSavedMaintenance = {
  id: string;
  wasEditing: boolean;
  activityLogged: boolean;
  savedPayloadSignature?: string;
};

export type MaintenanceSavePayload = Maint & {
  image_url: string;
  image_urls: string[];
};

export const buildMaintenancePayloadSignature = (payload: MaintenanceSavePayload): string => JSON.stringify({
  id: payload.id,
  date: payload.date || "",
  warehouse: payload.warehouse || "",
  manager: payload.manager || "",
  title: payload.title || "",
  detail: payload.detail || "",
  cost: Number(payload.cost || 0),
  supplyTotal: Number(payload.supplyTotal || 0),
  vatTotal: Number(payload.vatTotal || 0),
  total: Number(payload.total || 0),
  image_url: payload.image_url || "",
  image_urls: payload.image_urls || [],
  equipment_item_id: payload.equipment_item_id || null,
  equipment_work_type: payload.equipment_work_type || null,
  equipment_vendor: payload.equipment_vendor || "",
  equipment_cycle_included: payload.equipment_cycle_included === true,
  items: (payload.items || []).map((row) => ({
    id: row.id,
    item: row.item || "",
    spec: row.spec || "",
    qty: row.qty ?? "",
    price: row.price ?? "",
    supply: Number(row.supply || 0),
    vat: Number(row.vat || 0),
    total: Number(row.total || 0),
  })),
});

export type ExecuteMaintenanceSaveParams = {
  editingMaintId: string;
  pendingSaved: PendingSavedMaintenance | null;
  maintForm: MaintenanceForm;
  equipmentFields: Record<string, unknown>;
  validItems: MaintItem[];
  maintPurchaseLinksDraft: MaintenancePurchaseLink[];
  maintenancePurchaseLinks: MaintenancePurchaseLink[];
  purchases: Purchase[];
  supplyTotal: number;
  vatTotal: number;
  total: number;
  today: string;
  linkingMaintenancePhotoId: string;
  createId: () => string;
  saveMaintenance: (payload: MaintenanceSavePayload) => PromiseLike<{ error: { message: string } | null }>;
  onMaintenanceSaved: (payload: MaintenanceSavePayload, pending: PendingSavedMaintenance) => void;
  syncPurchaseLinks: (maintenanceId: string, nextLinks: MaintenancePurchaseLink[]) => Promise<boolean>;
  addActivityLog: (entry: {
    module: string;
    action: string;
    target_id: string;
    target_title: string;
    detail: string;
  }) => Promise<unknown>;
  onActivityLogged: (pending: PendingSavedMaintenance) => void;
  markMaintenancePhotoProcessed: (photoId: string) => Promise<boolean>;
  formatMoney: (value: number) => string;
};

export type ExecuteMaintenanceSaveResult =
  | { ok: true; payload: MaintenanceSavePayload; wasEditing: boolean; skippedMaintenanceWrite: boolean }
  | {
    ok: false;
    stage: "validation" | "maintenance" | "links";
    message: string;
    alertUser: boolean;
    pendingSaved: PendingSavedMaintenance | null;
  };

export type MaintenanceEntryState = {
  maintForm: MaintenanceForm;
  maintItems: MaintItem[];
  maintPurchaseLinksDraft: MaintenancePurchaseLink[];
  editingMaintId: string;
  pendingSavedMaint: PendingSavedMaintenance | null;
  linkingMaintenancePhotoId: string;
  maintSaveError: string;
  maintReturnTab: "maint_list" | "maint_equipment";
};

export const prepareNewMaintenanceEntry = ({
  hasUnsavedOrPending,
  pendingSavedMaint,
  confirmReplace,
  confirmMessage,
  nextForm,
  nextItems,
  linkingMaintenancePhotoId = "",
  returnTab = "maint_list",
}: {
  hasUnsavedOrPending: boolean;
  pendingSavedMaint: PendingSavedMaintenance | null;
  confirmReplace: (message: string) => boolean;
  confirmMessage?: string;
  nextForm: MaintenanceForm;
  nextItems: MaintItem[];
  linkingMaintenancePhotoId?: string;
  returnTab?: "maint_list" | "maint_equipment";
}): { proceeded: false } | { proceeded: true; nextState: MaintenanceEntryState } => {
  if (hasUnsavedOrPending) {
    const message = pendingSavedMaint
      ? "구매연결 재시도가 대기 중인 정비내역이 있습니다. 기존 작업을 취소하고 새 정비등록으로 전환할까요?"
      : (confirmMessage || "작성 중인 정비등록 내용을 초기화하고 새 정비등록으로 전환할까요?");
    if (!confirmReplace(message)) {
      return { proceeded: false };
    }
  }

  return {
    proceeded: true,
    nextState: {
      maintForm: {
        ...nextForm,
        image_urls: [...(nextForm.image_urls || [])],
      },
      maintItems: nextItems,
      maintPurchaseLinksDraft: [],
      editingMaintId: "",
      pendingSavedMaint: null,
      linkingMaintenancePhotoId,
      maintSaveError: "",
      maintReturnTab: returnTab,
    },
  };
};

export const createUploadSessionGuard = () => {
  let version = 0;
  return {
    capture: () => version,
    invalidate: () => {
      version += 1;
      return version;
    },
    isCurrent: (capturedVersion: number) => capturedVersion === version,
  };
};

export const upsertMaintenanceInList = (list: Maint[], payload: Maint): Maint[] =>
  list.some((item) => item.id === payload.id)
    ? list.map((item) => (item.id === payload.id ? payload : item))
    : [payload, ...list];

export const executeMaintenanceSave = async ({
  editingMaintId,
  pendingSaved,
  maintForm,
  equipmentFields,
  validItems,
  maintPurchaseLinksDraft,
  maintenancePurchaseLinks,
  purchases,
  supplyTotal,
  vatTotal,
  total,
  today,
  linkingMaintenancePhotoId,
  createId,
  saveMaintenance,
  onMaintenanceSaved,
  syncPurchaseLinks,
  addActivityLog,
  onActivityLogged,
  markMaintenancePhotoProcessed,
  formatMoney,
}: ExecuteMaintenanceSaveParams): Promise<ExecuteMaintenanceSaveResult> => {
  const targetId = editingMaintId || pendingSaved?.id || createId();
  const wasEditing = pendingSaved ? pendingSaved.wasEditing : Boolean(editingMaintId);

  const nextLinks = maintPurchaseLinksDraft.map((link) => ({
    ...link,
    maintenance_id: targetId,
    maintenance_date_snapshot: maintForm.date || today,
    maintenance_equipment_snapshot: maintForm.warehouse || "",
    maintenance_title_snapshot: maintForm.title || "",
  }));

  const otherMaintenanceLinks = maintenancePurchaseLinks.filter(
    (link) => link.maintenance_id !== targetId,
  );
  const validation = validateMaintenanceSaveLinks({
    validItems,
    nextLinks,
    otherMaintenanceLinks,
    purchases,
  });
  if (!validation.valid) {
    return {
      ok: false,
      stage: "validation",
      message: validation.message,
      alertUser: true,
      pendingSaved,
    };
  }

  const payload: MaintenanceSavePayload = {
    id: targetId,
    ...maintForm,
    ...equipmentFields,
    date: maintForm.date || today,
    image_url: (maintForm.image_urls || [])[0] || "",
    image_urls: maintForm.image_urls || [],
    items: validItems,
    supplyTotal,
    vatTotal,
    total,
    cost: Number(total || maintForm.cost || 0),
  };

  const payloadSignature = buildMaintenancePayloadSignature(payload);
  // 본문 저장 이후 연결만 실패했고 입력값·첨부파일이 변경되지 않았다면
  // 본문 재저장을 생략해 다른 사용자의 수정사항 덮어쓰기를 방지한다.
  const canSkipMaintenanceWrite = Boolean(
    pendingSaved
    && pendingSaved.id === targetId
    && pendingSaved.savedPayloadSignature
    && pendingSaved.savedPayloadSignature === payloadSignature,
  );

  let savedPending: PendingSavedMaintenance;
  if (canSkipMaintenanceWrite && pendingSaved) {
    savedPending = pendingSaved;
  } else {
    const { error } = await saveMaintenance(payload);
    if (error) {
      return {
        ok: false,
        stage: "maintenance",
        message: `정비 저장 실패: ${error.message}`,
        alertUser: true,
        pendingSaved,
      };
    }

    savedPending = {
      id: targetId,
      wasEditing,
      activityLogged: Boolean(pendingSaved?.activityLogged),
      savedPayloadSignature: payloadSignature,
    };
    onMaintenanceSaved(payload, savedPending);
  }

  const linksSaved = await syncPurchaseLinks(payload.id, nextLinks);
  if (!linksSaved) {
    return {
      ok: false,
      stage: "links",
      message: "정비는 저장되었지만 구매품목 연결 저장에 실패했습니다. 입력 내용과 첨부파일은 유지되며, 다시 저장하면 같은 정비 건에 연결만 재시도됩니다.",
      alertUser: false,
      pendingSaved: savedPending,
    };
  }

  if (!savedPending.activityLogged) {
    await addActivityLog({
      module: "정비",
      action: wasEditing ? "수정" : "등록",
      target_id: payload.id,
      target_title: payload.title || "",
      detail: `${payload.date || "-"} · ${payload.warehouse || "-"} · ${formatMoney(Number(payload.cost || 0))}원`,
    });
    const loggedPending: PendingSavedMaintenance = { ...savedPending, activityLogged: true };
    onActivityLogged(loggedPending);
  }

  if (linkingMaintenancePhotoId) {
    await markMaintenancePhotoProcessed(linkingMaintenancePhotoId);
  }

  return { ok: true, payload, wasEditing, skippedMaintenanceWrite: canSkipMaintenanceWrite };
};
