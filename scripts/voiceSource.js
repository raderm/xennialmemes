/*
  The site voice is built from the xennial-voice skill folder (the private
  repo raderm/xennial-voice, cloned into private/xennial-voice), so the
  account skill and the site share one source:

    voice                 the part of SKILL.md between the site-voice markers
    voice_worn_out        references/worn-out.json
    voice_reference_pool  references/shelf.csv: one reference per row, with
                          its shelf; rows with sampled = no are left out

  Also packages the folder as a .skill file to upload to a Claude account.
*/
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { deflateRawSync } from 'node:zlib';

export const VOICE_DIR = 'private/xennial-voice';
export const SITE_VOICE_MAX = 10000;
const START = '<!-- site-voice:start -->';
const END = '<!-- site-voice:end -->';

/** The marked section of SKILL.md, without the markers. Throws if the markers are missing or repeated. */
export function siteVoiceFrom(skillMd) {
  const text = String(skillMd);
  const starts = text.split(START).length - 1;
  const ends = text.split(END).length - 1;
  if (starts !== 1 || ends !== 1) throw new Error(`SKILL.md needs exactly one ${START} and one ${END}`);
  const from = text.indexOf(START) + START.length;
  const to = text.indexOf(END);
  if (to < from) throw new Error(`${END} comes before ${START} in SKILL.md`);
  return text.slice(from, to).trim();
}

/** Rows of a CSV file (RFC 4180: quoted fields may hold commas, quotes as "" and line breaks). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const src = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(field), (field = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field), rows.push(row), (row = []), (field = '');
    } else field += c;
  }
  if (field || row.length) row.push(field), rows.push(row);
  return rows.filter((r) => r.some((f) => f.trim()));
}

/**
 * { pool: { shelf: [items] }, problems } from shelf.csv. Columns (by name, any order): shelf, item,
 * sampled (yes or no; no keeps the item out of the pool), note (ignored here).
 */
export function poolFromCsv(csvText) {
  const [header = [], ...rows] = parseCsv(csvText);
  const col = Object.fromEntries(header.map((h, i) => [h.trim().toLowerCase(), i]));
  const problems = [];
  for (const name of ['shelf', 'item', 'sampled']) if (!(name in col)) problems.push(`references/shelf.csv has no "${name}" column`);
  if (problems.length) return { pool: {}, problems };
  const pool = {};
  rows.forEach((r, i) => {
    const line = i + 2;
    const shelf = String(r[col.shelf] ?? '').trim();
    const item = String(r[col.item] ?? '').trim();
    const sampled = String(r[col.sampled] ?? '').trim().toLowerCase();
    if (!shelf || !item) return void problems.push(`references/shelf.csv line ${line}: needs both a shelf and an item`);
    if (!['yes', 'no'].includes(sampled)) return void problems.push(`references/shelf.csv line ${line} (${item}): sampled must be yes or no`);
    if (sampled === 'no') return;
    const list = (pool[shelf] ??= []);
    if (!list.includes(item)) list.push(item);
  });
  return { pool, problems };
}

/**
 * Read the skill folder into the three voice prompt bodies.
 * Returns { bodies, problems }: problems is [] when the folder is usable.
 */
export function readVoiceSource(dir = VOICE_DIR) {
  const problems = [];
  const bodies = {};
  const file = (name) => join(dir, name);
  if (!existsSync(file('SKILL.md'))) {
    return { bodies, problems: [`No ${file('SKILL.md')}. Clone the voice repo there: git clone https://github.com/raderm/xennial-voice.git ${dir}`] };
  }
  try {
    bodies.voice = siteVoiceFrom(readFileSync(file('SKILL.md'), 'utf8'));
    if (!bodies.voice) problems.push('The site-voice section of SKILL.md is empty');
    if (bodies.voice.length > SITE_VOICE_MAX) problems.push(`The site-voice section is ${bodies.voice.length} characters; keep it under ${SITE_VOICE_MAX} (it is sent with every caption)`);
  } catch (err) {
    problems.push(err.message);
  }
  for (const name of ['references/worn-out.json', 'references/shelf.csv']) if (!existsSync(file(name))) problems.push(`No ${file(name)}`);
  if (problems.length) return { bodies, problems };

  bodies.voice_worn_out = readFileSync(file('references/worn-out.json'), 'utf8').trim();
  try {
    const worn = JSON.parse(bodies.voice_worn_out);
    const voice = bodies.voice.toLowerCase();
    for (const w of Array.isArray(worn) ? worn : []) {
      if (w?.label && !voice.includes(String(w.label).toLowerCase())) problems.push(`Worn-out motif "${w.label}" isn't named in the site-voice section of SKILL.md`);
    }
  } catch {
    // checkPrompts reports bad JSON.
  }
  const shelf = poolFromCsv(readFileSync(file('references/shelf.csv'), 'utf8'));
  problems.push(...shelf.problems);
  const pool = shelf.pool;
  if (!shelf.problems.length && Object.keys(pool).length < 2) problems.push('references/shelf.csv has fewer than two shelves with sampled items');
  bodies.voice_reference_pool = JSON.stringify(pool, null, 2);
  return { bodies, problems };
}

/**
 * The files that go in the .skill package: SKILL.md and references/, nothing else
 * (no README, no .git, and no listings/, which holds The Listings' crossword word lists).
 */
export function skillFiles(dir = VOICE_DIR) {
  const out = ['SKILL.md'];
  const walk = (sub) => {
    for (const name of readdirSync(join(dir, sub)).sort()) {
      if (name.startsWith('.')) continue;
      const path = join(sub, name);
      if (statSync(join(dir, path)).isDirectory()) walk(path);
      else out.push(relative('.', path));
    }
  };
  if (existsSync(join(dir, 'references'))) walk('references');
  return out;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

/** A zip of [{ name, data }] (deflated), with no dependencies. */
export function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const raw = Buffer.from(data);
    const packed = deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(DOS_DATE << 16, 10); // midnight, Jan 1 2026 (zip dates can't be zero)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, nameBytes, packed);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(DOS_DATE << 16, 12);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(packed.length, 20);
    head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(nameBytes.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBytes, end]);
}

/** The .skill package: the skill's files inside a xennial-voice/ folder. */
export function packageSkill(dir = VOICE_DIR) {
  return zip(skillFiles(dir).map((name) => ({ name: `xennial-voice/${name}`, data: readFileSync(join(dir, name)) })));
}
