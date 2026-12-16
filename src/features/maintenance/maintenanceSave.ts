import type { MaintenancePurchaseLink, Purchase } from "../purchase/purchaseTypes";
import { validateMaintenanceSaveLinks } from "./maintenancePurchaseModel";
import type { Maint, MaintItem, MaintenanceForm } from "./maintenanceTypes";

export type PendingSavedMaintenance = {
  id: string;
  wasEditing: boolean;
  activityLogged: boolean;
};

export type MaintenanceSavePayload = Maint & {
  image_url: string;
  image_urls: string[];
};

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
  | { ok: true; payload: MaintenanceSavePayload; wasEditing: boolean }
  | {
    ok: false;
    stage: "validation" | "maintenance" | "links";
    message: string;
    alertUser: boolean;
    pendingSaved: PendingSavedMaintenance | null;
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

  const savedPending: PendingSavedMaintenance = {
    id: targetId,
    wasEditing,
    activityLogged: Boolean(pendingSaved?.activityLogged),
  };
  onMaintenanceSaved(payload, savedPending);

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

  return { ok: true, payload, wasEditing };
};
