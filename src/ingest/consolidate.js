/**
 * Consolidate the tag vocabulary: every tag with only one published meme is
 * either folded into a broader tag (an existing one, or a new one that gathers
 * at least two memes) or dropped. Nothing changes until a plan is applied.
 *
 *   planConsolidation(env)  one Claude call; returns a plan and writes nothing
 *   applyConsolidation(db, plan)  carries out (part of) a plan
 *
 * Folded tags go through mergeTag, so /tag/<old> keeps working as a redirect.
 * Labels and descriptions for new tags are written in the site voice
 * (src/voice.js). A plan is plain JSON so it can be read and edited between the
 * two steps (scripts/tags-consolidate.js).
 */
import { normalizeTag, parseTags } from '../lib/util.js';
import { CATEGORIES, CATEGORY_IDS, addTags, invalidateTagCounts, mergeTag, normalizeCategory, updateTag, vocabulary } from '../lib/tags.js';
import { VOICE } from '../voice.js';
import { callTool, DEFAULT_MODEL } from './claude.js';

/** D1 limits how many queries one request can make, so apply works in parts. */
export const APPLY_MAX_OPERATIONS = 60;

const TOOL = {
  name: 'consolidate_tags',
  description: 'JSON plan for the tag vocabulary, following the schema field descriptions.',
  input_schema: {
    type: 'object',
    properties: {
      groups: {
        type: 'array',
        description: 'Broader tags that single-meme tags are folded into.',
        items: {
          type: 'object',
          properties: {
            existing_target: {
              type: 'string',
              description: 'Slug of an existing tag (one that already has 2+ memes) to fold into, or "" to create a new tag.'
            },
            label: { type: 'string', description: 'Display name of the new tag, 1-4 words. Ignored when existing_target is set.' },
            category: { type: 'string', enum: CATEGORY_IDS, description: 'Ignored when existing_target is set.' },
            description: {
              type: 'string',
              description: 'One sentence in the site voice, under 160 characters, that sets up the topic. Ignored when existing_target is set.'
            },
            fold: { type: 'array', items: { type: 'string' }, description: 'Slugs of single-meme tags to fold into this group.' }
          },
          required: ['existing_target', 'label', 'category', 'description', 'fold']
        }
      },
      drop: {
        type: 'array',
        items: { type: 'string' },
        description: 'Slugs of single-meme tags with no sensible home. They are deleted.'
      }
    },
    required: ['groups', 'drop']
  }
};

const SYSTEM = `You consolidate the tag vocabulary of xennialmemes.com, a meme site for Xennials. Tags are how visitors browse and how search visitors arrive, so the set should be small and each tag should hold several memes.

You get every tag with how many memes use it, and, for tags used by only one meme, that meme's title. Goal: no tag is left with a single meme.

For each single-meme tag, choose one of:
1. Fold it into an existing tag that has 2+ memes, when it truly belongs there (set existing_target).
2. Fold it, with at least one other single-meme tag, into a NEW broader tag. A new tag must gather 2 or more single-meme tags (so 2+ memes). Be creative but findable: think "Saturday Morning Cartoons", "Dial-Up Days", "Mall Culture", "Things We Rewound". The label should still contain words a Xennial would search for, and may carry a light touch of the site voice. Don't invent a tag so broad it means nothing ("Nostalgia", "90s Stuff").
3. Drop it, only when it fits nowhere. Prefer folding. Aim to drop fewer than 10% of the single-meme tags.

Use each single-meme slug at most once, across fold and drop. Categories: ${CATEGORIES.map((c) => `${c.id} = ${c.label}`).join('; ')}.

The site voice, for new labels and descriptions:
${VOICE}`;

/** Published memes per tag, with the single-meme tags' post titles. */
async function singleTagPosts(db) {
  const { results } = await db
    .prepare(
      `SELECT pt.tag, p.id, p.title FROM xm_post_tag pt JOIN xm_post p ON p.id = pt.post_id
        WHERE p.status = 'published' AND pt.tag IN (
          SELECT pt2.tag FROM xm_post_tag pt2 JOIN xm_post p2 ON p2.id = pt2.post_id
           WHERE p2.status = 'published' GROUP BY pt2.tag HAVING COUNT(*) = 1)`
    )
    .all();
  return new Map(results.map((r) => [r.tag, { id: r.id, title: r.title }]));
}

/**
 * Ask Claude for a plan. Returns { singles, groups, drop, problems }; each group
 * lists the memes it would gather so the plan can be read before it is applied.
 */
export async function planConsolidation(env, { ask = callTool } = {}) {
  const db = env.DB;
  const [vocab, singlePosts] = await Promise.all([vocabulary(db), singleTagPosts(db)]);
  const bySlug = new Map(vocab.map((t) => [t.tag, t]));
  const singles = vocab.filter((t) => singlePosts.has(t.tag));
  const multis = vocab.filter((t) => t.n >= 2);
  if (!singles.length) return { singles: 0, groups: [], drop: [], problems: [] };

  const text = [
    `Tags used by 2+ memes (${multis.length}):`,
    ...multis.map((t) => `${t.tag} | ${t.label} | ${t.n}`),
    '',
    `Tags used by exactly 1 meme (${singles.length}), with that meme's title:`,
    ...singles.map((t) => `${t.tag} | ${t.label} | "${singlePosts.get(t.tag).title}"`)
  ].join('\n');
  const out = await ask({
    apiKey: env.ANTHROPIC_API_KEY,
    model: env.CLAUDE_MODEL || DEFAULT_MODEL,
    system: SYSTEM,
    content: [{ type: 'text', text }],
    tool: TOOL,
    maxTokens: 16000
  });

  const problems = [];
  const used = new Set();
  const take = (slug) => {
    if (!singlePosts.has(slug)) return false;
    if (used.has(slug)) return false;
    used.add(slug);
    return true;
  };
  const groups = [];
  for (const g of out?.groups || []) {
    const fold = (g.fold || []).filter(take);
    const label = String(g.label || '').trim().slice(0, 60);
    let target = String(g.existing_target || '').trim();
    if (target && !(bySlug.get(target)?.n >= 2)) target = '';
    if (!target) {
      const slug = normalizeTag(label);
      if (bySlug.get(slug)?.n >= 2) target = slug;
    }
    const posts = fold.map((s) => ({ tag: s, ...singlePosts.get(s) }));
    if (!target && (!label || new Set(posts.map((p) => p.id)).size < 2)) {
      for (const s of fold) used.delete(s);
      if (fold.length) problems.push(`Not enough memes for new tag "${label}"; its tags are left for review.`);
      continue;
    }
    if (!fold.length) continue;
    groups.push(
      target
        ? { existing_target: target, fold, posts }
        : { existing_target: '', label, category: normalizeCategory(g.category), description: String(g.description || '').trim().slice(0, 400), fold, posts }
    );
  }
  const drop = (out?.drop || []).filter(take);
  const left = singles.filter((t) => !used.has(t.tag)).map((t) => t.tag);
  if (left.length) problems.push(`${left.length} single-meme tags were not placed: ${left.join(', ')}. Run the plan again or fold them by hand.`);
  return { singles: singles.length, groups, drop, problems };
}

/** Delete a tag from every post, unless that would leave a post with no tags. */
async function dropTag(db, slug) {
  const { results } = await db
    .prepare('SELECT p.id, p.tags FROM xm_post_tag pt JOIN xm_post p ON p.id = pt.post_id WHERE pt.tag = ?')
    .bind(slug)
    .all();
  for (const p of results) if (parseTags(p.tags).filter((t) => t !== slug).length === 0) return false;
  await db.batch([
    ...results.map((p) =>
      db.prepare('UPDATE xm_post SET tags = ? WHERE id = ?').bind(JSON.stringify(parseTags(p.tags).filter((t) => t !== slug)), p.id)
    ),
    db.prepare('DELETE FROM xm_post_tag WHERE tag = ?').bind(slug),
    db.prepare('DELETE FROM xm_tag WHERE tag = ?').bind(slug)
  ]);
  return true;
}

/** Number of database-heavy steps in a plan; callers send at most APPLY_MAX_OPERATIONS at a time. */
export const planSize = (plan) => (plan?.groups || []).reduce((n, g) => n + 1 + (g.fold?.length || 0), 0) + (plan?.drop?.length || 0);

/**
 * Carry out a plan (or one part of it). Only tags that currently exist and
 * have exactly one published meme are touched, so a stale or edited plan can
 * not damage popular tags.
 */
export async function applyConsolidation(db, plan) {
  const vocab = new Map((await vocabulary(db)).map((t) => [t.tag, t]));
  const isSingle = (slug) => vocab.get(slug)?.n === 1;
  const summary = { folded: 0, created: [], dropped: 0, kept: [], skipped: [] };
  for (const g of plan?.groups || []) {
    const fold = (g.fold || []).filter(isSingle);
    if (!fold.length) continue;
    let target = String(g.existing_target || '');
    if (target) {
      if (!(vocab.get(target)?.n >= 2)) {
        summary.skipped.push(...fold);
        continue;
      }
    } else {
      const label = String(g.label || '').trim().slice(0, 60);
      target = normalizeTag(label);
      if (!target) {
        summary.skipped.push(...fold);
        continue;
      }
      if (!vocab.has(target)) {
        await addTags(db, [{ tag: target, label, category: normalizeCategory(g.category) }]);
        await updateTag(db, target, { description: g.description || null, reviewed: true });
        vocab.set(target, { tag: target, label, n: 0 });
        summary.created.push(target);
      }
    }
    for (const from of fold) {
      if (from === target) continue;
      await mergeTag(db, from, target, 'consolidate');
      vocab.delete(from);
      const t = vocab.get(target);
      if (t) t.n += 1;
      summary.folded++;
    }
  }
  for (const slug of plan?.drop || []) {
    if (!isSingle(slug) || !vocab.has(slug)) continue;
    if (await dropTag(db, slug)) {
      summary.dropped++;
      vocab.delete(slug);
    } else summary.kept.push(slug);
  }
  await invalidateTagCounts(db);
  return summary;
}
