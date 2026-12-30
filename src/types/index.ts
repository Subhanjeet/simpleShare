export type RoomStatus = "pending" | "active" | "expired";
export type FileUploadStatus = "pending" | "uploaded";

export interface SharedFile {
  id: string;
  room_id: string;
  original_name: string;
  storage_path: string;
  file_size: number;
  mime_type: string;
  created_at: string;
  upload_status?: FileUploadStatus;
  download_url?: string;
}

export interface ShareRoom {
  id: string;
  room_code: string;
  created_at: string;
  expires_at: string;
  status: RoomStatus;
  uploader_name: string;
  upload_expires_at?: string | null;
  files?: SharedFile[];
}

export interface ApiResponse<T> {
  data: T | null;
  error: string | null;
}

export interface RoomLimits {
  maxFilesPerRoom: number;
  maxFileSizeMB: number;
  maxTotalSizeMB: number;
}

export interface SelectedFileItem {
  id: string;
  file: File;
  name: string;
  size: number;
  type: string;
}

export interface UploadFileMetadata {
  name: string;
  size: number;
  type: string;
}

export interface PrepareUploadRequest {
  uploaderName?: string;
  codeType: "generated" | "custom";
  customCode?: string;
  files: UploadFileMetadata[];
}

export interface SignedUploadTarget {
  fileId: string;
  originalName: string;
  sanitizedName: string;
  mimeType: string;
  expectedSize: number;
  storagePath: string;
  signedUrl: string;
  token: string;
  useResumable: boolean;
}

export interface PrepareUploadResponse {
  roomId: string;
  roomCode: string;
  expiresAt: string;
  uploadExpiresAt: string;
  uploadToken: string;
  resumableEndpoint: string;
  bucket: string;
  mode: "supabase" | "mock";
  uploads: SignedUploadTarget[];
}

export interface ConfirmUploadRequest {
  roomCode: string;
  uploadToken: string;
  fileIds: string[];
}

export interface AbortUploadRequest {
  roomCode: string;
  uploadToken: string;
}

export interface DownloadManifestFile {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  url: string;
}

export interface DownloadManifestResponse {
  roomCode: string;
  files: DownloadManifestFile[];
}
