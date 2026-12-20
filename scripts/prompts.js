#!/usr/bin/env node
/*
  Check, upload or download the AI instructions. They live in the xm_prompt
  table in D1, not in this repo (src/lib/prompts.js has the keys and
  placeholders). They come from two private folders, both gitignored:

    private/xennial-voice/  the voice: a clone of the private repo
                            raderm/xennial-voice, which is also the Claude
                            account skill (scripts/voiceSource.js)
    private/prompts/        the system prompts for each AI job

    npm run voice:check       check both folders
    npm run voice:publish     upload everything to production, then write
                              private/xennial-voice.skill for your Claude account.
                              Also uploads The Listings' word lists
                              (references/grid-words.csv, listings/everyday-words.csv,
                              listings/specials/*.csv) to R2, where /admin/listings fills grids from them.
    npm run prompts:push      upload to the local database (npm run dev)
    npm run prompts:pull -- --remote   download what production uses now

  Options: --remote (production; the default is the local database),
  --dir <folder> instead of private/prompts, --voice <folder> instead of
  private/xennial-voice, --force to let pull replace files that differ.
  Nothing is uploaded unless every prompt is usable. The site picks up a push
  within about five minutes, with no deploy.
*/
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PROMPT_FILES, PROMPT_KEYS, VOICE_KEYS, checkPrompts } from '../src/lib/prompts.js';
import { VOICE_DIR, packageSkill, readVoiceSource } from './voiceSource.js';
import { SPECIALS } from '../src/lib/listings/specials.js';

const args = process.argv.slice(2);
const command = args[0];
const where = args.includes('--remote') ? '--remote' : '--local';
const force = args.includes('--force');
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const dir = option('--dir', 'private/prompts');
const voiceDir = option('--voice', VOICE_DIR);
const config = readFileSync('wrangler.jsonc', 'utf8');
const database = config.match(/"database_name"\s*:\s*"([^"]+)"/)?.[1] || 'engine9';
const bucket = config.match(/"bucket_name"\s*:\s*"([^"]+)"/)?.[1] || 'xennialmemes-media';

function read() {
  const problems = [];
  const bodies = {};
  if (!existsSync(dir)) problems.push(`No folder ${dir}. Put the prompt files there, or pass --dir <folder>.`);
  else
    for (const key of PROMPT_KEYS) {
      if (VOICE_KEYS.includes(key)) continue;
      const file = join(dir, PROMPT_FILES[key]);
      if (existsSync(file)) bodies[key] = readFileSync(file, 'utf8').replace(/\s+$/, '');
    }
  const voice = readVoiceSource(voiceDir);
  problems.push(...voice.problems);
  Object.assign(bodies, voice.bodies);
  if (!problems.length) problems.push(...checkPrompts(bodies));
  return { bodies, problems };
}

function check() {
  const { bodies, problems } = read();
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
    console.log(`Uploading ${PROMPT_KEYS.length} prompts (voice from ${voiceDir}, the rest from ${dir}) to ${database} (${where.slice(2)})`);
    wrangler(['--file', file]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log('Done. The site uses them within about five minutes.');
  pushWordLists();
}

/** The Listings' word lists go to R2, where the review page reads them to fill grids. */
function pushWordLists() {
  const lists = [
    ['references/grid-words.csv', 'listings/grid-words.csv'],
    ['listings/everyday-words.csv', 'listings/everyday-words.csv'],
    // Each special's theme words (listings/specials/christmas.csv and so on), same path in R2.
    ...Object.values(SPECIALS).map((sp) => [sp.list, sp.list])
  ];
  for (const [file, key] of lists) {
    const path = join(voiceDir, file);
    if (!existsSync(path)) {
      console.warn(`No ${path}: The Listings can't draft grids from /admin/listings until it's there.`);
      continue;
    }
    const run = spawnSync('npx', ['wrangler', 'r2', 'object', 'put', `${bucket}/${key}`, '--file', path, '--content-type', 'text/csv', where], {
      encoding: 'utf8',
      stdio: ['inherit', 'pipe', 'inherit']
    });
    if (run.status !== 0) fail(`Uploading ${file} to R2 failed${run.stdout ? `:\n${run.stdout}` : ''}`);
    console.log(`Uploaded ${file} to ${bucket}/${key} (${where.slice(2)}).`);
  }
}

function packageFile() {
  const { problems } = readVoiceSource(voiceDir);
  if (problems.length) fail(`Not usable yet:\n- ${problems.join('\n- ')}`);
  const out = 'private/xennial-voice.skill';
  mkdirSync('private', { recursive: true });
  writeFileSync(out, packageSkill(voiceDir));
  console.log(`Wrote ${out}. Upload it to your Claude account to update the xennial-voice skill.`);
}

function pull() {
  const out = wrangler(['--json', '--command', 'SELECT key, body FROM xm_prompt']);
  const rows = JSON.parse(out.slice(out.indexOf('[')))?.[0]?.results || [];
  if (!rows.length) fail(`No prompts in ${database} (${where.slice(2)}) yet.`);
  mkdirSync(dir, { recursive: true });
  const skipped = [];
  let written = 0;
  for (const { key, body } of rows) {
    // The voice's source is the skill folder; what the site has is saved beside the prompts, to compare.
    const name = VOICE_KEYS.includes(key) ? join('from-site', `${key}.txt`) : PROMPT_FILES[key] || `${key}.txt`;
    const file = join(dir, name);
    const text = `${body}\n`;
    if (existsSync(file) && readFileSync(file, 'utf8') !== text && !force) {
      skipped.push(name);
      continue;
    }
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    written++;
  }
  console.log(`Downloaded ${written} prompts to ${dir} (the voice to ${join(dir, 'from-site')}, for comparing with ${voiceDir}).`);
  if (skipped.length) console.log(`Kept your local copies of ${skipped.join(', ')} (they differ). Add --force to replace them.`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (command === 'check') {
  check();
  console.log(`All ${PROMPT_KEYS.length} prompts are usable (voice from ${voiceDir}, the rest from ${dir}).`);
} else if (command === 'push') push();
else if (command === 'pull') pull();
else if (command === 'package') packageFile();
else fail('Usage: node scripts/prompts.js check|push|pull|package [--remote] [--dir <folder>] [--voice <folder>] [--force]');
