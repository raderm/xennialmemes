-- Claude tokens used, one row per day, job and model (src/lib/usage.js).
-- Counts only: no prompts, no replies, nothing about visitors.
CREATE TABLE IF NOT EXISTS xm_usage (
  day                TEXT NOT NULL,
  job                TEXT NOT NULL,
  model              TEXT NOT NULL,
  calls              INTEGER NOT NULL DEFAULT 0,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, job, model)
);
