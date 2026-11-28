-- Pages an admin writes in the browser (the About page). html is already
-- cleaned by src/lib/pages.js before it is saved.
CREATE TABLE IF NOT EXISTS xm_page (
  slug       TEXT PRIMARY KEY,
  html       TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
