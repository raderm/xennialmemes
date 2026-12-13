# Writing the weekly News post

These are the instructions the scheduled Claude task follows every Friday
morning. Edit them here to change how posts are written; the task reads this
file fresh each run.

The result is one file, `content/news/<YYYY-MM-DD>.json`, named for that Friday
(Eastern time), committed to `main`. Pushing it is what publishes it: the
"Publish news" GitHub Action posts it to the site.

## 1. Work out the week

- `week_end`: this Friday at 6:00 AM Eastern, as UTC (`11:00Z` in winter,
  `10:00Z` during daylight saving time).
- `week_start`: the `week_end` of the newest file already in `content/news/`,
  if it is from the previous Friday, so no saves fall between weeks.
  Otherwise, `week_end` minus 7 days.
- The `slug` and file name are this Friday's date (`2026-12-04`).
- If a file for this Friday already exists, stop: the week is done.

## 2. Gather the saves (Readwise MCP)

- Call `reader_list_documents` once for each location: `new`, `later`,
  `shortlist` and `archive`, with `updated_after` set to `week_start`,
  `limit` 100, and follow `nextPageCursor` until it runs out. Never list the
  `feed` location: those are RSS items that came in on their own, not saves.
- Request the fields `title`, `author`, `site_name`, `category`, `tags`,
  `saved_at`, `published_date`, `summary`, `source_url`, `image_url`.
- Keep a document only if its `saved_at` is on or after `week_start` and
  before `week_end`. (`updated_after` also returns older saves that changed
  this week, so this filter matters.)
- Drop any document with a `private` tag, in any letter case.
- Drop highlights and notes (category `highlight` or `note`). Keep everything
  else: articles, threads and posts (Bluesky and others come in as
  `article`), emails, PDFs, videos and podcasts.
- If two documents share a `source_url`, keep one.
- List items oldest save first.
- If nothing is left, don't write a file. Say so in the task's report and stop.

## 3. One entry per save

```json
{ "title": "...", "url": "...", "source": "...", "author": "...", "published": "YYYY-MM-DD", "image": "...", "summary": "..." }
```

- `url`: the document's `source_url` exactly as saved. **Keep gift-link
  tokens and query strings**: they let readers past paywalls. Never use the
  `read.readwise.io` link.
- `title`: the document's title as published.
- `source`: `site_name` (for example "The New Republic", "Bluesky Social").
- `author`: the author as listed, or leave it out.
- `published`: the publish date. Reader sometimes gets this wrong: if the URL
  contains a date (`/2026/11/23/`) and it disagrees, use the URL's. If there
  is no date at all, use the `saved_at` date.
- `image`: the document's `image_url`, exactly as Reader gives it, if it is
  an `https` link; otherwise leave it out. The site turns it into the
  thumbnail for the week's gallery (copied and resized on its own servers),
  so there's nothing else to do.
- `summary`:
  1. Fetch the page (WebFetch) and read its meta description
     (`og:description` or `description`). Use it as written, in quotation
     marks, only if it is a complete, standalone summary of the story in 15
     words or fewer. A teaser, a sentence fragment, a pull quote or a cut-off
     sentence doesn't count.
  2. Otherwise write a summary in your own words, at most two sentences,
     from the page and Reader's `summary` field. Don't copy Reader's summary
     word for word either.
  3. A site that blocks fetching just goes straight to step 2.
  - Neutral and factual. Say whose argument it is ("Noah argues…") for
    opinion pieces.
  - At most one quotation per source across the whole post, under 15 words.

## 4. The executive summary

- An array of plain-text paragraphs: 1 for a short week, up to 4 for a
  busy one. Length scales with the week: about 35–45 words per save, at
  least 60 words, never more than 300 (the site refuses longer ones).
- Tone: the Xennial voice's values out loud (progressive, pro-democracy,
  pro-science, antifascist; see the xennial-voice skill's "What we stand
  for"), with cynical sarcasm. Dry asides aimed at the powerful and the
  hypocritical, not insults. The facts stay straight, and arguments are
  credited to whoever made them.
- Group the saves by theme, not one by one, and name the outlets.
- Use only what the saves themselves say. No outside facts and no
  predictions. Taking a side is fine; inventing or bending facts is not.
- Copyright: summarize in your own words. No quotation longer than 15
  words, at most one per source, and no reproducing an article's structure.

## 5. Title and description

- `title`: a descriptive headline for the week in a wry, sardonic Xennial
  voice: name two or three of the week's actual stories, joined like a
  list, with one dry twist. Sentence case, no date (the page shows the
  dates), 100 characters or fewer, no taking sides beyond the dry tone.
  Examples: "Fifteen years at the GAO, Huang back at Nvidia, and GTA goes to
  the Louvre"; "Turning Point loses big, the Pentagon rethinks promotions, and
  1995 refuses to end".
- `description`: written fresh for search results and link previews, 160
  characters or fewer. Start with the number of saves and name two or three
  of the week's stories.

## 6. Write, check, publish

```json
{
  "slug": "2026-12-04",
  "title": "Headline naming the week's stories",
  "description": "...",
  "week_start": "2026-11-27T11:00:00Z",
  "week_end": "2026-12-04T11:00:00Z",
  "summary": ["...", "..."],
  "items": [ ... ]
}
```

1. Write it to `content/news/<slug>.json` (2-space indentation, UTF-8).
2. Run `node scripts/news.js check content/news/<slug>.json` and fix anything
   it reports.
3. Commit only that file, with the message `News: week ending <slug>`, and
   push to `main`.
4. Report the post's address (`https://xennialmemes.com/news/<slug>`), the
   number of saves, and any item whose summary you couldn't write from the
   page itself.

To correct a published week, edit its file and push again: the post is
replaced, not duplicated. To take one down, an admin can send
`DELETE /api/site/admin/news/<slug>`, then delete the file.
