#!/usr/bin/env node
/*
  Give each tag a short example to show on chips and topic lists, like
  "Time out!" for Saved by the Bell. The tag's page keeps its plain name for
  search. Two steps, so you can read and edit the list before anything changes.

    node scripts/tags-examples.js plan  https://xennialmemes.com            # writes tag-examples.json, changes nothing
    node scripts/tags-examples.js apply https://xennialmemes.com [file]     # saves it (default tag-examples.json)

  In the file, change any "example" you don't like; an empty "" makes that tag
  show its name again. Run `npm run db:migrate:remote` first (adds the table).
  Uses E9_ADMIN_API_KEY from .env.
*/
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const [mode, base = 'http://localhost:8787', file = 'tag-examples.json'] = process.argv.slice(2);
if (!['plan', 'apply'].includes(mode)) {
  console.error('Usage: node scripts/tags-examples.js plan|apply <site url> [file]');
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
  const res = await fetch(new URL(`/api/site/admin/tags/examples/${path}`, base), {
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
  const proposals = [];
  const problems = [];
  let offset = 0;
  while (offset !== null) {
    const part = await post('plan', { offset, taken: proposals.map((p) => p.example).filter(Boolean) });
    proposals.push(...part.proposals);
    problems.push(...part.problems);
    offset = part.next;
    console.log(`Planned ${proposals.length} of ${part.total} tags`);
  }
  writeFileSync(file, `${JSON.stringify({ proposals, problems }, null, 2)}\n`);
  const width = Math.max(...proposals.map((p) => p.label.length), 4);
  console.log(`\n${'Tag'.padEnd(width)}  Example`);
  for (const p of proposals) console.log(`${p.label.padEnd(width)}  ${p.example || '(keeps its name)'}`);
  for (const p of problems) console.warn(`Note: ${p}`);
  console.log(`\nWrote ${file}. Edit any "example" you want to change, then: node scripts/tags-examples.js apply ${base} ${file}`);
} else {
  const { proposals } = JSON.parse(readFileSync(file, 'utf8'));
  const items = proposals.map((p) => ({ tag: p.tag, example: p.example }));
  let saved = 0;
  for (let i = 0; i < items.length; i += 100) {
    saved += (await post('apply', { examples: items.slice(i, i + 100) })).saved;
    console.log(`Saved ${Math.min(i + 100, items.length)} of ${items.length}`);
  }
  console.log(`Done: ${saved} tags updated. Reload the site (pages cache for about a minute).`);
}
