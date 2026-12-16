export type BackupAttachmentItem = {
  kind: "url" | "private-storage";
  key: string;
  bucket: string;
  path: string;
  url: string;
  suggestedName: string;
  references: string[];
};

export type BackupAttachmentManifestEntry = {
  file_name: string;
  bucket: string;
  storage_path: string;
  original_url: string;
  references: string[];
  size_bytes: number;
  status: "saved" | "failed";
  error?: string;
};

export type StorageObjectInfo = {
  bucket: string;
  path: string;
  size: number;
  createdAt: string;
};

export type SafeCleanupResult = {
  candidates: StorageObjectInfo[];
  scanned: number;
  referenced: number;
  skippedUncertain: number;
  candidateBytes: number;
};

export const getStorageObjectKeyFromUrl = (url: string): string => {
  try {
    const pathName = decodeURIComponent(new URL(url).pathname);
    const markers = [
      "/storage/v1/object/public/",
      "/storage/v1/object/sign/",
      "/storage/v1/object/authenticated/",
    ];
    for (const marker of markers) {
      const markerIndex = pathName.indexOf(marker);
      if (markerIndex >= 0) {
        return pathName.slice(markerIndex + marker.length).replace(/^\/+/, "");
      }
    }
  } catch {
    return "";
  }
  return "";
};

const splitBucketAndPath = (objectKey: string): { bucket: string; path: string } => {
  const slashIndex = objectKey.indexOf("/");
  if (slashIndex <= 0) return { bucket: "", path: "" };
  return {
    bucket: objectKey.slice(0, slashIndex),
    path: objectKey.slice(slashIndex + 1),
  };
};

/**
 * 전체 DB 스냅샷(활성 테이블 + 과거 이력 + 휴지통 deleted_records + 유류 비공개 receipt_path)에서
 * 모든 첨부파일 참조를 수집한다.
 */
export const collectAllAttachmentReferences = (
  snapshotData: Record<string, unknown>,
): Map<string, BackupAttachmentItem> => {
  const attachmentMap = new Map<string, BackupAttachmentItem>();

  const registerUrl = (rawUrl: string, refPath: string) => {
    const cleanUrl = rawUrl.replace(/\?erp_file=audio(?:&.*)?$/i, "");
    const objectKey = getStorageObjectKeyFromUrl(cleanUrl);
    const { bucket, path } = splitBucketAndPath(objectKey);
    const mapKey = objectKey || cleanUrl;

    const existing = attachmentMap.get(mapKey);
    if (existing) {
      if (!existing.references.includes(refPath)) existing.references.push(refPath);
      return;
    }

    let suggestedName = path ? path.split("/").pop() || "" : "";
    if (!suggestedName) {
      try {
        suggestedName = decodeURIComponent(new URL(cleanUrl).pathname.split("/").pop() || "");
      } catch {
        suggestedName = "";
      }
    }

    attachmentMap.set(mapKey, {
      kind: "url",
      key: mapKey,
      bucket,
      path,
      url: rawUrl,
      suggestedName,
      references: [refPath],
    });
  };

  const registerPrivateFuelReceipt = (receiptPath: string, receiptName: string, refPath: string) => {
    const normalizedPath = receiptPath.trim().replace(/^\/+/, "");
    if (!normalizedPath) return;
    const objectKey = `fuel-receipts/${normalizedPath}`;
    const existing = attachmentMap.get(objectKey);
    if (existing) {
      if (!existing.references.includes(refPath)) existing.references.push(refPath);
      return;
    }
    attachmentMap.set(objectKey, {
      kind: "private-storage",
      key: objectKey,
      bucket: "fuel-receipts",
      path: normalizedPath,
      url: `supabase://fuel-receipts/${normalizedPath}`,
      suggestedName: receiptName.trim() || normalizedPath.split("/").pop() || "fuel-receipt",
      references: [refPath],
    });
  };

  const visit = (value: unknown, path: string) => {
    if (typeof value === "string") {
      const text = value.trim();
      if (/^https?:\/\//i.test(text) && text.includes("/storage/v1/object/")) {
        registerUrl(text, path);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      // 유류 영수증 비공개 스토리지 경로(fuel_records 및 휴지통 deleted_records 내부 포함)
      if (typeof record.receipt_path === "string" && record.receipt_path.trim()) {
        const receiptName = typeof record.receipt_name === "string" ? record.receipt_name : "";
        registerPrivateFuelReceipt(record.receipt_path, receiptName, `${path}.receipt_path`);
      }
      Object.entries(record).forEach(([key, item]) => visit(item, path ? `${path}.${key}` : key));
    }
  };

  visit(snapshotData, "data");
  return attachmentMap;
};

export const sanitizeAttachmentFileName = (
  rawName: string,
  fallbackIndex: number,
  usedNames: Set<string>,
): string => {
  const safeBase = (rawName || `attachment-${String(fallbackIndex + 1).padStart(4, "0")}`)
    .replace(/[^0-9a-zA-Z가-힣._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 150) || `attachment-${String(fallbackIndex + 1).padStart(4, "0")}`;

  let fileName = safeBase;
  let duplicateIndex = 2;
  while (usedNames.has(fileName.toLowerCase())) {
    const dotIndex = safeBase.lastIndexOf(".");
    const base = dotIndex > 0 ? safeBase.slice(0, dotIndex) : safeBase;
    const ext = dotIndex > 0 ? safeBase.slice(dotIndex) : "";
    fileName = `${base}-${duplicateIndex}${ext}`;
    duplicateIndex += 1;
  }
  usedNames.add(fileName.toLowerCase());
  return fileName;
};

/**
 * 공개 URL 첨부와 비공개 스토리지(fuel-receipts) 첨부를 모두 다운로드하여 저장하고
 * 성공·실패 파일 목록과 실패 사유를 반환한다.
 */
export const downloadBackupAttachments = async ({
  attachments,
  fetchPublicBlob,
  downloadPrivateBlob,
  writeFile,
  onProgress,
}: {
  attachments: BackupAttachmentItem[];
  fetchPublicBlob: (url: string) => Promise<Blob>;
  downloadPrivateBlob: (bucket: string, path: string) => Promise<Blob>;
  writeFile: (fileName: string, blob: Blob) => Promise<void>;
  onProgress?: (current: number, total: number) => void;
}): Promise<{
  manifest: BackupAttachmentManifestEntry[];
  savedCount: number;
  failedCount: number;
  failedFiles: BackupAttachmentManifestEntry[];
  totalSizeBytes: number;
}> => {
  const usedNames = new Set<string>();
  const manifest: BackupAttachmentManifestEntry[] = [];

  for (let index = 0; index < attachments.length; index += 1) {
    const attachment = attachments[index];
    onProgress?.(index + 1, attachments.length);

    const prefix = attachment.bucket === "fuel-receipts" ? "fuel_" : "";
    const fileName = sanitizeAttachmentFileName(
      `${prefix}${attachment.suggestedName || `attachment-${String(index + 1).padStart(4, "0")}`}`,
      index,
      usedNames,
    );

    try {
      const blob = attachment.kind === "private-storage"
        ? await downloadPrivateBlob(attachment.bucket, attachment.path)
        : await fetchPublicBlob(attachment.url);

      await writeFile(fileName, blob);
      manifest.push({
        file_name: `attachments/${fileName}`,
        bucket: attachment.bucket,
        storage_path: attachment.path,
        original_url: attachment.url,
        references: attachment.references,
        size_bytes: blob.size,
        status: "saved",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || "다운로드 실패");
      manifest.push({
        file_name: `attachments/${fileName}`,
        bucket: attachment.bucket,
        storage_path: attachment.path,
        original_url: attachment.url,
        references: attachment.references,
        size_bytes: 0,
        status: "failed",
        error: message,
      });
    }
  }

  const failedFiles = manifest.filter((entry) => entry.status === "failed");
  const savedCount = manifest.length - failedFiles.length;
  const totalSizeBytes = manifest.reduce((sum, entry) => sum + entry.size_bytes, 0);

  return {
    manifest,
    savedCount,
    failedCount: failedFiles.length,
    failedFiles,
    totalSizeBytes,
  };
};

/**
 * 미사용 첨부파일 정리 후보를 안전하게 판별한다.
 * - 최신 전체 DB 스냅샷(활성 + 과거 + 휴지통 deleted_records + 유류) 기준 참조 파일 100% 보호
 * - 생성시각 불명확/7일 이내/폴더·플레이스홀더/경로 불확실 파일은 절대 삭제 후보에 넣지 않음
 */
export const computeSafeCleanupCandidates = ({
  storageObjects,
  snapshotData,
  nowMs = Date.now(),
  minAgeDays = 7,
}: {
  storageObjects: StorageObjectInfo[];
  snapshotData: Record<string, unknown>;
  nowMs?: number;
  minAgeDays?: number;
}): SafeCleanupResult => {
  const referenceMap = collectAllAttachmentReferences(snapshotData);
  const referencedKeys = new Set<string>();
  referenceMap.forEach((item) => {
    if (item.bucket && item.path) {
      referencedKeys.add(`${item.bucket}/${item.path}`);
    }
    if (item.key) {
      referencedKeys.add(item.key);
    }
  });

  const cutoffMs = nowMs - minAgeDays * 24 * 60 * 60 * 1000;
  const candidates: StorageObjectInfo[] = [];
  let scanned = 0;
  let referenced = 0;
  let skippedUncertain = 0;

  for (const obj of storageObjects) {
    const bucket = String(obj.bucket || "").trim();
    const path = String(obj.path || "").trim();
    if (!bucket || !path || path === ".emptyFolderPlaceholder" || path.endsWith("/")) {
      skippedUncertain += 1;
      continue;
    }

    scanned += 1;
    const objectKey = `${bucket}/${path}`;
    if (referencedKeys.has(objectKey)) {
      referenced += 1;
      continue;
    }

    // 비공개 유류 영수증 버킷은 다중 폴더 구조이므로 불확실한 자동 정리 대상에서 보호
    if (bucket === "fuel-receipts") {
      skippedUncertain += 1;
      continue;
    }

    const createdMs = obj.createdAt ? new Date(obj.createdAt).getTime() : Number.NaN;
    if (!Number.isFinite(createdMs) || createdMs > cutoffMs) {
      skippedUncertain += 1;
      continue;
    }

    candidates.push({
      bucket,
      path,
      size: Number(obj.size || 0),
      createdAt: obj.createdAt,
    });
  }

  return {
    candidates,
    scanned,
    referenced,
    skippedUncertain,
    candidateBytes: candidates.reduce((sum, item) => sum + item.size, 0),
  };
};
