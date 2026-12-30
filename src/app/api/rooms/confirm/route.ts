import { NextRequest, NextResponse } from "next/server";
import { confirmUploadSchema } from "@/lib/validation/room";
import { confirmRoomUpload, StoreError } from "@/lib/supabase/store";
import {
  ROOM_CONFIRM_RATE_LIMIT,
  buildRateLimitHeaders,
  checkRateLimit,
  getClientIp,
} from "@/lib/security/rate-limit";
import { ApiResponse, ShareRoom } from "@/types";

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest
): Promise<NextResponse<ApiResponse<{ room: ShareRoom }>>> {
  try {
    const clientIp = getClientIp(req.headers);
    const rateLimit = checkRateLimit(`rooms:confirm:${clientIp}`, ROOM_CONFIRM_RATE_LIMIT);
    if (!rateLimit.isAllowed) {
      return NextResponse.json(
        { data: null, error: "Too many confirmation requests. Please try again shortly." },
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

    const parsed = confirmUploadSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { data: null, error: parsed.error.errors[0]?.message || "Invalid confirmation payload." },
        { status: 400 }
      );
    }

    const { roomCode, uploadToken, fileIds } = parsed.data;
    const { room } = await confirmRoomUpload(roomCode, uploadToken, fileIds);

    return NextResponse.json({ data: { room }, error: null }, { status: 200 });
  } catch (err: unknown) {
    if (err instanceof StoreError) {
      return NextResponse.json(
        { data: null, error: err.message },
        { status: err.statusCode }
      );
    }
    return NextResponse.json(
      { data: null, error: "Failed to verify uploaded files." },
      { status: 500 }
    );
  }
}
