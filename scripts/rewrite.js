#!/usr/bin/env node
/*
  Have Claude propose voice rewrites for many memes at once, instead of
  pressing "Propose 5 more" on /admin/rewrites. Nothing on the site changes:
  proposals still wait for review on that page.

    node scripts/rewrite.js https://xennialmemes.com        # propose for every meme not yet done
    node scripts/rewrite.js https://xennialmemes.com 50     # stop after about 50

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
while (total < limit) {
  const url = new URL('/api/site/admin/rewrites/generate', base);
  url.searchParams.set('limit', String(Math.min(10, limit - total)));
  const res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`Stopped: ${body.error || `HTTP ${res.status}`}`);
    process.exit(1);
  }
  total += body.proposed + body.failed.length;
  for (const f of body.failed) console.warn(`  meme ${f.id} failed: ${f.error}`);
  console.log(`${body.counts.proposed} waiting for review, ${body.counts.remaining} not started`);
  if (!body.counts.remaining || body.proposed + body.failed.length === 0) break;
}
console.log(`Done. Review them at ${new URL('/admin/rewrites', base)}`);
