export type AtomicRpcError = {
  code?: string;
  message: string;
  details?: string;
  status?: number;
};

export type AtomicRpcResponse<T = unknown> = {
  data: T | null;
  error: AtomicRpcError | null;
};

/**
 * 4차 원자적 ERP RPC 연동 기능 플래그 (기본값: false).
 * - 운영 DB에 3차 SQL이 적용되기 전에는 반드시 false(OFF)로 유지한다.
 * - VITE_ENABLE_ATOMIC_ERP="true"로 명시 설정된 환경에서만 신규 RPC 경로를 활성화한다.
 */
export const isAtomicErpEnabled = (overrideValue?: unknown): boolean => {
  const raw = overrideValue !== undefined
    ? overrideValue
    : (typeof import.meta !== "undefined"
      ? (import.meta as { env?: Record<string, unknown> }).env?.VITE_ENABLE_ATOMIC_ERP
      : undefined);
  return String(raw ?? "false").trim().toLowerCase() === "true";
};

export const createAtomicRequestId = (prefix = "req"): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

export const isUncertainNetworkError = (error: AtomicRpcError | unknown): boolean => {
  if (!error) return false;
  const err = error as AtomicRpcError;
  const status = typeof err.status === "number" ? err.status : 0;
  if (status === 408 || status === 502 || status === 503 || status === 504) return true;
  const msg = String(err.message || error || "").toLowerCase();
  return msg.includes("failed to fetch")
    || msg.includes("networkerror")
    || msg.includes("network error")
    || msg.includes("fetch failed")
    || msg.includes("timed out")
    || msg.includes("timeout")
    || msg.includes("aborterror")
    || msg.includes("load failed");
};

export const formatAtomicRpcError = (actionLabel: string, error: AtomicRpcError | unknown): string => {
  const err = (error || {}) as AtomicRpcError;
  const code = String(err.code || "").toUpperCase();
  const message = String(err.message || (error instanceof Error ? error.message : "") || "알 수 없는 오류");

  if (isUncertainNetworkError(error)) {
    return `${actionLabel} 중 네트워크 오류가 발생해 서버 반영 여부를 확인할 수 없습니다. 중복 저장을 막기 위해 자동 재전송하지 않았습니다. 목록을 새로고침해 반영 여부를 확인한 뒤 다시 시도하세요. (${message})`;
  }
  if (message.includes("deleted_conflict")) {
    return `다른 직원이 이미 삭제한 자료입니다. 삭제된 자료는 다시 저장할 수 없습니다. (${message})`;
  }
  if (message.includes("version_conflict") || code === "40001") {
    return `다른 직원이 먼저 수정한 자료입니다. 최신 내용을 다시 불러온 뒤 수정해 주세요. (${message})`;
  }
  if (message.includes("idempotency_conflict")) {
    return `동일한 저장 요청 식별자에 다른 내용이 전달되어 차단되었습니다. 화면을 새로고침한 뒤 다시 시도하세요.`;
  }
  if (message.includes("idempotency_forbidden")) {
    return `다른 사용자의 저장 요청 식별자에는 접근할 수 없습니다.`;
  }
  if (code === "PGRST202" || code === "42883" || message.toLowerCase().includes("could not find the function")) {
    return `${actionLabel} RPC가 DB에 아직 적용되지 않았습니다. 중복·부분 반영을 막기 위해 기존 저장 방식으로 자동 전환하지 않았습니다.`;
  }
  return `${actionLabel} 실패: ${message}`;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * 민감한 업무 데이터를 평문 저장하지 않고 요청 내용 변경 여부만 판별하기 위한 결정적 FNV-1a 64-bit 해시.
 */
export const hashAtomicPayload = (payload: unknown): string => {
  const raw = JSON.stringify(payload ?? null) || "";
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
};

export type AtomicRetryEntry = {
  requestId: string;
  recordId: string;
  payloadHash: string;
  userKey: string;
  activityLogged: boolean;
};

export type SimpleStorageLike = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
};

/**
 * 응답 유실·새로고침 재시도·입력 변경·계정 전환을 안전하게 관리하는 요청 식별자 관리자.
 * - 저장소에는 requestId, recordId, payloadHash, userKey, activityLogged만 기록(업무 평문 미저장).
 * - 동일 사용자 + 동일 payloadHash 재시도 시 동일 requestId·recordId 유지.
 * - 입력 내용이 변경되면(payloadHash 불일치) 새 requestId 발급(idempotency_conflict 방지).
 * - 사용자 로그아웃 또는 계정 변경 시 즉시 폐기.
 */
export const createAtomicRetryManager = (
  storageKey: string,
  storage?: SimpleStorageLike | null,
) => {
  const getStorage = (): SimpleStorageLike | null => {
    if (storage !== undefined) return storage;
    try {
      return typeof sessionStorage !== "undefined" ? sessionStorage : null;
    } catch {
      return null;
    }
  };

  const read = (): AtomicRetryEntry | null => {
    const store = getStorage();
    if (!store) return null;
    try {
      const raw = store.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<AtomicRetryEntry>;
      if (!parsed || typeof parsed.requestId !== "string" || typeof parsed.payloadHash !== "string") {
        return null;
      }
      return {
        requestId: parsed.requestId,
        recordId: String(parsed.recordId || ""),
        payloadHash: parsed.payloadHash,
        userKey: String(parsed.userKey || ""),
        activityLogged: parsed.activityLogged === true,
      };
    } catch {
      return null;
    }
  };

  const write = (entry: AtomicRetryEntry) => {
    const store = getStorage();
    if (!store) return;
    try {
      store.setItem(storageKey, JSON.stringify(entry));
    } catch {
      // ignore storage quota errors
    }
  };

  const clear = () => {
    const store = getStorage();
    if (!store) return;
    try {
      store.removeItem(storageKey);
    } catch {
      // ignore
    }
  };

  const prepare = ({
    userKey,
    payloadForHash,
    fixedRecordId,
    createRecordId,
    prefix,
  }: {
    userKey: string;
    payloadForHash: unknown;
    fixedRecordId?: string;
    createRecordId: () => string;
    prefix: string;
  }): AtomicRetryEntry => {
    const normalizedUser = String(userKey || "").trim().toLowerCase();
    const payloadHash = hashAtomicPayload(payloadForHash);
    const prev = read();

    if (prev && prev.userKey !== normalizedUser) {
      clear();
    } else if (
      prev
      && prev.userKey === normalizedUser
      && prev.payloadHash === payloadHash
      && (!fixedRecordId || prev.recordId === fixedRecordId)
    ) {
      return prev;
    }

    const next: AtomicRetryEntry = {
      requestId: createAtomicRequestId(prefix),
      recordId: fixedRecordId || (prev && prev.userKey === normalizedUser && prev.recordId ? prev.recordId : createRecordId()),
      payloadHash,
      userKey: normalizedUser,
      activityLogged: false,
    };
    write(next);
    return next;
  };

  const markActivityLogged = (requestId: string) => {
    const prev = read();
    if (!prev || prev.requestId !== requestId) return;
    write({ ...prev, activityLogged: true });
  };

  return { read, prepare, markActivityLogged, clear };
};

export type AtomicRetryManagerLike = {
  read: () => AtomicRetryEntry | null;
  clear: () => void;
};

/**
 * 인증 세션 초기화·새로고침·로그아웃·계정 전환 시 재시도 저장소 정합화.
 * - authLoading=true (초기 세션 확인 중): 저장소를 건드리지 않아 새로고침 시 동일 사용자의 요청 정보를 보존한다.
 * - authLoading=false & nextUserKey="" (로그아웃/미인증): 즉시 모든 재시도 상태 및 편집 기준 버전을 초기화한다.
 * - authLoading=false & 동일 사용자 새로고침: 기존 사용자의 요청 정보는 유지하고, 타 사용자 잔여 항목만 제거한다.
 * - authLoading=false & 계정 전환(prev !== next): 즉시 모든 재시도 상태 및 편집 기준 버전을 초기화한다.
 */
export const reconcileRetrySessionUser = ({
  authLoading,
  previousAuthenticatedUser,
  nextUserEmail,
  managers,
  onResetEditingVersions,
}: {
  authLoading: boolean;
  previousAuthenticatedUser: string;
  nextUserEmail: string;
  managers: AtomicRetryManagerLike[];
  onResetEditingVersions?: () => void;
}): { nextAuthenticatedUser: string; clearedAll: boolean } => {
  if (authLoading) {
    return {
      nextAuthenticatedUser: previousAuthenticatedUser,
      clearedAll: false,
    };
  }

  const prev = String(previousAuthenticatedUser || "").trim().toLowerCase();
  const next = String(nextUserEmail || "").trim().toLowerCase();

  // 실제 로그아웃 또는 비로그인 상태
  if (!next) {
    managers.forEach((manager) => manager.clear());
    onResetEditingVersions?.();
    return { nextAuthenticatedUser: "", clearedAll: true };
  }

  // 로그인 상태에서 다른 계정으로 전환
  if (prev && prev !== next) {
    managers.forEach((manager) => manager.clear());
    onResetEditingVersions?.();
    return { nextAuthenticatedUser: next, clearedAll: true };
  }

  // 최초 마운트/새로고침 후 인증 완료: 동일 사용자 항목은 보존하고, 다른 사용자의 잔여 항목만 제거
  managers.forEach((manager) => {
    const entry = manager.read();
    if (entry && entry.userKey && entry.userKey !== next) {
      manager.clear();
    }
  });

  return { nextAuthenticatedUser: next, clearedAll: false };
};

/**
 * 구매 저장 실행기:
 * - enabled=false: 기존 legacySave 경로 실행 (기존 동작 100% 보존)
 * - enabled=true: save_purchase_safe RPC 실행.
 *   - 수정 요청인데 expectedVersion이 누락(null/undefined)이면 임의로 1을 사용하지 않고 즉시 차단.
 *   - 실패·응답 유실 시 절대 legacySave로 자동 폴백하지 않음.
 */
export const executeAtomicPurchaseSave = async <TPersisted = Record<string, unknown>>({
  enabled,
  purchaseDbPayload,
  isNew,
  expectedVersion,
  requestId,
  rpcSavePurchaseSafe,
  legacySave,
}: {
  enabled: boolean;
  purchaseDbPayload: Record<string, unknown>;
  isNew: boolean;
  expectedVersion: number | null;
  requestId: string;
  rpcSavePurchaseSafe: (args: {
    p_purchase: Record<string, unknown>;
    p_expected_version: number | null;
    p_is_new: boolean;
    p_request_id: string;
  }) => PromiseLike<AtomicRpcResponse<unknown>>;
  legacySave: () => PromiseLike<{ data: TPersisted | null; error: AtomicRpcError | null }>;
}): Promise<
  | { ok: true; mode: "atomic" | "legacy"; data: TPersisted | null; idempotentReplay: boolean }
  | { ok: false; mode: "atomic" | "legacy"; message: string; uncertainOutcome: boolean }
> => {
  if (!enabled) {
    const res = await legacySave();
    if (res.error) {
      return { ok: false, mode: "legacy", message: `구매 저장 실패: ${res.error.message}`, uncertainOutcome: false };
    }
    return { ok: true, mode: "legacy", data: res.data, idempotentReplay: false };
  }

  if (!isNew && (expectedVersion === null || expectedVersion === undefined || !Number.isFinite(expectedVersion))) {
    return {
      ok: false,
      mode: "atomic",
      message: "기존 구매내역의 버전 정보(row_version)가 누락되어 동시 수정 충돌을 방지하기 위해 저장을 차단했습니다. 목록을 새로고침한 뒤 다시 편집해 주세요.",
      uncertainOutcome: false,
    };
  }

  let response: AtomicRpcResponse<unknown>;
  try {
    response = await rpcSavePurchaseSafe({
      p_purchase: purchaseDbPayload,
      p_expected_version: isNew ? null : expectedVersion,
      p_is_new: isNew,
      p_request_id: requestId,
    });
  } catch (thrown: unknown) {
    return {
      ok: false,
      mode: "atomic",
      message: formatAtomicRpcError("구매 저장", thrown),
      uncertainOutcome: true,
    };
  }

  if (response.error) {
    return {
      ok: false,
      mode: "atomic",
      message: formatAtomicRpcError("구매 저장", response.error),
      uncertainOutcome: isUncertainNetworkError(response.error),
    };
  }

  const record = asRecord(response.data);
  if (!record || record.ok !== true) {
    return {
      ok: false,
      mode: "atomic",
      message: "구매 저장 RPC 응답(ok=true)을 확인할 수 없습니다. 중복 저장을 막기 위해 자동 재시도하지 않았습니다.",
      uncertainOutcome: true,
    };
  }

  return {
    ok: true,
    mode: "atomic",
    data: (record.purchase ?? null) as TPersisted | null,
    idempotentReplay: record.idempotent_replay === true,
  };
};

/**
 * 정비+구매연결 통합 저장 실행기:
 * - enabled=false: 기존 legacySave 경로 실행
 * - enabled=true: save_maintenance_with_links RPC 실행 (실패 시 절대 legacySave 자동 폴백 금지!)
 */
export const executeAtomicMaintenanceSaveRpc = async <TMaint = Record<string, unknown>, TLink = Record<string, unknown>>({
  enabled,
  maintDbPayload,
  linksDbPayload,
  isNew,
  expectedVersion,
  requestId,
  rpcSaveMaintenanceWithLinks,
  legacySave,
}: {
  enabled: boolean;
  maintDbPayload: Record<string, unknown>;
  linksDbPayload: Record<string, unknown>[];
  isNew: boolean;
  expectedVersion: number | null;
  requestId: string;
  rpcSaveMaintenanceWithLinks: (args: {
    p_maint: Record<string, unknown>;
    p_links: Record<string, unknown>[];
    p_expected_version: number | null;
    p_is_new: boolean;
    p_request_id: string;
  }) => PromiseLike<AtomicRpcResponse<unknown>>;
  legacySave: () => PromiseLike<{ ok: true; data: TMaint | null; links: TLink[] } | { ok: false; message: string }>;
}): Promise<
  | { ok: true; mode: "atomic" | "legacy"; maintenance: TMaint | null; links: TLink[]; idempotentReplay: boolean }
  | { ok: false; mode: "atomic" | "legacy"; message: string; uncertainOutcome: boolean }
> => {
  if (!enabled) {
    const res = await legacySave();
    if (!res.ok) {
      return { ok: false, mode: "legacy", message: res.message, uncertainOutcome: false };
    }
    return { ok: true, mode: "legacy", maintenance: res.data, links: res.links, idempotentReplay: false };
  }

  if (!isNew && (expectedVersion === null || expectedVersion === undefined || !Number.isFinite(expectedVersion))) {
    return {
      ok: false,
      mode: "atomic",
      message: "기존 정비내역의 버전 정보(row_version)가 누락되어 동시 수정 충돌을 방지하기 위해 저장을 차단했습니다. 목록을 새로고침한 뒤 다시 편집해 주세요.",
      uncertainOutcome: false,
    };
  }

  let response: AtomicRpcResponse<unknown>;
  try {
    response = await rpcSaveMaintenanceWithLinks({
      p_maint: maintDbPayload,
      p_links: linksDbPayload,
      p_expected_version: isNew ? null : expectedVersion,
      p_is_new: isNew,
      p_request_id: requestId,
    });
  } catch (thrown: unknown) {
    return {
      ok: false,
      mode: "atomic",
      message: formatAtomicRpcError("정비 저장", thrown),
      uncertainOutcome: true,
    };
  }

  if (response.error) {
    return {
      ok: false,
      mode: "atomic",
      message: formatAtomicRpcError("정비 저장", response.error),
      uncertainOutcome: isUncertainNetworkError(response.error),
    };
  }

  const record = asRecord(response.data);
  if (!record || record.ok !== true) {
    return {
      ok: false,
      mode: "atomic",
      message: "정비 저장 RPC 응답(ok=true)을 확인할 수 없습니다. 중복 저장을 막기 위해 자동 재시도하지 않았습니다.",
      uncertainOutcome: true,
    };
  }

  return {
    ok: true,
    mode: "atomic",
    maintenance: (record.maintenance ?? null) as TMaint | null,
    links: Array.isArray(record.links) ? (record.links as TLink[]) : [],
    idempotentReplay: record.idempotent_replay === true,
  };
};

/**
 * 휴지통 이동 실행기 (enabled=true 시 move_record_to_trash_atomic 호출, 실패 시 legacy 폴백 금지)
 */
export const executeAtomicMoveToTrash = async ({
  enabled,
  sourceTable,
  module,
  recordId,
  title,
  detail,
  rpcMoveToTrash,
  legacyMoveToTrash,
}: {
  enabled: boolean;
  sourceTable: string;
  module: string;
  recordId: string;
  title: string;
  detail: string;
  rpcMoveToTrash: (args: {
    p_source_table: string;
    p_module: string;
    p_record_id: string;
    p_title: string;
    p_detail: string;
  }) => PromiseLike<AtomicRpcResponse<unknown>>;
  legacyMoveToTrash: () => PromiseLike<{ ok: true } | { ok: false; message: string }>;
}): Promise<{ ok: true; mode: "atomic" | "legacy" } | { ok: false; mode: "atomic" | "legacy"; message: string }> => {
  if (!enabled) {
    const res = await legacyMoveToTrash();
    return res.ok ? { ok: true, mode: "legacy" } : { ok: false, mode: "legacy", message: res.message };
  }

  let response: AtomicRpcResponse<unknown>;
  try {
    response = await rpcMoveToTrash({
      p_source_table: sourceTable,
      p_module: module,
      p_record_id: recordId,
      p_title: title,
      p_detail: detail,
    });
  } catch (thrown: unknown) {
    return { ok: false, mode: "atomic", message: formatAtomicRpcError("휴지통 이동", thrown) };
  }

  if (response.error) {
    return { ok: false, mode: "atomic", message: formatAtomicRpcError("휴지통 이동", response.error) };
  }

  const record = asRecord(response.data);
  if (!record || record.ok !== true) {
    return { ok: false, mode: "atomic", message: "휴지통 이동 RPC 응답(ok=true)을 확인할 수 없습니다." };
  }

  return { ok: true, mode: "atomic" };
};

/**
 * 휴지통 복원 실행기 (enabled=true 시 restore_deleted_record_atomic 호출, 실패 시 legacy 폴백 금지)
 */
export const executeAtomicRestoreFromTrash = async ({
  enabled,
  trashId,
  rpcRestoreFromTrash,
  legacyRestoreFromTrash,
}: {
  enabled: boolean;
  trashId: string;
  rpcRestoreFromTrash: (args: { p_trash_id: string }) => PromiseLike<AtomicRpcResponse<unknown>>;
  legacyRestoreFromTrash: () => PromiseLike<{ ok: true } | { ok: false; message: string }>;
}): Promise<{ ok: true; mode: "atomic" | "legacy" } | { ok: false; mode: "atomic" | "legacy"; message: string }> => {
  if (!enabled) {
    const res = await legacyRestoreFromTrash();
    return res.ok ? { ok: true, mode: "legacy" } : { ok: false, mode: "legacy", message: res.message };
  }

  let response: AtomicRpcResponse<unknown>;
  try {
    response = await rpcRestoreFromTrash({ p_trash_id: trashId });
  } catch (thrown: unknown) {
    return { ok: false, mode: "atomic", message: formatAtomicRpcError("휴지통 복원", thrown) };
  }

  if (response.error) {
    return { ok: false, mode: "atomic", message: formatAtomicRpcError("휴지통 복원", response.error) };
  }

  const record = asRecord(response.data);
  if (!record || record.ok !== true) {
    return { ok: false, mode: "atomic", message: "휴지통 복원 RPC 응답(ok=true)을 확인할 수 없습니다." };
  }

  return { ok: true, mode: "atomic" };
};
