/*
  The site voice is built from the xennial-voice skill folder (the private
  repo raderm/xennial-voice, cloned into private/xennial-voice), so the
  account skill and the site share one source:

    voice                 the part of SKILL.md between the site-voice markers
    voice_worn_out        references/worn-out.json
    voice_reference_pool  references/shelf.md: each "## " heading is a shelf,
                          each plain line under it a comma-separated list;
                          lines starting with ">" are notes, never sampled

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

/** { shelf: [items] } from shelf.md. */
export function poolFromShelf(shelfMd) {
  const pool = {};
  let shelf = null;
  for (const raw of String(shelfMd).split('\n')) {
    const line = raw.trim();
    if (line.startsWith('## ')) {
      shelf = line.slice(3).replace(/\s*\(.*\)\s*$/, '').trim();
      pool[shelf] = [];
      continue;
    }
    if (!shelf || !line || line.startsWith('>') || line.startsWith('#')) continue;
    for (const item of line.replace(/\.$/, '').split(/,\s+/)) {
      const value = item.trim();
      if (value) pool[shelf].push(value);
    }
  }
  for (const key of Object.keys(pool)) if (!pool[key].length) delete pool[key];
  return pool;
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
  for (const name of ['references/worn-out.json', 'references/shelf.md']) if (!existsSync(file(name))) problems.push(`No ${file(name)}`);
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
  const pool = poolFromShelf(readFileSync(file('references/shelf.md'), 'utf8'));
  if (Object.keys(pool).length < 2) problems.push('references/shelf.md has fewer than two shelves');
  bodies.voice_reference_pool = JSON.stringify(pool, null, 2);
  return { bodies, problems };
}

/** The files that go in the .skill package: SKILL.md and references/, nothing else (no README, no .git). */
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
