import { getSupabaseAdmin } from "./server";
import { ShareRoom, SharedFile } from "@/types";
import { generateRoomCode } from "@/lib/utils/format";
import { customCodeSchema } from "@/lib/validation/room";
import {
  mockIsCodeAvailable,
  mockCreateRoom,
  mockGetRoomByCode,
  mockGetFileContent,
  mockDeleteExpiredRoom,
  mockPurgeAllExpiredRooms,
} from "./mock-store";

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

  const key = serviceKey || anonKey;

  return {
    url,
    anonKey,
    serviceKey,
    key,
  };
}

export function isSupabaseConfigured(): boolean {
  const { url, key } = getSupabaseEnv();
  const isUrlValid = Boolean(
    url &&
      !url.includes("placeholder") &&
      !url.includes("xyz-simpleshare-mock")
  );
  const isKeyValid = Boolean(
    key &&
      !key.includes("mock") &&
      !key.includes("placeholder")
  );

  return isUrlValid && isKeyValid;
}

function assertStoreMode(): "supabase" | "mock" {
  if (isSupabaseConfigured()) {
    return "supabase";
  }

  if (process.env.NODE_ENV === "production") {
    const { url, anonKey, serviceKey } = getSupabaseEnv();
    const missing: string[] = [];

    if (!url || url.includes("placeholder") || url.includes("xyz-simpleshare-mock")) {
      missing.push("NEXT_PUBLIC_SUPABASE_URL");
    }

    if (!anonKey && !serviceKey) {
      missing.push(
        "Supabase Key (expected NEXT_PUBLIC_SUPABASE_ANON_KEY, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, SUPABASE_SERVICE_ROLE_KEY, or SUPABASE_SECRET_KEY)"
      );
    }

    throw new Error(
      `Database Configuration Error: Missing or invalid Supabase environment variables in production [Missing: ${missing.join(
        ", "
      )}]. Shared-memory fallback is strictly disabled in production.`
    );
  }

  return "mock";
}

export async function isCodeAvailable(rawCode: string): Promise<{ available: boolean; reason?: string }> {
  const validation = customCodeSchema.safeParse(rawCode);
  if (!validation.success) {
    return { available: false, reason: validation.error.errors[0]?.message || "Invalid code format" };
  }

  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockIsCodeAvailable(rawCode);
  }

  const normalizedCode = validation.data;
  const supabase = getSupabaseAdmin();
  const { data: room, error: selectError } = await supabase
    .from("share_rooms")
    .select("id, room_code, expires_at, status")
    .ilike("room_code", normalizedCode)
    .single();

  if (selectError && selectError.code !== "PGRST116") {
    const { url } = getSupabaseEnv();
    let hostname = "unknown";
    try {
      hostname = new URL(url).hostname;
    } catch {}
    console.error(
      `[Supabase Diagnostic] Select room failed for hostname '${hostname}'. Error: ${selectError.message} (code: ${selectError.code || "none"})`
    );

    if (process.env.NODE_ENV !== "production" && selectError.message?.includes("fetch failed")) {
      console.warn("[Dev Fallback] Supabase connection failed in local dev environment. Falling back to mock store for code availability.");
      return mockIsCodeAvailable(rawCode);
    }
  }

  if (!room) {
    return { available: true };
  }

  if (new Date(room.expires_at).getTime() <= Date.now() || room.status === "expired") {
    await deleteExpiredRoomFromStore(room.id, room.room_code);
    return { available: true };
  }

  return { available: false, reason: "Code already in use" };
}

export async function createRoomInStore(
  uploaderName: string,
  filesData: { originalName: string; mimeType: string; fileSize: number; contentBuffer?: Buffer }[],
  customCode?: string
): Promise<{ room: ShareRoom; files: SharedFile[] }> {
  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockCreateRoom(uploaderName, filesData, customCode);
  }

  let code = customCode ? customCode.trim().toLowerCase() : generateRoomCode();

  if (customCode) {
    const availability = await isCodeAvailable(customCode);
    if (!availability.available) {
      throw new Error(availability.reason || "Code already in use");
    }
  } else {
    let attempts = 0;
    while (attempts < 5) {
      const availability = await isCodeAvailable(code);
      if (availability.available) break;
      code = generateRoomCode();
      attempts++;
    }
  }

  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const supabase = getSupabaseAdmin();
  const { data: roomData, error: roomError } = await supabase
    .from("share_rooms")
    .insert({
      room_code: code,
      created_at: createdAt,
      expires_at: expiresAt,
      status: "active",
      uploader_name: uploaderName || "A friend",
    })
    .select()
    .single();

  if (roomError || !roomData) {
    const { url, serviceKey, key } = getSupabaseEnv();
    let hostname = "unknown";
    try {
      hostname = new URL(url).hostname;
    } catch {}
    console.error(
      `[Supabase Diagnostic] Insert room failed for hostname '${hostname}'. ServiceKeyPresent: ${Boolean(
        serviceKey
      )}, KeyPresent: ${Boolean(key)}. Error: ${roomError?.message || "No data returned"}`
    );

    if (process.env.NODE_ENV !== "production" && (roomError?.message?.includes("fetch failed") || !roomError?.code)) {
      console.warn("[Dev Fallback] Supabase connection failed in local dev environment. Falling back to mock store.");
      return mockCreateRoom(uploaderName, filesData, customCode);
    }

    if (roomError?.code === "23505" || roomError?.message?.includes("unique constraint")) {
      throw new Error("Code already in use. Please choose another.");
    }

    if (roomError?.message?.includes("fetch failed")) {
      throw new Error(`Failed to reach Supabase at ${hostname}. Please verify your NEXT_PUBLIC_SUPABASE_URL environment variable in Vercel.`);
    }

    throw new Error(`Failed to create room in Supabase: ${roomError?.message || "Unknown error"}`);
  }

  const createdFiles: SharedFile[] = [];

  for (const f of filesData) {
    const fileId = crypto.randomUUID();
    const storagePath = `${code}/${fileId}-${f.originalName}`;

    if (f.contentBuffer) {
      const { error: uploadError } = await supabase.storage
        .from("simpleshare-files")
        .upload(storagePath, f.contentBuffer, {
          contentType: f.mimeType,
          upsert: true,
        });

      if (uploadError) {
        console.error("Supabase Storage Upload Error:", uploadError);
      }
    }

    const { data: fileData } = await supabase
      .from("shared_files")
      .insert({
        id: fileId,
        room_id: roomData.id,
        original_name: f.originalName,
        storage_path: storagePath,
        file_size: f.fileSize,
        mime_type: f.mimeType,
        created_at: createdAt,
      })
      .select()
      .single();

    if (fileData) {
      createdFiles.push({
        ...fileData,
        download_url: `/api/rooms/${code}/download/${fileData.id}`,
      });
    }
  }

  return {
    room: { ...roomData, files: createdFiles },
    files: createdFiles,
  };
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
    .select("*")
    .ilike("room_code", cleanCode)
    .single();

  if (roomError || !room) return null;

  if (new Date(room.expires_at).getTime() <= Date.now() || room.status === "expired") {
    await deleteExpiredRoomFromStore(room.id, room.room_code);
    return null;
  }

  const { data: files } = await supabase
    .from("shared_files")
    .select("*")
    .eq("room_id", room.id);

  const formattedFiles = (files || []).map((f) => ({
    ...f,
    download_url: `/api/rooms/${room.room_code}/download/${f.id}`,
  }));

  return {
    ...room,
    files: formattedFiles,
  };
}

export async function getFileContentFromStore(code: string, fileId: string): Promise<{ buffer: Buffer; fileName: string; mimeType: string } | null> {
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
    .from("simpleshare-files")
    .download(targetFile.storage_path);

  if (error || !data) {
    console.error("Storage download error:", error);
    return null;
  }

  const arrayBuffer = await data.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    fileName: targetFile.original_name,
    mimeType: targetFile.mime_type,
  };
}

export async function deleteExpiredRoomFromStore(roomId: string, code: string): Promise<void> {
  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockDeleteExpiredRoom(roomId, code);
  }

  const supabase = getSupabaseAdmin();

  const { data: files } = await supabase.from("shared_files").select("storage_path").eq("room_id", roomId);
  if (files && files.length > 0) {
    const paths = files.map((f) => f.storage_path);
    await supabase.storage.from("simpleshare-files").remove(paths);
  }

  await supabase.from("share_rooms").delete().eq("id", roomId);
}

export async function purgeAllExpiredRooms(): Promise<{ deletedRoomsCount: number }> {
  const mode = assertStoreMode();
  if (mode === "mock") {
    return mockPurgeAllExpiredRooms();
  }

  let count = 0;
  const supabase = getSupabaseAdmin();
  const { data: expiredRooms } = await supabase
    .from("share_rooms")
    .select("id, room_code")
    .lte("expires_at", new Date().toISOString());

  if (expiredRooms && expiredRooms.length > 0) {
    for (const r of expiredRooms) {
      await deleteExpiredRoomFromStore(r.id, r.room_code);
      count++;
    }
  }

  return { deletedRoomsCount: count };
}
