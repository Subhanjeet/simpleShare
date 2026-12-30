import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  buildStoragePath,
  normalizeMimeType,
  sanitizeDisplayFileName,
  sanitizeStorageFileName,
  validateUploadLimits,
} from "@/lib/validation/room";
import {
  generateUploadToken,
  hashUploadToken,
  verifyCronSecret,
  verifyTokenHash,
} from "@/lib/security/tokens";
import {
  checkRateLimit,
  getClientIp,
  resetRateLimitBuckets,
} from "@/lib/security/rate-limit";
import { getResumableUploadEndpoint } from "@/lib/supabase/server";
import {
  mockAbortPendingRoom,
  mockConfirmRoomUpload,
  mockGetRoomByCode,
  mockIsCodeAvailable,
  mockPrepareRoomUpload,
  mockStoreUploadedFile,
} from "@/lib/supabase/mock-store";

const MB = 1024 * 1024;
const TEST_LIMITS = {
  maxFilesPerRoom: 10,
  maxFileSizeMB: 200,
  maxTotalSizeMB: 500,
};

describe("upload limit validation", () => {
  it("accepts valid uploads within limits", () => {
    const result = validateUploadLimits(
      [
        { name: "video.mp4", size: 200 * MB, type: "video/mp4" },
        { name: "archive.zip", size: 200 * MB, type: "application/zip" },
        { name: "doc.pdf", size: 100 * MB, type: "application/pdf" },
      ],
      TEST_LIMITS
    );
    assert.equal(result.isValid, true);
    assert.equal(result.totalBytes, 500 * MB);
  });

  it("rejects empty file list", () => {
    const result = validateUploadLimits([], TEST_LIMITS);
    assert.equal(result.isValid, false);
  });

  it("rejects more than 10 files", () => {
    const files = Array.from({ length: 11 }, (_, i) => ({
      name: `file-${i}.txt`,
      size: 1024,
      type: "text/plain",
    }));
    const result = validateUploadLimits(files, TEST_LIMITS);
    assert.equal(result.isValid, false);
    assert.match(result.error || "", /Maximum 10 files/);
  });

  it("rejects individual file over 200 MB", () => {
    const result = validateUploadLimits(
      [{ name: "huge.bin", size: 200 * MB + 1, type: "application/octet-stream" }],
      TEST_LIMITS
    );
    assert.equal(result.isValid, false);
    assert.match(result.error || "", /200 MB/);
  });

  it("rejects total size over 500 MB", () => {
    const result = validateUploadLimits(
      [
        { name: "a.bin", size: 200 * MB, type: "application/octet-stream" },
        { name: "b.bin", size: 200 * MB, type: "application/octet-stream" },
        { name: "c.bin", size: 100 * MB + 1, type: "application/octet-stream" },
      ],
      TEST_LIMITS
    );
    assert.equal(result.isValid, false);
    assert.match(result.error || "", /500 MB/);
  });

  it("rejects zero-byte and non-integer sizes", () => {
    assert.equal(
      validateUploadLimits([{ name: "empty.txt", size: 0, type: "text/plain" }], TEST_LIMITS)
        .isValid,
      false
    );
    assert.equal(
      validateUploadLimits([{ name: "float.txt", size: 12.5, type: "text/plain" }], TEST_LIMITS)
        .isValid,
      false
    );
  });
});

describe("filename and MIME sanitization", () => {
  it("strips path traversal segments and unsafe characters", () => {
    assert.equal(sanitizeDisplayFileName("../../etc/passwd"), "passwd");
    assert.equal(sanitizeStorageFileName("..\\secret\\my file (1).pdf"), "my_file_1_.pdf");
    const path = buildStoragePath("ABC-123", "file-id-1", "../weird name$%.tar.gz");
    assert.equal(path.startsWith("abc-123/file-id-1-"), true);
    assert.equal(path.includes(".."), false);
    assert.equal(path.includes("\\"), false);
  });

  it("truncates overly long storage filenames while preserving extension", () => {
    const longName = `${"a".repeat(200)}.mp4`;
    const sanitized = sanitizeStorageFileName(longName);
    assert.equal(sanitized.length <= 120, true);
    assert.equal(sanitized.endsWith(".mp4"), true);
  });

  it("normalizes invalid MIME types to application/octet-stream", () => {
    assert.equal(normalizeMimeType("image/png; charset=utf-8"), "image/png");
    assert.equal(normalizeMimeType("not a mime type"), "application/octet-stream");
    assert.equal(normalizeMimeType(""), "application/octet-stream");
    assert.equal(normalizeMimeType(undefined), "application/octet-stream");
  });
});

describe("upload token and CRON_SECRET security", () => {
  it("generates and verifies hashed upload tokens with timing-safe equality", () => {
    const token = generateUploadToken();
    const hash = hashUploadToken(token);
    assert.equal(token.length, 64);
    assert.equal(verifyTokenHash(token, hash), true);
    assert.equal(verifyTokenHash(`${token.slice(0, -1)}0`, hash), false);
    assert.equal(verifyTokenHash(token, null), false);
    assert.equal(verifyTokenHash("", hash), false);
  });

  it("fails closed when CRON_SECRET is missing in production", () => {
    const prodResult = verifyCronSecret("Bearer anything", undefined, true);
    assert.equal(prodResult.isAuthorized, false);
    assert.equal(prodResult.status, 500);

    const devResult = verifyCronSecret("Bearer anything", "", false);
    assert.equal(devResult.isAuthorized, false);
    assert.equal(devResult.status, 401);
  });

  it("accepts only exact Bearer CRON_SECRET match", () => {
    assert.equal(verifyCronSecret(null, "super-secret", true).isAuthorized, false);
    assert.equal(verifyCronSecret("Basic super-secret", "super-secret", true).isAuthorized, false);
    assert.equal(verifyCronSecret("Bearer wrong", "super-secret", true).isAuthorized, false);
    assert.equal(verifyCronSecret("Bearer super-secret", "super-secret", true).isAuthorized, true);
  });
});

describe("rate limiter", () => {
  beforeEach(() => {
    resetRateLimitBuckets();
  });

  it("blocks requests exceeding limit and resets after window", () => {
    const cfg = { limit: 2, windowMs: 1000 };
    assert.equal(checkRateLimit("ip:1", cfg, 100).isAllowed, true);
    assert.equal(checkRateLimit("ip:1", cfg, 200).isAllowed, true);
    const blocked = checkRateLimit("ip:1", cfg, 300);
    assert.equal(blocked.isAllowed, false);
    assert.equal(blocked.remaining, 0);
    assert.equal(blocked.retryAfterSeconds >= 1, true);

    assert.equal(checkRateLimit("ip:1", cfg, 1200).isAllowed, true);
  });

  it("parses client IP from forwarding headers", () => {
    const headers = new Headers({ "x-forwarded-for": "203.0.113.10, 10.0.0.1" });
    assert.equal(getClientIp(headers), "203.0.113.10");
  });
});

describe("resumable upload endpoint derivation", () => {
  it("uses direct storage hostname for Supabase cloud URLs", () => {
    assert.equal(
      getResumableUploadEndpoint("https://abcdefghij.supabase.co"),
      "https://abcdefghij.storage.supabase.co/storage/v1/upload/resumable"
    );
  });

  it("falls back to project URL for custom or self-hosted endpoints", () => {
    assert.equal(
      getResumableUploadEndpoint("https://storage.example.com/"),
      "https://storage.example.com/storage/v1/upload/resumable"
    );
  });
});

describe("pending -> direct upload -> confirm/abort lifecycle", () => {
  it("hides pending room until confirmed and records actual uploaded size", async () => {
    const code = "test-life-1";
    const prepared = await mockPrepareRoomUpload(
      "Alice",
      [{ name: "report.txt", size: 5, type: "text/plain" }],
      code
    );

    assert.equal(prepared.roomCode, code);
    assert.equal(await mockGetRoomByCode(code), null);
    assert.equal((await mockIsCodeAvailable(code)).available, false);

    // Wrong token must fail confirmation
    await assert.rejects(
      () =>
        mockConfirmRoomUpload(code, "0".repeat(64), [prepared.uploads[0].fileId]),
      /Unauthorized/
    );

    // Upload actual payload larger than client-declared 5 bytes
    const actualPayload = Buffer.from("server-verified-content");
    await mockStoreUploadedFile(
      code,
      prepared.uploads[0].fileId,
      prepared.uploadToken,
      actualPayload,
      "text/plain"
    );

    const { room } = await mockConfirmRoomUpload(code, prepared.uploadToken, [
      prepared.uploads[0].fileId,
    ]);
    assert.equal(room.status, "active");
    assert.equal(room.files?.[0]?.file_size, actualPayload.length);
    assert.equal(room.files?.[0]?.upload_status, "uploaded");

    const publicRoom = await mockGetRoomByCode(code);
    assert.equal(publicRoom?.room_code, code);
    assert.equal(publicRoom?.files?.length, 1);

    // Re-confirming an active room must fail
    await assert.rejects(
      () =>
        mockConfirmRoomUpload(code, prepared.uploadToken, [prepared.uploads[0].fileId]),
      /no longer pending/
    );
  });

  it("cleans up pending room when confirmation fails due to missing object", async () => {
    const code = "test-miss-1";
    const prepared = await mockPrepareRoomUpload(
      "Bob",
      [{ name: "missing.bin", size: 100, type: "application/octet-stream" }],
      code
    );

    await assert.rejects(
      () =>
        mockConfirmRoomUpload(code, prepared.uploadToken, [prepared.uploads[0].fileId]),
      /could not be verified/
    );

    assert.equal((await mockIsCodeAvailable(code)).available, true);
  });

  it("rejects unauthorized abort and deletes room on valid abort", async () => {
    const code = "test-abort-1";
    const prepared = await mockPrepareRoomUpload(
      "Carol",
      [{ name: "partial.bin", size: 50, type: "application/octet-stream" }],
      code
    );

    await assert.rejects(
      () => mockAbortPendingRoom(code, "f".repeat(64)),
      /Unauthorized/
    );
    assert.equal((await mockIsCodeAvailable(code)).available, false);

    const isDeleted = await mockAbortPendingRoom(code, prepared.uploadToken);
    assert.equal(isDeleted, true);
    assert.equal((await mockIsCodeAvailable(code)).available, true);
  });
});
