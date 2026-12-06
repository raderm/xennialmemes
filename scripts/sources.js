#!/usr/bin/env node
/*
  Find who made the memes that were on the site before source links existed,
  instead of pressing "Find sources" on /admin/sources over and over. Each
  batch reads alt text first and looks at the image only when the text names
  no one. Memes from sources already in the registry are credited at once;
  new names are looked up after the next Drive check and wait for review.

    node scripts/sources.js https://xennialmemes.com        # check every meme not yet checked
    node scripts/sources.js https://xennialmemes.com 50     # stop after about 50

  Uses E9_ADMIN_API_KEY from .env (written by `npx e9core setup`).
*/
import { readFileSync, existsSync } from 'node:fs';

const [base = 'http://localhost:8787', max = ''] = process.argv.slice(2);

let key = process.env.E9_ADMIN_API_KEY;
if (!key && existsSync('.env')) {
  const line = readFileSync('.env', 'utf8')
    .split('\n')
    .find((l) => l.startsWith('E9_ADMIN_API_KEY='));
  key = line?.slice('E9_ADMIN_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
}
if (!key) {
  console.error('E9_ADMIN_API_KEY not found. Run `npx e9core setup` first, or export it.');
  process.exit(1);
}

const limit = max ? Number(max) : Infinity;
let total = 0;
let found = 0;
while (total < limit) {
  const url = new URL('/api/site/admin/sources/scan', base);
  url.searchParams.set('limit', String(Math.min(10, limit - total)));
  const res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`Stopped: ${body.error || `HTTP ${res.status}`}`);
    process.exit(1);
  }
  total += body.scanned + body.failed.length;
  found += body.found;
  for (const f of body.failed) console.warn(`  meme ${f.id} failed: ${f.error}`);
  console.log(`${found} makers found so far · ${body.counts.applied} credited · ${body.counts.pending} waiting for lookup · ${body.counts.remaining} not checked`);
  if (!body.counts.remaining || body.scanned + body.failed.length === 0) break;
}
console.log(`Done. New names are looked up after each Drive check; review them at ${new URL('/admin/sources', base)}`);
