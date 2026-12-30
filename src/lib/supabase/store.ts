import crypto from "crypto";
import { SupabaseClient } from "@supabase/supabase-js";
import {
  DownloadManifestFile,
  PrepareUploadResponse,
  ShareRoom,
  SharedFile,
  SignedUploadTarget,
  UploadFileMetadata,
} from "@/types";
import { generateRoomCode } from "@/lib/utils/format";
import {
  MANIFEST_DOWNLOAD_TTL_SECONDS,
  RESUMABLE_UPLOAD_THRESHOLD_BYTES,
  ROOM_TTL_MS,
  SIGNED_DOWNLOAD_TTL_SECONDS,
  STORAGE_BUCKET,
  UPLOAD_SESSION_TTL_MS,
  buildStoragePath,
  customCodeSchema,
  getLimitsFromEnv,
  normalizeMimeType,
  sanitizeDisplayFileName,
  sanitizeStorageFileName,
  validateUploadLimits,
} from "@/lib/validation/room";
import {
  generateUploadToken,
  hashUploadToken,
  verifyTokenHash,
} from "@/lib/security/tokens";
import { getResumableUploadEndpoint, getSupabaseAdmin } from "./server";
import {
  mockAbortPendingRoom,
  mockConfirmRoomUpload,
  mockDeleteExpiredRoom,
  mockGetFileContent,
  mockGetRoomByCode,
  mockIsCodeAvailable,
  mockPrepareRoomUpload,
  mockPurgeAllExpiredRooms,
  mockStoreUploadedFile,
} from "./mock-store";

export class StoreError extends Error {
  public readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "StoreError";
    this.statusCode = statusCode;
  }
}

function describeDatabaseError(
  error: { code?: string | null; message?: string | null } | null | undefined,
  fallback: string
): StoreError {
  const code = (error?.code || "").trim();

  if (code === "23505") {
    return new StoreError(409, "Code already in use. Please choose another.");
  }
  if (code === "42501") {
    return new StoreError(
      500,
      "Database permission denied [42501]. Verify SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY in Vercel."
    );
  }
  if (code === "23514") {
    return new StoreError(
      500,
      "Database constraint rejected the row [23514]. Run the latest Supabase migration SQL."
    );
  }
  if (code === "42703" || code === "PGRST204") {
    return new StoreError(
      500,
      `Database column missing or schema cache outdated [${code}]. Run the latest Supabase migration SQL.`
    );
  }
  if (code === "42P01" || code === "PGRST205") {
    return new StoreError(
      500,
      `Database table missing [${code}]. Run supabase/schema.sql in Supabase SQL Editor.`
    );
  }
  if (code === "PGRST301" || code === "PGRST302") {
    return new StoreError(
      500,
      `Supabase authentication failed [${code}]. Check your API key in Vercel.`
    );
  }

  return new StoreError(500, code ? `${fallback} [${code}]` : fallback);
}

export function getSupabaseEnv() {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const anonKey = (
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    ""
  ).trim();
  const serviceKey = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    ""
  ).trim();

  return {
    url,
    anonKey,
    serviceKey,
  };
}

export function isSupabaseConfigured(): boolean {
  const { url, serviceKey } = getSupabaseEnv();
  const isUrlValid = Boolean(
    url &&
      !url.includes("placeholder") &&
      !url.includes("xyz-simpleshare-mock")
  );
  const isServiceKeyValid = Boolean(
    serviceKey &&
      !serviceKey.includes("mock") &&
      !serviceKey.includes("placeholder")
  );

  return isUrlValid && isServiceKeyValid;
}

function assertStoreMode(): "supabase" | "mock" {
  if (isSupabaseConfigured()) {
    return "supabase";
  }

  if (process.env.NODE_ENV === "production") {
    const { url, serviceKey } = getSupabaseEnv();
    const missing: string[] = [];

    if (!url || url.includes("placeholder") || url.includes("xyz-simpleshare-mock")) {
      missing.push("NEXT_PUBLIC_SUPABASE_URL");
    }

    if (!serviceKey || serviceKey.includes("mock") || serviceKey.includes("placeholder")) {
      missing.push("SUPABASE_SERVICE_ROLE_KEY");
    }

    throw new StoreError(
      500,
      `Server configuration error: missing required Supabase settings (${missing.join(", ")}).`
    );
  }

  return "mock";
}

function isRoomRowExpired(row: {
  status: string;
  expires_at: string;
  upload_expires_at?: string | null;
}): boolean {
  const now = Date.now();
  if (row.status === "expired") return true;
  if (row.status === "pending") {
    return (
      !row.upload_expires_at ||
      new Date(row.upload_expires_at).getTime() <= now
    );
  }
  return new Date(row.expires_at).getTime() <= now;
}

async function listRoomStoragePaths(
  supabase: SupabaseClient,
  roomCode: string
): Promise<string[]> {
  const folder = roomCode.trim().toLowerCase();
  const paths: string[] = [];
  const pageSize = 100;
  let offset = 0;

  while (true) {
    const { data, error } = await supabase.storage
      .from(STORAGE_BUCKET)
      .list(folder, { limit: pageSize, offset });

    if (error) {
      throw new StoreError(500, `Failed to list storage objects: ${error.message}`);
    }

    if (!data || data.length === 0) {
      break;
    }

    for (const entry of data) {
      if (entry.name) {
        paths.push(`${folder}/${entry.name}`);
      }
    }

    if (data.length < pageSize) {
      break;
    }
    offset += pageSize;
  }

  return paths;
}

async function removeStoragePaths(
  supabase: SupabaseClient,
  paths: string[]
): Promise<void> {
  const uniquePaths = Array.from(new Set(paths.filter(Boolean)));
  if (uniquePaths.length === 0) return;

  const batchSize = 100;
  for (let i = 0; i < uniquePaths.length; i += batchSize) {
    const batch = uniquePaths.slice(i, i + batchSize);
    const { error } = await supabase.storage.from(STORAGE_BUCKET).remove(batch);
    if (error) {
      throw new StoreError(500, `Failed to delete storage objects: ${error.message}`);
    }
  }
}

async function cleanupRoomWithStorage(
  supabase: SupabaseClient,
  roomId: string,
  roomCode: string,
  knownPaths: string[] = []
): Promise<void> {
  const pathsToDelete = [...knownPaths];

  const { data: dbFiles, error: filesError } = await supabase
    .from("shared_files")
    .select("storage_path")
    .eq("room_id", roomId);

  if (filesError) {
    throw new StoreError(500, `Failed to query room files for cleanup: ${filesError.message}`);
  }

  if (dbFiles) {
    for (const file of dbFiles) {
      if (file.storage_path) {
        pathsToDelete.push(file.storage_path);
      }
    }
  }

  const listedPaths = await listRoomStoragePaths(supabase, roomCode);
  pathsToDelete.push(...listedPaths);

  await removeStoragePaths(supabase, pathsToDelete);

  const { error: deleteError } = await supabase
    .from("share_rooms")
    .delete()
    .eq("id", roomId);

  if (deleteError) {
    throw new StoreError(500, `Failed to delete room record: ${deleteError.message}`);
  }
}

export async function isCodeAvailable(
  rawCode: string
): Promise<{ available: boolean; reason?: string }> {
  const validation = customCodeSchema.safeParse(rawCode);
  if (!validation.success) {
    return {
      available: false,
      reason: validation.error.errors[0]?.message || "Invalid code format",
    };
  }

  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockIsCodeAvailable(rawCode);
  }

  const normalizedCode = validation.data;
  const supabase = getSupabaseAdmin();
  const { data: room, error: selectError } = await supabase
    .from("share_rooms")
    .select("id, room_code, expires_at, upload_expires_at, status")
    .ilike("room_code", normalizedCode)
    .maybeSingle();

  if (selectError) {
    throw describeDatabaseError(selectError, "Failed to verify room code availability.");
  }

  if (!room) {
    return { available: true };
  }

  if (isRoomRowExpired(room)) {
    await cleanupRoomWithStorage(supabase, room.id, room.room_code);
    return { available: true };
  }

  return { available: false, reason: "Code already in use" };
}

async function allocateUniqueRoomCode(
  supabase: SupabaseClient,
  customCode?: string
): Promise<string> {
  if (customCode) {
    const availability = await isCodeAvailable(customCode);
    if (!availability.available) {
      throw new StoreError(409, availability.reason || "Code already in use");
    }
    return customCode.trim().toLowerCase();
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = generateRoomCode().toLowerCase();
    const { data: existing, error } = await supabase
      .from("share_rooms")
      .select("id, room_code, expires_at, upload_expires_at, status")
      .ilike("room_code", candidate)
      .maybeSingle();

    if (error) {
      throw describeDatabaseError(error, "Failed to generate a unique room code.");
    }

    if (!existing) {
      return candidate;
    }

    if (isRoomRowExpired(existing)) {
      await cleanupRoomWithStorage(supabase, existing.id, existing.room_code);
      return candidate;
    }
  }

  throw new StoreError(503, "Could not allocate a unique room code. Please try again.");
}

export async function prepareRoomUpload(
  uploaderName: string,
  filesMetadata: UploadFileMetadata[],
  customCode?: string
): Promise<PrepareUploadResponse> {
  const limits = getLimitsFromEnv();
  const limitCheck = validateUploadLimits(filesMetadata, limits);
  if (!limitCheck.isValid) {
    throw new StoreError(400, limitCheck.error || "Invalid upload limits.");
  }

  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockPrepareRoomUpload(uploaderName, filesMetadata, customCode);
  }

  const { url } = getSupabaseEnv();
  const supabase = getSupabaseAdmin();
  const code = await allocateUniqueRoomCode(supabase, customCode);

  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ROOM_TTL_MS).toISOString();
  const uploadExpiresAt = new Date(now + UPLOAD_SESSION_TTL_MS).toISOString();
  const uploadToken = generateUploadToken();
  const uploadTokenHash = hashUploadToken(uploadToken);

  const { data: roomData, error: roomError } = await supabase
    .from("share_rooms")
    .insert({
      room_code: code,
      created_at: createdAt,
      expires_at: expiresAt,
      upload_expires_at: uploadExpiresAt,
      upload_token_hash: uploadTokenHash,
      status: "pending",
      uploader_name: uploaderName || "A friend",
    })
    .select("id, room_code, created_at, expires_at, upload_expires_at, status, uploader_name")
    .single();

  if (roomError || !roomData) {
    throw describeDatabaseError(roomError, "Failed to initialize upload room.");
  }

  const createdPaths: string[] = [];
  const fileRows: Array<{
    id: string;
    room_id: string;
    original_name: string;
    storage_path: string;
    file_size: number;
    mime_type: string;
    upload_status: "pending";
    created_at: string;
  }> = [];
  const uploads: SignedUploadTarget[] = [];

  try {
    for (const file of filesMetadata) {
      const fileId = crypto.randomUUID();
      const originalName = sanitizeDisplayFileName(file.name);
      const sanitizedName = sanitizeStorageFileName(file.name);
      const mimeType = normalizeMimeType(file.type);
      const storagePath = buildStoragePath(code, fileId, file.name);

      const { data: signedData, error: signError } = await supabase.storage
        .from(STORAGE_BUCKET)
        .createSignedUploadUrl(storagePath, { upsert: false });

      if (signError || !signedData?.signedUrl || !signedData.token) {
        throw new StoreError(
          500,
          `Failed to authorize upload for "${originalName}".`
        );
      }

      createdPaths.push(storagePath);
      fileRows.push({
        id: fileId,
        room_id: roomData.id,
        original_name: originalName,
        storage_path: storagePath,
        file_size: file.size,
        mime_type: mimeType,
        upload_status: "pending",
        created_at: createdAt,
      });

      uploads.push({
        fileId,
        originalName,
        sanitizedName,
        mimeType,
        expectedSize: file.size,
        storagePath,
        signedUrl: signedData.signedUrl,
        token: signedData.token,
        useResumable: file.size > RESUMABLE_UPLOAD_THRESHOLD_BYTES,
      });
    }

    const { error: filesInsertError } = await supabase
      .from("shared_files")
      .insert(fileRows);

    if (filesInsertError) {
      throw describeDatabaseError(filesInsertError, "Failed to save upload metadata.");
    }
  } catch (err) {
    try {
      await cleanupRoomWithStorage(supabase, roomData.id, roomData.room_code, createdPaths);
    } catch {
      // Preserve original error; abandoned pending room will be swept by cleanup cron
    }
    throw err;
  }

  return {
    roomId: roomData.id,
    roomCode: roomData.room_code,
    expiresAt: roomData.expires_at,
    uploadExpiresAt,
    uploadToken,
    resumableEndpoint: getResumableUploadEndpoint(url),
    bucket: STORAGE_BUCKET,
    mode: "supabase",
    uploads,
  };
}

export async function storeDevMockUpload(
  roomCode: string,
  fileId: string,
  uploadToken: string,
  buffer: Buffer,
  mimeType: string
): Promise<void> {
  if (assertStoreMode() !== "mock") {
    throw new StoreError(404, "Endpoint not available.");
  }
  await mockStoreUploadedFile(roomCode, fileId, uploadToken, buffer, mimeType);
}

export async function confirmRoomUpload(
  roomCode: string,
  uploadToken: string,
  fileIds: string[]
): Promise<{ room: ShareRoom }> {
  const mode = assertStoreMode();
  if (mode === "mock") {
    try {
      return await mockConfirmRoomUpload(roomCode, uploadToken, fileIds);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to confirm upload.";
      const status = msg.toLowerCase().includes("unauthorized")
        ? 403
        : msg.toLowerCase().includes("no longer pending")
        ? 409
        : msg.toLowerCase().includes("expired")
        ? 410
        : 400;
      throw new StoreError(status, msg);
    }
  }

  const cleanCode = roomCode.trim().toLowerCase();
  const supabase = getSupabaseAdmin();

  const { data: room, error: roomError } = await supabase
    .from("share_rooms")
    .select("id, room_code, created_at, expires_at, upload_expires_at, upload_token_hash, status, uploader_name")
    .ilike("room_code", cleanCode)
    .maybeSingle();

  if (roomError) {
    throw new StoreError(500, "Failed to load upload session.");
  }
  if (!room) {
    throw new StoreError(404, "Upload session not found.");
  }
  if (room.status === "active") {
    throw new StoreError(409, "Upload session has already been confirmed.");
  }
  if (room.status !== "pending") {
    throw new StoreError(410, "Upload session has expired.");
  }
  if (!verifyTokenHash(uploadToken, room.upload_token_hash)) {
    throw new StoreError(403, "Unauthorized upload confirmation.");
  }
  if (isRoomRowExpired(room)) {
    await cleanupRoomWithStorage(supabase, room.id, room.room_code);
    throw new StoreError(410, "Upload session has expired. Please start again.");
  }

  const { data: pendingFiles, error: filesError } = await supabase
    .from("shared_files")
    .select("id, room_id, original_name, storage_path, file_size, mime_type, upload_status, created_at")
    .eq("room_id", room.id)
    .eq("upload_status", "pending");

  if (filesError) {
    throw new StoreError(500, "Failed to load expected upload records.");
  }

  const expectedFiles = pendingFiles || [];
  const uniqueRequestedIds = Array.from(new Set(fileIds));
  const expectedIdSet = new Set(expectedFiles.map((f) => f.id));

  if (
    expectedFiles.length === 0 ||
    uniqueRequestedIds.length !== expectedFiles.length ||
    uniqueRequestedIds.some((id) => !expectedIdSet.has(id))
  ) {
    await cleanupRoomWithStorage(supabase, room.id, room.room_code);
    throw new StoreError(400, "Submitted files do not match the authorized upload session.");
  }

  const limits = getLimitsFromEnv();
  const maxFileBytes = limits.maxFileSizeMB * 1024 * 1024;
  const maxTotalBytes = limits.maxTotalSizeMB * 1024 * 1024;
  let actualTotalBytes = 0;

  const verifiedUpdates: Array<{
    file: SharedFile;
    actualSize: number;
    actualMimeType: string;
  }> = [];

  try {
    for (const file of expectedFiles) {
      const { data: objectInfo, error: infoError } = await supabase.storage
        .from(STORAGE_BUCKET)
        .info(file.storage_path);

      if (infoError || !objectInfo) {
        throw new StoreError(
          400,
          `Upload verification failed: "${file.original_name}" was not found in storage.`
        );
      }

      const actualSize =
        typeof objectInfo.size === "number" && Number.isFinite(objectInfo.size)
          ? objectInfo.size
          : 0;

      if (actualSize <= 0) {
        throw new StoreError(
          400,
          `Upload verification failed: "${file.original_name}" is empty or unreadable.`
        );
      }

      if (actualSize > maxFileBytes) {
        throw new StoreError(
          413,
          `File "${file.original_name}" exceeds the maximum individual limit of ${limits.maxFileSizeMB} MB.`
        );
      }

      actualTotalBytes += actualSize;
      if (actualTotalBytes > maxTotalBytes) {
        throw new StoreError(
          413,
          `Total upload size exceeds the maximum room threshold of ${limits.maxTotalSizeMB} MB.`
        );
      }

      const actualMimeType = normalizeMimeType(
        objectInfo.contentType || file.mime_type
      );

      verifiedUpdates.push({ file, actualSize, actualMimeType });
    }

    const confirmedFiles: SharedFile[] = [];

    for (const item of verifiedUpdates) {
      const { data: updatedFile, error: updateFileError } = await supabase
        .from("shared_files")
        .update({
          file_size: item.actualSize,
          mime_type: item.actualMimeType,
          upload_status: "uploaded",
        })
        .eq("id", item.file.id)
        .eq("room_id", room.id)
        .select("id, room_id, original_name, storage_path, file_size, mime_type, upload_status, created_at")
        .single();

      if (updateFileError || !updatedFile) {
        throw new StoreError(500, "Failed to finalize uploaded file metadata.");
      }

      confirmedFiles.push({
        ...updatedFile,
        download_url: `/api/rooms/${room.room_code}/download/${updatedFile.id}`,
      });
    }

    const { data: activatedRoom, error: activateError } = await supabase
      .from("share_rooms")
      .update({
        status: "active",
        upload_token_hash: null,
        upload_expires_at: null,
      })
      .eq("id", room.id)
      .eq("status", "pending")
      .select("id, room_code, created_at, expires_at, status, uploader_name")
      .single();

    if (activateError || !activatedRoom) {
      throw new StoreError(500, "Failed to activate share room.");
    }

    return {
      room: {
        ...activatedRoom,
        files: confirmedFiles,
      },
    };
  } catch (err) {
    try {
      await cleanupRoomWithStorage(supabase, room.id, room.room_code);
    } catch {
      // Abandoned pending room will also be purged by cleanup cron
    }
    throw err;
  }
}

export async function abortPendingRoom(
  roomCode: string,
  uploadToken: string
): Promise<{ isDeleted: boolean }> {
  const mode = assertStoreMode();
  if (mode === "mock") {
    try {
      const isDeleted = await mockAbortPendingRoom(roomCode, uploadToken);
      return { isDeleted };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unauthorized abort request.";
      throw new StoreError(403, msg);
    }
  }

  const cleanCode = roomCode.trim().toLowerCase();
  const supabase = getSupabaseAdmin();

  const { data: room, error: roomError } = await supabase
    .from("share_rooms")
    .select("id, room_code, status, upload_token_hash")
    .ilike("room_code", cleanCode)
    .maybeSingle();

  if (roomError) {
    throw new StoreError(500, "Failed to load upload session.");
  }

  if (!room || room.status !== "pending") {
    return { isDeleted: false };
  }

  if (!verifyTokenHash(uploadToken, room.upload_token_hash)) {
    throw new StoreError(403, "Unauthorized abort request.");
  }

  await cleanupRoomWithStorage(supabase, room.id, room.room_code);
  return { isDeleted: true };
}

export async function getRoomByCodeFromStore(code: string): Promise<ShareRoom | null> {
  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockGetRoomByCode(code);
  }

  const cleanCode = code.trim().toLowerCase();
  const supabase = getSupabaseAdmin();

  const { data: room, error: roomError } = await supabase
    .from("share_rooms")
    .select("id, room_code, created_at, expires_at, upload_expires_at, status, uploader_name")
    .ilike("room_code", cleanCode)
    .maybeSingle();

  if (roomError) {
    throw new StoreError(500, "Failed to load share room.");
  }

  if (!room) return null;

  if (isRoomRowExpired(room)) {
    await cleanupRoomWithStorage(supabase, room.id, room.room_code);
    return null;
  }

  if (room.status !== "active") {
    return null;
  }

  const { data: files, error: filesError } = await supabase
    .from("shared_files")
    .select("id, room_id, original_name, storage_path, file_size, mime_type, upload_status, created_at")
    .eq("room_id", room.id)
    .eq("upload_status", "uploaded");

  if (filesError) {
    throw new StoreError(500, "Failed to load shared files.");
  }

  const formattedFiles: SharedFile[] = (files || []).map((f) => ({
    ...f,
    download_url: `/api/rooms/${room.room_code}/download/${f.id}`,
  }));

  return {
    id: room.id,
    room_code: room.room_code,
    created_at: room.created_at,
    expires_at: room.expires_at,
    status: room.status,
    uploader_name: room.uploader_name,
    files: formattedFiles,
  };
}

export async function createSignedDownloadUrl(
  code: string,
  fileId: string
): Promise<{
  mode: "supabase" | "mock";
  url: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
} | null> {
  const mode = assertStoreMode();
  const room = await getRoomByCodeFromStore(code);
  if (!room) return null;

  const targetFile = room.files?.find((f) => f.id === fileId);
  if (!targetFile) return null;

  if (mode === "mock") {
    return {
      mode: "mock",
      url: `/api/rooms/${room.room_code}/download/${targetFile.id}`,
      fileName: targetFile.original_name,
      mimeType: targetFile.mime_type,
      fileSize: targetFile.file_size,
    };
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.storage
    .from(STORAGE_BUCKET)
    .createSignedUrl(targetFile.storage_path, SIGNED_DOWNLOAD_TTL_SECONDS, {
      download: targetFile.original_name,
    });

  if (error || !data?.signedUrl) {
    throw new StoreError(500, "Failed to generate download link.");
  }

  return {
    mode: "supabase",
    url: data.signedUrl,
    fileName: targetFile.original_name,
    mimeType: targetFile.mime_type,
    fileSize: targetFile.file_size,
  };
}

export async function createDownloadManifest(
  code: string
): Promise<{ roomCode: string; files: DownloadManifestFile[] } | null> {
  const mode = assertStoreMode();
  const room = await getRoomByCodeFromStore(code);
  if (!room || !room.files) return null;

  if (mode === "mock") {
    return {
      roomCode: room.room_code,
      files: room.files.map((f) => ({
        id: f.id,
        fileName: f.original_name,
        mimeType: f.mime_type,
        fileSize: f.file_size,
        url: `/api/rooms/${room.room_code}/download/${f.id}`,
      })),
    };
  }

  const supabase = getSupabaseAdmin();
  const manifestFiles: DownloadManifestFile[] = [];

  for (const file of room.files) {
    const { data, error } = await supabase.storage
      .from(STORAGE_BUCKET)
      .createSignedUrl(file.storage_path, MANIFEST_DOWNLOAD_TTL_SECONDS, {
        download: file.original_name,
      });

    if (error || !data?.signedUrl) {
      throw new StoreError(500, `Failed to authorize download for "${file.original_name}".`);
    }

    manifestFiles.push({
      id: file.id,
      fileName: file.original_name,
      mimeType: file.mime_type,
      fileSize: file.file_size,
      url: data.signedUrl,
    });
  }

  return {
    roomCode: room.room_code,
    files: manifestFiles,
  };
}

export async function getFileContentFromStore(
  code: string,
  fileId: string
): Promise<{ buffer: Buffer; fileName: string; mimeType: string } | null> {
  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockGetFileContent(code, fileId);
  }

  const room = await getRoomByCodeFromStore(code);
  if (!room) return null;

  const targetFile = room.files?.find((f) => f.id === fileId);
  if (!targetFile) return null;

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.storage
    .from(STORAGE_BUCKET)
    .download(targetFile.storage_path);

  if (error || !data) {
    throw new StoreError(500, "Failed to download file from storage.");
  }

  const arrayBuffer = await data.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    fileName: targetFile.original_name,
    mimeType: targetFile.mime_type,
  };
}

export async function deleteExpiredRoomFromStore(
  roomId: string,
  code: string
): Promise<void> {
  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockDeleteExpiredRoom(roomId, code);
  }

  const supabase = getSupabaseAdmin();
  await cleanupRoomWithStorage(supabase, roomId, code);
}

export async function purgeAllExpiredRooms(): Promise<{
  deletedRoomsCount: number;
  failedRoomsCount: number;
}> {
  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockPurgeAllExpiredRooms();
  }

  const supabase = getSupabaseAdmin();
  const nowIso = new Date().toISOString();
  const roomMap = new Map<string, { id: string; room_code: string }>();

  const { data: expiredActive, error: activeError } = await supabase
    .from("share_rooms")
    .select("id, room_code")
    .or(`expires_at.lte.${nowIso},status.eq.expired`)
    .limit(500);

  if (activeError) {
    throw new StoreError(500, `Failed to query expired rooms: ${activeError.message}`);
  }

  for (const room of expiredActive || []) {
    roomMap.set(room.id, room);
  }

  const { data: expiredPending, error: pendingError } = await supabase
    .from("share_rooms")
    .select("id, room_code")
    .eq("status", "pending")
    .lte("upload_expires_at", nowIso)
    .limit(500);

  if (pendingError) {
    throw new StoreError(500, `Failed to query abandoned uploads: ${pendingError.message}`);
  }

  for (const room of expiredPending || []) {
    roomMap.set(room.id, room);
  }

  let deletedRoomsCount = 0;
  let failedRoomsCount = 0;

  for (const room of Array.from(roomMap.values())) {
    try {
      await cleanupRoomWithStorage(supabase, room.id, room.room_code);
      deletedRoomsCount++;
    } catch {
      failedRoomsCount++;
    }
  }

  return { deletedRoomsCount, failedRoomsCount };
}
