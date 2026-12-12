#!/usr/bin/env node
/*
  Upload or download the AI instructions (the site voice and the system
  prompts). They live in the xm_prompt table in D1, not in this repo; see
  src/lib/prompts.js for the keys and placeholders.

    npm run prompts:check                      # check the files in private/prompts
    npm run prompts:push -- --remote           # upload them to production D1
    npm run prompts:push                       # upload them to the local database (npm run dev)
    npm run prompts:pull -- --remote           # download what production uses into private/prompts
    npm run prompts:pull -- --remote --force   # ...replacing files that differ

  Add --dir <folder> to use a folder other than private/prompts (which is
  gitignored). Pushing replaces only the keys it uploads, and checks every
  file first: nothing is uploaded unless all of them are usable. The site
  picks up a push within about five minutes, with no deploy.
*/
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PROMPT_FILES, PROMPT_KEYS, checkPrompts } from '../src/lib/prompts.js';

const args = process.argv.slice(2);
const command = args[0];
const where = args.includes('--remote') ? '--remote' : '--local';
const force = args.includes('--force');
const dirFlag = args.indexOf('--dir');
const dir = dirFlag >= 0 ? args[dirFlag + 1] : 'private/prompts';
const config = readFileSync('wrangler.jsonc', 'utf8');
const database = config.match(/"database_name"\s*:\s*"([^"]+)"/)?.[1] || 'engine9';

function readFolder() {
  if (!existsSync(dir)) fail(`No folder ${dir}. Put the prompt files there, or pass --dir <folder>.`);
  const bodies = {};
  for (const key of PROMPT_KEYS) {
    const file = join(dir, PROMPT_FILES[key]);
    if (existsSync(file)) bodies[key] = readFileSync(file, 'utf8').replace(/\s+$/, '');
  }
  return bodies;
}

function check() {
  const bodies = readFolder();
  const problems = checkPrompts(bodies);
  if (problems.length) fail(`Not usable yet:\n- ${problems.join('\n- ')}`);
  return bodies;
}

function wrangler(extra) {
  const run = spawnSync('npx', ['wrangler', 'd1', 'execute', database, where, ...extra], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] });
  if (run.status !== 0) fail(`wrangler failed${run.stdout ? `:\n${run.stdout}` : ''}`);
  return run.stdout;
}

const sql = (text) => `'${String(text).replace(/'/g, "''")}'`;

function push() {
  const bodies = check();
  const statements = PROMPT_KEYS.map(
    (key) =>
      `INSERT INTO xm_prompt (key, body, updated_at) VALUES (${sql(key)}, ${sql(bodies[key])}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at;`
  );
  const tmp = mkdtempSync(join(tmpdir(), 'xm-prompts-'));
  const file = join(tmp, 'prompts.sql');
  try {
    writeFileSync(file, `${statements.join('\n')}\n`);
    console.log(`Uploading ${PROMPT_KEYS.length} prompts from ${dir} to ${database} (${where.slice(2)})`);
    wrangler(['--file', file]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log('Done. The site uses them within about five minutes.');
}

function pull() {
  const out = wrangler(['--json', '--command', 'SELECT key, body FROM xm_prompt']);
  const rows = JSON.parse(out.slice(out.indexOf('[')))?.[0]?.results || [];
  if (!rows.length) fail(`No prompts in ${database} (${where.slice(2)}) yet.`);
  mkdirSync(dir, { recursive: true });
  const skipped = [];
  for (const { key, body } of rows) {
    const name = PROMPT_FILES[key] || `${key}.txt`;
    const file = join(dir, name);
    const text = `${body}\n`;
    if (existsSync(file) && readFileSync(file, 'utf8') !== text && !force) {
      skipped.push(name);
      continue;
    }
    writeFileSync(file, text);
  }
  console.log(`Downloaded ${rows.length - skipped.length} prompts to ${dir}.`);
  if (skipped.length) console.log(`Kept your local copies of ${skipped.join(', ')} (they differ). Add --force to replace them.`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (command === 'check') {
  check();
  console.log(`All ${PROMPT_KEYS.length} prompts in ${dir} are usable.`);
} else if (command === 'push') push();
else if (command === 'pull') pull();
else fail('Usage: node scripts/prompts.js check|push|pull [--remote] [--dir <folder>] [--force]');
