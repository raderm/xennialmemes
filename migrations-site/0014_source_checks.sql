-- Sources re-checked under the current credit rules (src/ingest/sources.js auditSources):
-- no social, X, meme-maker or stock links, and name-only credits only for notable makers.
-- Re-run safely: CREATE IF NOT EXISTS only.
CREATE TABLE IF NOT EXISTS xm_source_check (
  source_id  INTEGER PRIMARY KEY,
  notable    INTEGER NOT NULL DEFAULT 0,
  checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
