-- Migration: Support direct signed-upload lifecycle and tighten RLS policies
-- Safe to run on an existing SimpleShare Supabase database.

-- 1. Extend share_rooms for pending direct-upload sessions
ALTER TABLE public.share_rooms
  ADD COLUMN IF NOT EXISTS upload_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS upload_expires_at TIMESTAMPTZ;

ALTER TABLE public.share_rooms
  DROP CONSTRAINT IF EXISTS share_rooms_status_check;

ALTER TABLE public.share_rooms
  ADD CONSTRAINT share_rooms_status_check
  CHECK (status IN ('pending', 'active', 'expired'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_share_rooms_code_lower
  ON public.share_rooms (LOWER(room_code));

CREATE INDEX IF NOT EXISTS idx_share_rooms_pending_expires
  ON public.share_rooms(status, upload_expires_at)
  WHERE status = 'pending';

-- 2. Extend shared_files for server-side upload verification
ALTER TABLE public.shared_files
  ADD COLUMN IF NOT EXISTS upload_status VARCHAR(20) DEFAULT 'uploaded' NOT NULL;

ALTER TABLE public.shared_files
  DROP CONSTRAINT IF EXISTS shared_files_upload_status_check;

ALTER TABLE public.shared_files
  ADD CONSTRAINT shared_files_upload_status_check
  CHECK (upload_status IN ('pending', 'uploaded'));

-- Backfill safety before constraints (fails if legacy rows have size <= 0 or duplicate storage_path)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'shared_files_file_size_check'
  ) THEN
    ALTER TABLE public.shared_files
      ADD CONSTRAINT shared_files_file_size_check CHECK (file_size > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'shared_files_storage_path_key'
  ) THEN
    ALTER TABLE public.shared_files
      ADD CONSTRAINT shared_files_storage_path_key UNIQUE (storage_path);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_shared_files_room_status
  ON public.shared_files(room_id, upload_status);

-- 3. Tighten table RLS policies (all reads/writes go through server-side service_role APIs)
ALTER TABLE public.share_rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_files ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow public read active share_rooms" ON public.share_rooms;
DROP POLICY IF EXISTS "Allow public read active shared_files" ON public.shared_files;
DROP POLICY IF EXISTS "Allow public insert share_rooms" ON public.share_rooms;
DROP POLICY IF EXISTS "Allow public insert shared_files" ON public.shared_files;

-- 4. Keep bucket private with 200 MB file limit
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('simpleshare-files', 'simpleshare-files', false, 209715200)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = EXCLUDED.file_size_limit;

-- 5. Tighten storage.objects policies (remove public read/write & scope service_role)
DROP POLICY IF EXISTS "Public read objects from active rooms" ON storage.objects;
DROP POLICY IF EXISTS "Public upload objects" ON storage.objects;
DROP POLICY IF EXISTS "Service role full storage access" ON storage.objects;

CREATE POLICY "Service role full storage access" ON storage.objects
  FOR ALL
  TO service_role
  USING (bucket_id = 'simpleshare-files')
  WITH CHECK (bucket_id = 'simpleshare-files');

-- 6. Update cleanup function to include expired pending rooms and lock down execute rights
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
