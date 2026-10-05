import { createClient } from "@supabase/supabase-js";

export function getSupabaseAdmin() {
  const rawUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const url = rawUrl || "https://placeholder.supabase.co";

  const rawKey = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    ""
  ).trim();

  const key = rawKey || "placeholder";

  return createClient(url, key, {
    auth: {
      persistSession: false,
    },
  });
}

