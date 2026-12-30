import { NextRequest, NextResponse } from "next/server";
import JSZip from "jszip";
import {
  createDownloadManifest,
  createSignedDownloadUrl,
  getFileContentFromStore,
  getRoomByCodeFromStore,
  StoreError,
} from "@/lib/supabase/store";
import {
  SAFE_SERVER_ZIP_BYTES,
  fileIdSchema,
  roomCodeSchema,
} from "@/lib/validation/room";
import {
  DOWNLOAD_RATE_LIMIT,
  buildRateLimitHeaders,
  checkRateLimit,
  getClientIp,
} from "@/lib/security/rate-limit";

export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  { params }: { params: { code: string; fileId: string } }
): Promise<NextResponse | Response> {
  try {
    const clientIp = getClientIp(req.headers);
    const rateLimit = checkRateLimit(`rooms:download:${clientIp}`, DOWNLOAD_RATE_LIMIT);
    if (!rateLimit.isAllowed) {
      return NextResponse.json(
        { data: null, error: "Too many download requests. Please try again shortly." },
        { status: 429, headers: buildRateLimitHeaders(rateLimit) }
      );
    }

    const codeValidation = roomCodeSchema.safeParse(params.code);
    if (!codeValidation.success) {
      return NextResponse.json(
        { data: null, error: "Invalid room code format." },
        { status: 400 }
      );
    }

    const code = codeValidation.data;
    const fileId = params.fileId;
    const format = req.nextUrl.searchParams.get("format");

    const room = await getRoomByCodeFromStore(code);
    if (!room) {
      return NextResponse.json(
        {
          data: null,
          error: "This share room has expired or is invalid. Files are deleted after 7 days.",
        },
        { status: 410 }
      );
    }

    if (fileId === "all") {
      if (!room.files || room.files.length === 0) {
        return NextResponse.json(
          { data: null, error: "No files found in room." },
          { status: 404 }
        );
      }

      if (format === "manifest") {
        const manifest = await createDownloadManifest(code);
        if (!manifest) {
          return NextResponse.json(
            { data: null, error: "No files found in room." },
            { status: 404 }
          );
        }
        return NextResponse.json({ data: manifest, error: null }, { status: 200 });
      }

      const totalBytes = room.files.reduce((sum, f) => sum + Number(f.file_size || 0), 0);
      if (totalBytes > SAFE_SERVER_ZIP_BYTES) {
        return NextResponse.json(
          {
            data: null,
            error:
              "ZIP exceeds the serverless response limit. Use ?format=manifest to download files directly.",
          },
          { status: 413 }
        );
      }

      const zip = new JSZip();
      for (const file of room.files) {
        const fileContent = await getFileContentFromStore(code, file.id);
        if (fileContent) {
          zip.file(fileContent.fileName, fileContent.buffer, { compression: "STORE" });
        }
      }

      const zipBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
      if (zipBuffer.length > SAFE_SERVER_ZIP_BYTES) {
        return NextResponse.json(
          {
            data: null,
            error:
              "ZIP exceeds the serverless response limit. Use ?format=manifest to download files directly.",
          },
          { status: 413 }
        );
      }

      const headers = new Headers();
      headers.set("Content-Type", "application/zip");
      headers.set("Content-Disposition", `attachment; filename="SimpleShare_${room.room_code}.zip"`);
      headers.set("Content-Length", zipBuffer.length.toString());

      return new Response(new Uint8Array(zipBuffer), { status: 200, headers });
    }

    const fileIdValidation = fileIdSchema.safeParse(fileId);
    if (!fileIdValidation.success) {
      return NextResponse.json(
        { data: null, error: "Invalid file identifier." },
        { status: 400 }
      );
    }

    const signed = await createSignedDownloadUrl(code, fileIdValidation.data);
    if (!signed) {
      return NextResponse.json(
        { data: null, error: "File not found or expired." },
        { status: 404 }
      );
    }

    if (format === "json") {
      return NextResponse.json({ data: signed, error: null }, { status: 200 });
    }

    if (signed.mode === "supabase") {
      return NextResponse.redirect(signed.url, { status: 302 });
    }

    // Development-only mock store direct stream
    const fileContent = await getFileContentFromStore(code, fileIdValidation.data);
    if (!fileContent) {
      return NextResponse.json(
        { data: null, error: "File not found or expired." },
        { status: 404 }
      );
    }

    const headers = new Headers();
    headers.set("Content-Type", fileContent.mimeType);
    headers.set(
      "Content-Disposition",
      `attachment; filename="${encodeURIComponent(fileContent.fileName)}"`
    );
    headers.set("Content-Length", fileContent.buffer.length.toString());

    return new Response(new Uint8Array(fileContent.buffer), { status: 200, headers });
  } catch (err: unknown) {
    if (err instanceof StoreError) {
      return NextResponse.json(
        { data: null, error: err.message },
        { status: err.statusCode }
      );
    }
    return NextResponse.json(
      { data: null, error: "Failed to download file." },
      { status: 500 }
    );
  }
}
