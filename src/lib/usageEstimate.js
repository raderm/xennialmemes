/**
 * A rough token estimate for work done before usage tracking existed, rebuilt
 * from what the database remembers (memes created, rewrites proposed, tags
 * reviewed). It counts calls from real records and multiplies by typical sizes,
 * so treat the numbers as ballpark. It cannot see cache hits, and it cannot date
 * tag intros or tag examples, which leave no timestamp.
 */

// Typical sizes, measured from the real prompts (about 4 characters per token).
export const SIZES = {
  captionInstructions: 1540, // system prompt + reply schema
  captionNote: 60, // "Describe this meme..." and the file-name hint
  captionOutput: 300, // title, alt text, description, file name, up to 6 tags
  tagLine: 14, // one "slug | label | category | posts" line in the tag list
  rewriteInstructions: 1010,
  rewriteText: 150, // current title, description, alt text, tags
  rewriteOutput: 90,
  rewriteImageWidth: 800,
  captionLongEdge: 1568,
  reviewBase: 350, // instructions + framing for the daily tag review
  reviewLine: 18, // one tag line in the review list
  reviewOutput: 400,
  consolidateBase: 900,
  consolidateLine: 28, // a single-use tag with its meme title
  consolidateOutput: 70, // per folded tag
  imageFallback: 1000
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Tokens Claude charges for an image: about width x height / 750, after shrinking to fit. */
export function imageTokens(width, height, longEdge) {
  if (!width || !height) return SIZES.imageFallback;
  const scale = Math.min(1, longEdge / Math.max(width, height));
  return Math.min(1600, Math.round((width * scale * height * scale) / 750));
}

/** The SQL that gathers the evidence for a window [since, until). Same text is used by the script and the tests. */
export function evidenceQueries(since, until) {
  if (!ISO.test(since) || !ISO.test(until)) throw new Error('since and until must be ISO timestamps like 2026-11-27T12:00:00Z');
  const w = (col) => `${col} >= '${since}' AND ${col} < '${until}'`;
  return {
    posts: `SELECT width, height FROM xm_post WHERE ${w('created_at')}`,
    errors: `SELECT last_error FROM xm_ingest_error WHERE ${w('updated_at')}`,
    rewrites: `SELECT p.width AS width, p.height AS height FROM xm_rewrite r JOIN xm_post p ON p.id = r.post_id WHERE ${w('r.created_at')}`,
    tagsNow: `SELECT COUNT(DISTINCT tag) AS n FROM xm_post_tag`,
    tagsAtStart: `SELECT COUNT(DISTINCT t.tag) AS n FROM xm_tag t JOIN xm_post_tag pt ON pt.tag = t.tag WHERE t.created_at < '${since}'`,
    reviews: `SELECT reviewed_at, COUNT(*) AS n FROM xm_tag WHERE ${w('reviewed_at')} GROUP BY reviewed_at`,
    consolidated: `SELECT COUNT(*) AS n FROM xm_tag_alias WHERE reason = 'consolidate' AND ${w('created_at')}`
  };
}

/** Turns the evidence rows into per-job estimates. `evidence` has one array of rows per query name. */
export function estimateUsage(evidence) {
  const rows = (k) => evidence[k] || [];
  const first = (k, f = 'n') => Number(rows(k)[0]?.[f]) || 0;
  const jobs = [];

  // Captions: one call per new meme, plus failed attempts that came from Claude itself.
  const tagsNow = first('tagsNow');
  const vocab = Math.min(300, Math.round((tagsNow + first('tagsAtStart')) / 2));
  const memeCalls = rows('posts').length;
  const failedCalls = rows('errors').filter((e) => /^(Claude|Couldn't reach)/.test(String(e.last_error || ''))).length;
  const captionIn = rows('posts').reduce((s, p) => s + SIZES.captionInstructions + SIZES.captionNote + vocab * SIZES.tagLine + imageTokens(p.width, p.height, SIZES.captionLongEdge), 0);
  const failedIn = failedCalls * (SIZES.captionInstructions + SIZES.captionNote + vocab * SIZES.tagLine + SIZES.imageFallback);
  if (memeCalls || failedCalls) {
    jobs.push({
      job: 'captions-est',
      calls: memeCalls + failedCalls,
      input: Math.round(captionIn + failedIn),
      output: memeCalls * SIZES.captionOutput,
      basis: `${memeCalls} memes created${failedCalls ? `, ${failedCalls} failed attempts reported by Claude` : ''}, about ${vocab} tags in the list each time`
    });
  }

  const rewriteRows = rows('rewrites');
  if (rewriteRows.length) {
    jobs.push({
      job: 'rewrites-est',
      calls: rewriteRows.length,
      input: rewriteRows.reduce((s, p) => s + SIZES.rewriteInstructions + SIZES.rewriteText + imageTokens(p.width, p.height, SIZES.rewriteImageWidth), 0),
      output: rewriteRows.length * SIZES.rewriteOutput,
      basis: `${rewriteRows.length} rewrite proposals created (regenerated ones are not counted)`
    });
  }

  const reviews = rows('reviews');
  if (reviews.length) {
    jobs.push({
      job: 'tag-review-est',
      calls: reviews.length,
      input: reviews.length * (SIZES.reviewBase + tagsNow * SIZES.reviewLine),
      output: reviews.length * SIZES.reviewOutput,
      basis: `${reviews.length} daily review${reviews.length === 1 ? '' : 's'} (${reviews.reduce((s, r) => s + Number(r.n), 0)} new tags) over about ${tagsNow} tags`
    });
  }

  const folded = first('consolidated');
  if (folded) {
    const calls = Math.ceil(folded / 100);
    jobs.push({
      job: 'tag-consolidation-est',
      calls,
      input: calls * (SIZES.consolidateBase + tagsNow * 13) + folded * SIZES.consolidateLine,
      output: folded * SIZES.consolidateOutput,
      basis: `${folded} tags folded by a consolidation; batches of 100 assumed (dropped tags leave no record, so this is a floor)`
    });
  }
  return jobs;
}

/** What the database cannot say: shown alongside the estimate so nobody mistakes it for complete. */
export const BLIND_SPOTS = [
  'Tag intros and tag examples leave no timestamp, so they are not counted (tag intros run at most once a day, a small call).',
  'Prompt caching, if it was already on, is not subtracted, so captions may be overstated.',
  'Retries after timeouts and answers cut off and re-asked are not visible.'
];
