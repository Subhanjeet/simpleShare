"use client";

import React, { useState, useRef, useCallback, useEffect } from "react";
import {
  FileUploader,
  FileList,
  UploadProgress,
  ShareRoomModal,
  RoomCodeInput,
  CodeOptionSelector,
  CodeOptionResult,
  Button,
} from "@/components";
import { SelectedFileItem, ShareRoom } from "@/types";
import { getLimitsFromEnv } from "@/lib/validation/room";
import { prepareAndUploadRoom } from "@/lib/upload/direct-upload";
import { Upload, CircleAlert } from "lucide-react";
import { motion } from "framer-motion";

export default function HomePage() {
  const [selectedFiles, setSelectedFiles] = useState<SelectedFileItem[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadStatusText, setUploadStatusText] = useState("Preparing secure upload...");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [createdRoom, setCreatedRoom] = useState<ShareRoom | null>(null);
  const [codeOption, setCodeOption] = useState<CodeOptionResult>({
    codeType: "generated",
    customCode: "",
    isValid: true,
  });

  const abortControllerRef = useRef<AbortController | null>(null);
  const limits = getLimitsFromEnv();

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const handleCodeOptionChange = useCallback((result: CodeOptionResult) => {
    setCodeOption(result);
  }, []);

  const handleFilesSelected = (incomingFiles: File[]) => {
    setErrorMessage(null);
    const maxFileSizeBytes = limits.maxFileSizeMB * 1024 * 1024;

    for (const file of incomingFiles) {
      if (file.size <= 0) {
        setErrorMessage(`File "${file.name}" is empty and cannot be uploaded.`);
        return;
      }
      if (file.size > maxFileSizeBytes) {
        setErrorMessage(
          `File "${file.name}" exceeds the maximum individual limit of ${limits.maxFileSizeMB} MB.`
        );
        return;
      }
    }

    const newItems: SelectedFileItem[] = incomingFiles.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      name: file.name,
      size: file.size,
      type: file.type || "application/octet-stream",
    }));

    const combined = [...selectedFiles, ...newItems];

    if (combined.length > limits.maxFilesPerRoom) {
      setErrorMessage(`Maximum ${limits.maxFilesPerRoom} files per room allowed.`);
      return;
    }

    const totalSize = combined.reduce((sum, f) => sum + f.size, 0);
    if (totalSize > limits.maxTotalSizeMB * 1024 * 1024) {
      setErrorMessage(`Total files size cannot exceed ${limits.maxTotalSizeMB} MB.`);
      return;
    }

    setSelectedFiles(combined);
  };

  const handleRemoveFile = (id: string) => {
    setSelectedFiles((prev) => prev.filter((f) => f.id !== id));
  };

  const handleClearAll = () => {
    setSelectedFiles([]);
    setErrorMessage(null);
  };

  const handleStartUpload = async () => {
    if (selectedFiles.length === 0) return;
    if (codeOption.codeType === "custom" && !codeOption.isValid) return;

    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsUploading(true);
    setUploadProgress(0);
    setUploadStatusText("Preparing secure upload...");
    setErrorMessage(null);

    try {
      const room = await prepareAndUploadRoom({
        uploaderName: "A friend",
        codeType: codeOption.codeType,
        customCode: codeOption.customCode,
        selectedFiles,
        signal: controller.signal,
        onProgress: (state) => {
          setUploadProgress(state.percent);
          setUploadStatusText(state.statusText);
        },
      });

      setUploadProgress(100);
      setCreatedRoom(room);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to upload files";
      setErrorMessage(msg);
      setUploadProgress(0);
    } finally {
      abortControllerRef.current = null;
      setIsUploading(false);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="max-w-2xl mx-auto py-6 sm:py-10 space-y-8"
    >
      {/* Hero Header */}
      <div className="text-center space-y-3">
        <h1 className="text-4xl sm:text-5xl font-extrabold text-white tracking-tight font-sans">
          Drop it. Share it. Done.
        </h1>
        <p className="text-base sm:text-lg text-slate-400 max-w-md mx-auto leading-relaxed">
          Fast file sharing without the extra steps.
        </p>
      </div>

      {/* Main Upload & Room Workflow */}
      <div className="space-y-6">
        {/* Error Alert */}
        {errorMessage && (
          <div className="p-4 rounded-xl bg-rose-950/60 border border-rose-800/50 flex items-center space-x-3 text-rose-300 text-sm shadow-lg">
            <CircleAlert className="w-5 h-5 flex-shrink-0 text-rose-400" />
            <span className="font-medium">{errorMessage}</span>
          </div>
        )}

        {/* Main Share View Area */}
        {createdRoom ? (
          <ShareRoomModal
            room={createdRoom}
            onReset={() => {
              setCreatedRoom(null);
              setSelectedFiles([]);
              setUploadProgress(0);
            }}
          />
        ) : (
          <div className="space-y-6">
            <FileUploader
              onFilesSelected={handleFilesSelected}
              isDisabled={isUploading}
              maxFiles={limits.maxFilesPerRoom}
              maxFileSizeMB={limits.maxFileSizeMB}
              maxTotalSizeMB={limits.maxTotalSizeMB}
            />

            <FileList
              files={selectedFiles}
              onRemoveFile={handleRemoveFile}
              onClearAll={handleClearAll}
            />

            {selectedFiles.length > 0 && !isUploading && (
              <CodeOptionSelector
                onChange={handleCodeOptionChange}
                isDisabled={isUploading}
              />
            )}

            {isUploading && (
              <UploadProgress
                progress={uploadProgress}
                statusText={uploadStatusText}
              />
            )}

            {selectedFiles.length > 0 && !isUploading && (
              <div className="flex justify-end pt-1">
                <Button
                  variant="primary"
                  size="lg"
                  onClick={handleStartUpload}
                  isDisabled={!codeOption.isValid}
                  leftIcon={<Upload className="w-4 h-4" />}
                >
                  Create Share
                </Button>
              </div>
            )}

            {/* Join Share Secondary Section */}
            <div className="pt-2 border-t border-slate-800/80">
              <RoomCodeInput />
            </div>
          </div>
        )}
      </div>
    </motion.div>
  );
}
