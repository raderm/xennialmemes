-- A short example of each tag ("Time out!" for Saved by the Bell), shown on
-- chips and topic lists in place of the tag's name. The name (xm_tag.label)
-- still titles the tag page and its search snippet. Written by
-- scripts/tags-examples.js after review; a tag with no row shows its label.
CREATE TABLE IF NOT EXISTS xm_tag_example (
  tag     TEXT PRIMARY KEY,
  example TEXT NOT NULL
);
