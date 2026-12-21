/**
 * Ask Claude to look at one meme and return its title, alt text, SEO
 * description, file name and tags. The answer comes back as structured
 * output, JSON that matches the schema below.
 */
import { ALT_TEXT_MAX, bytesToBase64, clip, normalizeTag, slugify } from '../lib/util.js';
import { CATEGORIES, normalizeCategory } from '../lib/tags.js';
import { SOURCE_HINT_SCHEMA, normalizeHint } from '../lib/sources.js';

import { callTool, DEFAULT_MODEL } from './claude.js';
import { currentPrompts } from '../lib/prompts.js';

export { DEFAULT_MODEL };

/** What an image description should hold. Also used by redescribe.js, which redoes only this field. */
export const ALT_TEXT_RULE =
  'Alt text for screen readers, in plain words. First say briefly what the image shows, in under 200 characters. Then transcribe every word of text in it exactly and completely, however long that makes it: never shorten, summarize or trail off. This replaces any shorter length limit for alt text in the instructions. Do not start with "Image of" or "Meme of".';

const TOOL = {
  name: 'describe_meme',
  description: 'JSON with the accessible and search-friendly metadata for this one meme image, following the schema field descriptions.',
  input_schema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'Headline for the post page, 3-10 words, in the site voice. No quotes, no hashtags.'
      },
      alt_text: {
        type: 'string',
        description: ALT_TEXT_RULE
      },
      description: {
        type: 'string',
        description:
          '1-2 sentences in the site voice, under 160 characters, also used as the meta description. Name the specific Xennial reference it plays on.'
      },
      filename: {
        type: 'string',
        description:
          '3-7 lowercase keywords joined by hyphens that someone would search for to find this meme, e.g. "oregon-trail-dysentery-meme". No file extension.'
      },
      tags: {
        type: 'array',
        description:
          '3-6 topic tags, most specific first. Reuse a tag from the existing list whenever one fits, copying its slug exactly. Only add a new tag for a specific reference (a show, toy, game, product, event) or a theme the list is missing.',
        items: {
          type: 'object',
          properties: {
            tag: { type: 'string', description: 'Slug: lowercase words joined by hyphens, e.g. "saved-by-the-bell".' },
            label: { type: 'string', description: 'Display name with natural capitalization, e.g. "Saved by the Bell".' },
            category: { type: 'string', enum: CATEGORIES.map((c) => c.id) }
          },
          required: ['tag', 'label', 'category']
        }
      },
      source_hint: SOURCE_HINT_SCHEMA
    },
    required: ['title', 'alt_text', 'description', 'filename', 'tags', 'source_hint']
  }
};

// The instructions (with the site voice) are stored in D1: src/lib/prompts.js, key "caption".

/** Tags that would apply to every post, so they help nobody browse. */
const BANNED_TAGS = new Set(['meme', 'memes', 'funny', 'humor', 'xennial', 'xennials', 'nostalgia', 'retro', '80s', '90s', '1980s', '1990s']);

/** The existing vocabulary, as Claude sees it: "slug | Label | category | posts". */
export function vocabularyPrompt(vocab, limit = 300) {
  if (!vocab?.length) return '';
  const lines = vocab.slice(0, limit).map((t) => `${t.tag} | ${t.label} | ${t.category} | ${t.n ?? 0}`);
  return `Existing tags (slug | label | category | posts), most used first:\n${lines.join('\n')}`;
}

/** Sources the site already credits, so Claude spells a recognised one the same way (it still needs evidence in the image). */
export function sourcesPrompt(names, limit = 200) {
  if (!names?.length) return '';
  return `Sources the site already credits (use the same spelling when the image names one of them): ${names.slice(0, limit).join('; ')}`;
}

/** Clean up whatever the model returned so it is always safe to store. */
export function normalizeCaption(input, { fallbackName = 'meme' } = {}) {
  const title = clip(input?.title, 90) || 'Xennial meme';
  const altText = clip(input?.alt_text, ALT_TEXT_MAX) || title;
  const description = clip(input?.description, 200);
  const filename = slugify(input?.filename) || slugify(title) || slugify(fallbackName) || 'xennial-meme';
  const tags = [];
  for (const raw of Array.isArray(input?.tags) ? input.tags : []) {
    const item = typeof raw === 'string' ? { tag: raw } : raw || {};
    const tag = normalizeTag(item.tag || item.label);
    if (!tag || BANNED_TAGS.has(tag) || tags.some((t) => t.tag === tag)) continue;
    tags.push({
      tag,
      label: clip(item.label, 60) || tag.replace(/-/g, ' '),
      category: normalizeCategory(item.category)
    });
    if (tags.length >= 6) break;
  }
  return { title, alt_text: altText, description, filename, tags, source_hint: normalizeHint(input?.source_hint) };
}

/**
 * @param {object} args
 * @param {Uint8Array} args.bytes   image to describe (JPEG, PNG, GIF or WebP, under ~7 MB)
 * @param {string} args.mimeType
 * @param {string} [args.hint]      the uploader's own note (Drive file name / description)
 * @param {Array}  [args.vocab]     existing tags, so Claude reuses them instead of inventing synonyms
 * @param {string[]} [args.sources] names of sources already in the registry, so Claude spells them the same way
 * @param {string} [args.fresh]     the per-call variety note from src/voice.js (newest memes, references to consider)
 * @param {object} [args.prompts]   the AI instructions (src/lib/prompts.js); the loaded set by default
 */
export async function captionImage({ bytes, mimeType, hint, vocab = [], added = [], sources = [], fresh = '', apiKey, model = DEFAULT_MODEL, fetchImpl = fetch, onUsage, prompts = currentPrompts() }) {
  // The instructions and the tag list come first and are the same for every meme in a run, so
  // Claude can cache them (cache_control marks the end of the shared part); the image and note differ.
  const content = [];
  const vocabText = [vocabularyPrompt(vocab), sourcesPrompt(sources)].filter(Boolean).join('\n\n');
  if (vocabText) content.push({ type: 'text', text: vocabText, cache_control: { type: 'ephemeral' } });
  if (added.length) {
    content.push({ type: 'text', text: `Tags added earlier in this run (reuse them when they fit), slug | label | category:\n${added.map((t) => `${t.tag} | ${t.label} | ${t.category}`).join('\n')}` });
  }
  if (fresh) content.push({ type: 'text', text: fresh });
  content.push(
    { type: 'image', source: { type: 'base64', media_type: mimeType, data: bytesToBase64(bytes) } },
    {
      type: 'text',
      text: hint
        ? `Describe this meme. The uploader's file name or note, which may help with context: ${hint}`
        : 'Describe this meme.'
    }
  );
  const input = await callTool({ apiKey, model, system: prompts.system.caption, content, tool: TOOL, maxTokens: 2048, fetchImpl, cache: true, onUsage });
  return normalizeCaption(input, { fallbackName: hint });
}
