/**
 * AI token accounting. Every Claude and Workers AI answer says how many tokens
 * it used; this keeps a running total per day, job and model so the stats page
 * can show where the tokens go (Workers AI models are the ones named "@cf/..."). Tokens only, no prices, and never the prompts or replies.
 */
export const JOBS = {
  captions: 'New meme captions',
  redescribe: 'Image descriptions redone',
  rewrites: 'Voice rewrites',
  sources: 'Source finding',
  'tag-review': 'Tag review',
  'tag-intros': 'Tag intros',
  'tag-consolidation': 'Tag consolidation',
  'tag-examples': 'Tag examples',
  'tag-embeddings': 'Tag embeddings',
  'captions-est': 'New meme captions (estimated)',
  'rewrites-est': 'Voice rewrites (estimated)',
  'tag-review-est': 'Tag review (estimated)',
  'tag-consolidation-est': 'Tag consolidation (estimated)'
};

const int = (v) => Math.max(0, Math.round(Number(v) || 0));

/** Adds one call's usage to today's row. Never throws: counting must not break a job. */
export async function recordUsage(db, { job, model, usage }, now = new Date()) {
  if (!db || !usage) return;
  try {
    await db
      .prepare(
        `INSERT INTO xm_usage (day, job, model, calls, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT (day, job, model) DO UPDATE SET
           calls = calls + 1,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens`
      )
      .bind(now.toISOString().slice(0, 10), String(job || 'other').slice(0, 40), String(model || 'unknown').slice(0, 60), int(usage.input_tokens), int(usage.output_tokens), int(usage.cache_creation_input_tokens), int(usage.cache_read_input_tokens))
      .run();
  } catch {
    // Not migrated yet, or a hiccup: the job carries on.
  }
}

/** The `onUsage` hook callTool expects, bound to a database and job. */
export const usageRecorder = (db, job) => (info) => recordUsage(db, { job, ...info });

/** Totals for the last `days` days (and the same-length period before), by job, plus a daily series. */
export async function usageReport(db, { days = 30, now = new Date() } = {}) {
  const N = [7, 30, 90].includes(Number(days)) ? Number(days) : 30;
  const day = (offset) => new Date(now.getTime() - offset * 86400000).toISOString().slice(0, 10);
  const from = day(N - 1);
  const priorFrom = day(N * 2 - 1);
  let rows = [];
  try {
    rows = (await db.prepare('SELECT * FROM xm_usage WHERE day >= ? ORDER BY day').bind(priorFrom).all()).results;
  } catch {
    return { configured: false, days: N };
  }
  const empty = () => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const add = (t, r) => {
    t.calls += r.calls;
    t.input += r.input_tokens;
    t.output += r.output_tokens;
    t.cacheRead += r.cache_read_tokens;
    t.cacheWrite += r.cache_write_tokens;
    return t;
  };
  const cur = rows.filter((r) => r.day >= from);
  const prior = rows.filter((r) => r.day < from);
  const byJob = new Map();
  for (const r of cur) add(byJob.get(r.job) || byJob.set(r.job, { job: r.job, name: JOBS[r.job] || r.job, models: new Set(), ...empty() }).get(r.job), r).models.add(r.model);
  const jobs = [...byJob.values()]
    .map((j) => ({ ...j, models: [...j.models].sort() }))
    .sort((a, b) => b.input + b.output + b.cacheRead + b.cacheWrite - (a.input + a.output + a.cacheRead + a.cacheWrite));
  const perDay = new Map();
  for (const r of cur) add(perDay.get(r.day) || perDay.set(r.day, { day: r.day, ...empty() }).get(r.day), r);
  return {
    configured: true,
    days: N,
    totals: cur.reduce(add, empty()),
    prior: prior.reduce(add, empty()),
    jobs,
    daily: [...perDay.values()]
  };
}
