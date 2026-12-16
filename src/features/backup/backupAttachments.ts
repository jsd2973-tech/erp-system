export const ALLOWED_ATTACHMENT_BUCKETS = new Set([
  "receipts",
  "purchase-photos",
  "maintenance-photos",
  "fuel-receipts",
]);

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
  sha256?: string;
  status: "saved" | "failed";
  error?: string;
};

export type AttachmentRestoreItemResult = {
  file_name: string;
  bucket: string;
  storage_path: string;
  status: "restored" | "skipped_existing" | "failed";
  size_bytes: number;
  error?: string;
};

export type AttachmentRestoreSummary = {
  restoredCount: number;
  skippedExistingCount: number;
  failedCount: number;
  restoredFiles: AttachmentRestoreItemResult[];
  skippedExistingFiles: AttachmentRestoreItemResult[];
  failedFiles: AttachmentRestoreItemResult[];
  retryableKeys: string[];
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

export const computeBlobSha256 = async (blob: Blob): Promise<string> => {
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

export const validateStorageRestorePath = (
  bucket: string,
  storagePath: string,
): { valid: true; bucket: string; storagePath: string } | { valid: false; reason: string } => {
  const cleanBucket = String(bucket || "").trim();
  const cleanPath = String(storagePath || "").trim();

  if (!ALLOWED_ATTACHMENT_BUCKETS.has(cleanBucket)) {
    return { valid: false, reason: `허용되지 않은 스토리지 버킷입니다(${cleanBucket || "미지정"}).` };
  }
  if (!cleanPath || cleanPath.startsWith("/") || cleanPath.endsWith("/")) {
    return { valid: false, reason: "스토리지 파일 경로 형식이 올바르지 않습니다." };
  }
  if (cleanPath.includes("\\") || cleanPath.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    return { valid: false, reason: `안전하지 않은 파일 경로가 감지되었습니다(${cleanPath}).` };
  }
  if (cleanPath === ".emptyFolderPlaceholder" || /[\u0000-\u001f]/.test(cleanPath)) {
    return { valid: false, reason: "허용되지 않은 제어 문자 또는 플레이스홀더 경로입니다." };
  }

  return { valid: true, bucket: cleanBucket, storagePath: cleanPath };
};

export const inferAttachmentContentType = (filePath: string, blobType?: string): string => {
  if (blobType && blobType !== "application/octet-stream") return blobType;
  const lower = String(filePath || "").toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".heic")) return "image/heic";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".webm")) return "audio/webm";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".aac")) return "audio/aac";
  return "application/octet-stream";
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
 * 전체 DB 스냅샷(활성 테이블 + 과거 이력 + 휴지통 deleted_records + 유류 비공개 receipt_path)과
 * 선택적 작성 중 초안 URL(activeDraftUrls)에서 모든 첨부파일 참조를 수집한다.
 */
export const collectAllAttachmentReferences = (
  snapshotData: Record<string, unknown>,
  activeDraftUrls: string[] = [],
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
      if (typeof record.receipt_path === "string" && record.receipt_path.trim()) {
        const receiptName = typeof record.receipt_name === "string" ? record.receipt_name : "";
        registerPrivateFuelReceipt(record.receipt_path, receiptName, `${path}.receipt_path`);
      }
      Object.entries(record).forEach(([key, item]) => visit(item, path ? `${path}.${key}` : key));
    }
  };

  visit(snapshotData, "data");
  activeDraftUrls.forEach((url, index) => {
    const text = String(url || "").trim();
    if (/^https?:\/\//i.test(text) && text.includes("/storage/v1/object/")) {
      registerUrl(text, `activeDrafts[${index}]`);
    }
  });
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
 * SHA-256 해시·성공·실패 파일 목록과 실패 사유를 반환한다.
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

      const sha256 = await computeBlobSha256(blob);
      await writeFile(fileName, blob);
      manifest.push({
        file_name: `attachments/${fileName}`,
        bucket: attachment.bucket,
        storage_path: attachment.path,
        original_url: attachment.url,
        references: attachment.references,
        size_bytes: blob.size,
        sha256,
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
 * 백업 폴더의 첨부파일_목록.json과 attachments/ 파일들을 기반으로 원본 스토리지 경로로 안전하게 복구한다.
 * - 버킷 화이트리스트 및 경로 안전성 검사
 * - 파일 크기 및 SHA-256 해시 무결성 검사(누락·손상 감지)
 * - 기존 파일 존재 여부 사전 확인 + upsert: false로 기존 파일 무단 덮어쓰기 및 중복 업로드 방지
 * - 실패 건만 재시도할 수 있도록 retryableKeys 지원
 */
export const restoreBackupAttachments = async ({
  manifestFiles,
  readLocalBlob,
  checkRemoteExists,
  uploadToStorage,
  retryOnlyKeys,
  onProgress,
}: {
  manifestFiles: BackupAttachmentManifestEntry[];
  readLocalBlob: (manifestFileName: string) => Promise<Blob | null>;
  checkRemoteExists: (bucket: string, storagePath: string) => Promise<boolean>;
  uploadToStorage: (
    bucket: string,
    storagePath: string,
    blob: Blob,
    options: { upsert: false; contentType: string },
  ) => Promise<{ error: { message: string; statusCode?: string | number } | null }>;
  retryOnlyKeys?: Set<string>;
  onProgress?: (current: number, total: number) => void;
}): Promise<AttachmentRestoreSummary> => {
  const targetEntries = manifestFiles.filter((entry) => {
    if (entry.status !== "saved") return false;
    if (!retryOnlyKeys) return true;
    const key = `${entry.bucket}/${entry.storage_path}`;
    return retryOnlyKeys.has(key) || retryOnlyKeys.has(entry.file_name);
  });

  const restoredFiles: AttachmentRestoreItemResult[] = [];
  const skippedExistingFiles: AttachmentRestoreItemResult[] = [];
  const failedFiles: AttachmentRestoreItemResult[] = [];
  const processedTargetKeys = new Set<string>();

  for (let index = 0; index < targetEntries.length; index += 1) {
    const entry = targetEntries[index];
    onProgress?.(index + 1, targetEntries.length);

    let bucket = entry.bucket;
    let storagePath = entry.storage_path;
    if ((!bucket || !storagePath) && entry.original_url) {
      const parsed = splitBucketAndPath(getStorageObjectKeyFromUrl(entry.original_url));
      bucket = bucket || parsed.bucket;
      storagePath = storagePath || parsed.path;
    }

    const pathCheck = validateStorageRestorePath(bucket, storagePath);
    if (!pathCheck.valid) {
      failedFiles.push({
        file_name: entry.file_name,
        bucket,
        storage_path: storagePath,
        status: "failed",
        size_bytes: 0,
        error: pathCheck.reason,
      });
      continue;
    }

    const targetKey = `${pathCheck.bucket}/${pathCheck.storagePath}`;
    if (processedTargetKeys.has(targetKey)) {
      skippedExistingFiles.push({
        file_name: entry.file_name,
        bucket: pathCheck.bucket,
        storage_path: pathCheck.storagePath,
        status: "skipped_existing",
        size_bytes: entry.size_bytes,
      });
      continue;
    }
    processedTargetKeys.add(targetKey);

    try {
      const localBlob = await readLocalBlob(entry.file_name);
      if (!localBlob) {
        failedFiles.push({
          file_name: entry.file_name,
          bucket: pathCheck.bucket,
          storage_path: pathCheck.storagePath,
          status: "failed",
          size_bytes: 0,
          error: "백업 폴더에 첨부파일 원본이 누락되었습니다.",
        });
        continue;
      }

      if (entry.size_bytes > 0 && localBlob.size !== entry.size_bytes) {
        failedFiles.push({
          file_name: entry.file_name,
          bucket: pathCheck.bucket,
          storage_path: pathCheck.storagePath,
          status: "failed",
          size_bytes: localBlob.size,
          error: `파일 크기 불일치로 손상이 의심됩니다(기록 ${entry.size_bytes}B vs 실제 ${localBlob.size}B).`,
        });
        continue;
      }

      if (entry.sha256) {
        const actualHash = await computeBlobSha256(localBlob);
        if (actualHash !== entry.sha256.toLowerCase()) {
          failedFiles.push({
            file_name: entry.file_name,
            bucket: pathCheck.bucket,
            storage_path: pathCheck.storagePath,
            status: "failed",
            size_bytes: localBlob.size,
            error: "SHA-256 해시 불일치로 파일 손상이 감지되어 업로드를 차단했습니다.",
          });
          continue;
        }
      }

      const alreadyExists = await checkRemoteExists(pathCheck.bucket, pathCheck.storagePath);
      if (alreadyExists) {
        skippedExistingFiles.push({
          file_name: entry.file_name,
          bucket: pathCheck.bucket,
          storage_path: pathCheck.storagePath,
          status: "skipped_existing",
          size_bytes: localBlob.size,
        });
        continue;
      }

      const contentType = inferAttachmentContentType(pathCheck.storagePath, localBlob.type);
      const { error } = await uploadToStorage(pathCheck.bucket, pathCheck.storagePath, localBlob, {
        upsert: false,
        contentType,
      });

      if (error) {
        const msg = String(error.message || "");
        if (/already exists|duplicate|409/i.test(msg) || String(error.statusCode || "") === "409") {
          skippedExistingFiles.push({
            file_name: entry.file_name,
            bucket: pathCheck.bucket,
            storage_path: pathCheck.storagePath,
            status: "skipped_existing",
            size_bytes: localBlob.size,
          });
        } else {
          failedFiles.push({
            file_name: entry.file_name,
            bucket: pathCheck.bucket,
            storage_path: pathCheck.storagePath,
            status: "failed",
            size_bytes: localBlob.size,
            error: msg || "스토리지 업로드 실패",
          });
        }
        continue;
      }

      restoredFiles.push({
        file_name: entry.file_name,
        bucket: pathCheck.bucket,
        storage_path: pathCheck.storagePath,
        status: "restored",
        size_bytes: localBlob.size,
      });
    } catch (error) {
      failedFiles.push({
        file_name: entry.file_name,
        bucket: pathCheck.bucket,
        storage_path: pathCheck.storagePath,
        status: "failed",
        size_bytes: 0,
        error: error instanceof Error ? error.message : String(error || "첨부파일 복구 오류"),
      });
    }
  }

  return {
    restoredCount: restoredFiles.length,
    skippedExistingCount: skippedExistingFiles.length,
    failedCount: failedFiles.length,
    restoredFiles,
    skippedExistingFiles,
    failedFiles,
    retryableKeys: failedFiles.map((item) => `${item.bucket}/${item.storage_path}`),
  };
};

/**
 * 미사용 첨부파일 정리 후보를 안전하게 판별한다.
 * - snapshotComplete가 false(조회 실패·건수 불일치 등 불완전 상태)이면 즉시 예외를 던져 삭제를 차단한다.
 * - 최신 전체 DB 스냅샷(활성 + 과거 + 휴지통 deleted_records + 유류) 및 작성 중 초안 URL 참조 파일 100% 보호
 * - 생성시각 불명확/7일 이내/폴더·플레이스홀더/비공개 유류 버킷 파일은 절대 삭제 후보에 넣지 않음
 */
export const computeSafeCleanupCandidates = ({
  storageObjects,
  snapshotData,
  snapshotComplete = true,
  activeDraftUrls = [],
  nowMs = Date.now(),
  minAgeDays = 7,
}: {
  storageObjects: StorageObjectInfo[];
  snapshotData: Record<string, unknown>;
  snapshotComplete?: boolean;
  activeDraftUrls?: string[];
  nowMs?: number;
  minAgeDays?: number;
}): SafeCleanupResult => {
  if (!snapshotComplete) {
    throw new Error("전체 테이블 조회 또는 건수 검증이 완료되지 않아 미사용 첨부파일 정리를 차단했습니다.");
  }

  const referenceMap = collectAllAttachmentReferences(snapshotData, activeDraftUrls);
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
    if (!bucket || !path || path === ".emptyFolderPlaceholder" || path.endsWith("/") || path.includes("..")) {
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

export const formatCleanupConfirmation = (
  candidates: StorageObjectInfo[],
  formatSize: (bytes: number) => string,
): string => {
  const totalBytes = candidates.reduce((sum, item) => sum + item.size, 0);
  const previewLines = candidates
    .slice(0, 10)
    .map((item) => `- [${item.bucket}] ${item.path} (${formatSize(item.size)})`)
    .join("\n");
  const more = candidates.length > 10 ? `\n...외 ${candidates.length - 10}개` : "";
  return `7일 이상 사용되지 않은 첨부파일 ${candidates.length}개(${formatSize(totalBytes)})를 완전히 삭제할까요? 이 작업은 되돌릴 수 없습니다.\n\n${previewLines}${more}`;
};

export type AttachmentRestorePreviewIssue = {
  file_name: string;
  bucket: string;
  storage_path: string;
  reason: string;
};

export type AttachmentRestorePreview = {
  folderName: string;
  exportedAt: string;
  totalManifestCount: number;
  readyCount: number;
  issueCount: number;
  privateFuelCount: number;
  totalSizeBytes: number;
  bucketCounts: Record<string, number>;
  readyEntries: BackupAttachmentManifestEntry[];
  issues: AttachmentRestorePreviewIssue[];
};

export const parseAttachmentManifestJson = (
  rawText: string,
): { ok: true; exportedAt: string; files: BackupAttachmentManifestEntry[] } | { ok: false; error: string } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "첨부파일_목록.json 형식이 올바르지 않습니다." };
  }

  if (Array.isArray(parsed)) {
    return { ok: true, exportedAt: "", files: parsed as BackupAttachmentManifestEntry[] };
  }

  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { files?: unknown }).files)) {
    const obj = parsed as { exported_at?: unknown; files: BackupAttachmentManifestEntry[] };
    return {
      ok: true,
      exportedAt: typeof obj.exported_at === "string" ? obj.exported_at : "",
      files: obj.files,
    };
  }

  return { ok: false, error: "첨부파일_목록.json에서 files 목록을 찾을 수 없습니다." };
};

/**
 * 선택한 백업 폴더의 첨부파일_목록.json과 실제 로컬 파일을 업로드 전에 미리 검증한다.
 * - 버킷 화이트리스트·경로 안전성·로컬 누락·파일 크기·SHA-256 해시를 사전 검사
 * - 비공개 유류 영수증(fuel-receipts) 건수를 별도 집계해 권한 유지 안내 제공
 */
export const prepareAttachmentRestorePreview = async ({
  folderName,
  exportedAt,
  manifestFiles,
  readLocalBlob,
  onProgress,
}: {
  folderName: string;
  exportedAt: string;
  manifestFiles: BackupAttachmentManifestEntry[];
  readLocalBlob: (manifestFileName: string) => Promise<Blob | null>;
  onProgress?: (current: number, total: number) => void;
}): Promise<AttachmentRestorePreview> => {
  const savedEntries = manifestFiles.filter((entry) => entry && entry.status === "saved");
  const readyEntries: BackupAttachmentManifestEntry[] = [];
  const issues: AttachmentRestorePreviewIssue[] = [];
  const bucketCounts: Record<string, number> = {};
  let totalSizeBytes = 0;
  let privateFuelCount = 0;

  for (let index = 0; index < savedEntries.length; index += 1) {
    const entry = savedEntries[index];
    onProgress?.(index + 1, savedEntries.length);

    let bucket = entry.bucket;
    let storagePath = entry.storage_path;
    if ((!bucket || !storagePath) && entry.original_url) {
      const parsed = splitBucketAndPath(getStorageObjectKeyFromUrl(entry.original_url));
      bucket = bucket || parsed.bucket;
      storagePath = storagePath || parsed.path;
    }

    const pathCheck = validateStorageRestorePath(bucket, storagePath);
    if (!pathCheck.valid) {
      issues.push({
        file_name: entry.file_name,
        bucket,
        storage_path: storagePath,
        reason: pathCheck.reason,
      });
      continue;
    }

    const blob = await readLocalBlob(entry.file_name);
    if (!blob) {
      issues.push({
        file_name: entry.file_name,
        bucket,
        storage_path: storagePath,
        reason: "백업 폴더에 원본 첨부파일이 누락되었습니다.",
      });
      continue;
    }

    if (entry.size_bytes > 0 && blob.size !== entry.size_bytes) {
      issues.push({
        file_name: entry.file_name,
        bucket,
        storage_path: storagePath,
        reason: `파일 크기 불일치(목록 ${entry.size_bytes}B vs 실제 ${blob.size}B)`,
      });
      continue;
    }

    if (entry.sha256) {
      const actualHash = await computeBlobSha256(blob);
      if (actualHash && actualHash !== entry.sha256) {
        issues.push({
          file_name: entry.file_name,
          bucket,
          storage_path: storagePath,
          reason: "SHA-256 해시 불일치(파일 손상 의심)",
        });
        continue;
      }
    }

    readyEntries.push({
      ...entry,
      bucket,
      storage_path: storagePath,
    });
    bucketCounts[bucket] = (bucketCounts[bucket] || 0) + 1;
    totalSizeBytes += blob.size;
    if (bucket === "fuel-receipts") {
      privateFuelCount += 1;
    }
  }

  return {
    folderName,
    exportedAt,
    totalManifestCount: savedEntries.length,
    readyCount: readyEntries.length,
    issueCount: issues.length,
    privateFuelCount,
    totalSizeBytes,
    bucketCounts,
    readyEntries,
    issues,
  };
};

export const formatAttachmentRestoreConfirmation = (
  preview: AttachmentRestorePreview,
  formatSize: (bytes: number) => string,
  retryCount?: number,
): string => {
  const bucketLines = Object.entries(preview.bucketCounts)
    .map(([bucket, count]) => `- ${bucket}: ${count}개${bucket === "fuel-receipts" ? " (비공개 버킷 권한 유지)" : ""}`)
    .join("\n");

  if (typeof retryCount === "number" && retryCount > 0) {
    return `첨부파일 복구 실패 건 ${retryCount}개만 재시도할까요?\n\n- 이미 존재하는 원격 파일은 덮어쓰지 않고 건너뜁니다.\n- 유류 영수증(fuel-receipts)은 비공개 버킷 권한을 그대로 유지합니다.`;
  }

  const issueNote = preview.issueCount > 0
    ? `\n- 누락/손상 제외: ${preview.issueCount}개`
    : "";

  return `선택한 백업 폴더(${preview.folderName})의 첨부파일 원본 ${preview.readyCount}개(${formatSize(preview.totalSizeBytes)})를 스토리지로 복구할까요?\n\n${bucketLines}${issueNote}\n\n※ 이미 스토리지에 존재하는 파일은 덮어쓰지 않고 건너뛰며, 유류 영수증은 비공개 버킷 권한을 유지합니다.`;
};

/**
 * Supabase Storage list API로 특정 경로의 파일 존재 여부를 확인한다.
 * (기존 파일 무단 덮어쓰기 방지용)
 */
export const checkStorageObjectExists = async ({
  listFolder,
  storagePath,
}: {
  listFolder: (
    dirPath: string,
    options: { limit: number; search: string },
  ) => Promise<{ data: Array<{ name?: string | null }> | null; error: { message: string } | null }>;
  storagePath: string;
}): Promise<boolean> => {
  const normalized = storagePath.trim().replace(/^\/+/, "");
  if (!normalized) return false;
  const lastSlash = normalized.lastIndexOf("/");
  const dirPath = lastSlash >= 0 ? normalized.slice(0, lastSlash) : "";
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  if (!fileName) return false;

  const { data, error } = await listFolder(dirPath, { limit: 100, search: fileName });
  if (error || !Array.isArray(data)) {
    throw new Error(error?.message || "기존 파일 존재 여부 확인 실패");
  }
  return data.some((item) => String(item?.name || "") === fileName);
};
