import { NextRequest, NextResponse } from "next/server";
import {
  customCodeSchema,
  getLimitsFromEnv,
  prepareUploadSchema,
  validateUploadLimits,
} from "@/lib/validation/room";
import { prepareRoomUpload, StoreError } from "@/lib/supabase/store";
import {
  ROOM_CREATE_RATE_LIMIT,
  buildRateLimitHeaders,
  checkRateLimit,
  getClientIp,
} from "@/lib/security/rate-limit";
import { ApiResponse, PrepareUploadResponse } from "@/types";

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest
): Promise<NextResponse<ApiResponse<PrepareUploadResponse>>> {
  try {
    const clientIp = getClientIp(req.headers);
    const rateLimit = checkRateLimit(`rooms:create:${clientIp}`, ROOM_CREATE_RATE_LIMIT);
    if (!rateLimit.isAllowed) {
      return NextResponse.json(
        { data: null, error: "Too many upload requests. Please try again shortly." },
        { status: 429, headers: buildRateLimitHeaders(rateLimit) }
      );
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { data: null, error: "Invalid JSON request body." },
        { status: 400 }
      );
    }

    const parsed = prepareUploadSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { data: null, error: parsed.error.errors[0]?.message || "Invalid upload parameters." },
        { status: 400 }
      );
    }

    const { uploaderName, codeType, customCode, files } = parsed.data;
    const limits = getLimitsFromEnv();
    const limitCheck = validateUploadLimits(files, limits);
    if (!limitCheck.isValid) {
      return NextResponse.json(
        { data: null, error: limitCheck.error || "Upload exceeds allowed limits." },
        { status: 400 }
      );
    }

    let customCodeToUse: string | undefined = undefined;
    if (codeType === "custom") {
      const codeValidation = customCodeSchema.safeParse(customCode || "");
      if (!codeValidation.success) {
        return NextResponse.json(
          {
            data: null,
            error: codeValidation.error.errors[0]?.message || "Invalid custom share code.",
          },
          { status: 400 }
        );
      }
      customCodeToUse = codeValidation.data;
    }

    const prepared = await prepareRoomUpload(uploaderName, files, customCodeToUse);
    return NextResponse.json({ data: prepared, error: null }, { status: 201 });
  } catch (err: unknown) {
    if (err instanceof StoreError) {
      return NextResponse.json(
        { data: null, error: err.message },
        { status: err.statusCode }
      );
    }
    return NextResponse.json(
      { data: null, error: "An unexpected server error occurred." },
      { status: 500 }
    );
  }
}
