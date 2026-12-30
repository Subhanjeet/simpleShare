import { NextRequest, NextResponse } from "next/server";
import { isCodeAvailable, StoreError } from "@/lib/supabase/store";
import { customCodeSchema } from "@/lib/validation/room";
import {
  CHECK_CODE_RATE_LIMIT,
  buildRateLimitHeaders,
  checkRateLimit,
  getClientIp,
} from "@/lib/security/rate-limit";
import { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest
): Promise<NextResponse<ApiResponse<{ available: boolean; reason?: string }>>> {
  try {
    const clientIp = getClientIp(req.headers);
    const rateLimit = checkRateLimit(`rooms:check-code:${clientIp}`, CHECK_CODE_RATE_LIMIT);
    if (!rateLimit.isAllowed) {
      return NextResponse.json(
        { data: null, error: "Too many code checks. Please slow down." },
        { status: 429, headers: buildRateLimitHeaders(rateLimit) }
      );
    }

    const { searchParams } = new URL(req.url);
    const code = searchParams.get("code");

    if (!code) {
      return NextResponse.json(
        { data: { available: false, reason: "Code is required" }, error: null },
        { status: 200 }
      );
    }

    const validation = customCodeSchema.safeParse(code);
    if (!validation.success) {
      return NextResponse.json(
        {
          data: {
            available: false,
            reason: validation.error.errors[0]?.message || "Use 6–20 letters, numbers or hyphens",
          },
          error: null,
        },
        { status: 200 }
      );
    }

    const result = await isCodeAvailable(validation.data);
    return NextResponse.json({ data: result, error: null }, { status: 200 });
  } catch (err: unknown) {
    if (err instanceof StoreError) {
      return NextResponse.json(
        { data: null, error: err.message },
        { status: err.statusCode }
      );
    }
    return NextResponse.json(
      { data: null, error: "Failed to check code availability." },
      { status: 500 }
    );
  }
}
