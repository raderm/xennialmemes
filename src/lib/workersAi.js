/**
 * Cloudflare Workers AI, through the `AI` binding in wrangler.jsonc.
 *
 *   callWorkersAi()  one JSON answer from a Workers AI text model, shaped like
 *                    callTool's (src/ingest/claude.js), so a job can switch between them
 *   embedTexts()     embedding vectors for short texts (tag labels)
 *
 * Usage is reported through the same `onUsage` hook as Claude calls, so the
 * stats page lists Workers AI models next to Claude ones (model names start
 * with "@cf/").
 */

export const DEFAULT_TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
export const DEFAULT_EMBED_MODEL = '@cf/baai/bge-base-en-v1.5';
export const DEFAULT_VISION_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';

/** Texts per embedding request (the bge models take up to 100). */
export const EMBED_BATCH = 100;

/** True for a Workers AI model name, as recorded in the usage table. */
export const isWorkersModel = (model) => /^@(cf|hf)\//.test(String(model || ''));

/**
 * Claude-style content (a string, or text and image blocks) as a Workers AI
 * user message: one plain string, or, when there are images, an array of text
 * and image_url parts (vision models take images only as data: URIs).
 */
function userContent(content) {
  if (typeof content === 'string') return content;
  const blocks = content || [];
  const text = blocks
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
  const images = blocks.filter((block) => block?.type === 'image' && block.source?.type === 'base64');
  if (!images.length) return text;
  return [
    ...images.map((block) => ({ type: 'image_url', image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } })),
    ...(text ? [{ type: 'text', text }] : [])
  ];
}

function parseAnswer(out) {
  // Older models answer { response: object|string }, newer ones OpenAI-style { choices: [...] }.
  let answer = out?.response ?? out?.choices?.[0]?.message?.content ?? out?.result?.response;
  if (answer && typeof answer === 'object') return answer;
  answer = String(answer ?? '').trim();
  if (!answer) throw new Error('Workers AI returned an empty answer');
  try {
    return JSON.parse(answer);
  } catch {
    const start = answer.indexOf('{');
    const end = answer.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(answer.slice(start, end + 1));
    throw new Error('Workers AI returned text that is not JSON');
  }
}

/**
 * Ask a Workers AI text model for JSON matching `tool.input_schema` (JSON mode).
 * Throws when the binding is missing, the call fails, or the answer lacks a
 * required top-level field, so callers can fall back to Claude.
 */
export async function callWorkersAi({ ai, model = DEFAULT_TEXT_MODEL, system, content, tool, maxTokens = 1024, onUsage }) {
  if (!ai?.run) throw new Error('Workers AI is not bound (add "ai": { "binding": "AI" } to wrangler.jsonc)');
  const systemText = tool.description ? `${system}\n\nYour reply: ${tool.description} Reply with JSON only.` : system;
  const out = await ai.run(model, {
    messages: [
      { role: 'system', content: systemText },
      { role: 'user', content: userContent(content) }
    ],
    max_tokens: maxTokens,
    response_format: { type: 'json_schema', json_schema: tool.input_schema }
  });
  const usage = out?.usage;
  if (usage) {
    try {
      await onUsage?.({ model, usage: { input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens } });
    } catch {
      // Counting must never break a call.
    }
  }
  const answer = parseAnswer(out);
  for (const key of tool.input_schema?.required || []) {
    if (!(key in answer)) throw new Error(`Workers AI answer is missing "${key}"`);
  }
  return answer;
}

/**
 * Embedding vectors for `texts`, in order, each scaled to length 1 so a dot
 * product is the cosine similarity.
 */
export async function embedTexts(ai, texts, { model = DEFAULT_EMBED_MODEL, onUsage } = {}) {
  if (!ai?.run) throw new Error('Workers AI is not bound (add "ai": { "binding": "AI" } to wrangler.jsonc)');
  const vectors = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    const out = await ai.run(model, { text: batch });
    const data = out?.data;
    if (!Array.isArray(data) || data.length !== batch.length) throw new Error('Workers AI returned the wrong number of embeddings');
    for (const v of data) vectors.push(normalize(Float32Array.from(v)));
    try {
      // Embedding responses carry no token count; about 1 token per 4 characters is close enough for the stats page.
      const tokens = batch.reduce((n, t) => n + Math.ceil(String(t).length / 4), 0);
      await onUsage?.({ model, usage: { input_tokens: out?.usage?.prompt_tokens ?? tokens, output_tokens: 0 } });
    } catch {
      // Counting must never break a call.
    }
  }
  return vectors;
}

export function normalize(v) {
  let sum = 0;
  for (const x of v) sum += x * x;
  const len = Math.sqrt(sum) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= len;
  return v;
}

export function dot(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** A vector as compact text for D1 (base64 of its float32 bytes), and back. */
export function vectorToText(v) {
  const bytes = new Uint8Array(Float32Array.from(v).buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function textToVector(text) {
  const binary = atob(String(text || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Float32Array(bytes.buffer, 0, Math.floor(bytes.length / 4));
}
