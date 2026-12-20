-- The Listings specials: a 3x3 bonus grid ("stocking stuffer") that comes with a
-- special edition's main grid. JSON { pattern, solution, clues } like the main
-- grid's columns; NULL for ordinary days.
ALTER TABLE xm_listing ADD COLUMN bonus TEXT;
