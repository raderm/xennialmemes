-- Alerts (src/lib/alerts.js). Re-run safely: CREATE IF NOT EXISTS only.

-- The last outcome of each scheduled job ("ingest", "tag-upkeep"), so a job that
-- fails or stops running shows up on /admin/alerts instead of only in the logs.
CREATE TABLE IF NOT EXISTS xm_job_run (
  job           TEXT PRIMARY KEY,
  last_run_at   TEXT NOT NULL,
  last_ok_at    TEXT,
  last_error    TEXT,
  last_error_at TEXT,
  failures      INTEGER NOT NULL DEFAULT 0,   -- failed runs in a row
  summary       TEXT                          -- JSON counts from the last good run
);

-- Problems seen while the site is serving people (a message that could not be sent, a bad
-- Turnstile secret). One row per kind of problem; cleared when the thing works again.
CREATE TABLE IF NOT EXISTS xm_issue (
  key      TEXT PRIMARY KEY,
  first_at TEXT NOT NULL,
  last_at  TEXT NOT NULL,
  count    INTEGER NOT NULL DEFAULT 1,
  detail   TEXT
);
