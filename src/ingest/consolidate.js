/**
 * Consolidate the tag vocabulary: every tag with only one published meme is
 * either folded into a broader tag (an existing one, or a new one that gathers
 * at least two memes) or dropped. Nothing changes until a plan is applied.
 *
 *   planConsolidation(env)  one Claude call per batch of tags; writes nothing
 *   mergePlans(parts)  joins the batches into one plan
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
import { callTool, modelFor } from './claude.js';
import { usageRecorder } from '../lib/usage.js';
import { SHORTLIST_MAX_SHARE, nearest, tagVectors } from '../lib/tagEmbeddings.js';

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

/** Single-meme tags sent to Claude per call, so its answer fits in one reply. */
export const PLAN_BATCH = 100;
/** Existing tags offered as homes for each single-meme tag, when embeddings narrow the list. */
export const HOMES_PER_TAG = 10;

/**
 * Ask Claude for a plan for one batch of single-meme tags (offset, limit).
 * `proposed` lists new tags suggested by earlier batches ({label, category}),
 * so later batches can add to them. Returns { singles, next, groups, drop };
 * each group lists the memes it would gather. Combine batches with mergePlans.
 */
export async function planConsolidation(env, { ask = callTool, offset = 0, limit = PLAN_BATCH, proposed = [], vectors: getVectors = tagVectors, log = console } = {}) {
  const db = env.DB;
  const [vocab, singlePosts] = await Promise.all([vocabulary(db), singleTagPosts(db)]);
  const bySlug = new Map(vocab.map((t) => [t.tag, t]));
  const allSingles = vocab.filter((t) => singlePosts.has(t.tag)).sort((x, y) => (x.tag < y.tag ? -1 : 1));
  const start = Math.max(0, Number(offset) || 0);
  const size = Math.max(1, Math.min(Number(limit) || PLAN_BATCH, PLAN_BATCH));
  const singles = allSingles.slice(start, start + size);
  const next = start + size < allSingles.length ? start + size : null;
  if (!singles.length) return { singles: allSingles.length, next: null, groups: [], drop: [] };
  let multis = vocab.filter((t) => t.n >= 2);
  // With embeddings, offer only the existing tags closest to this batch's single-meme tags, not all of them.
  const vectors = await getVectors(env, vocab, { log });
  let narrowed = false;
  if (vectors && multis.length) {
    const among = new Set(multis.map((t) => t.tag));
    const homes = new Set();
    for (const t of singles) for (const n of nearest(vectors, t.tag, { k: HOMES_PER_TAG, among })) homes.add(n.tag);
    if (homes.size <= multis.length * SHORTLIST_MAX_SHARE) {
      multis = multis.filter((t) => homes.has(t.tag));
      narrowed = true;
    }
  }
  const earlier = (Array.isArray(proposed) ? proposed : []).filter((g) => g?.label).slice(0, 300);

  const text = [
    narrowed
      ? `Existing tags used by 2+ memes that are closest in meaning to the single-meme tags below (${multis.length}; the rest are not shown):`
      : `Tags used by 2+ memes (${multis.length}):`,
    ...multis.map((t) => `${t.tag} | ${t.label} | ${t.n}`),
    '',
    earlier.length
      ? `New tags already proposed for other single-meme tags. To add to one, leave existing_target "" and use exactly the same label:\n${earlier.map((g) => `${g.label} [${g.category}]`).join('\n')}\n`
      : '',
    `Tags used by exactly 1 meme (${singles.length} of ${allSingles.length}), with that meme's title:`,
    ...singles.map((t) => `${t.tag} | ${t.label} | "${singlePosts.get(t.tag).title}"`)
  ].join('\n');
  const out = await ask({
    apiKey: env.ANTHROPIC_API_KEY,
    model: modelFor(env),
    system: SYSTEM,
    content: [{ type: 'text', text }],
    tool: TOOL,
    maxTokens: 16000,
    onUsage: usageRecorder(db, 'tag-consolidation')
  });

  const batch = new Set(singles.map((t) => t.tag));
  const used = new Set();
  const take = (slug) => batch.has(slug) && !used.has(slug) && used.add(slug);
  const groups = [];
  for (const g of out?.groups || []) {
    const fold = (g.fold || []).filter(take);
    if (!fold.length) continue;
    const label = String(g.label || '').trim().slice(0, 60);
    let target = String(g.existing_target || '').trim();
    if (target && !(bySlug.get(target)?.n >= 2)) target = '';
    if (!target && bySlug.get(normalizeTag(label))?.n >= 2) target = normalizeTag(label);
    if (!target && !label) {
      for (const f of fold) used.delete(f);
      continue;
    }
    const posts = fold.map((f) => ({ tag: f, ...singlePosts.get(f) }));
    groups.push(
      target
        ? { existing_target: target, fold, posts }
        : { existing_target: '', label, category: normalizeCategory(g.category), description: String(g.description || '').trim().slice(0, 400), fold, posts }
    );
  }
  const drop = (out?.drop || []).filter(take);
  const left = singles.filter((t) => !used.has(t.tag)).map((t) => t.tag);
  return { singles: allSingles.length, next, groups, drop, left, narrowed };
}

/**
 * Combine batch plans into one: groups with the same target or label become
 * one group, and a new tag that still gathers fewer than 2 memes is removed
 * (its tags are listed in `left` for a later run or a hand fix).
 */
export function mergePlans(parts) {
  const byKey = new Map();
  const drop = [];
  const left = [];
  for (const part of parts) {
    drop.push(...(part.drop || []));
    left.push(...(part.left || []));
    for (const g of part.groups || []) {
      const key = g.existing_target ? `old:${g.existing_target}` : `new:${normalizeTag(g.label)}`;
      const have = byKey.get(key);
      if (have) {
        have.fold.push(...g.fold);
        have.posts.push(...(g.posts || []));
      } else byKey.set(key, { ...g, fold: [...g.fold], posts: [...(g.posts || [])] });
    }
  }
  const groups = [];
  for (const g of byKey.values()) {
    if (!g.existing_target && new Set(g.posts.map((p) => p.id)).size < 2) left.push(...g.fold);
    else groups.push(g);
  }
  groups.sort((x, y) => y.fold.length - x.fold.length);
  const problems = left.length ? [`${left.length} single-meme tags were not placed: ${left.join(', ')}. Run the plan again or fold them by hand.`] : [];
  return { singles: parts[0]?.singles || 0, groups, drop, problems };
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
    db.prepare('DELETE FROM xm_tag_example WHERE tag = ?').bind(slug),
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
        if (fold.length < 2) {
          summary.skipped.push(...fold);
          continue;
        }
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
