# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
Xennials (born roughly 1977–1983: an analog childhood, a digital adulthood), visiting mostly to browse for a nostalgia hit: a laugh of recognition in a short scroll. Two other jobs matter nearly as much: sharing a meme with friends (group chats, Facebook, Reddit, Bluesky) and arriving from a search for a specific reference (a show, toy, game or gadget). Members can log in to save favorites and comment.

## Product Purpose
xennialmemes.com is a Tumblr-style mosaic of memes about Xennial life. New memes are added by dropping an image into a Google Drive folder; the site publishes them automatically. Success is a visitor who recognizes something, stays to browse, and shares or saves what they found.

## Positioning
Every meme is explained and findable. Each one has a title and description in a Xennial voice, alt text that describes the picture and transcribes its words, and topic tags (shows, toys, games, tech, school days and more) that link related memes together. A general meme feed has no such curation or topic browsing.

## Operating Context
- Memes arrive from a Google Drive folder every 10 minutes; Claude writes the alt text, title, description, file name and tags.
- Visitors browse a mosaic home page with infinite scroll, a Topics index, tag pages, and one page per meme with "More like this".
- The site owner is the only admin. Admin tools (edit a meme's text and tags, hide a meme, review voice rewrites at `/admin/rewrites`) appear only when logged in as an admin.
- Share buttons: Bluesky, Reddit, a phone share sheet and Copy link.

## Capabilities and Constraints
- Runs as one Cloudflare Worker with D1 (database) and R2 (images). It is on the free D1 plan, so pages must stay cheap to serve: avoid anything that adds database reads per view.
- Pages are server-rendered HTML in `src/site/render.js` with plain CSS and JS in `public/assets/`. No front-end framework; the stack stays as it is.
- Login is engine9 (delegate); favorites and comments need it.
- Terminology: "memes", "Topics" (tags), "favorites".

## Brand Commitments
- The name is "Xennial Memes", shown as a text wordmark today.
- The site voice (dry, self-aware, specific, "we" not "they") is stored in D1 with the other AI instructions, not in this repo. Interface copy should keep it.
- Page addresses (`/p/<slug>`) and image addresses (`/i/<file>`) must not change, so search rankings and shared links keep working.
- Core features stay: the mosaic grid, Topics and tag pages, favorites, comments, login, the Admin tools and the share buttons.

## Evidence on Hand
- Real memes, tags and descriptions in the live site's database. No testimonials, press, usage numbers or customer logos exist; future work must not invent them.
- No logo mark exists beyond the text wordmark.

## Product Principles
1. The meme is the content. The interface exists to get a visitor from one meme to the next with as little in the way as possible.
2. Recognition beats explanation: the page assumes the visitor was there, and never explains the reference to an outsider.
3. Findable and shareable: topics, related memes and share actions are part of the product, not extras.
4. Keep the explanations visible and honest: alt text describes, titles and descriptions carry the voice.
5. Cheap to serve: design choices must not add database work per page view.

## Accessibility & Inclusion
Every meme has alt text that describes the image and transcribes its words; this must stay literal and plain (the voice applies to titles and descriptions only). No other specific standard has been set.
