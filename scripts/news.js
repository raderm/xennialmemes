#!/usr/bin/env node
/*
  Check and publish the weekly News posts in content/news/*.json.

    node scripts/news.js check                      # validate every file; changes nothing
    node scripts/news.js check content/news/2026-11-27.json
    node scripts/news.js publish content/news/2026-11-27.json [--site https://xennialmemes.com]
    node scripts/news.js publish --all              # every file (safe: each post is replaced, not duplicated)
    node scripts/news.js publish --changed <git-sha> # files changed since that commit (the GitHub Action uses this)

  publish needs NEWS_PUBLISH_KEY (the Worker secret of the same name) from the
  environment or .env. E9_ADMIN_API_KEY works too, for publishing by hand.
  A file whose name starts with "_" is a draft and is never published.
*/
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { normalizeNews } from '../src/lib/news.js';

const DIR = 'content/news';
const args = process.argv.slice(2);
const command = args[0];
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1] ?? '';
};
const site = flag('--site') || process.env.SITE_URL || 'https://xennialmemes.com';

function fromEnvFile(name) {
  if (process.env[name]) return process.env[name];
  if (!existsSync('.env')) return '';
  const line = readFileSync('.env', 'utf8').split('\n').find((l) => l.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).trim().replace(/^["']|["']$/g, '') : '';
}

const isPost = (f) => /^content\/news\/\d{4}-\d{2}-\d{2}\.json$/.test(f);
const allFiles = () => (existsSync(DIR) ? readdirSync(DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().map((f) => `${DIR}/${f}`) : []);

function changedSince(sha) {
  if (!sha || /^0+$/.test(sha)) return allFiles();
  const run = spawnSync('git', ['diff', '--name-only', '--diff-filter=AM', sha, 'HEAD', '--', DIR], { encoding: 'utf8' });
  if (run.status !== 0) {
    console.warn(`git diff against ${sha} failed; publishing every file instead.`);
    return allFiles();
  }
  return run.stdout.split('\n').filter(isPost);
}

function load(file) {
  let input;
  try {
    input = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return { error: `not valid JSON (${err.message})` };
  }
  const result = normalizeNews(input);
  if (result.error) return result;
  if (`${result.news.slug}.json` !== basename(file)) return { error: `slug "${result.news.slug}" doesn't match the file name` };
  return result;
}

const named = args.slice(1).filter((a, i, all) => !a.startsWith('--') && !['--site', '--changed'].includes(all[i - 1]));
let files = named.length ? named : allFiles();
if (command === 'publish') {
  if (args.includes('--changed')) files = changedSince(flag('--changed'));
  else if (!named.length && !args.includes('--all')) {
    console.error('Name the files to publish, or pass --all or --changed <sha>.');
    process.exit(1);
  }
}

if (!['check', 'publish'].includes(command)) {
  console.error('Usage: node scripts/news.js check|publish [files] [--all] [--changed <sha>] [--site <url>]');
  process.exit(1);
}

let failed = 0;
const ready = [];
for (const file of files) {
  const result = load(file);
  if (result.error) {
    failed++;
    console.error(`✗ ${file}: ${result.error}`);
  } else {
    ready.push(result.news);
    const words = result.news.summary.join(' ').split(/\s+/).length;
    console.log(`✓ ${file}: ${result.news.items.length} items, summary ${words} words`);
  }
}
if (!files.length) console.log('No News files to handle.');
if (failed) process.exit(1);
if (command === 'check') process.exit(0);

const key = fromEnvFile('NEWS_PUBLISH_KEY') || fromEnvFile('E9_ADMIN_API_KEY');
if (!key && ready.length) {
  console.error('NEWS_PUBLISH_KEY is not set (environment or .env).');
  process.exit(1);
}
for (const news of ready) {
  const res = await fetch(new URL('/api/site/admin/news', site), {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(news)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    failed++;
    console.error(`✗ ${news.slug}: ${body.error || `HTTP ${res.status}`}`);
  } else {
    console.log(`Published ${new URL(body.url, site)}`);
  }
}
process.exit(failed ? 1 : 0);
