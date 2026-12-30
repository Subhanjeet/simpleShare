import { NextRequest, NextResponse } from "next/server";
import { abortUploadSchema } from "@/lib/validation/room";
import { abortPendingRoom, StoreError } from "@/lib/supabase/store";
import {
  ROOM_ABORT_RATE_LIMIT,
  buildRateLimitHeaders,
  checkRateLimit,
  getClientIp,
} from "@/lib/security/rate-limit";
import { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest
): Promise<NextResponse<ApiResponse<{ isDeleted: boolean }>>> {
  try {
    const clientIp = getClientIp(req.headers);
    const rateLimit = checkRateLimit(`rooms:abort:${clientIp}`, ROOM_ABORT_RATE_LIMIT);
    if (!rateLimit.isAllowed) {
      return NextResponse.json(
        { data: null, error: "Too many requests. Please try again shortly." },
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

    const parsed = abortUploadSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { data: null, error: parsed.error.errors[0]?.message || "Invalid abort payload." },
        { status: 400 }
      );
    }

    const { roomCode, uploadToken } = parsed.data;
    const result = await abortPendingRoom(roomCode, uploadToken);

    return NextResponse.json({ data: result, error: null }, { status: 200 });
  } catch (err: unknown) {
    if (err instanceof StoreError) {
      return NextResponse.json(
        { data: null, error: err.message },
        { status: err.statusCode }
      );
    }
    return NextResponse.json(
      { data: null, error: "Failed to clean up pending upload." },
      { status: 500 }
    );
  }
}
