-- Meme source links (src/lib/sources.js). Re-run safely: CREATE IF NOT EXISTS only.

-- Creators the site credits: one row per webcomic, artist, author, historical
-- figure or publication. Reused for every meme from the same source.
CREATE TABLE IF NOT EXISTS xm_source (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,              -- display name: "xkcd", "Sarah Andersen", "Mark Twain"
  person_name TEXT,                       -- the person behind a webcomic or publication, e.g. "Randall Munroe"
  kind        TEXT NOT NULL,              -- webcomic | artist | author | historical | publication | other
  url         TEXT,                       -- the link shown; null = credit by name only
  aliases     TEXT NOT NULL DEFAULT '[]', -- JSON: lowercase handles, domains and spellings that mean this source
  link_status TEXT NOT NULL DEFAULT 'ok', -- ok | broken (the daily check failed twice; the link is not shown)
  link_fails  INTEGER NOT NULL DEFAULT 0,
  checked_at  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS xm_source_name ON xm_source (name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS xm_source_checked ON xm_source (checked_at);

-- Which source a meme is credited to. A table rather than a column on xm_post
-- so this file stays safe to run again (SQLite has no ADD COLUMN IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS xm_post_source (
  post_id   INTEGER PRIMARY KEY REFERENCES xm_post (id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES xm_source (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS xm_post_source_source ON xm_post_source (source_id);

-- What the source finder found for each meme, reviewed at /admin/sources.
--   none      looked; the image names no maker
--   pending   the image names a maker not in the registry; waiting to be looked up
--   proposed  looked up; waiting for an admin to apply or skip
--   applied   credited (by an admin, or automatically for a source already in the registry)
--   skipped   an admin said "no source"; never proposed again
--   failed    the lookup failed (error says why); retried from the review page
--   manual    set by hand with the Edit button; the finder leaves it alone
CREATE TABLE IF NOT EXISTS xm_source_proposal (
  post_id     INTEGER PRIMARY KEY,
  status      TEXT NOT NULL,
  hint        TEXT,                       -- JSON { name, kind, evidence } from the image
  name_key    TEXT,                       -- normalized hint name, to group memes by maker
  name        TEXT,
  person_name TEXT,
  kind        TEXT,
  url         TEXT,
  confidence  TEXT,
  reason      TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  decided_at  TEXT
);
CREATE INDEX IF NOT EXISTS xm_source_proposal_status ON xm_source_proposal (status, name_key);
