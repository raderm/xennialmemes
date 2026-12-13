-- The Listings: a daily Xennial mini crossword (src/lib/listings/).
-- A grid is written as 'proposed' by scripts/listings.js, reviewed at
-- /admin/listings, and goes live once 'approved' with an air_date.
-- An approved grid with no air_date is a spare: daily upkeep gives it a date
-- when a day would otherwise have no grid.
CREATE TABLE IF NOT EXISTS xm_listing (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  air_date    TEXT UNIQUE,                   -- YYYY-MM-DD; null = not scheduled
  title       TEXT NOT NULL,                 -- "Tuesday: Rabbit Ears and Late Fees"
  size        INTEGER NOT NULL,              -- 5 (Sunday grids, later: 9 to 11)
  pattern     TEXT NOT NULL,                 -- rows of . and #, joined by /
  solution    TEXT NOT NULL,                 -- rows of letters and #, joined by /
  clues       TEXT NOT NULL,                 -- JSON [{ num, dir, answer, voice, straight, difficulty }]
  blurbs      TEXT NOT NULL DEFAULT '{}',    -- JSON { ANSWER: { blurb, from } } for grid words
  theme       TEXT,                          -- Sunday only
  status      TEXT NOT NULL DEFAULT 'proposed', -- proposed | approved | retired
  notes       TEXT,                          -- the generator's check warnings, for review
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS xm_listing_status ON xm_listing (status, air_date);

-- One row per member per grid they finished. Guests keep their streaks in the browser.
CREATE TABLE IF NOT EXISTS xm_listing_play (
  person_id      INTEGER NOT NULL,
  listing_id     INTEGER NOT NULL REFERENCES xm_listing (id) ON DELETE CASCADE,
  solved         INTEGER NOT NULL,           -- 1 solved, 0 gave up
  seconds        INTEGER NOT NULL,
  straight_used  INTEGER NOT NULL DEFAULT 0,
  checks         INTEGER NOT NULL DEFAULT 0,
  rewinds        INTEGER NOT NULL DEFAULT 0,
  ejects         INTEGER NOT NULL DEFAULT 0,
  finished_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (person_id, listing_id)
);
