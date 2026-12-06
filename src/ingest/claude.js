/**
 * One Claude Messages API call that returns JSON matching a schema.
 *
 * Uses structured outputs (`output_config.format` with a JSON schema): the
 * reply is a text block holding JSON that matches the schema. Forced tool
 * calls (`tool_choice` of type "tool") are rejected by newer models such as
 * Claude Sonnet 5.5, so they are not used.
 *
 * Callers pass a `tool`-shaped object ({ name, description, input_schema })
 * because that is a convenient way to keep a schema next to its purpose; its
 * `input_schema` becomes the output schema and its description is added to
 * the system prompt.
 */

import { callWorkersAi } from '../lib/workersAi.js';

const API_URL = 'https://api.anthropic.com/v1/messages';
export const DEFAULT_MODEL = 'claude-sonnet-5-5';

/**
 * The model for a kind of job. Judgement and image work use CLAUDE_MODEL;
 * simple writing (tag intros, tag examples) uses CLAUDE_MODEL_LIGHT, a
 * smaller and cheaper model, and falls back to CLAUDE_MODEL when it is unset.
 */
export const modelFor = (env, weight = 'main') =>
  (weight === 'light' && env.CLAUDE_MODEL_LIGHT) || env.CLAUDE_MODEL || DEFAULT_MODEL;

/** Structured outputs need `additionalProperties: false` on every object. */
export function strictSchema(schema) {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    out[key] = key === 'enum' || key === 'required' ? value : strictSchema(value);
  }
  if (out.type === 'object') out.additionalProperties = false;
  return out;
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    // Fall back to the outermost {...} in case anything surrounds the JSON.
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('Claude returned text that is not JSON');
  }
}

/** Statuses worth one more try: rate limits, overload and gateway timeouts. */
export const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);
export const ATTEMPT_TIMEOUT_MS = 90_000;

export async function callTool({
  apiKey,
  model = DEFAULT_MODEL,
  system,
  content,
  tool,
  maxTokens = 1024,
  fetchImpl = fetch,
  attempts = 3,
  retryDelayMs = 2000,
  timeoutMs = ATTEMPT_TIMEOUT_MS,
  cache = false,
  onUsage
}) {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
  const systemText = tool.description ? `${system}\n\nYour reply: ${tool.description}` : system;
  const request = JSON.stringify({
    model,
    max_tokens: maxTokens,
    // `cache` lets later calls with the same instructions read them at a fraction of the price.
    system: cache ? [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }] : systemText,
    messages: [{ role: 'user', content }],
    output_config: { format: { type: 'json_schema', schema: strictSchema(tool.input_schema) } }
  });
  let res;
  for (let attempt = 1; ; attempt++) {
    let failure = null;
    try {
      res = await fetchImpl(API_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: request,
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!RETRY_STATUS.has(res.status)) break;
      const body = await res.json().catch(() => ({}));
      failure = `Claude API error (${res.status}): ${body.error?.message || 'busy'}`;
    } catch (err) {
      failure =
        err?.name === 'TimeoutError' || err?.name === 'AbortError'
          ? `Claude API timed out after ${Math.round(timeoutMs / 1000)}s`
          : `Couldn't reach the Claude API: ${err?.message || err}`;
    }
    if (attempt >= attempts) throw new Error(`${failure} (tried ${attempts} times)`);
    await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Claude API error (${res.status}): ${body.error?.message || 'unknown error'}`);
  }
  // Count the tokens even when the answer is unusable: they were still used.
  try {
    await onUsage?.({ model, usage: body.usage });
  } catch {
    // Counting must never break a call.
  }
  if (body.stop_reason === 'refusal') throw new Error('Claude declined to describe this image');
  if (body.stop_reason === 'max_tokens') {
    // The answer (and any thinking before it) did not fit: try once more with four times the room.
    if (maxTokens < 8000) {
      return callTool({ apiKey, model, system, content, tool, maxTokens: Math.min(maxTokens * 4, 8000), fetchImpl, attempts, retryDelayMs, timeoutMs, cache, onUsage });
    }
    throw new Error('Claude ran out of room before finishing its answer');
  }
  const text = (body.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('');
  if (!text) throw new Error(`Claude returned no ${tool.name} output`);
  return parseJson(text);
}

/**
 * callTool with a safety net for the cheaper model: if the API rejects it
 * (unknown model, or no support for something the job needs), run the same
 * request once on the main model instead of failing the job.
 */
export async function callWithFallback({ model, fallbackModel, ...rest }) {
  try {
    return await callTool({ model, ...rest });
  } catch (err) {
    if (!fallbackModel || fallbackModel === model || !/Claude API error \((400|403|404)\)/.test(err?.message || '')) throw err;
    return callTool({ model: fallbackModel, ...rest });
  }
}

/**
 * A caller that runs a job on Workers AI `model` first and on Claude when
 * that fails or the answer is unusable, so a job never stops because of
 * Workers AI. With no AI binding or no model name it is Claude alone.
 *
 * Takes and returns the same arguments as callWithFallback.
 */
export function workersCaller(env, model, { workers = callWorkersAi, claude = callWithFallback, log = console } = {}) {
  if (!env?.AI || !model) return claude;
  return async (args) => {
    try {
      return await workers({ ai: env.AI, model, system: args.system, content: args.content, tool: args.tool, maxTokens: args.maxTokens, onUsage: args.onUsage });
    } catch (err) {
      log.warn?.(`Workers AI (${model}) failed for ${args.tool?.name}, using Claude: ${err?.message || err}`);
      return claude(args);
    }
  };
}

/**
 * The caller for simple writing jobs (tag intros, tag examples): Workers AI
 * WORKERS_AI_MODEL, then Claude (CLAUDE_MODEL_LIGHT, then CLAUDE_MODEL). Set
 * WORKERS_AI_MODEL to "" to use Claude only.
 */
export const lightCaller = (env, opts) => workersCaller(env, env?.WORKERS_AI_MODEL, opts);
