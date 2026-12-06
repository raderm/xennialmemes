/**
 * Ask Claude to look at one meme and return its title, alt text, SEO
 * description, file name and tags. The answer comes back as structured
 * output, JSON that matches the schema below.
 */
import { bytesToBase64, normalizeTag, slugify } from '../lib/util.js';
import { CATEGORIES, normalizeCategory } from '../lib/tags.js';
import { SOURCE_HINT_SCHEMA, SOURCE_RULES, normalizeHint } from '../lib/sources.js';

import { callTool, DEFAULT_MODEL } from './claude.js';
import { VOICE } from '../voice.js';

export { DEFAULT_MODEL };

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
        description:
          'Alt text for screen readers, under 300 characters. Say what the image shows and transcribe every word of text in it exactly. Do not start with "Image of" or "Meme of".'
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

const SYSTEM = `You write metadata for xennialmemes.com, a site of memes for Xennials: people born roughly 1977-1983 who had an analog childhood and a digital adulthood. For each image you get, reply with its metadata as JSON.

Alt text is for blind and low-vision readers: describe the picture plainly and transcribe all visible text word for word, in reading order. Never guess at people's identities unless the image itself names them; describe them instead. The title and description are what visitors read, so write them in the site voice below, while still naming the specific cultural reference (a show, toy, game, technology, product) so the page can be found in search. The file name and tags are for search and browsing: plain words people would actually search. Everything must stay accurate to the image.

Tags are how visitors browse the site, so they must be consistent. Prefer one specific tag (the exact show, toy, game or gadget) plus one or two broader themes over many near-synonyms. Never use "meme", "funny", "xennial", "nostalgia" or a bare decade by itself as a tag: every meme here is all of those. Categories: ${CATEGORIES.map((c) => `${c.id} (${c.label})`).join(', ')}.

${SOURCE_RULES}

The site voice, for titles and descriptions only:
${VOICE}`;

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

function clip(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20))}…`;
}

/** Clean up whatever the model returned so it is always safe to store. */
export function normalizeCaption(input, { fallbackName = 'meme' } = {}) {
  const title = clip(input?.title, 90) || 'Xennial meme';
  const altText = clip(input?.alt_text, 420) || title;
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
 */
export async function captionImage({ bytes, mimeType, hint, vocab = [], added = [], sources = [], fresh = '', apiKey, model = DEFAULT_MODEL, fetchImpl = fetch, onUsage }) {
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
  const input = await callTool({ apiKey, model, system: SYSTEM, content, tool: TOOL, fetchImpl, cache: true, onUsage });
  return normalizeCaption(input, { fallbackName: hint });
}
