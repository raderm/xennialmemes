import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateUsage, evidenceQueries, imageTokens, SIZES } from '../src/lib/usageEstimate.js';

test('imageTokens shrinks big images and caps the cost', () => {
  assert.equal(imageTokens(800, 800, 1568), Math.round((800 * 800) / 750));
  assert.ok(imageTokens(4000, 4000, 1568) <= 1600);
  assert.equal(imageTokens(null, null, 1568), SIZES.imageFallback);
});

test('evidenceQueries needs ISO timestamps and uses the window', () => {
  assert.throws(() => evidenceQueries('yesterday', '2026-11-27T12:00:00Z'));
  assert.throws(() => evidenceQueries("2026-11-27T00:00:00Z'; DROP TABLE x;--", '2026-11-27T12:00:00Z'));
  const q = evidenceQueries('2026-11-27T00:00:00Z', '2026-11-27T12:00:00Z');
  assert.match(q.posts, /created_at >= '2026-11-27T00:00:00Z' AND created_at < '2026-11-27T12:00:00Z'/);
});

test('an empty window estimates nothing', () => {
  assert.deepEqual(estimateUsage({}), []);
});

test('counts one caption call per meme plus Claude-reported failures', () => {
  const jobs = estimateUsage({
    posts: [{ width: 800, height: 800 }, { width: 600, height: 900 }],
    errors: [{ last_error: 'Claude ran out of room before finishing its answer' }, { last_error: 'Drive download failed' }],
    tagsNow: [{ n: 100 }],
    tagsAtStart: [{ n: 80 }]
  });
  const c = jobs.find((j) => j.job === 'captions-est');
  assert.equal(c.calls, 3);
  assert.equal(c.output, 2 * SIZES.captionOutput);
  assert.ok(c.input > 3 * SIZES.captionInstructions);
});

test('rewrites, reviews and consolidation each get a row', () => {
  const jobs = estimateUsage({
    rewrites: [{ width: 800, height: 600 }],
    reviews: [{ reviewed_at: 'a', n: 12 }],
    tagsNow: [{ n: 50 }],
    consolidated: [{ n: 250 }]
  });
  assert.deepEqual(jobs.map((j) => j.job).sort(), ['rewrites-est', 'tag-consolidation-est', 'tag-review-est']);
  assert.equal(jobs.find((j) => j.job === 'tag-consolidation-est').calls, 3);
  assert.equal(jobs.find((j) => j.job === 'tag-review-est').calls, 1);
});
