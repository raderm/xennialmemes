-- Duplicate detection (src/lib/dupes.js). Re-run safely: CREATE IF NOT EXISTS only.

-- A fingerprint of each meme's original image: sha256 of the file (finds exact copies) and a
-- 256-bit "difference hash" of what it looks like (finds resized or re-saved copies).
CREATE TABLE IF NOT EXISTS xm_image_hash (
  post_id   INTEGER PRIMARY KEY,
  sha256    TEXT,
  dhash     TEXT,
  hashed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS xm_image_hash_sha ON xm_image_hash (sha256);

-- Drive files held back because they look like a meme the site already has.
--   review     looks very similar to an existing meme; waiting for a decision
--   skipped    the identical file, skipped automatically (can still be added)
--   approved   an admin said "add it anyway"; the next ingest run adds it
--   dismissed  an admin said "skip it"; never looked at again
CREATE TABLE IF NOT EXISTS xm_duplicate (
  drive_file_id TEXT PRIMARY KEY,
  drive_name    TEXT,
  post_id       INTEGER,                      -- the existing meme it matches
  kind          TEXT NOT NULL,                -- exact | near
  distance      INTEGER NOT NULL DEFAULT 0,   -- of 256 for near matches
  status        TEXT NOT NULL,
  bytes         INTEGER,
  width         INTEGER,
  height        INTEGER,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  decided_at    TEXT
);
CREATE INDEX IF NOT EXISTS xm_duplicate_status ON xm_duplicate (status, created_at);
