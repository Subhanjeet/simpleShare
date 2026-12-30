import React, { useState } from "react";
import JSZip from "jszip";
import { Button } from "../ui/Button";
import { ApiResponse, DownloadManifestResponse } from "@/types";
import { Download } from "lucide-react";

interface DownloadButtonProps {
  roomCode: string;
  fileId?: string;
  fileName?: string;
  isDownloadAll?: boolean;
  variant?: "primary" | "secondary" | "outline";
  size?: "sm" | "md" | "lg";
  onError?: (message: string) => void;
}

interface SignedDownloadPayload {
  mode: "supabase" | "mock";
  url: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
}

function triggerBrowserDownload(url: string, filename: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.setAttribute("download", filename);
  link.rel = "noopener noreferrer";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function getUniqueZipEntryName(rawName: string, usedNames: Set<string>): string {
  if (!usedNames.has(rawName)) {
    usedNames.add(rawName);
    return rawName;
  }
  const dotIndex = rawName.lastIndexOf(".");
  const stem = dotIndex > 0 ? rawName.slice(0, dotIndex) : rawName;
  const ext = dotIndex > 0 ? rawName.slice(dotIndex) : "";
  let counter = 1;
  while (usedNames.has(`${stem} (${counter})${ext}`)) {
    counter++;
  }
  const unique = `${stem} (${counter})${ext}`;
  usedNames.add(unique);
  return unique;
}

export const DownloadButton: React.FC<DownloadButtonProps> = ({
  roomCode,
  fileId = "all",
  fileName,
  isDownloadAll = false,
  variant = isDownloadAll ? "primary" : "secondary",
  size = "md",
  onError,
}) => {
  const [isDownloading, setIsDownloading] = useState(false);
  const [label, setLabel] = useState<string | null>(null);

  const handleDownloadAllZip = async () => {
    const manifestRes = await fetch(
      `/api/rooms/${encodeURIComponent(roomCode)}/download/all?format=manifest`
    );
    const manifestJson = (await manifestRes.json()) as ApiResponse<DownloadManifestResponse>;
    if (!manifestRes.ok || !manifestJson.data) {
      throw new Error(manifestJson.error || "Failed to prepare ZIP download.");
    }

    const files = manifestJson.data.files;
    if (files.length === 0) {
      throw new Error("No files available to download.");
    }

    const zip = new JSZip();
    const usedNames = new Set<string>();

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      setLabel(`Fetching ${i + 1}/${files.length}...`);
      const fileRes = await fetch(file.url);
      if (!fileRes.ok) {
        throw new Error(`Failed to download "${file.fileName}".`);
      }
      const blob = await fileRes.blob();
      const entryName = getUniqueZipEntryName(file.fileName, usedNames);
      zip.file(entryName, blob, { compression: "STORE" });
    }

    setLabel("Creating ZIP...");
    const zipBlob = await zip.generateAsync({ type: "blob", compression: "STORE" });
    const objectUrl = URL.createObjectURL(zipBlob);
    triggerBrowserDownload(objectUrl, `SimpleShare_${roomCode}.zip`);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  };

  const handleSingleDownload = async () => {
    const res = await fetch(
      `/api/rooms/${encodeURIComponent(roomCode)}/download/${encodeURIComponent(fileId)}?format=json`
    );
    const json = (await res.json()) as ApiResponse<SignedDownloadPayload>;
    if (!res.ok || !json.data?.url) {
      throw new Error(json.error || "Failed to start download.");
    }

    triggerBrowserDownload(json.data.url, fileName || json.data.fileName);
  };

  const handleDownload = async () => {
    try {
      setIsDownloading(true);
      if (isDownloadAll || fileId === "all") {
        await handleDownloadAllZip();
      } else {
        await handleSingleDownload();
      }
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : "Download failed. Please try downloading files individually.";
      onError?.(message);
    } finally {
      setLabel(null);
      setIsDownloading(false);
    }
  };

  return (
    <Button
      variant={variant}
      size={size}
      isLoading={isDownloading}
      onClick={handleDownload}
      leftIcon={<Download className="w-4 h-4" />}
    >
      {label || (isDownloadAll ? "Download All" : "Download")}
    </Button>
  );
};
