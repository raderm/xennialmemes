/**
 * Short examples for tags. A chip reads "Time out!" instead of "Saved by the
 * Bell"; the tag page keeps the plain name for search (see render.js).
 *
 *   planExamples(env)   one model call per batch of tags (Workers AI or Claude); writes nothing
 *   (apply goes through setTagExamples in src/lib/tags.js)
 *
 * Driven by scripts/tags-examples.js: plan -> read/edit tag-examples.json -> apply.
 */
import { CATEGORIES, CATEGORY_IDS, vocabulary } from '../lib/tags.js';
import { loadPrompts } from '../lib/prompts.js';
import { lightCaller, modelFor } from './claude.js';
import { usageRecorder } from '../lib/usage.js';

export const EXAMPLE_BATCH = 80;
export const EXAMPLE_MAX_LENGTH = 40;

const TOOL = {
  name: 'tag_examples',
  description: 'JSON with one short example for each tag listed.',
  input_schema: {
    type: 'object',
    properties: {
      examples: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tag: { type: 'string', description: 'The tag slug, exactly as given.' },
            example: { type: 'string', description: 'One to three words, as short as possible. Never longer than 30 characters.' }
          },
          required: ['tag', 'example']
        }
      }
    },
    required: ['examples']
  }
};

// The instructions (with the site voice) are stored in D1: src/lib/prompts.js, key "tag_examples".

const norm = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Ask Claude for examples for one batch of tags (offset, limit).
 * `taken` are examples already chosen by earlier batches, to avoid repeats.
 * Returns { total, next, proposals: [{tag, label, category, n, example, previous}], problems }.
 */
export async function planExamples(env, { ask = lightCaller(env), offset = 0, limit = EXAMPLE_BATCH, taken = [] } = {}) {
  const prompts = await loadPrompts(env.DB);
  const all = (await vocabulary(env.DB)).filter((t) => t.n > 0).sort((a, b) => (a.tag < b.tag ? -1 : 1));
  const start = Math.max(0, Number(offset) || 0);
  const size = Math.max(1, Math.min(Number(limit) || EXAMPLE_BATCH, EXAMPLE_BATCH));
  const batch = all.slice(start, start + size);
  const next = start + size < all.length ? start + size : null;
  if (!batch.length) return { total: all.length, next: null, proposals: [], problems: [] };

  const avoid = new Set([...taken, ...all.map((t) => t.example).filter(Boolean)].map(norm));
  const text = [
    taken.length ? `Examples already used (don't repeat):\n${taken.slice(-400).join('; ')}\n` : '',
    `Tags (${batch.length}): slug | name | category | memes | what it covers`,
    ...batch.map((t) => `${t.tag} | ${t.label} | ${CATEGORIES.find((c) => c.id === t.category)?.label || 'Everything else'} | ${t.n} | ${t.description || ''}`)
  ].join('\n');
  const out = await ask({
    apiKey: env.ANTHROPIC_API_KEY,
    // Short example phrases are simple writing: Workers AI (WORKERS_AI_MODEL) when bound, else the lighter
    // Claude model (CLAUDE_MODEL_LIGHT), with the main one as the last fallback.
    model: modelFor(env, 'light'),
    fallbackModel: modelFor(env),
    system: prompts.system.tag_examples,
    content: [{ type: 'text', text }],
    tool: TOOL,
    maxTokens: 4000,
    onUsage: usageRecorder(env.DB, 'tag-examples')
  });

  const bySlug = new Map(batch.map((t) => [t.tag, t]));
  const problems = [];
  const proposals = [];
  const seen = new Set();
  for (const item of out?.examples || []) {
    const tag = bySlug.get(item?.tag);
    if (!tag || seen.has(tag.tag)) continue;
    seen.add(tag.tag);
    let example = String(item.example || '').replace(/["“”]/g, '').replace(/\s+/g, ' ').trim();
    if (!example || example.length > EXAMPLE_MAX_LENGTH) {
      problems.push(`${tag.tag}: no usable example, it will keep showing its name.`);
      example = '';
    } else if (avoid.has(norm(example)) && norm(example) !== norm(tag.example)) {
      problems.push(`${tag.tag}: "${example}" is already used by another tag, so it keeps its name until you pick one.`);
      example = '';
    } else avoid.add(norm(example));
    proposals.push({ tag: tag.tag, label: tag.label, category: tag.category, n: tag.n, example, previous: tag.example || '' });
  }
  for (const t of batch) if (!seen.has(t.tag)) problems.push(`${t.tag}: the model gave no example.`);
  return { total: all.length, next, proposals, problems };
}
