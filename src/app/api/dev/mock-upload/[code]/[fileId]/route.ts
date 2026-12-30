import { NextRequest, NextResponse } from "next/server";
import { storeDevMockUpload, StoreError } from "@/lib/supabase/store";
import { fileIdSchema, roomCodeSchema, uploadTokenSchema } from "@/lib/validation/room";
import { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

export async function PUT(
  req: NextRequest,
  { params }: { params: { code: string; fileId: string } }
): Promise<NextResponse<ApiResponse<{ ok: boolean }>>> {
  if (process.env.NODE_ENV === "production") {
    return NextResponse.json(
      { data: null, error: "Not found." },
      { status: 404 }
    );
  }

  try {
    const codeCheck = roomCodeSchema.safeParse(params.code);
    const fileIdCheck = fileIdSchema.safeParse(params.fileId);
    const token = req.nextUrl.searchParams.get("token") || "";
    const tokenCheck = uploadTokenSchema.safeParse(token);

    if (!codeCheck.success || !fileIdCheck.success || !tokenCheck.success) {
      return NextResponse.json(
        { data: null, error: "Invalid mock upload request." },
        { status: 400 }
      );
    }

    const contentTypeHeader = req.headers.get("content-type") || "";
    let buffer: Buffer;
    let mimeType = "application/octet-stream";

    if (contentTypeHeader.includes("multipart/form-data")) {
      const formData = await req.formData();
      const uploaded = formData.get("") || formData.get("file");
      if (!(uploaded instanceof File)) {
        return NextResponse.json(
          { data: null, error: "Missing uploaded file payload." },
          { status: 400 }
        );
      }
      buffer = Buffer.from(await uploaded.arrayBuffer());
      mimeType = uploaded.type || "application/octet-stream";
    } else {
      const arrayBuffer = await req.arrayBuffer();
      buffer = Buffer.from(arrayBuffer);
      mimeType = contentTypeHeader || "application/octet-stream";
    }

    await storeDevMockUpload(
      codeCheck.data,
      fileIdCheck.data,
      tokenCheck.data,
      buffer,
      mimeType
    );

    return NextResponse.json({ data: { ok: true }, error: null }, { status: 200 });
  } catch (err: unknown) {
    if (err instanceof StoreError) {
      return NextResponse.json(
        { data: null, error: err.message },
        { status: err.statusCode }
      );
    }
    const message = err instanceof Error ? err.message : "Mock upload failed.";
    return NextResponse.json({ data: null, error: message }, { status: 400 });
  }
}
