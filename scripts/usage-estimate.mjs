#!/usr/bin/env node
/*
  A rough estimate of Claude token use from before usage tracking existed,
  rebuilt from the database (memes created, rewrites proposed, tags reviewed).
  It reads your real D1 database through wrangler and changes nothing unless
  you add --save.

    node scripts/usage-estimate.mjs                          # the last 12 hours, remote database
    node scripts/usage-estimate.mjs --hours 24
    node scripts/usage-estimate.mjs --until 2026-11-27T23:30:00Z   # stop where real tracking begins
    node scripts/usage-estimate.mjs --save                   # also write the estimate to the stats page
    node scripts/usage-estimate.mjs --local                  # the local dev database

  Give --until the moment tracking was deployed, so the estimate and the real
  counts do not overlap. Estimates are saved under their own "(estimated)" rows
  and re-running --save replaces them instead of adding to them.
*/
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { BLIND_SPOTS, estimateUsage, evidenceQueries } from '../src/lib/usageEstimate.js';
import { JOBS } from '../src/lib/usage.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const where = flag('local') ? '--local' : '--remote';
const hours = Number(value('hours', 12));
const until = value('until', new Date().toISOString().replace(/\.\d+Z$/, 'Z'));
if (!(hours > 0 && hours <= 24 * 14)) {
  console.error('--hours must be between 1 and 336');
  process.exit(1);
}
const since = new Date(new Date(until).getTime() - hours * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
const database = readFileSync('wrangler.jsonc', 'utf8').match(/"database_name"\s*:\s*"([^"]+)"/)?.[1] || 'engine9';

function d1(sql) {
  const run = spawnSync('npx', ['wrangler', 'd1', 'execute', database, where, '--json', '--command', sql], { encoding: 'utf8' });
  if (run.status !== 0) {
    console.error(run.stderr || run.stdout);
    process.exit(run.status || 1);
  }
  const start = run.stdout.indexOf('[');
  return JSON.parse(run.stdout.slice(start))[0]?.results || [];
}

const queries = evidenceQueries(since, until);
const evidence = {};
for (const [name, sql] of Object.entries(queries)) evidence[name] = d1(sql);
const jobs = estimateUsage(evidence);

const nf = new Intl.NumberFormat('en-US');
console.log(`Estimated Claude use, ${since} to ${until} (${hours} hours)\n`);
if (!jobs.length) console.log('No memes, rewrites or tag reviews were recorded in that window.');
for (const j of jobs) {
  console.log(`${JOBS[j.job] || j.job}\n  ${nf.format(j.calls)} calls, about ${nf.format(j.input)} input and ${nf.format(j.output)} output tokens\n  basis: ${j.basis}\n`);
}
if (jobs.length) {
  const total = jobs.reduce((t, j) => ({ calls: t.calls + j.calls, input: t.input + j.input, output: t.output + j.output }), { calls: 0, input: 0, output: 0 });
  console.log(`Total: ${nf.format(total.calls)} calls, about ${nf.format(total.input)} input and ${nf.format(total.output)} output tokens\n`);
}
console.log('What this cannot see:');
for (const b of BLIND_SPOTS) console.log(`  - ${b}`);

if (flag('save') && jobs.length) {
  const day = until.slice(0, 10);
  const sql = jobs
    .map(
      (j) =>
        `INSERT INTO xm_usage (day, job, model, calls, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens) VALUES ('${day}', '${j.job}', 'estimate', ${j.calls}, ${j.input}, ${j.output}, 0, 0) ` +
        `ON CONFLICT (day, job, model) DO UPDATE SET calls = excluded.calls, input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens`
    )
    .join('; ');
  d1(sql);
  console.log(`\nSaved ${jobs.length} estimated row${jobs.length === 1 ? '' : 's'} for ${day}. They appear on /admin/stats as "(estimated)".`);
} else if (jobs.length) {
  console.log('\nNothing was saved. Add --save to show these on the stats page.');
}
