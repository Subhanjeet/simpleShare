import * as tus from "tus-js-client";
import {
  ApiResponse,
  PrepareUploadRequest,
  PrepareUploadResponse,
  SelectedFileItem,
  ShareRoom,
  SignedUploadTarget,
} from "@/types";
import { TUS_CHUNK_SIZE_BYTES } from "@/lib/validation/room";

export interface UploadProgressState {
  percent: number;
  statusText: string;
  bytesUploaded: number;
  bytesTotal: number;
}

interface UploadSingleOptions {
  target: SignedUploadTarget;
  file: File;
  bucket: string;
  resumableEndpoint: string;
  mode: "supabase" | "mock";
  onProgress: (loadedBytes: number) => void;
  signal?: AbortSignal;
}

function uploadWithXhr(
  signedUrl: string,
  file: File,
  onProgress: (loadedBytes: number) => void,
  signal?: AbortSignal
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const formData = new FormData();
    formData.append("cacheControl", "3600");
    formData.append("", file);

    const handleAbort = () => {
      xhr.abort();
      reject(new Error("Upload cancelled."));
    };

    if (signal) {
      if (signal.aborted) {
        reject(new Error("Upload cancelled."));
        return;
      }
      signal.addEventListener("abort", handleAbort, { once: true });
    }

    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) {
        onProgress(Math.min(file.size, event.loaded));
      }
    });

    xhr.addEventListener("load", () => {
      signal?.removeEventListener("abort", handleAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(file.size);
        resolve();
        return;
      }
      let message = `Upload failed with status ${xhr.status}.`;
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: string; message?: string };
        if (parsed.error || parsed.message) {
          message = parsed.error || parsed.message || message;
        }
      } catch {
        // Keep status message
      }
      reject(new Error(message));
    });

    xhr.addEventListener("error", () => {
      signal?.removeEventListener("abort", handleAbort);
      reject(new Error("Network error during file upload."));
    });

    xhr.addEventListener("abort", () => {
      signal?.removeEventListener("abort", handleAbort);
      reject(new Error("Upload cancelled."));
    });

    xhr.open("PUT", signedUrl, true);
    xhr.setRequestHeader("x-upsert", "false");
    xhr.send(formData);
  });
}

function uploadWithTus(
  options: UploadSingleOptions
): Promise<void> {
  const { target, file, bucket, resumableEndpoint, onProgress, signal } = options;

  return new Promise((resolve, reject) => {
    const upload = new tus.Upload(file, {
      endpoint: resumableEndpoint,
      retryDelays: [0, 1000, 3000, 5000],
      headers: {
        "x-signature": target.token,
        "x-upsert": "false",
      },
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      chunkSize: TUS_CHUNK_SIZE_BYTES,
      metadata: {
        bucketName: bucket,
        objectName: target.storagePath,
        contentType: target.mimeType,
        cacheControl: "3600",
      },
      onError: (error) => {
        signal?.removeEventListener("abort", handleAbort);
        reject(new Error(error.message || "Resumable upload failed."));
      },
      onProgress: (bytesUploaded) => {
        onProgress(Math.min(file.size, bytesUploaded));
      },
      onSuccess: () => {
        signal?.removeEventListener("abort", handleAbort);
        onProgress(file.size);
        resolve();
      },
    });

    const handleAbort = () => {
      upload.abort(true).catch(() => {
        // Best-effort TUS termination; pending room cleanup sweeps any leftover bytes
      });
      reject(new Error("Upload cancelled."));
    };

    if (signal) {
      if (signal.aborted) {
        reject(new Error("Upload cancelled."));
        return;
      }
      signal.addEventListener("abort", handleAbort, { once: true });
    }

    upload.start();
  });
}

async function uploadSingleTarget(options: UploadSingleOptions): Promise<void> {
  if (
    options.mode === "supabase" &&
    options.target.useResumable &&
    options.resumableEndpoint
  ) {
    await uploadWithTus(options);
    return;
  }
  await uploadWithXhr(
    options.target.signedUrl,
    options.file,
    options.onProgress,
    options.signal
  );
}

export async function abortPendingUploadSession(
  roomCode: string,
  uploadToken: string
): Promise<void> {
  try {
    await fetch("/api/rooms/abort", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomCode, uploadToken }),
      keepalive: true,
    });
  } catch {
    // Cleanup cron sweeps abandoned pending rooms if network is unavailable
  }
}

export async function prepareAndUploadRoom(params: {
  uploaderName: string;
  codeType: "generated" | "custom";
  customCode?: string;
  selectedFiles: SelectedFileItem[];
  onProgress: (state: UploadProgressState) => void;
  signal?: AbortSignal;
}): Promise<ShareRoom> {
  const { uploaderName, codeType, customCode, selectedFiles, onProgress, signal } = params;
  const bytesTotal = selectedFiles.reduce((sum, item) => sum + item.size, 0);

  onProgress({
    percent: 0,
    statusText: "Preparing secure upload...",
    bytesUploaded: 0,
    bytesTotal,
  });

  const preparePayload: PrepareUploadRequest = {
    uploaderName,
    codeType,
    customCode: codeType === "custom" ? customCode : undefined,
    files: selectedFiles.map((item) => ({
      name: item.name,
      size: item.size,
      type: item.type || "application/octet-stream",
    })),
  };

  const prepareRes = await fetch("/api/rooms/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(preparePayload),
    signal,
  });

  const prepareJson = (await prepareRes.json()) as ApiResponse<PrepareUploadResponse>;
  if (!prepareRes.ok || !prepareJson.data) {
    throw new Error(prepareJson.error || "Failed to authorize upload.");
  }

  const prepared = prepareJson.data;
  if (prepared.uploads.length !== selectedFiles.length) {
    await abortPendingUploadSession(prepared.roomCode, prepared.uploadToken);
    throw new Error("Server returned an unexpected number of upload targets.");
  }

  let completedBytes = 0;

  try {
    for (let i = 0; i < prepared.uploads.length; i++) {
      const target = prepared.uploads[i];
      const fileItem = selectedFiles[i];
      const fileLabel = `Uploading ${i + 1} of ${prepared.uploads.length}: ${fileItem.name}`;

      await uploadSingleTarget({
        target,
        file: fileItem.file,
        bucket: prepared.bucket,
        resumableEndpoint: prepared.resumableEndpoint,
        mode: prepared.mode,
        signal,
        onProgress: (loadedForFile) => {
          const totalUploaded = Math.min(bytesTotal, completedBytes + loadedForFile);
          const percent = bytesTotal > 0 ? (totalUploaded / bytesTotal) * 100 : 0;
          onProgress({
            percent,
            statusText: fileLabel,
            bytesUploaded: totalUploaded,
            bytesTotal,
          });
        },
      });

      completedBytes += fileItem.size;
    }

    onProgress({
      percent: 100,
      statusText: "Verifying uploaded files...",
      bytesUploaded: bytesTotal,
      bytesTotal,
    });

    const confirmRes = await fetch("/api/rooms/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        roomCode: prepared.roomCode,
        uploadToken: prepared.uploadToken,
        fileIds: prepared.uploads.map((u) => u.fileId),
      }),
      signal,
    });

    const confirmJson = (await confirmRes.json()) as ApiResponse<{ room: ShareRoom }>;
    if (!confirmRes.ok || !confirmJson.data?.room) {
      throw new Error(confirmJson.error || "Failed to verify uploaded files.");
    }

    return confirmJson.data.room;
  } catch (err) {
    await abortPendingUploadSession(prepared.roomCode, prepared.uploadToken);
    throw err;
  }
}
