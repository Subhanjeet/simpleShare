import crypto from "crypto";
import {
  PrepareUploadResponse,
  ShareRoom,
  SharedFile,
  SignedUploadTarget,
  UploadFileMetadata,
} from "@/types";
import { generateRoomCode } from "@/lib/utils/format";
import {
  ROOM_TTL_MS,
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

interface MockRoomRecord extends ShareRoom {
  upload_token_hash: string | null;
}

interface MockStoredFile {
  buffer: Buffer;
  mimeType: string;
  size: number;
}

interface MockStoreState {
  rooms: Map<string, MockRoomRecord>;
  files: Map<string, MockStoredFile>;
}

const globalForMockStore = globalThis as typeof globalThis & {
  __simpleShareMockStore?: MockStoreState;
};

const mockStoreState: MockStoreState =
  globalForMockStore.__simpleShareMockStore ?? {
    rooms: new Map<string, MockRoomRecord>(),
    files: new Map<string, MockStoredFile>(),
  };

if (!globalForMockStore.__simpleShareMockStore) {
  globalForMockStore.__simpleShareMockStore = mockStoreState;
}

// Development-only isolated in-memory mock store (shared across Next.js dev route bundles)
const memoryRooms = mockStoreState.rooms;
const memoryFiles = mockStoreState.files;

function assertDevOnly(): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "Critical Error: In-memory mock store is strictly disabled in production."
    );
  }
}

function isMockRoomExpired(room: MockRoomRecord, now: number = Date.now()): boolean {
  if (room.status === "expired") return true;
  if (room.status === "pending") {
    return (
      !room.upload_expires_at ||
      new Date(room.upload_expires_at).getTime() <= now
    );
  }
  return new Date(room.expires_at).getTime() <= now;
}

function deleteMockRoom(room: MockRoomRecord): void {
  if (room.files) {
    for (const file of room.files) {
      memoryFiles.delete(file.id);
    }
  }
  memoryRooms.delete(room.room_code.toLowerCase());
}

export async function mockIsCodeAvailable(
  rawCode: string
): Promise<{ available: boolean; reason?: string }> {
  assertDevOnly();
  const validation = customCodeSchema.safeParse(rawCode);
  if (!validation.success) {
    return {
      available: false,
      reason: validation.error.errors[0]?.message || "Invalid code format",
    };
  }

  const normalizedCode = validation.data;
  const existing = memoryRooms.get(normalizedCode);
  if (!existing) {
    return { available: true };
  }

  if (isMockRoomExpired(existing)) {
    deleteMockRoom(existing);
    return { available: true };
  }

  return { available: false, reason: "Code already in use" };
}

export async function mockPrepareRoomUpload(
  uploaderName: string,
  filesMetadata: UploadFileMetadata[],
  customCode?: string
): Promise<PrepareUploadResponse> {
  assertDevOnly();

  const limits = getLimitsFromEnv();
  const limitCheck = validateUploadLimits(filesMetadata, limits);
  if (!limitCheck.isValid) {
    throw new Error(limitCheck.error || "Invalid upload limits");
  }

  let code = customCode ? customCode.trim().toLowerCase() : generateRoomCode().toLowerCase();

  if (customCode) {
    const availability = await mockIsCodeAvailable(customCode);
    if (!availability.available) {
      throw new Error(availability.reason || "Code already in use");
    }
  } else {
    let isFound = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = attempt === 0 ? code : generateRoomCode().toLowerCase();
      const existing = memoryRooms.get(candidate);
      if (!existing || isMockRoomExpired(existing)) {
        if (existing) deleteMockRoom(existing);
        code = candidate;
        isFound = true;
        break;
      }
    }
    if (!isFound) {
      throw new Error("Could not allocate a unique room code. Please try again.");
    }
  }

  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ROOM_TTL_MS).toISOString();
  const uploadExpiresAt = new Date(now + UPLOAD_SESSION_TTL_MS).toISOString();
  const roomId = crypto.randomUUID();
  const uploadToken = generateUploadToken();
  const uploadTokenHash = hashUploadToken(uploadToken);

  const pendingFiles: SharedFile[] = [];
  const uploads: SignedUploadTarget[] = [];

  for (const file of filesMetadata) {
    const fileId = crypto.randomUUID();
    const originalName = sanitizeDisplayFileName(file.name);
    const sanitizedName = sanitizeStorageFileName(file.name);
    const mimeType = normalizeMimeType(file.type);
    const storagePath = buildStoragePath(code, fileId, file.name);

    pendingFiles.push({
      id: fileId,
      room_id: roomId,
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
      signedUrl: `/api/dev/mock-upload/${encodeURIComponent(code)}/${encodeURIComponent(fileId)}?token=${encodeURIComponent(uploadToken)}`,
      token: uploadToken,
      useResumable: false,
    });
  }

  const room: MockRoomRecord = {
    id: roomId,
    room_code: code,
    created_at: createdAt,
    expires_at: expiresAt,
    upload_expires_at: uploadExpiresAt,
    upload_token_hash: uploadTokenHash,
    status: "pending",
    uploader_name: uploaderName || "A friend",
    files: pendingFiles,
  };

  memoryRooms.set(code.toLowerCase(), room);

  return {
    roomId,
    roomCode: code,
    expiresAt,
    uploadExpiresAt,
    uploadToken,
    resumableEndpoint: "",
    bucket: STORAGE_BUCKET,
    mode: "mock",
    uploads,
  };
}

export async function mockStoreUploadedFile(
  roomCode: string,
  fileId: string,
  uploadToken: string,
  buffer: Buffer,
  mimeType: string
): Promise<void> {
  assertDevOnly();
  const room = memoryRooms.get(roomCode.trim().toLowerCase());
  if (!room || room.status !== "pending") {
    throw new Error("Pending upload session not found");
  }
  if (isMockRoomExpired(room)) {
    deleteMockRoom(room);
    throw new Error("Upload session expired");
  }
  if (!verifyTokenHash(uploadToken, room.upload_token_hash)) {
    throw new Error("Unauthorized upload token");
  }
  const target = room.files?.find((f) => f.id === fileId && f.upload_status === "pending");
  if (!target) {
    throw new Error("Upload target not found");
  }

  const limits = getLimitsFromEnv();
  if (buffer.length <= 0 || buffer.length > limits.maxFileSizeMB * 1024 * 1024) {
    throw new Error(`Uploaded file exceeds limit of ${limits.maxFileSizeMB} MB`);
  }

  memoryFiles.set(fileId, {
    buffer,
    mimeType: normalizeMimeType(mimeType || target.mime_type),
    size: buffer.length,
  });
}

export async function mockConfirmRoomUpload(
  roomCode: string,
  uploadToken: string,
  fileIds: string[]
): Promise<{ room: ShareRoom }> {
  assertDevOnly();
  const room = memoryRooms.get(roomCode.trim().toLowerCase());
  if (!room) {
    throw new Error("Upload session not found");
  }
  if (room.status !== "pending") {
    throw new Error("Upload session is no longer pending");
  }
  if (isMockRoomExpired(room)) {
    deleteMockRoom(room);
    throw new Error("Upload session expired");
  }
  if (!verifyTokenHash(uploadToken, room.upload_token_hash)) {
    throw new Error("Unauthorized upload token");
  }

  const pendingFiles = (room.files || []).filter((f) => f.upload_status === "pending");
  const uniqueRequested = Array.from(new Set(fileIds));
  const pendingIds = new Set(pendingFiles.map((f) => f.id));

  if (
    uniqueRequested.length !== pendingFiles.length ||
    uniqueRequested.some((id) => !pendingIds.has(id))
  ) {
    deleteMockRoom(room);
    throw new Error("Submitted file list does not match authorized uploads");
  }

  const limits = getLimitsFromEnv();
  const maxFileBytes = limits.maxFileSizeMB * 1024 * 1024;
  const maxTotalBytes = limits.maxTotalSizeMB * 1024 * 1024;
  let totalBytes = 0;

  const verifiedFiles: SharedFile[] = [];

  for (const file of pendingFiles) {
    const stored = memoryFiles.get(file.id);
    if (!stored || stored.size <= 0) {
      deleteMockRoom(room);
      throw new Error(`Uploaded file "${file.original_name}" could not be verified.`);
    }
    if (stored.size > maxFileBytes) {
      deleteMockRoom(room);
      throw new Error(
        `File "${file.original_name}" exceeds the maximum limit of ${limits.maxFileSizeMB} MB.`
      );
    }
    totalBytes += stored.size;
    if (totalBytes > maxTotalBytes) {
      deleteMockRoom(room);
      throw new Error(
        `Total upload size exceeds the maximum limit of ${limits.maxTotalSizeMB} MB.`
      );
    }

    verifiedFiles.push({
      ...file,
      file_size: stored.size,
      mime_type: stored.mimeType,
      upload_status: "uploaded",
      download_url: `/api/rooms/${room.room_code}/download/${file.id}`,
    });
  }

  room.status = "active";
  room.upload_token_hash = null;
  room.upload_expires_at = null;
  room.files = verifiedFiles;

  const publicRoom: ShareRoom = {
    id: room.id,
    room_code: room.room_code,
    created_at: room.created_at,
    expires_at: room.expires_at,
    status: room.status,
    uploader_name: room.uploader_name,
    files: verifiedFiles,
  };

  return { room: publicRoom };
}

export async function mockAbortPendingRoom(
  roomCode: string,
  uploadToken: string
): Promise<boolean> {
  assertDevOnly();
  const room = memoryRooms.get(roomCode.trim().toLowerCase());
  if (!room || room.status !== "pending") {
    return false;
  }
  if (!verifyTokenHash(uploadToken, room.upload_token_hash)) {
    throw new Error("Unauthorized upload token");
  }
  deleteMockRoom(room);
  return true;
}

export async function mockGetRoomByCode(code: string): Promise<ShareRoom | null> {
  assertDevOnly();
  const room = memoryRooms.get(code.trim().toLowerCase());
  if (!room) return null;

  if (isMockRoomExpired(room)) {
    deleteMockRoom(room);
    return null;
  }

  if (room.status !== "active") {
    return null;
  }

  const confirmedFiles = (room.files || []).filter(
    (f) => f.upload_status !== "pending"
  );

  return {
    id: room.id,
    room_code: room.room_code,
    created_at: room.created_at,
    expires_at: room.expires_at,
    status: room.status,
    uploader_name: room.uploader_name,
    files: confirmedFiles,
  };
}

export async function mockGetFileContent(
  code: string,
  fileId: string
): Promise<{ buffer: Buffer; fileName: string; mimeType: string } | null> {
  assertDevOnly();
  const room = await mockGetRoomByCode(code);
  if (!room) return null;

  const targetFile = room.files?.find((f) => f.id === fileId);
  if (!targetFile) return null;

  const memoryItem = memoryFiles.get(fileId);
  if (!memoryItem) return null;

  return {
    buffer: memoryItem.buffer,
    fileName: targetFile.original_name,
    mimeType: targetFile.mime_type,
  };
}

export async function mockDeleteExpiredRoom(_roomId: string, code: string): Promise<void> {
  assertDevOnly();
  const room = memoryRooms.get(code.toLowerCase());
  if (room) {
    deleteMockRoom(room);
  }
}

export async function mockPurgeAllExpiredRooms(): Promise<{
  deletedRoomsCount: number;
  failedRoomsCount: number;
}> {
  assertDevOnly();
  let deletedRoomsCount = 0;
  const now = Date.now();

  for (const room of Array.from(memoryRooms.values())) {
    if (isMockRoomExpired(room, now)) {
      deleteMockRoom(room);
      deletedRoomsCount++;
    }
  }

  return { deletedRoomsCount, failedRoomsCount: 0 };
}
