#!/usr/bin/env node
/*
  Redo image descriptions that were cut off at 420 characters. Without --run it
  only reports how many there are and roughly the tokens needed.

    node scripts/redescribe.js https://xennialmemes.com             # count and estimate
    node scripts/redescribe.js https://xennialmemes.com --run       # redo them all
    node scripts/redescribe.js https://xennialmemes.com --run 10    # stop after about 10

  Only the image description changes. Safe to stop and run again.
  Uses E9_ADMIN_API_KEY from .env (written by `npx e9core setup`).
*/
import { readFileSync, existsSync } from 'node:fs';

const args = process.argv.slice(2);
const run = args.includes('--run');
const [base = 'http://localhost:8787', max = ''] = args.filter((a) => a !== '--run');
const limit = max ? Number(max) : Infinity;
if (!(limit > 0)) {
  console.error(`"${max}" is not a number of memes.`);
  process.exit(1);
}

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

async function call(method, params = {}) {
  const url = new URL('/api/site/admin/redescribe', base);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, String(v));
  const res = await fetch(url, { method, headers: { authorization: `Bearer ${key}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`Stopped: ${body.error || `HTTP ${res.status}`}`);
    process.exit(1);
  }
  return body;
}

const nf = new Intl.NumberFormat('en-US');
const plan = await call('GET');
console.log(`${plan.remaining} cut-off descriptions: about ${nf.format(plan.input_tokens)} input and ${nf.format(plan.output_tokens)} output tokens to redo them all.`);
if (!run) {
  if (plan.remaining) console.log('Nothing was changed. Add --run to redo them.');
  process.exit(0);
}

let updated = 0;
let failed = 0;
let before = 0;
while (updated + failed < limit) {
  const body = await call('POST', { limit: Math.min(5, limit - updated - failed), before });
  updated += body.updated.length;
  failed += body.failed.length;
  for (const p of body.updated) console.log(`  /p/${p.slug}: ${p.length} characters`);
  for (const f of body.failed) console.warn(`  /p/${f.slug} failed: ${f.error}`);
  console.log(`${body.remaining} left`);
  if (!body.next) break;
  before = body.next;
}
console.log(`Done: ${updated} redone${failed ? `, ${failed} failed (run it again to retry them)` : ''}.`);
