import { NextRequest, NextResponse } from "next/server";
import { purgeAllExpiredRooms, StoreError } from "@/lib/supabase/store";
import { verifyCronSecret } from "@/lib/security/tokens";
import { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest
): Promise<NextResponse<ApiResponse<{ deletedRoomsCount: number; failedRoomsCount: number }>>> {
  try {
    const auth = verifyCronSecret(
      req.headers.get("authorization"),
      process.env.CRON_SECRET
    );

    if (!auth.isAuthorized) {
      return NextResponse.json(
        { data: null, error: auth.error || "Unauthorized" },
        { status: auth.status }
      );
    }

    const result = await purgeAllExpiredRooms();
    return NextResponse.json({ data: result, error: null }, { status: 200 });
  } catch (err: unknown) {
    if (err instanceof StoreError) {
      return NextResponse.json(
        { data: null, error: err.message },
        { status: err.statusCode }
      );
    }
    return NextResponse.json(
      { data: null, error: "Failed to purge expired rooms." },
      { status: 500 }
    );
  }
}
