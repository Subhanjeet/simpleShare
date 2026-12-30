import { z } from "zod";
import { RoomLimits, UploadFileMetadata } from "@/types";

export const RESERVED_CODES: string[] = [];

export const STORAGE_BUCKET = "simpleshare-files";
export const RESUMABLE_UPLOAD_THRESHOLD_BYTES = 6 * 1024 * 1024; // 6 MB
export const TUS_CHUNK_SIZE_BYTES = 6 * 1024 * 1024; // 6 MB (Supabase recommended)
export const ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const UPLOAD_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const SIGNED_DOWNLOAD_TTL_SECONDS = 60;
export const MANIFEST_DOWNLOAD_TTL_SECONDS = 600; // 10 min for sequential multi-file ZIP downloads
export const SAFE_SERVER_ZIP_BYTES = 4 * 1024 * 1024; // 4 MB (Vercel limit headroom)
export const MAX_STORAGE_FILENAME_LENGTH = 120;
export const MAX_DISPLAY_FILENAME_LENGTH = 255;

const MIME_TYPE_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

export const roomCodeSchema = z
  .string()
  .trim()
  .min(6, "Room code must be between 6 and 20 characters")
  .max(20, "Room code must be between 6 and 20 characters")
  .regex(/^[a-zA-Z0-9-]+$/, "Use letters, numbers, and hyphens only");

export const customCodeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(6, "Use 6–20 letters, numbers or hyphens")
  .max(20, "Use 6–20 letters, numbers or hyphens")
  .regex(/^[a-z0-9-]+$/, "Use 6–20 letters, numbers or hyphens");

export const fileIdSchema = z
  .string()
  .trim()
  .min(1, "File ID is required")
  .max(100, "Invalid file ID")
  .regex(/^[a-zA-Z0-9-]+$/, "Invalid file ID format");

export const uploadTokenSchema = z
  .string()
  .trim()
  .min(32, "Invalid upload token")
  .max(128, "Invalid upload token")
  .regex(/^[a-f0-9]+$/i, "Invalid upload token format");

export const fileItemSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "File name is required")
    .max(MAX_DISPLAY_FILENAME_LENGTH, "File name is too long"),
  size: z
    .number()
    .int("File size must be a whole number of bytes")
    .positive("File size must be greater than 0"),
  type: z.string().max(150).default("application/octet-stream"),
});

export const createRoomSchema = z.object({
  uploaderName: z.string().trim().max(50).default("A friend"),
  files: z
    .array(fileItemSchema)
    .min(1, "At least one file is required")
    .max(100, "Too many files requested"),
});

export const prepareUploadSchema = z.object({
  uploaderName: z.string().trim().max(50).optional().default("A friend"),
  codeType: z.enum(["generated", "custom"]).default("generated"),
  customCode: z.string().trim().max(50).optional(),
  files: z
    .array(fileItemSchema)
    .min(1, "No files provided for upload"),
});

export const confirmUploadSchema = z.object({
  roomCode: roomCodeSchema,
  uploadToken: uploadTokenSchema,
  fileIds: z
    .array(fileIdSchema)
    .min(1, "At least one file ID is required")
    .max(100, "Too many file IDs"),
});

export const abortUploadSchema = z.object({
  roomCode: roomCodeSchema,
  uploadToken: uploadTokenSchema,
});

function parsePositiveEnvInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

export const getLimitsFromEnv = (): RoomLimits => {
  return {
    maxFilesPerRoom: parsePositiveEnvInt(process.env.NEXT_PUBLIC_MAX_FILES_PER_ROOM, 10),
    maxFileSizeMB: parsePositiveEnvInt(process.env.NEXT_PUBLIC_MAX_FILE_SIZE_MB, 200),
    maxTotalSizeMB: parsePositiveEnvInt(process.env.NEXT_PUBLIC_MAX_TOTAL_SIZE_MB, 500),
  };
};

export function sanitizeDisplayFileName(rawName: string): string {
  const withoutPaths = rawName.split(/[/\\]/).pop() || "";
  const cleaned = withoutPaths
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/["<>]/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "file";
  }
  return cleaned.slice(0, MAX_DISPLAY_FILENAME_LENGTH);
}

export function sanitizeStorageFileName(rawName: string): string {
  const displayName = sanitizeDisplayFileName(rawName);
  const replaced = displayName
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/_{2,}/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "");

  if (!replaced) {
    return "file";
  }

  if (replaced.length <= MAX_STORAGE_FILENAME_LENGTH) {
    return replaced;
  }

  const lastDot = replaced.lastIndexOf(".");
  if (lastDot > 0 && replaced.length - lastDot <= 12) {
    const ext = replaced.slice(lastDot);
    const stem = replaced.slice(0, MAX_STORAGE_FILENAME_LENGTH - ext.length).replace(/[._-]+$/, "");
    return `${stem || "file"}${ext}`;
  }

  return replaced.slice(0, MAX_STORAGE_FILENAME_LENGTH);
}

export function normalizeMimeType(rawType?: string | null): string {
  const candidate = (rawType || "").split(";")[0]?.trim().toLowerCase() || "";
  if (!candidate || candidate.length > 100 || !MIME_TYPE_REGEX.test(candidate)) {
    return "application/octet-stream";
  }
  return candidate;
}

export function buildStoragePath(roomCode: string, fileId: string, originalName: string): string {
  const safeCode = roomCode.trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
  const safeFileId = fileId.trim().replace(/[^a-zA-Z0-9-]/g, "");
  const safeName = sanitizeStorageFileName(originalName);
  return `${safeCode}/${safeFileId}-${safeName}`;
}

export function validateUploadLimits(
  files: UploadFileMetadata[],
  limits: RoomLimits = getLimitsFromEnv()
): { isValid: boolean; error?: string; totalBytes: number } {
  if (files.length === 0) {
    return { isValid: false, error: "No files provided for upload.", totalBytes: 0 };
  }

  if (files.length > limits.maxFilesPerRoom) {
    return {
      isValid: false,
      error: `Maximum ${limits.maxFilesPerRoom} files per room allowed.`,
      totalBytes: 0,
    };
  }

  const maxFileSizeBytes = limits.maxFileSizeMB * 1024 * 1024;
  const maxTotalSizeBytes = limits.maxTotalSizeMB * 1024 * 1024;
  let totalBytes = 0;

  for (const file of files) {
    if (!Number.isFinite(file.size) || !Number.isInteger(file.size) || file.size <= 0) {
      return {
        isValid: false,
        error: `File "${sanitizeDisplayFileName(file.name)}" has an invalid size.`,
        totalBytes,
      };
    }

    if (file.size > maxFileSizeBytes) {
      return {
        isValid: false,
        error: `File "${sanitizeDisplayFileName(file.name)}" exceeds the maximum individual limit of ${limits.maxFileSizeMB} MB.`,
        totalBytes,
      };
    }

    totalBytes += file.size;
  }

  if (totalBytes > maxTotalSizeBytes) {
    return {
      isValid: false,
      error: `Total upload size exceeds the maximum room threshold of ${limits.maxTotalSizeMB} MB.`,
      totalBytes,
    };
  }

  return { isValid: true, totalBytes };
}
