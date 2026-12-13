#!/usr/bin/env node
/*
  Build grids for The Listings: fill, clue, check, and send for review.

    node scripts/listings.js draft [--count 30] [--site https://xennialmemes.com] [--seed 42] [--out listings-draft.json]
        Fills --count 5x5 grids from the word lists in private/xennial-voice,
        has Claude write a title, voice and straight clues and blurbs for each,
        checks them, and writes them to --out for you to look over.
        With --site, grid words already used in grids on the site are left out.

    node scripts/listings.js upload listings-draft.json --site https://xennialmemes.com
        Sends the drafted grids to the site as proposed. Nothing goes live
        until you approve and date each one at /admin/listings.

    node scripts/listings.js fill [--count 5] [--seed 42]
        Fills grids only (no Claude call, no cost) and prints them: a quick
        look at what the word lists produce.

  Needs ANTHROPIC_API_KEY (draft) and E9_ADMIN_API_KEY (--site, upload), from
  .env or the environment. CLAUDE_MODEL picks the model.
*/
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCsv, siteVoiceFrom } from './voiceSource.js';
import { buildLexicon, bestFills, rng } from '../src/lib/listings/fill.js';
import { patternsFor } from '../src/lib/listings/patterns.js';
import { CLUE_TOOL, cluePrompt, toListing } from '../src/lib/listings/clues.js';
import { lintClues, normalizeListing } from '../src/lib/listings/listing.js';
import { DEFAULT_MODEL, callTool } from '../src/ingest/claude.js';

const args = process.argv.slice(2);
const command = args[0];
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const VOICE = opt('voice', 'private/xennial-voice');

function envValue(name) {
  if (process.env[name]) return process.env[name];
  if (!existsSync('.env')) return '';
  const line = readFileSync('.env', 'utf8')
    .split('\n')
    .find((l) => l.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).trim().replace(/^["']|["']$/g, '') : '';
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function csvRows(path) {
  if (!existsSync(path)) fail(`Missing ${path}. Clone the voice repo: git clone https://github.com/raderm/xennial-voice.git ${VOICE}`);
  const [head, ...rows] = parseCsv(readFileSync(path, 'utf8'));
  return rows.map((r) => Object.fromEntries(head.map((k, i) => [k, r[i] ?? ''])));
}

function wordLists() {
  const grid = csvRows(join(VOICE, 'references/grid-words.csv'))
    .filter((r) => r.sampled === 'yes')
    .map((r) => ({ entry: r.entry, quality: Number(r.quality), ours: true, from: r.from }));
  const everyday = csvRows(join(VOICE, 'listings/everyday-words.csv')).map((r) => ({ entry: r.entry, quality: Number(r.quality) }));
  return [...grid, ...everyday];
}

async function site(path, init = {}) {
  const base = opt('site');
  const key = envValue('E9_ADMIN_API_KEY');
  if (!key) fail('E9_ADMIN_API_KEY not found. Run `npx e9core setup` first, or export it.');
  const res = await fetch(new URL(path, base), {
    ...init,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(init.headers || {}) }
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 400) fail(`${path}: ${body.error || `HTTP ${res.status}`}`);
  return body;
}

/** Grid words in grids already on the site (any status but retired). */
async function usedOnSite() {
  if (!opt('site')) return [];
  const { listings } = await site('/api/site/admin/listings');
  return listings.flatMap((l) => Object.keys(l.blurbs || {}));
}

/** Fill `count` grids, never reusing a grid word across them (or from `exclude`). */
function fillMany(entries, count, seed, exclude) {
  const used = new Set(exclude);
  const random = rng(seed);
  const fills = [];
  for (let i = 0; i < count; i++) {
    const lexicon = buildLexicon(entries, { exclude: [...used] });
    const [best] = bestFills(lexicon, { patterns: patternsFor(5), random, attempts: 15, keep: 1 });
    if (!best) {
      console.warn(`  grid ${i + 1}: no fill found, skipped`);
      continue;
    }
    for (const w of best.words) if (w.ours) used.add(w.word);
    fills.push(best);
  }
  return fills;
}

const show = (fill) =>
  `${fill.rows.join('  ')}   ${fill.words
    .map((w) => (w.ours ? `*${w.word}` : w.word))
    .join(' ')}`;

if (command === 'fill') {
  const count = Number(opt('count', 5));
  const t = Date.now();
  const fills = fillMany(wordLists(), count, Number(opt('seed', Date.now() % 1e9)), []);
  for (const f of fills) console.log(show(f));
  console.log(`${fills.length} of ${count} filled in ${((Date.now() - t) / 1000).toFixed(1)} s (* = our grid words)`);
} else if (command === 'draft') {
  const apiKey = envValue('ANTHROPIC_API_KEY');
  if (!apiKey) fail('ANTHROPIC_API_KEY not found in .env or the environment.');
  const model = envValue('CLAUDE_MODEL') || DEFAULT_MODEL;
  const count = Number(opt('count', 30));
  const out = opt('out', 'listings-draft.json');
  const siteVoice = siteVoiceFrom(readFileSync(join(VOICE, 'SKILL.md'), 'utf8'));
  const worn = JSON.parse(readFileSync(join(VOICE, 'references/worn-out.json'), 'utf8'));
  const exclude = await usedOnSite();
  if (exclude.length) console.log(`Leaving out ${exclude.length} grid words already used on the site.`);
  const fills = fillMany(wordLists(), count, Number(opt('seed', Date.now() % 1e9)), exclude);
  console.log(`Filled ${fills.length} grids. Writing clues with ${model}...`);
  const drafts = [];
  for (const [i, fill] of fills.entries()) {
    const { system, content, words } = cluePrompt(fill, siteVoice);
    let listing = null;
    let error = null;
    for (let attempt = 1; attempt <= 2 && !listing; attempt++) {
      try {
        const drafted = await callTool({ apiKey, model, system, content, tool: CLUE_TOOL, maxTokens: 3000, cache: true });
        const result = normalizeListing(toListing(fill, drafted, words));
        if (result.error) error = result.error;
        else listing = result.listing;
      } catch (err) {
        error = err.message;
      }
    }
    if (!listing) {
      console.warn(`  grid ${i + 1}: ${error}; skipped`);
      continue;
    }
    const notes = lintClues(listing, worn);
    drafts.push({ ...listing, notes });
    console.log(`  ${i + 1}. ${listing.title}${notes.length ? `  (${notes.length} note${notes.length > 1 ? 's' : ''})` : ''}`);
  }
  writeFileSync(out, JSON.stringify({ listings: drafts }, null, 2));
  console.log(`Wrote ${drafts.length} grids to ${out}. Look them over, then: node scripts/listings.js upload ${out} --site <url>`);
} else if (command === 'upload') {
  const file = args[1];
  if (!file || !existsSync(file)) fail('Usage: node scripts/listings.js upload <file> --site <url>');
  if (!opt('site')) fail('Pass --site, e.g. --site https://xennialmemes.com');
  const body = await site('/api/site/admin/listings', { method: 'POST', body: readFileSync(file, 'utf8') });
  for (const r of body.refused || []) console.warn(`  grid ${r.index + 1} refused: ${r.error}`);
  console.log(`${(body.saved || []).length} grids waiting for review at ${new URL('/admin/listings', opt('site'))}`);
} else {
  fail('Usage: node scripts/listings.js fill|draft|upload ... (see the top of this file)');
}
