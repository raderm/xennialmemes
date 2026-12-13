import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { packageSkill, parseCsv, poolFromCsv, readVoiceSource, siteVoiceFrom } from '../scripts/voiceSource.js';
import { buildPrompts, checkPrompts } from '../src/lib/prompts.js';
import { TEST_PROMPT_BODIES } from './fixtures/prompts.js';

const SKILL = `---
name: xennial-voice
description: test
---
# Voice
Skill-only intro.
<!-- site-voice:start -->
Site voice. Rest these: aches; money.
<!-- site-voice:end -->
Skill-only checklist.
`;
const WORN = JSON.stringify([
  { label: 'aches', pattern: '\\\\bknees?\\\\b', flags: 'i' },
  { label: 'money', pattern: '\\\\bmortgages?\\\\b', flags: 'i' }
]);
const SHELF = `shelf,item,sampled,note
Movies,Movie A,yes,
Movies,"Movie B, the sequel",yes,a note
News,The Berlin Wall,yes,
News,"""Y2K"" panic",yes,
News,Something Sad,no,Quiet context only
`;

function folder(files) {
  const dir = mkdtempSync(join(tmpdir(), 'xv-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const good = () => folder({ 'SKILL.md': SKILL, 'README.md': 'repo readme', 'references/worn-out.json': WORN, 'references/shelf.csv': SHELF, 'references/extra.md': 'x' });

test('the site voice is only the marked section of SKILL.md', () => {
  assert.equal(siteVoiceFrom(SKILL), 'Site voice. Rest these: aches; money.');
  assert.throws(() => siteVoiceFrom('# no markers'), /exactly one/);
  assert.throws(() => siteVoiceFrom(`${SKILL}\n<!-- site-voice:start -->`), /exactly one/);
});

test('the reference pool comes from shelf.csv, leaving out unsampled rows', () => {
  assert.deepEqual(poolFromCsv(SHELF), { pool: { Movies: ['Movie A', 'Movie B, the sequel'], News: ['The Berlin Wall', '"Y2K" panic'] }, problems: [] });
  // Spreadsheet apps save with CRLF, a byte-order mark and columns in their own order.
  assert.deepEqual(poolFromCsv('\uFEFFitem,sampled,shelf\r\nMovie A,YES,Movies\r\n\r\nGame A,yes,Games\r\n').pool, { Movies: ['Movie A'], Games: ['Game A'] });
  assert.deepEqual(parseCsv('a,"b\nc",d'), [['a', 'b\nc', 'd']]);
});

test('shelf.csv problems are reported by line', () => {
  assert.match(poolFromCsv('shelf,item\nMovies,A\n').problems.join(), /no "sampled" column/);
  const { problems } = poolFromCsv('shelf,item,sampled\nMovies,,yes\nMovies,B,maybe\n');
  assert.match(problems[0], /line 2: needs both/);
  assert.match(problems[1], /line 3 \(B\): sampled must be yes or no/);
});

test('a skill folder becomes the three voice prompts, and they load with the rest', () => {
  const { bodies, problems } = readVoiceSource(good());
  assert.deepEqual(problems, []);
  const all = { ...TEST_PROMPT_BODIES, ...bodies };
  assert.deepEqual(checkPrompts(all), []);
  const prompts = buildPrompts(all);
  assert.ok(prompts.system.rewrite.includes('Site voice.'));
  assert.ok(!prompts.system.rewrite.includes('Skill-only'));
  assert.equal(prompts.pool.News.length, 2);
});

test('the folder is checked: a missing clone, a motif the voice never names, a voice too long', () => {
  assert.match(readVoiceSource('/nonexistent/xennial-voice').problems[0], /git clone/);
  const unnamed = folder({ 'SKILL.md': SKILL.replace('money', 'cash'), 'references/worn-out.json': WORN, 'references/shelf.csv': SHELF + 'Games,Game A,yes,\n' });
  assert.match(readVoiceSource(unnamed).problems.join(), /"money" isn't named/);
  const long = folder({ 'SKILL.md': SKILL.replace('Site voice.', 'x'.repeat(10001)), 'references/worn-out.json': WORN, 'references/shelf.csv': SHELF });
  assert.match(readVoiceSource(long).problems.join(), /keep it under 10000/);
});

test('the .skill package holds SKILL.md and references/ in one folder, without the README or listings/', () => {
  const dir = good();
  // listings/ is crossword game data (a large word list), not part of the skill.
  mkdirSync(join(dir, 'listings'));
  writeFileSync(join(dir, 'listings', 'everyday-words.csv'), 'entry,score,quality,ours\nCORD,90,5,yes\n');
  const zip = packageSkill(dir);
  // Walk the zip's local file headers.
  const files = {};
  for (let at = 0; zip.readUInt32LE(at) === 0x04034b50; ) {
    const size = zip.readUInt32LE(at + 18);
    const nameLength = zip.readUInt16LE(at + 26);
    const name = zip.subarray(at + 30, at + 30 + nameLength).toString();
    files[name] = inflateRawSync(zip.subarray(at + 30 + nameLength, at + 30 + nameLength + size)).toString();
    at += 30 + nameLength + size;
  }
  assert.deepEqual(Object.keys(files).sort(), ['xennial-voice/SKILL.md', 'xennial-voice/references/extra.md', 'xennial-voice/references/shelf.csv', 'xennial-voice/references/worn-out.json']);
  assert.equal(files['xennial-voice/SKILL.md'], SKILL);
});
