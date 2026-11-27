import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname;
const SKIP = new Set(['node_modules', '.git', 'vendor', '.wrangler', 'package-lock.json']);
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
// Placeholders and addresses that are not people's.
const ALLOWED = /(^|\.)(example\.(com|org|net)|iam\.gserviceaccount\.com|xennialmemes\.com)$/i;

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (SKIP.has(d.name)) return [];
    const full = join(dir, d.name);
    return d.isDirectory() ? files(full) : [full];
  });
}

test('no real email addresses in the repo (use a Worker secret instead)', () => {
  const found = [];
  for (const file of files(ROOT)) {
    if (/\.(png|jpg|jpeg|gif|ico|woff2?|webp)$/i.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(EMAIL)) if (!ALLOWED.test(m[1])) found.push(`${file.slice(ROOT.length)}: ${m[0]}`);
  }
  assert.deepEqual(found, [], 'Move these to secrets: npx wrangler secret put NAME');
});

test('the database keeps no email column', () => {
  for (const file of files(join(ROOT, 'migrations-site'))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\bemail\b/i, `${file} stores an email`);
  }
});
