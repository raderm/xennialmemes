/**
 * The AI instructions (the site voice and every system prompt) live in D1, in
 * the xm_prompt table (migrations-site/0015_prompts.sql), not in this repo.
 * The voice is built from the private xennial-voice skill repo and the system
 * prompts from private/prompts; scripts/prompts.js checks and uploads both.
 *
 * Templates can use these placeholders, filled in when the prompts load:
 *   {{voice}}            the voice key
 *   {{source_rules}}     the source_rules key
 *   {{categories}}       "id = Label; id = Label" (src/lib/tags.js)
 *   {{categories_list}}  "id (Label), id (Label)"
 *
 * Prompts are read once per Worker instance and kept for CACHE_MS, so a push
 * takes effect within a few minutes without a deploy. Loading is one small
 * read, done only by jobs that call a model, never by page views.
 */
import { CATEGORIES } from './tags.js';

/**
 * Every key the site needs, with where scripts/prompts.js reads it from. The three voice keys come
 * from the xennial-voice skill folder (scripts/voiceSource.js); the rest from private/prompts.
 */
export const VOICE_KEYS = ['voice', 'voice_worn_out', 'voice_reference_pool'];
export const PROMPT_FILES = {
  voice: 'SKILL.md, site-voice section',
  voice_worn_out: 'references/worn-out.json',
  voice_reference_pool: 'references/shelf.csv',
  source_rules: 'source-rules.md',
  caption: 'caption.md',
  rewrite: 'rewrite.md',
  tag_examples: 'tag-examples.md',
  tag_consolidate: 'tag-consolidate.md',
  tag_upkeep: 'tag-upkeep.md',
  source_detect: 'source-detect.md',
  source_resolve: 'source-resolve.md'
};
export const PROMPT_KEYS = Object.keys(PROMPT_FILES);
const TEMPLATES = ['caption', 'rewrite', 'tag_examples', 'tag_consolidate', 'tag_upkeep', 'source_detect', 'source_resolve'];
const PLACEHOLDERS = ['voice', 'source_rules', 'categories', 'categories_list'];

export const CACHE_MS = 5 * 60 * 1000;

export class PromptsMissingError extends Error {
  constructor(missing) {
    super(`The AI instructions are missing from the database (${missing.join(', ')}). Upload them with \`npm run voice:publish\`.`);
    this.name = 'PromptsMissingError';
    this.missing = missing;
  }
}

/** Problems with a set of prompt bodies ({ key: text }); [] when it is usable. Shared with scripts/prompts.js. */
export function checkPrompts(bodies) {
  const problems = [];
  for (const key of PROMPT_KEYS) if (!String(bodies?.[key] ?? '').trim()) problems.push(`${key} (${PROMPT_FILES[key]}) is missing or empty`);
  if (problems.length) return problems;
  try {
    const worn = JSON.parse(bodies.voice_worn_out);
    if (!Array.isArray(worn)) problems.push('voice_worn_out must be a JSON list');
    else
      for (const w of worn) {
        if (!w?.label || !w?.pattern) problems.push('each voice_worn_out entry needs a label and a pattern');
        else
          try {
            new RegExp(w.pattern, w.flags ?? 'i');
          } catch (err) {
            problems.push(`voice_worn_out "${w.label}": ${err.message}`);
          }
      }
  } catch (err) {
    problems.push(`voice_worn_out is not valid JSON: ${err.message}`);
  }
  try {
    const pool = JSON.parse(bodies.voice_reference_pool);
    if (!pool || typeof pool !== 'object' || Array.isArray(pool) || !Object.values(pool).every((s) => Array.isArray(s) && s.every((i) => typeof i === 'string'))) {
      problems.push('voice_reference_pool must be a JSON object of lists of strings');
    }
  } catch (err) {
    problems.push(`voice_reference_pool is not valid JSON: ${err.message}`);
  }
  for (const key of Object.keys(PROMPT_FILES)) {
    for (const [, name] of String(bodies[key]).matchAll(/\{\{(\w+)\}\}/g)) {
      if (!PLACEHOLDERS.includes(name)) problems.push(`${key}: unknown placeholder {{${name}}}`);
      else if (!TEMPLATES.includes(key)) problems.push(`${key}: placeholders only work in ${TEMPLATES.join(', ')}`);
    }
  }
  return problems;
}

/** Turn stored bodies into what the code uses: rendered system prompts, compiled patterns, the reference pool. */
export function buildPrompts(bodies) {
  const missing = PROMPT_KEYS.filter((k) => !String(bodies?.[k] ?? '').trim());
  if (missing.length) throw new PromptsMissingError(missing);
  const problems = checkPrompts(bodies);
  if (problems.length) throw new Error(`The AI instructions in the database have problems: ${problems.join('; ')}`);
  const text = (key) => String(bodies[key]).replace(/\s+$/, '');
  const vars = {
    voice: text('voice'),
    source_rules: text('source_rules'),
    categories: CATEGORIES.map((c) => `${c.id} = ${c.label}`).join('; '),
    categories_list: CATEGORIES.map((c) => `${c.id} (${c.label})`).join(', ')
  };
  const render = (key) => text(key).replace(/\{\{(\w+)\}\}/g, (m, name) => vars[name] ?? m);
  return {
    voice: vars.voice,
    sourceRules: vars.source_rules,
    wornOut: JSON.parse(bodies.voice_worn_out).map((w) => ({ label: String(w.label), pattern: new RegExp(w.pattern, w.flags ?? 'i') })),
    pool: JSON.parse(bodies.voice_reference_pool),
    system: Object.fromEntries(TEMPLATES.map((key) => [key, render(key)]))
  };
}

// One cache per Worker instance: the site has one database, and each job wraps it in a new metered object.
let cache = null;
let current = null;

/**
 * Read the prompts from D1 (cached for CACHE_MS) and make them the current set.
 * Throws PromptsMissingError when they haven't been uploaded yet.
 */
export async function loadPrompts(db, { fresh = false, now = Date.now() } = {}) {
  if (cache && !fresh && now - cache.at < CACHE_MS) return (current = cache.prompts);
  let rows = [];
  try {
    ({ results: rows } = await db.prepare('SELECT key, body FROM xm_prompt').all());
  } catch (err) {
    if (!/no such table/i.test(String(err?.message || err))) throw err;
  }
  const prompts = buildPrompts(Object.fromEntries(rows.map((r) => [r.key, r.body])));
  cache = { at: now, prompts };
  return (current = prompts);
}

/** The prompts loaded most recently. Jobs call loadPrompts first; this is for the helpers they call. */
export function currentPrompts() {
  if (!current) throw new PromptsMissingError(PROMPT_KEYS);
  return current;
}

/** Use a given set, or forget the loaded one with null (tests). */
export function setPrompts(prompts) {
  current = prompts;
  cache = null;
}
