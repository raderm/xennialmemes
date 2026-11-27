#!/usr/bin/env node
/*
  Cut down the tag list: every tag used by only one meme is folded into a
  broader tag (existing or new) or dropped. Two steps, so you can read and
  edit the plan before anything changes.

    node scripts/tags-consolidate.js plan  https://xennialmemes.com            # writes tag-plan.json, changes nothing
    node scripts/tags-consolidate.js apply https://xennialmemes.com [file]     # applies it (default tag-plan.json)

  In tag-plan.json you can rename a new tag's "label" or "description", move
  slugs between groups, delete a group (its tags are then left alone), or move
  a slug to "drop". Old /tag/<slug> addresses redirect to the tag they were
  folded into. Uses E9_ADMIN_API_KEY from .env.
*/
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { mergePlans } from '../src/ingest/consolidate.js';

const [mode, base = 'http://localhost:8787', file = 'tag-plan.json'] = process.argv.slice(2);
if (!['plan', 'apply'].includes(mode)) {
  console.error('Usage: node scripts/tags-consolidate.js plan|apply <site url> [plan file]');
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

async function post(path, body) {
  const res = await fetch(new URL(`/api/site/admin/tags/consolidate/${path}`, base), {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`Stopped: ${out.error || `HTTP ${res.status}`}`);
    process.exit(1);
  }
  return out;
}

if (mode === 'plan') {
  // Claude plans about 100 tags per request; later batches see the new tags proposed so far.
  const parts = [];
  let offset = 0;
  while (offset !== null) {
    const proposed = parts.flatMap((p) => p.groups.filter((g) => !g.existing_target).map((g) => ({ label: g.label, category: g.category })));
    const part = await post('plan', { offset, proposed });
    parts.push(part);
    const done = part.next ?? part.singles;
    console.log(`Planned ${done} of ${part.singles} single-meme tags`);
    offset = part.next;
  }
  const plan = mergePlans(parts);
  writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
  console.log(`\n${plan.singles} single-meme tags -> ${plan.groups.length} groups, ${plan.drop.length} dropped\n`);
  for (const g of plan.groups) {
    const name = g.existing_target ? `${g.existing_target} (existing)` : `NEW "${g.label}" [${g.category}]`;
    console.log(`${name}\n    ${g.posts.map((p) => `${p.tag} ("${p.title}")`).join('\n    ')}`);
  }
  if (plan.drop.length) console.log(`\nDropped: ${plan.drop.join(', ')}`);
  for (const p of plan.problems) console.warn(`\nNote: ${p}`);
  console.log(`\nWrote ${file}. Edit it if you like, then run: node scripts/tags-consolidate.js apply ${base} ${file}`);
} else {
  const plan = JSON.parse(readFileSync(file, 'utf8'));
  // The site applies about 60 changes per request, so send the plan in parts.
  const parts = [];
  let part = { groups: [], drop: [] };
  let size = 0;
  const flush = () => {
    if (part.groups.length || part.drop.length) parts.push(part);
    part = { groups: [], drop: [] };
    size = 0;
  };
  for (const g of plan.groups || []) {
    for (let i = 0; i < g.fold.length; i += 40) {
      const piece = { ...g, fold: g.fold.slice(i, i + 40) };
      delete piece.posts;
      if (size + piece.fold.length + 1 > 60) flush();
      part.groups.push(piece);
      size += piece.fold.length + 1;
    }
  }
  for (const slug of plan.drop || []) {
    if (size + 1 > 60) flush();
    part.drop.push(slug);
    size += 1;
  }
  flush();
  const total = { folded: 0, created: [], dropped: 0, kept: [], skipped: [] };
  for (const [i, p] of parts.entries()) {
    const r = await post('apply', p);
    total.folded += r.folded;
    total.dropped += r.dropped;
    for (const k of ['created', 'kept', 'skipped']) total[k].push(...r[k]);
    console.log(`part ${i + 1}/${parts.length} done`);
  }
  console.log(`\nFolded ${total.folded} tags into ${total.created.length} new and some existing tags, dropped ${total.dropped}.`);
  if (total.kept.length) console.log(`Kept (their meme would have had no tags): ${total.kept.join(', ')}`);
  if (total.skipped.length) console.log(`Skipped (no longer single-meme tags or target missing): ${total.skipped.join(', ')}`);
  console.log('Done. Reload the Topics page.');
}
