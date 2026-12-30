import { createClient, SupabaseClient } from "@supabase/supabase-js";

export function getSupabaseAdmin(): SupabaseClient {
  if (typeof window !== "undefined") {
    throw new Error("Security Error: Supabase admin client cannot be used in the browser.");
  }

  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const serviceKey = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    ""
  ).trim();

  if (!url || !serviceKey) {
    throw new Error(
      "Database Configuration Error: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required on the server."
    );
  }

  return createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

export function getResumableUploadEndpoint(supabaseUrl: string): string {
  const trimmed = supabaseUrl.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    const match = parsed.hostname.match(/^([^.]+)\.supabase\.co$/i);
    if (match && match[1]) {
      return `https://${match[1]}.storage.supabase.co/storage/v1/upload/resumable`;
    }
  } catch {
    // Fall through to standard URL
  }
  return `${trimmed}/storage/v1/upload/resumable`;
}
