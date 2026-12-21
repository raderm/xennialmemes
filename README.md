# xennialmemes.com

A Tumblr-style mosaic of memes. Drop an image into a Google Drive folder and,
within ten minutes, it's on the site with:

- **alt text** that describes the picture and transcribes its words, written by Claude
- an **SEO file name** (`/i/oregon-trail-dysentery-meme.jpg`), title, meta description and topic tags
- its own page (`/p/oregon-trail-dysentery-meme`) with Open Graph tags and `ImageObject` structured data, plus a sitemap and RSS feed
- **topic tags drawn from a shared vocabulary**, so related memes find each other (see [Tags](#tags))

Visitors log in with [engine9](https://github.com/engine9-ai/core) (delegate) to
**favorite** memes and **comment**. Everything runs as one Cloudflare Worker with a
D1 database and an R2 bucket.

## How it fits together

```
Google Drive folder ──(every 10 min)──► Worker cron ──► Claude API: alt text, title, file name, tags
                                              │
                                              ├─► R2 (MEDIA): <seo-name>.jpg + thumbs/<seo-name>.webp
                                              └─► D1 (DB): xm_post, xm_post_tag

Daily cron ──► tag upkeep ──► Claude API: merge duplicate tags, fix labels/categories, write tag intros

Browser ──► Worker ──► pages: /, /p/:slug, /tags, /tag/:tag, /favorites, /sitemap.xml, /feed.xml
                  ├──► /i/*         images from R2
                  ├──► /api/site/*  favorites, comments, handles   (src/site/api.js)
                  └──► /api/*       engine9 core: login, people    (@engine9/core)
```

| Path | What it is |
| --- | --- |
| `src/worker.js` | Entry point: routing, engine9 core, cron |
| `src/ingest/` | Drive listing and download, Claude captioning, posting, daily tag upkeep |
| `src/lib/tags.js` | Tag categories, matching new tags to existing ones, tag queries |
| `src/site/` | Page HTML (`render.js`), page routes, the member API |
| `src/lib/db.js` | All SQL for the site's `xm_` tables |
| `migrations-site/` | The site's tables, applied by `npm run db:migrate` (`scripts/migrate.js`). `migrations/` is engine9's, written by `e9core setup`; don't add files there |
| `public/assets/` | CSS, browser JS, icons. `vendor/engine9-id/` is engine9's login library (`@engine9/id`, MIT), built from its GitHub source by `npm run build:id -- <clone>` because it isn't on npm |
| `test/` | `npm test`: ingest, pages, API, against an in-memory SQLite |

## One-time setup

You need Node.js 22+, a Cloudflare account with `xennialmemes.com` on it, a
Google account, and an Anthropic API key.

### 1. Install and create the database

```bash
git clone https://github.com/raderm/xennialmemes && cd xennialmemes
npm install
npx wrangler login
npx e9core setup              # fills in wrangler.jsonc, creates engine9 tables, writes .env with keys
npm run db:migrate            # adds the site's tables to the local database
```

### 2. Google Drive access

1. In [Google Cloud console](https://console.cloud.google.com/), create a project
   (or pick one) and **enable the Google Drive API**.
2. **IAM & Admin → Service accounts → Create service account.** No roles needed.
   Open it, **Keys → Add key → JSON**, and download the file.
3. In Google Drive, create the folder for memes and **share it with the service
   account's email** (`…@….iam.gserviceaccount.com`) as **Viewer**.
4. Copy the folder id (the last part of its URL,
   `drive.google.com/drive/folders/<this part>`) into `DRIVE_FOLDER_ID` in
   `wrangler.jsonc`.

### 3. Keys in `.env`

Add these two lines to the `.env` that setup created (see `.env.example`):

```bash
ANTHROPIC_API_KEY=sk-ant-...
GOOGLE_SERVICE_ACCOUNT_JSON=<the key file, base64: base64 -i key.json | tr -d '\n'>
```

**Admins.** Give yourself engine9's `admin` role once the site is deployed:

```bash
npx e9core segment add --url https://xennialmemes.com --segment admin --email you@example.com
```

Then log out and log in with **Google** (admin tools need Identity Level 3, a
recent Google sign-in). An **Admin** badge appears in the masthead, and every
meme page gets **Edit** (title, description, alt text, tags) and **Hide from
site**; admins can also delete any comment. `ADMIN_EMAILS` (comma-separated)
is a fallback that works for any login that shares a verified email. It is a
secret, not a `wrangler.jsonc` var: `npx wrangler secret put ADMIN_EMAILS`.

### 4. Try it locally

```bash
npm run dev                   # http://localhost:8787
npm run ingest:local          # in another terminal: pull memes from Drive now
```

Login works on localhost once `localhost:8787` is allowed on delegate (step 6).

## Deploy

```bash
npx wrangler r2 bucket create xennialmemes-media
npx e9core setup --remote                                         # production D1, engine9 keys, first deploy
npm run db:migrate:remote                                         # site tables in production
npm run voice:publish                                             # AI instructions from private/ (not in the repo)
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON
npm run deploy
```

`wrangler.jsonc` already attaches `xennialmemes.com` and `www.xennialmemes.com`
(www redirects to the bare domain). Then:

5. Run `npm run ingest:prod` once to pull in what's already in the folder. After
   that the cron picks up new files every 10 minutes, 5 at a time
   (`INGEST_BATCH`).
6. **Allow your domain on delegate.** Ask the delegate operator to allow
   `xennialmemes.com` (and `localhost:8787` for testing). Until then, browsing
   works and the Log in button won't complete.
7. Submit `https://xennialmemes.com/sitemap.xml` in Google Search Console.

## Tags

Tags are how visitors browse, so the site keeps them as one tidy vocabulary
instead of letting every meme invent its own words.

**When a meme comes in,** Claude sees the existing tags (most used first) and is
told to reuse them, adding a new tag only for a specific reference the list is
missing: a show, toy, game, gadget or event. Each tag has a display label
("Saved by the Bell") and one of eleven categories (TV & movies, Music, Games,
Toys & collectibles, Tech & the internet, School days, Food & drink, Fashion &
style, Home & family, Adulting, Everything else). Whatever Claude returns is
then matched against the vocabulary in code: plural and spelling variants
("tamagotchis", "1990s-cartoons", "the-simpsons"), one-letter typos, and retired
slugs all land on the existing tag. Tags that would fit every meme here
("meme", "nostalgia", a bare "90s") are dropped.

**Once a day** (08:23 UTC) the upkeep job:

1. drops tags no meme uses any more;
2. if tags were added since its last pass, shows Claude the whole vocabulary
   and applies what it finds: duplicates and synonyms are **merged** (the old
   slug becomes an alias, so `/tag/old-slug` redirects permanently), and wrong
   labels or categories are fixed;
3. writes a one- or two-sentence intro for every tag with 3 or more memes
   (`TAG_DESCRIBE_MIN`). It's the tag page's opening line and its meta
   description.

Set `TAG_AUTOMERGE` to `"false"` in `wrangler.jsonc` if you'd rather review
merges yourself; labels, categories and intros still update.

**On the site:**

- **Topics** (`/tags`, linked in the masthead) lists every tag by category,
  with bigger type for tags that have more memes, and a filter box.
- **Tag pages** show the category, Claude's intro, the tags that most often
  appear alongside this one, and the mosaic.
- **Post pages** end with **More like this**: memes sharing the most tags,
  with rare shared tags counting for more than common ones.
- The home page's topic row shows the 16 busiest tags plus **All topics**.

**Correcting tags by hand** (with `E9_ADMIN_API_KEY` from `.env`):

```bash
KEY=$(grep E9_ADMIN_API_KEY .env | cut -d= -f2)
SITE=https://xennialmemes.com

# Rename, recategorize, or rewrite a tag's intro. Hand edits stick: upkeep won't revisit them.
curl -X POST $SITE/api/site/admin/tags/pogs -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"label":"Pogs","category":"toys"}'

# Fold one tag into another (the old URL redirects).
curl -X POST $SITE/api/site/admin/tags/merge -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"from":"milk-caps","to":"pogs"}'

# Run the daily upkeep now.
curl -X POST $SITE/api/site/admin/tags/upkeep -H "Authorization: Bearer $KEY"
```

## The site voice

Titles and descriptions are written in a Xennial voice: dry, self-aware,
specific, "we" not "they". The voice and every other AI instruction are kept
out of this repo, in D1: see [AI instructions](#ai-instructions).

- **New memes** get the voice automatically during captioning.
- **Existing memes:** log in as an admin and open **Admin → Voice rewrites**
  (`/admin/rewrites`, linked from the Admin badge). Press **Propose 5 more** and
  Claude writes a new title and description for the next five memes. Review them
  side by side with the current text, tweak any wording, untick the ones you
  don't want, and press **Apply checked**. **Skip unchecked** rejects the unticked
  ones for good. To queue proposals for every meme at once, run
  `npm run rewrite:prod`; they still wait for your review.
- **What doesn't change:** page addresses and image file names (links and
  search rankings are safe), tags, and alt text, which stays plain for screen
  readers. Memes you've changed with the **Edit** button are never rewritten.
- **Cost:** one Claude call per meme (its thumbnail plus about 300 tokens of
  text in, about 100 out).

Proposals live in the `xm_rewrite` table (`migrations-site/0005_rewrite.sql`),
so run `npm run db:migrate:remote` once before first use.

## Source links

When a meme's image names who made it (a signature, a watermark, a web
address, a webcomic's title panel, a quote followed by a name), its page
credits them under the description and links to their own site:

> COMIC BY Randall Munroe · xkcd ↗ &nbsp;·&nbsp; ART BY Sarah Andersen · instagram.com/sarahandersen ↗ &nbsp;·&nbsp; QUOTE ATTRIBUTED TO Mark Twain ↗ on Wikipedia &nbsp;·&nbsp; WORDS BY Jane Doe

The link goes to the webcomic's or publication's home page or the person's own
site, never to social media or profile pages (Instagram, Facebook, Bluesky,
Threads, Mastodon, TikTok, YouTube, Patreon, link-in-bio pages, X and so on;
`SOCIAL_HOSTS` and `BLOCKED_HOSTS` in `src/lib/sources.js`) or a meme-maker
site. A quote credited to a historical figure links to English Wikipedia. A
maker with no site of their own is credited by name alone only when they are
notable (an English Wikipedia article, or widely known); otherwise no one is
credited. The page's structured data names
the maker as the image's `creator` (not for quoted historical figures). Claude
never names a maker from drawing style alone, only from what the image shows.
Two kinds of name never count as a maker: watermarks of meme generators and
sharing sites where anyone makes or posts memes (Imgflip, Mematic, Kapwing,
iFunny, 9GAG, Reddit, Imgur, Tumblr and so on), stock photo watermarks and
credit lines (Shutterstock, Getty Images, iStock, Adobe Stock, Alamy, Unsplash,
Pexels and so on; both lists are `UGC_SITES` in `src/lib/sources.js`), and handles of anonymous meme-page accounts on Tumblr,
Facebook, Instagram, TikTok and the like. A lookup that finds only one of
those credits no one, and the name never reaches the review page. Usernames
from a screenshot of a social media post (a Tumblr blog name, a Reddit user, an
Instagram or X handle) are dropped before any lookup (`isSocialUsername`); a
watermark handle on a comic still goes to lookup like any other name.

**Credits from before the current rules** are re-checked only when you press
**Re-check credits under current rules** on the Sources page (three sources per
press; it no longer runs after each Drive check, to save Claude tokens): social usernames, generators and stock sites are
removed, social/X/stock links are dropped, and each source left without a link
is looked up again and removed unless notable. Credits set by hand with the
Edit button are left alone. Needs `migrations-site/0014_source_checks.sql`.

- **New memes:** the caption call also reports any maker the image names. A
  maker already in the registry is credited at once. A new name is looked up
  after the next Drive check (up to three names per run). If the image itself
  shows a web address (a watermark like `xkcd.com`) and that site loads, it is
  the link, with no AI call at all; social sites, Wikipedia and quotes from
  historical figures don't count, because a host alone doesn't say whose page
  it is. A name already ruled out for an earlier meme (not an identifiable or
  notable maker, or a social username) is ruled out again with no lookup.
  Otherwise Claude searches the web for their site (at most 2 searches,
  reposting and store sites blocked), then the Worker checks that the link
  loads and isn't a parked domain. Either way the result waits for review.
- **Names ruled out:** listed on the Sources page under "Names ruled out",
  with how many memes name each. **Look up again** sends a name back for one
  fresh lookup covering all its memes.
- **Review:** open **Admin → Sources** (`/admin/sources`). Each new name shows
  the memes that name it, where in the image the name appears, what Claude found
  and the credit line as it will look. Fix any field, then **Apply checked**:
  the source joins the registry and every meme waiting with that name is
  credited. **No source for unchecked** drops the rest for good.
- **Registry:** the **Known sources** list on the same page. Change a link,
  kind or name there, or remove a source (its memes lose their credit). Links
  are re-checked daily, 20 at a time; one that fails twice is hidden (the name
  stays) until it works again or you fix it.
- **By hand:** the **Edit** dialog on a meme page has Source fields. A source
  set or cleared there is never changed by the finder.
- **Existing memes:** press **Find sources in 10 more memes** on the Sources
  page, or run `npm run sources:backfill` to check them all. Alt text is read
  first (free). When the text names no one, the image is looked at by Workers
  AI (`WORKERS_AI_VISION_MODEL`; see [Workers AI](#workers-ai)). A maker it
  names is used only if the alt text contains that name too, since a smaller
  model may "recognize" a comic from its style; otherwise, or if Workers AI
  fails, the light Claude model looks instead.
- **Cost:** detection adds a few dozen tokens to each caption. A lookup is one
  Claude call with web search (Claude web search is billed per search, about
  $10 per 1,000, plus tokens, and the search results count as input tokens)
  per new name, not per meme, and none for names linked from the image's own
  address or ruled out before. Lookups run on `SOURCE_LOOKUP_MODEL` (Haiku by
  default, since every result is reviewed); if the API rejects that model, the
  lookup retries on `CLAUDE_MODEL`. Set `SOURCE_LOOKUP_MODEL` to `""` to use
  `CLAUDE_MODEL` for every lookup. A paused search is resent at most twice. Tokens show under
  "Source finding" in AI usage. Web search must be allowed for the
  organization in the Claude Console, or lookups fail with that reason on the
  Sources page.

Code: `src/lib/sources.js` (registry, matching, link checks, the credit line)
and `src/ingest/sources.js` (finding, lookups, review, backfill, link checks).
Tables are in `migrations-site/0012_sources.sql`: run `npm run db:migrate:remote`
once. Until then pages show no credits and nothing else changes.

## Sharing

Every meme page has **Share to Reddit**, which opens Reddit's submit page as a
prefilled link post (the visitor picks a community), and **Share to Bluesky**, which opens Bluesky's composer with
the meme's title and page link filled in (the visitor still presses Post;
Bluesky builds the preview card from the page's Open Graph tags). On phones a
**Share…** button also opens the system share sheet. Both are plain links or
browser features: no server work and no database reads. The prefilled text is
built by `blueskyShareUrl` in `src/site/render.js`.

## Running it

| You want to… | Do this |
| --- | --- |
| Add a meme | Put the image in the Drive folder. JPEG, PNG, GIF and WebP; up to 20 MB |
| Choose the file name yourself | Name the file in URL form before uploading, e.g. `oregon-trail-dysentery-meme.jpg` (lowercase words joined by hyphens; underscores and capitals are fine too). That name is kept as-is instead of the one Claude writes. Names with spaces, camera names and one-word names get Claude's. If the name is already taken, `-2` is added |
| Give Claude context | Name the file meaningfully (`tamagotchi-funeral.png`) or fill in the Drive file's description. Camera names like `IMG_2034` are ignored |
| Take a meme down | Delete it from the Drive folder (it hides on the next run), or press **Hide from site** on its page while logged in as an admin. Its page and its image address both stop working; comments and favorites are kept, so putting the file back restores it |
| Pull in new files now | `npm run ingest:prod` |
| See what went wrong | `npm run logs`; files that fail are retried 3 times, and the reason is in the `xm_ingest_error` table |
| Fix a tag | See [Correcting tags by hand](#tags) |
| Change captioning model | `CLAUDE_MODEL` in `wrangler.jsonc` (`claude-haiku-5-5` is cheaper, `claude-sonnet-5-5` reads meme text better) |
| Change the model for source lookups (web search) | `SOURCE_LOOKUP_MODEL` in `wrangler.jsonc`; `""` uses `CLAUDE_MODEL` |
| Change the model for tag intros and tag examples | `WORKERS_AI_MODEL` in `wrangler.jsonc` (a Workers AI text model with JSON mode). Set it to `""` to use Claude instead: `CLAUDE_MODEL_LIGHT`, retried on `CLAUDE_MODEL` if the API rejects it. See [Workers AI](#workers-ai) |
| Update engine9 | `npm install @engine9/core@latest @engine9/schemas@latest`, `npm run deploy`, `npx e9core upgrade --url https://xennialmemes.com` |

To fix a meme's title, description, alt text or tags, press **Edit** on its page
while logged in as an admin. Tags you type are matched to existing ones
("tamagotchis" lands on Tamagotchi); anything new becomes a tag in Everything else,
which the daily upkeep can recategorize. The page address (slug) and image file
name don't change, so links keep working.

**Image descriptions** (alt text) are stored in full, up to 2,000 characters. Memes captioned
before December 21, 2026 were cut at 420, ending in "…". `npm run descriptions:redo` counts
the ones still cut off and estimates the tokens; add `-- --run` to have Claude read
those images again and replace only the description, or `-- --run 10` to stop after about 10.
Titles, page text, tags and addresses stay as they are, and a description someone has
edited is left alone. It's safe to stop and run again. Mosaic tiles and link previews still use the first 420 characters.

**If login seems to do nothing,** the line under the masthead now says why (for
example, the session couldn't be started). Common causes: `SESSION_SECRET` isn't set in
production (`npx wrangler secret list`), or delegate hasn't allowed the domain.

## Notes

- **Images binding.** Used to shrink very large uploads before captioning and to
  make 640px WebP thumbnails for the grid. It's billed per unique transformation
  (two per meme). Remove the `images` block from `wrangler.jsonc` and the site
  serves originals in the grid instead.
- **Cost of captions.** One Claude call per meme: the image plus a short prompt in, about 200 tokens out.
- **Accounts.** Members are engine9 `person` rows. A member picks a public handle
  before their first comment; emails are never shown. Sessions are verified with
  `SESSION_SECRET`, which `e9core setup` creates.
- **Database reads (D1 "rows read").** The Free plan allows 5 million a day. Serving an image reads no rows: hidden and removed memes' images are moved under `hidden/` in R2, which `/i/*` never serves. The 10-minute Drive check reads one row when the folder hasn't changed. Tag counts and related tags are cached in `xm_state` and rebuilt only after posts or tags change. Listing, tag-page and related-meme queries go through indexes (`test/reads.test.js` checks their query plans). Every page response carries `x-d1-rows-read` and `x-d1-queries` headers (`curl -sI https://xennialmemes.com/ | grep x-d1`). Set `LOG_D1_READS` to `"true"` in `wrangler.jsonc` to also log reads per request, grouped by route, in `npm run logs`; it's off by default because image requests would add a log line each. For the top queries, run `npx wrangler d1 insights engine9 --sort-by reads`.
- **Tests.** `npm test` runs the ingest, pages and member API against an
  in-memory SQLite database with Drive, Claude, Workers AI and R2 stubbed out.

## Consolidating tags

Tags used by only one meme clutter the Topics page. To fold them into broader tags (existing, or new ones Claude invents in the site voice) or drop them:

```
npm run tags:plan      # asks Claude, writes tag-plan.json, changes nothing
# read and edit tag-plan.json: rename labels, move slugs, delete groups you don't like
npm run tags:apply     # applies it
```

Old `/tag/<slug>` addresses redirect to the tag they were folded into. A meme never loses its last tag. New memes can bring new single-use tags again, so re-run `tags:plan` now and then.

## Tag examples

Chips and topic lists show a short example of each tag ("Time out!" for Saved by the Bell) instead of its name. Tag pages keep the plain name for the heading, title and search snippet, with the example as a subheading.

```
npm run db:migrate:remote   # adds the xm_tag_example table (run BEFORE deploying this version)
npm run tags:examples       # asks Claude for an example per tag, writes tag-examples.json, changes nothing
# read and edit tag-examples.json ("" makes a tag show its name again)
npm run tags:examples:apply
```

## Stats

`/admin/stats` (the Stats link shows when you're logged in as an admin) shows page views, estimated visitors, top memes and topics, referrers, shares, devices and countries for the last 7, 30 or 90 days. It uses no cookies and no third-party script; see "How this is counted" on the page. Your own visits are left out: when you are logged in as an admin, the page's script asks `/api/site/me`, which saves that day's anonymous visitor code, and the stats queries drop every data point with a saved code (even ones counted before you logged in that day). Visits while logged out, or from a device you haven't logged in on, still count.

How it works: the Worker writes one Analytics Engine data point (`serve`) per page it serves (page, referring domain, country, phone/tablet/desktop, network number, and a hash that changes daily and can't be reversed to an IP). A page only counts as a view when `site.js` loads and pings `POST /api/site/track/view` with the path and `document.referrer`, so scrapers that download the HTML without running it never become views; the gap between `serve` and `view` shows on the stats page as "pages sent that never loaded". Every data point also records Cloudflare's network number (`request.cf.asn`) and a `dc` flag when it belongs to a hosting or cloud provider (the list and name pattern are in `src/lib/analytics.js`; Cloudflare, Akamai and Fastly are deliberately not flagged because they carry Private Relay and WARP users). Flagged traffic is left out of every number and counted separately. Data from before this change has `view` rows written by the server and no network, so it can't be filtered. The share buttons send one tiny ping when pressed, and so does a press on an article link in a News post (the stats keep the article's address without its query string, so gift-link codes are never stored). The News section shows views of `/news` and each week, article clicks, clicks per view, the most-clicked articles and where News readers came from. Favorites and comments are counted from D1 when you open the page. Analytics Engine keeps 90 days.

One-time setup, so the stats page can read the data back:

1. `npm run deploy` (creates the `ANALYTICS` binding and the `xennialmemes_views` dataset).
2. Cloudflare dashboard > My Profile > API Tokens > Create Token > Custom: permission **Account > Account Analytics > Read**. Copy the token.
3. `npx wrangler secret put CF_ANALYTICS_TOKEN` and paste it.
4. `npx wrangler secret put CF_ACCOUNT_ID` and paste your account ID (dashboard > Workers & Pages, right-hand side).

Counting starts at the first deploy. Until step 3 and 4 are done, the page tells you what's missing.

## Image download

Each post page has a "Download image" button. The browser draws the meme with a strip along the bottom reading "curated by xennialmemes.com" and saves it as a PNG, so the server does no extra work. Animated GIFs get no button (a canvas would keep only the first frame). The press is counted as a share channel on the stats page.

## Privacy policy

`/privacy` is linked from the footer. It describes the cookie-free stats and the engine9 login, so update it if you add analytics, ads or other third-party services.

## Contact form

`/contact` emails the site owner. It is linked from the footer, the privacy policy and each meme ("Report this meme or ask for it to be removed", which prefills the meme in the message), and is kept out of search results (`noindex` tag and header, not in the sitemap). Subjects start with `[XennialMemes site message]`. The recipient address lives only in a secret, never in the repo.

One-time setup:

1. Cloudflare dashboard, Compute (Workers) > Email Service (or Email > Email Sending): onboard `xennialmemes.com` for sending. On the free plan the recipient must also be added as a verified destination address.
2. `npx wrangler secret put CONTACT_TO` and enter the address that should receive messages.
3. Turnstile: create a widget for `xennialmemes.com` (type Managed). Put the site key in `wrangler.jsonc` vars as `TURNSTILE_SITE_KEY` (it is public) and run `npx wrangler secret put TURNSTILE_SECRET` with the secret key.
4. Optional: `CONTACT_FROM` var to change the sender (default `contact@xennialmemes.com`).
5. Deploy. Until all four settings exist the page says the form is not switched on.

Messages are not stored. Defences: hidden trap field, Turnstile, and ten messages per hour overall.

## Keeping email addresses private

No real email address belongs in the repo, in `wrangler.jsonc`, or in a page the site serves. Addresses live in Worker secrets (`CONTACT_TO`, `ADMIN_EMAILS`) and are set with `npx wrangler secret put NAME`. The site itself stores no member emails (only the engine9 person id and the public handle), and contact messages are emailed on, not saved. `test/privacy.test.js` fails if a real-looking address shows up in tracked files, so a new setting that needs an address has to be a secret too. Only reserved example domains (example.com, .org, .net) and service-account addresses are allowed in tests and docs.

## About page

`/about` is written in the browser: log in as an admin, open the page and press "Write this page" (later "Edit this page"). The editor has bold, italic, heading, lists, quote and links, plus three short prompts on what to cover; there is no starter text. Until something is saved the page says it has not been written yet and is kept out of search results; once it has text it is indexed and added to the sitemap. The text is stored in the `xm_page` table (`migrations-site/0007_pages.sql`, so run `npm run db:migrate:remote` before deploying) after being cleaned to a short allowlist of tags (`src/lib/pages.js`): no scripts, no event handlers, and links only to http(s) addresses or pages on this site.

## Workers AI

Some AI work runs on Cloudflare Workers AI (the `AI` binding in `wrangler.jsonc`) instead of Claude, where an open model does the job well enough. Captions, voice rewrites and source lookups by web search stay on Claude. (Source lookups also skip Claude when the image shows a working web address: see [Source links](#source-links).)

| Job | What Workers AI does | Setting |
|---|---|---|
| Tag intros and tag examples | Writes them, as JSON (JSON mode) | `WORKERS_AI_MODEL`, default `@cf/meta/llama-3.3-70b-instruct-fp8-fast` |
| Daily tag review | Embeds each tag's label, so Claude sees only the new tags and their closest existing tags instead of the whole vocabulary | `TAG_EMBED_MODEL`, default `@cf/baai/bge-base-en-v1.5` |
| Tag consolidation plans | Same embeddings: each batch offers Claude only the existing tags closest to its single-meme tags | `TAG_EMBED_MODEL` |
| Source backfill image look | Reads signatures, watermarks and handles in older memes; a name it finds must also be in the alt text, or Claude checks instead | `WORKERS_AI_VISION_MODEL`, default `@cf/meta/llama-4-scout-17b-16e-instruct` |

- **Nothing stops when Workers AI fails.** If a Workers AI answer fails or is missing a field, tag intros and examples run on Claude as before, and a "Workers AI is not being used for tag writing" alert appears. If embeddings are missing or fail, the review and consolidation send the full tag list, as before.
- **Embeddings are stored** in `xm_tag_embedding` (`migrations-site/0013_tag_embeddings.sql`, so run `npm run db:migrate:remote` before deploying). A tag is embedded again only when its label or `TAG_EMBED_MODEL` changes. The first run embeds the whole vocabulary (up to 1,000 tags per run); after that it's only new tags.
- **When it sends the full list anyway:** on the very first review (every tag is new), and whenever the new tags plus their neighbours would be more than 60% of the vocabulary.
- **Cost.** Workers AI comes with 10,000 free Neurons a day on both Workers plans, then $0.011 per 1,000 Neurons. Embedding a few hundred short labels and writing a batch of intros fits well inside that.
- **Local development.** `wrangler dev` runs the `AI` binding against your Cloudflare account, so `npx wrangler login` first. Tests use a stand-in.
- **Going back to Claude:** set `WORKERS_AI_MODEL` to `""` for the writing jobs, or `WORKERS_AI_VISION_MODEL` to `""` for the source image look. To stop using embeddings, remove the `ai` block from `wrangler.jsonc`, which also turns off the writing jobs on Workers AI.

## AI usage

Every Claude and Workers AI answer reports its token counts, and the site adds them to a per-day, per-job, per-model total in the `xm_usage` table (`migrations-site/0008_usage.sql`, so run `npm run db:migrate:remote` before deploying). The **AI usage** table at the bottom of `/admin/stats` shows calls, input, cached input and output tokens for the last 7, 30 or 90 days, by job (new meme captions, image descriptions redone, voice rewrites, tag review, tag intros, tag consolidation, tag examples, tag embeddings). Workers AI models are the ones named `@cf/...`; embedding calls report no token count, so theirs is estimated at about one token per four characters. Tokens only: no prices, and no prompts or replies are stored. Retried and cut-off answers are counted too, because they were still used.

Ways the site keeps token use down:

- Captions put the instructions and the tag list first, identical for every meme in a run, and mark them for prompt caching, so later memes in a batch read them back at a fraction of the cost. Tags added earlier in the same run are sent after the cached part so they do not break it. Voice rewrites cache their instructions the same way.
- Tag intros and tag examples are simple writing and run on Workers AI (`WORKERS_AI_MODEL`), or on `CLAUDE_MODEL_LIGHT` when that is off; captions, rewrites, tag review and consolidation use `CLAUDE_MODEL`.
- Tag review and consolidation show Claude only the tags that matter, picked with Workers AI embeddings (see [Workers AI](#workers-ai)).
- When the Drive folder has not changed, the ten-minute check never calls Claude.

## Accessibility audit

`npm run a11y` builds a throwaway copy of the site with test data, opens every page in a real browser (light and dark mode, desktop and 320px phone width, text spacing loosened, and tabbing through by keyboard) and checks what a machine can check against WCAG 2.2 AA: language and title, landmarks, heading order, ids, alt text, accessible names, form labels, text contrast, control borders, link underlines, target size, reflow, skip link, visible focus, dialog naming and focus return. It exits 1 on any problem, so it can run in CI. It needs Playwright (`npm i -D playwright && npx playwright install chromium`; not a dependency of the site). It cannot judge whether alt text or link wording makes sense or how a screen reader sounds, so it complements trying the keyboard and a screen reader yourself. Run it after changing templates or styles. Text fields use `--field-line` for their borders so they keep 3:1 contrast against the page.

## Estimating earlier Claude usage

Usage tracking only counts calls made after it was deployed. To rebuild a rough picture of earlier hours from the database (memes created, rewrites proposed, tags reviewed), run this on your own computer, where wrangler is signed in:

```
npm run usage:estimate -- --hours 12 --until 2026-11-27T23:30:00Z
```

Set `--until` to the moment tracking was deployed so the estimate and the real counts do not overlap. Nothing is changed unless you add `--save`, which writes rows labelled "(estimated)" to the stats page; running it again replaces them. It counts calls from real records and multiplies by typical prompt sizes, so treat it as ballpark. It cannot see cache hits or retries, and tag intros and tag examples leave no timestamp, so they are left out.

## Alerts

`/admin/alerts` (the third admin tab) lists problems that would otherwise be silent, each with what usually causes it and numbered steps to fix it. The Admin badge and the tab show how many critical and warning alerts there are.

What it watches:

- **Scheduled jobs.** Each run of the Drive ingest and the daily tag upkeep records its outcome in `xm_job_run`. You get an alert when a job has stopped running (ingest: no run for 35 minutes; upkeep: over 27 hours) or keeps failing. The error text is matched to a cause and a fix (bad Claude key, no credit, wrong model name, Drive folder not shared, damaged service account key and so on).
- **Stuck files.** Memes that failed three times are listed with the reason, and "Retry stuck files" puts them back in the queue.
- **Claude account problems** (key rejected, out of credit, model not allowed, rate limiting) are rolled into one alert whichever job hit them.
- **Drive looks empty** while memes are published, usually a sharing mistake.
- **Contact form.** A message that could not be sent, or a wrong `TURNSTILE_SECRET`, is recorded in `xm_issue` and cleared when it works again.
- **Settings.** Missing API key, Drive settings, `SESSION_SECRET`, contact form settings, analytics tokens.
- **Claude use.** A day above three times the recent average, and the cheaper model quietly falling back to the main one.

Nothing is emailed: alerts are only shown here and as a count on the Admin badge and the Alerts tab, so check them when the badge shows a number. If Cloudflare itself stops running the Worker, nothing on the site can report it, so keep Cloudflare's own account notifications on.

Run `npm run db:migrate:remote` once to add the two tables.

## Search

Every page has a search box in the header, and `/search?q=…` shows the results (kept out of search engines and `robots.txt`). All the words must appear somewhere in a meme's title, description, alt text or tags, in any order; title and tag matches rank first, then newest. Matching topics appear above the results. The first 60 matches are shown.

It uses plain `LIKE` matching, not a full-text index, because D1 cannot export a database that contains full-text (virtual) tables and that would break backups. The cost is that each search reads every published meme row once (see `src/lib/search.js`). The words searched for are never stored or counted; the visit counts as a plain `/search` page view.

## Link previews (social share images)

Each meme page sets `og:image`, its size and type, `og:image:alt` and `twitter:card=summary_large_image`. With the Images binding on, `og:image` is `/og/<slug>.jpg`, a 1200×630 JPEG of the whole meme (scaled to fit, centered on the site's paper color, never cropped) made the first time it is requested, stored in R2 under `og/` and served from there afterwards, so each meme costs one image transformation. Without the binding, or if making a card fails, the original image is used. Hidden and removed memes have no card. Every other page uses `public/assets/og-card.png` (1200×630). That card, the favicon (`/favicon.ico`, `/assets/favicon.svg`), `/apple-touch-icon.png` and the manifest icons are drawn from the Beige Box colors and fonts by `npm run brand:images` (`scripts/brand-images.mjs`, needs Playwright); run it again if the theme changes.

After deploying, check a meme with the [Bluesky card validator](https://cards-dev.bsky.app/) or the Facebook Sharing Debugger. Networks cache previews, so a link already shared may keep its old picture for a while.

## Duplicate detection

Before Claude is asked about a new Drive file, the site checks whether it already has that meme (`src/lib/dupes.js`), so a copy never costs a caption or gets published twice.

- **Identical file** (same sha256): skipped automatically and listed under "Identical files skipped automatically" on `/admin/duplicates`, where "Add it anyway" overrides it.
- **Looks the same** (a resized or re-saved copy, a screenshot of it, or the same template with different words): held on `/admin/duplicates` beside the meme it resembles. "Not a duplicate, add it" lets it in on the next ingest run; "Skip it" drops it for good. Held files stay in Drive and are not downloaded again on every run. A "waiting for a duplicate check" alert appears on the Alerts tab.

How it works: each meme's original gets a sha256 and a 256-bit difference hash (the Images binding squeezes it to 17×16 pixels, which are read back as a tiny PNG; each bit says whether a pixel is brighter than its right-hand neighbour). Copies differ in a few bits, different pictures in about half. Files within 10 bits are held for review; set `DUP_DISTANCE` in wrangler.jsonc to change that (lower is stricter, higher catches more but asks you about more template variants). Near-blank pictures are only ever matched exactly. Without the Images binding only identical files are caught.

Memes added before this feature are fingerprinted 10 per ingest run in the background (the Duplicates tab says how many are left), then new files are compared with all of them. Run `npm run db:migrate:remote` once for the two new tables. The look-alike hash uses one small Images transformation per meme, once.

Not covered yet: a scan for duplicates already published on the site.

## Image delivery

- **Meme pages** no longer load the original, which can be many megabytes. With the Images binding on, the page offers WebP copies 800 and 1600 px wide (`/v/<width>/<file>`) in a `srcset`, so the browser picks one for its screen and pixel density. The original is still what the picture links to and what Download uses. Copies are made from the original the first time they are asked for (one Images transformation each, only for memes people open), stored in R2 under `v/`, and never enlarged. Memes 800 px wide or less, animated GIFs, and sites without the Images binding keep using the original. If making a copy fails, the original is sent.
- **Hiding a meme** moves its copies under `hidden/` with the original (and back when unhidden), so a hidden meme has no public copies. Browsers may keep a copy for up to a day, as before.
- **Grid thumbnails** are the 640 px WebP made at ingest. The first 6 tiles on a page load at once (the first 2 with priority) instead of lazily, which is what the page's largest image paint depends on; the rest stay lazy.
- Not done: AVIF (a smaller format, but it needs per-browser negotiation and costs more to make) and caching images at Cloudflare's edge (R2 reads are cheap at this size).

## Content Security Policy and security headers

Every page is sent with a Content Security Policy (`src/lib/security.js`):

- Scripts may only come from this site, so markup that slips onto a page (a comment, a title, the About editor) cannot run code. There are no inline scripts: the page settings are a JSON block that `site.js` reads. `/contact` alone also allows Cloudflare Turnstile.
- Pages cannot be framed, forms can only submit to this site, plugins and `<base>` tricks are off, and requests are upgraded to https.
- Connections go to this site and the engine9 login service (`DELEGATE_URL`). Fonts come from Google Fonts, as the privacy policy says.
- Styles may be inline, on purpose: the login widget injects a `<style>` into its shadow DOM and each tile sets its aspect ratio inline. Script is what the policy protects.

Also sent on pages: `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy` and `Strict-Transport-Security` (one year). Uploaded images are sent with their own locked-down policy, so opening one directly can do nothing but display it.

If something breaks after a deploy, set `CSP_MODE` to `"report-only"` in wrangler.jsonc (the browser then logs what it would have blocked, in its console, and blocks nothing) or `"off"`, and deploy. `npm run a11y` also fails on any CSP violation on the audited pages. If you add a new outside service (an embed, an analytics script), its address has to be added to the policy.

## Voice variety

The voice rations motifs the site has leaned on too often, and asks for outside references only when one fits a meme precisely. Three things steer variety on every caption and rewrite (`src/voice.js`):

- The **worn-out list** (`references/worn-out.json` in the voice repo, see [AI instructions](#ai-instructions)): the rationed motifs and the patterns that recognise them. Edit it when another motif wears thin.
- The **reference pool** (`references/shelf.csv` in the voice repo, a spreadsheet): shelves of shared references. Each call is shown five at random as possibilities, not requirements.
- `freshnessNote()`: each call also sees the ten newest memes (including ones captioned earlier in the same run) and is told not to echo them, and which worn motifs they already use. It is sent after the cached part of the prompt, so caching still works; it adds a few hundred input tokens per call.

On `/admin/rewrites`, **Freshen repetitive** proposes new text for memes whose title or description uses a worn motif, including ones already rewritten (never hand-edited ones). Nothing changes until you apply a proposal.

## AI instructions

The site voice and the system prompts for every AI job live in the `xm_prompt` table in D1 (`migrations-site/0015_prompts.sql`, `src/lib/prompts.js`), not in this repo. They come from two private folders inside `private/`, which git ignores.

**The voice** has one canonical copy: the private repo [raderm/xennial-voice](https://github.com/raderm/xennial-voice), which is also the Claude account skill `xennial-voice`. Clone it into `private/xennial-voice`:

```bash
git clone https://github.com/raderm/xennial-voice.git private/xennial-voice
```

The site builds three prompts from it (`scripts/voiceSource.js`):

| Key | Built from |
|---|---|
| `voice` | The part of `SKILL.md` between `<!-- site-voice:start -->` and `<!-- site-voice:end -->`, placed into other prompts as `{{voice}}`. At most 10,000 characters, since it's sent with every caption |
| `voice_worn_out` | `references/worn-out.json`: `[{ "label", "pattern", "flags" }]`. Each label must also appear in the marked section |
| `voice_reference_pool` | `references/shelf.csv`: one reference per row, with columns `shelf`, `item`, `sampled` (`no` keeps an item out) and `note`. Edit it in any spreadsheet app and save as CSV |

**The system prompts** are files in `private/prompts/`:

| File | Used for |
|---|---|
| `source-rules.md` | How to spot a meme's maker, placed in as `{{source_rules}}` |
| `caption.md` | Captioning new memes |
| `rewrite.md` | Voice rewrites |
| `tag-examples.md` | Tag example labels |
| `tag-consolidate.md` | Tag consolidation |
| `tag-upkeep.md` | Daily tag review and tag-page intros |
| `source-detect.md` | Looking at an image for its maker |
| `source-resolve.md` | Looking up a maker's site |

Prompt files can use `{{voice}}`, `{{source_rules}}`, `{{categories}}` (`id = Label; ...`) and `{{categories_list}}` (`id (Label), ...`).

```bash
npm run voice:check                        # are both folders there and usable?
npm run voice:publish                      # upload everything to production (no deploy needed),
                                           # then write private/xennial-voice.skill for your Claude account
npm run prompts:pull -- --remote           # download what production uses now (the voice goes to
                                           # private/prompts/from-site/, for comparing)
```

To change the voice: edit the voice repo and push it, run `npm run voice:publish`, then upload `private/xennial-voice.skill` to your Claude account.

A push takes effect within about five minutes. Until the prompts are uploaded, ingest stops before captioning anything (new files wait in Drive and are picked up once the prompts are there, without using up their retries), and the rewrite, tag and source jobs report what's missing. Tests use stand-ins from `test/fixtures/prompts.js`.

## The Listings (the daily crossword)

`/listings` is a 5x5 crossword every day, built from our vocabulary and clued in the voice. Everyone gets the same grid on the same day: the grid changes at midnight Eastern (New York time, so EST in winter and EDT in summer), wherever the player is.

How a grid gets there:

1. **Word lists.** `npm run voice:publish` uploads `references/grid-words.csv` and `listings/everyday-words.csv` from `private/xennial-voice` to R2 (`listings/` in the media bucket), along with the voice. Pull the voice repo first so they're current.
2. **Draft.** On `/admin/listings`, pick how many and press **Draft**. Your browser fills each grid from the word lists (the fill engine, `public/assets/listings/fill.js`, runs there, so the Worker's CPU limit never comes into it), then the server has Claude write the title, clues and blurbs, checks them and saves the grid as proposed: about 20 seconds a grid. From a terminal instead: `node scripts/listings.js draft --count 30 --site https://xennialmemes.com`, then `upload` (needs `ANTHROPIC_API_KEY` locally); `node scripts/listings.js fill --count 5` shows fills only, at no cost.
3. **Review** at `/admin/listings`: fix any clue or title in place, then approve each grid for a date or as a spare. The page shows the next two weeks and how many spares are ready. Approved grids with no date are spares: the daily cron gives today and tomorrow a spare if either has no grid.

**The on/off switch** is at the top of `/admin/listings`, and the game starts **off**. While it's off, the nav link and sitemap entry are hidden and `/listings` and its API refuse everyone but admins, so you can try grids first. The setting lives in `xm_state` (`listings_enabled`) and is cached for a minute per Worker instance; pages already in browser caches pick up the nav change within a few minutes. Members keep their streaks while it's off.

**Specials** are one-day editions with their own word list, words on the page and a 3x3 bonus grid. They're defined in `src/lib/listings/specials.js`; the first is the **Christmas Day Holiday Special**, with a "stocking stuffer" bonus. Its theme words are `listings/specials/christmas.csv` in the voice repo, uploaded to R2 by `npm run voice:publish`. To make one, pick "the Christmas Day special" in the Draft panel's "for" menu: your browser fills a 5x5 with at least three theme references (plain holiday words like SLED and NOG are glue) plus the 3x3 bonus, and Claude clues both a notch easier than usual. Review it like any grid, including the bonus clues. A special's grid can only be approved for its own day and is never used as a spare. On the day, the game page, its end card, the share text and the homepage strip all carry the special's name, and the bonus appears under the end card once the main grid is done.

**The homepage strip** sits above the topics on the first page of the homepage while the game is on and today has a grid: today's title, the tagline and a Play button. The homepage is cached for everyone, so `public/assets/listings-strip.js` reads the player's saved game from their browser and switches the strip to "partway through" or "solved", adds a member's streak and week, and saves a guest's win if they log in from it. A cached page from before midnight Eastern hides the strip.

How it works:

| Path | What it is |
| --- | --- |
| `public/assets/listings/patterns.js` | The usable 5x5 shapes (symmetric, every square checked, words of 3+ letters); `src/lib/listings/patterns.js` re-exports it |
| `public/assets/listings/fill.js` | The fill engine: at least three whole grid words per grid, plus at most two halves of split terms (RATS from MALLRATS, `part_of` in grid-words.csv; clued through the whole term); two grid words cross only if both are easy. In the browser files so the review page can run it; `src/lib/listings/fill.js` re-exports it |
| `src/lib/listings/clues.js` | The clue-writing prompt (allude, don't define) and its output format |
| `src/lib/listings/listing.js` | Checking, storing and serving grids; member streaks |
| `migrations-site/0016_listings.sql` | `xm_listing` (one grid per air date) and `xm_listing_play` (members' finished grids) |
| `public/assets/listings.js` | The game in the browser |
| `public/assets/listings-admin.js` | The review page and the on/off switch |
| `public/assets/listings-strip.js` | The homepage strip's played and solved states |
| `src/lib/listings/specials.js` | The specials (Christmas Day): dates, words on the page, clue note |

**Play stats** are on `/admin/stats` under The Listings, from the same cookie-free Analytics Engine data as the rest of the stats (your own plays left out). The game's API writes one data point per action: a grid opened, each hint (straight clue, tracking, rewind, eject), a wrong finished grid, a solve (with its time) or a give-up. Each grid gets a row: plays, solves, solve rate beside its weekday's target from the design (Mon 90%, Tue–Wed 80–85%, Thu–Fri 70–75%, Sat 60–70%), average solve time, give-ups and hints. A win saved after a guest logs in is not counted twice.

**Meme links on the end card** go only where the site has memes: a topic whose name is the grid word or its shelf item, else a search for the shelf item's key words that finds something, else a search for the answer as a whole word. Otherwise the word gets no link. Searching reads every meme, so a grid's links are worked out on its first finish, saved with it, and refreshed after a week.

The answers never reach the browser until a grid is finished: the page asks `/api/site/listings/*` to check a word, reveal a square or word, and check the finished grid. Guests keep progress in their browser; members' wins and streaks are saved, and a guest who logs in after solving has the win saved then. Members can also play past grids.

## News

`/news` lists weekly roundups of what the owner saved to [Readwise Reader](https://readwise.io/read); each week has its own page at `/news/<YYYY-MM-DD>` (the Friday it ends on) and the feed is `/news/feed.xml`. A post is an executive summary of the week plus a link and a short summary for each saved article or thread. Anything tagged `private` in Reader is left out.

How a week gets published:

```
Friday morning ──► scheduled Claude task ──► Readwise MCP: the week's saves
                         │
                         └─► writes content/news/<date>.json, pushes to main
                                         │
                   GitHub Action "Publish news" ──► POST /api/site/admin/news ──► D1 (xm_news)
```

- **How posts are written** lives in [`content/news/WEEKLY.md`](content/news/WEEKLY.md): which saves count, the summary rules (article preview text only when it is a complete summary of 15 words or fewer, otherwise two sentences of our own), the executive summary's tone and 300-word cap, and the copyright limits. Edit that file to change what next week's task does.
- **The site checks every post** (`src/lib/news.js`): http(s) links only, lengths, the 300-word cap. All text is escaped when shown, so a post can't carry markup.
- **Gift links are kept** as saved, so readers get past paywalls while the gift lasts.
- **Fix a week** by editing its JSON file and pushing; the post is replaced. `npm run news:check` validates the files without publishing; `npm run news:publish -- content/news/<date>.json` publishes by hand.
- **Take one down** with `DELETE /api/site/admin/news/<date>` (admin key or News key), then delete the file.

One-time setup:

```bash
npm run db:migrate:remote                       # adds xm_news
openssl rand -hex 32                            # make a key, then use it in both places below
npx wrangler secret put NEWS_PUBLISH_KEY        # the Worker accepts it for News only
gh secret set NEWS_PUBLISH_KEY                  # the GitHub Action sends it
npm run deploy
gh workflow run "Publish news"                  # publishes the files already in content/news/
```

The News key can only publish or remove News posts; the Action never holds the full admin key and cannot deploy.

### Bluesky beside the News listing

`/news` also shows the owner's Bluesky profile (with a **Follow on Bluesky** link) and their five latest posts, set by the `BLUESKY_HANDLE` var in `wrangler.jsonc` (remove it to turn the sidebar off). Code: `src/lib/bluesky.js`.

- **Which posts:** the handle's own top-level posts, newest first. Reposts, replies and other people's posts are skipped. Quoted posts and link cards show as small boxes. Pictures come right after the post text (above a quoted post, as on Bluesky) and show with their alt text (one shown whole, two to four in a grid of squares), and a video shows its poster with a play mark; either opens the post on Bluesky.
- **No embed script.** The Worker reads Bluesky's public API (no login or key) and renders plain HTML, so visitors' browsers never contact Bluesky and the Content Security Policy needs no change. The profile picture is copied once into R2 at 128 px and served from `/news/bluesky/<id>.webp`, and post pictures and video posters at up to 640 px wide from `/news/bluesky/img/<id>.webp`, like the News thumbnails. Those addresses only serve pictures the stored profile and posts name, and only from Bluesky's own hosts (`cdn.bsky.app`, `video.bsky.app`).
- **Caching:** the fetched profile and posts are kept in R2 (`bluesky/feed.json`) and refreshed at most every 10 minutes, when `/news` is next opened. If Bluesky can't be reached, the last copy is shown for up to a week; after that, or with nothing stored, the page shows without the sidebar.
- On narrow screens the sidebar moves below the list of weeks.
