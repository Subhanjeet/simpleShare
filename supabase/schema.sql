-- SimpleShare PostgreSQL Database Schema for Supabase

-- 1. Create share_rooms table
CREATE TABLE IF NOT EXISTS public.share_rooms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_code VARCHAR(50) UNIQUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(20) DEFAULT 'pending' NOT NULL CHECK (status IN ('pending', 'active', 'expired')),
  uploader_name VARCHAR(50) DEFAULT 'A friend' NOT NULL,
  upload_token_hash TEXT,
  upload_expires_at TIMESTAMPTZ
);

-- Indexes for fast room_code lookups, case-insensitive uniqueness, and cleanup filtering
CREATE INDEX IF NOT EXISTS idx_share_rooms_code ON public.share_rooms(room_code);
CREATE UNIQUE INDEX IF NOT EXISTS idx_share_rooms_code_lower ON public.share_rooms (LOWER(room_code));
CREATE INDEX IF NOT EXISTS idx_share_rooms_expires ON public.share_rooms(expires_at);
CREATE INDEX IF NOT EXISTS idx_share_rooms_pending_expires
  ON public.share_rooms(status, upload_expires_at)
  WHERE status = 'pending';

-- 2. Create shared_files table
CREATE TABLE IF NOT EXISTS public.shared_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id UUID NOT NULL REFERENCES public.share_rooms(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL,
  storage_path TEXT NOT NULL UNIQUE,
  file_size BIGINT NOT NULL CHECK (file_size > 0),
  mime_type VARCHAR(100) NOT NULL,
  upload_status VARCHAR(20) DEFAULT 'pending' NOT NULL CHECK (upload_status IN ('pending', 'uploaded')),
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
);

-- Indexes for room file listings
CREATE INDEX IF NOT EXISTS idx_shared_files_room_id ON public.shared_files(room_id);
CREATE INDEX IF NOT EXISTS idx_shared_files_room_status ON public.shared_files(room_id, upload_status);

-- 3. Row Level Security (RLS) setup
ALTER TABLE public.share_rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_files ENABLE ROW LEVEL SECURITY;

-- Drop legacy policies so anon/authenticated cannot enumerate or write room records directly
DROP POLICY IF EXISTS "Allow public read active share_rooms" ON public.share_rooms;
DROP POLICY IF EXISTS "Allow public read active shared_files" ON public.shared_files;
DROP POLICY IF EXISTS "Allow public insert share_rooms" ON public.share_rooms;
DROP POLICY IF EXISTS "Allow public insert shared_files" ON public.shared_files;

-- All database reads and writes go through server-side Next.js API routes using service_role.
-- Keeping anon/authenticated locked out prevents enumerating active room codes via PostgREST.
-- Service role bypasses RLS automatically.

-- 4. Supabase Storage Bucket Initialization (private bucket, 200 MB file limit)
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('simpleshare-files', 'simpleshare-files', false, 209715200)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = EXCLUDED.file_size_limit;

-- Drop legacy overly-permissive storage policies if present
DROP POLICY IF EXISTS "Public read objects from active rooms" ON storage.objects;
DROP POLICY IF EXISTS "Public upload objects" ON storage.objects;
DROP POLICY IF EXISTS "Service role full storage access" ON storage.objects;

-- Restrict direct storage access to service_role only.
-- Browser uploads/downloads use short-lived server-issued signed URLs/tokens,
-- which authorize access strictly to their assigned object path.
CREATE POLICY "Service role full storage access" ON storage.objects
  FOR ALL
  TO service_role
  USING (bucket_id = 'simpleshare-files')
  WITH CHECK (bucket_id = 'simpleshare-files');

-- 5. Stored Procedure for Automatic Expiration & Abandoned Upload Cleanup
-- Note: Call /api/cron/cleanup so storage objects are removed BEFORE DB records.
CREATE OR REPLACE FUNCTION public.delete_expired_rooms()
RETURNS TABLE(deleted_rooms_count INT, deleted_files_count INT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted_rooms_count INT := 0;
  v_deleted_files_count INT := 0;
BEGIN
  SELECT COUNT(*) INTO v_deleted_files_count
  FROM public.shared_files sf
  JOIN public.share_rooms sr ON sf.room_id = sr.id
  WHERE sr.expires_at <= NOW()
     OR sr.status = 'expired'
     OR (sr.status = 'pending' AND sr.upload_expires_at IS NOT NULL AND sr.upload_expires_at <= NOW());

  WITH deleted AS (
    DELETE FROM public.share_rooms
    WHERE expires_at <= NOW()
       OR status = 'expired'
       OR (status = 'pending' AND upload_expires_at IS NOT NULL AND upload_expires_at <= NOW())
    RETURNING id
  )
  SELECT COUNT(*) INTO v_deleted_rooms_count FROM deleted;

  RETURN QUERY SELECT v_deleted_rooms_count, v_deleted_files_count;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_expired_rooms() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_expired_rooms() TO service_role;
