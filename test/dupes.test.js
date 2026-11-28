import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { createD1, createR2, fakePng, request } from './helpers.js';
import { handleSite } from '../src/site/routes.js';
import { runIngest } from '../src/ingest/index.js';
import { normalizeCaption } from '../src/ingest/caption.js';
import { collectAlerts } from '../src/lib/alerts.js';
import {
  HASH_H,
  HASH_W,
  backfillHashes,
  decodePng,
  dhashFromGray,
  findDuplicate,
  hamming,
  imageDhash,
  loadHashIndex,
  sha256Hex,
  unhashedCount
} from '../src/lib/dupes.js';

/* ---- a small PNG writer, so the reader can be checked against every filter and colour type ---- */
function png({ width, height, color, depth = 8, rows, filter = 0, palette, trns, interlace = 0 }) {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  const bits = color === 3 || color === 0 ? depth : depth * channels;
  const bpp = Math.max(1, bits >> 3);
  const rowBytes = Math.ceil((width * bits) / 8);
  const out = [];
  let prev = new Uint8Array(rowBytes);
  for (const row of rows) {
    out.push(filter);
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? row[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let predict = 0;
      if (filter === 1) predict = a;
      else if (filter === 2) predict = b;
      else if (filter === 3) predict = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        predict = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out.push((row[i] - predict) & 255);
    }
    prev = row;
  }
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, 'ascii');
    Buffer.from(data).copy(b, 8);
    return b;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([depth, color, 0, 0, interlace], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      ...(palette ? [chunk('PLTE', palette)] : []),
      ...(trns ? [chunk('tRNS', trns)] : []),
      chunk('IDAT', deflateSync(Buffer.from(out))),
      chunk('IEND', [])
    ])
  );
}
const rgbRows = (w, h, f) => Array.from({ length: h }, (_, y) => Uint8Array.from({ length: w * 3 }, (_, i) => f(Math.floor(i / 3), y, i % 3)));

test('decodePng reads every row filter', async () => {
  const f = (x, y, c) => (x * 13 + y * 29 + c * 7) % 256;
  for (const filter of [0, 1, 2, 3, 4]) {
    const { width, height, gray } = await decodePng(png({ width: 5, height: 4, color: 2, rows: rgbRows(5, 4, f), filter }));
    assert.equal(width, 5);
    assert.equal(height, 4);
    const expect = 0.299 * f(2, 1, 0) + 0.587 * f(2, 1, 1) + 0.114 * f(2, 1, 2);
    assert.ok(Math.abs(gray[1 * 5 + 2] - expect) < 0.01, `filter ${filter}`);
  }
});

test('decodePng reads grey, grey+alpha, RGBA and palette pictures, treating transparency as white', async () => {
  const g = await decodePng(png({ width: 2, height: 1, color: 0, rows: [Uint8Array.from([0, 200])] }));
  assert.deepEqual([...g.gray], [0, 200]);
  const ga = await decodePng(png({ width: 2, height: 1, color: 4, rows: [Uint8Array.from([0, 255, 0, 0])] }));
  assert.equal(ga.gray[0], 0);
  assert.equal(ga.gray[1], 255); // fully transparent black reads as white
  const rgba = await decodePng(png({ width: 1, height: 1, color: 6, rows: [Uint8Array.from([0, 0, 0, 128])] }));
  assert.ok(Math.abs(rgba.gray[0] - 127) < 1);
  const pal = await decodePng(png({ width: 4, height: 1, color: 3, depth: 2, rows: [Uint8Array.from([0b00011011])], palette: Uint8Array.from([0, 0, 0, 255, 255, 255, 100, 100, 100, 50, 50, 50]) }));
  assert.deepEqual([...pal.gray].map(Math.round), [0, 255, 100, 50]);
});

test('decodePng refuses what it cannot read instead of guessing', async () => {
  await assert.rejects(decodePng(new Uint8Array(40)), /not a PNG/);
  await assert.rejects(decodePng(png({ width: 1, height: 1, color: 2, rows: [Uint8Array.from([1, 2, 3])], interlace: 1 })), /unsupported/);
});

/* ---- the fingerprint ---- */
const grid = (f) => Float32Array.from({ length: HASH_W * HASH_H }, (_, i) => f(i % HASH_W, Math.floor(i / HASH_W)));
const base = grid((x, y) => 128 + 100 * Math.sin(x * 0.9 + y * 0.37) * Math.cos(y * 0.5));
const noisy = grid((x, y) => base[y * HASH_W + x] + ((x * 7 + y * 3) % 5) - 2); // a re-saved copy
const other = grid((x, y) => 128 + 100 * Math.sin(x * 2.3 - y * 1.1) * Math.cos(x * 0.4 + y));

test('copies of a picture differ in a few bits, different pictures in about half', () => {
  const a = dhashFromGray(base);
  assert.equal(a.length, 64);
  assert.equal(hamming(a, a), 0);
  assert.ok(hamming(a, dhashFromGray(noisy)) <= 10, 'a re-saved copy is close');
  assert.ok(hamming(a, dhashFromGray(other)) > 60, 'a different picture is far');
});

test('hamming counts differing bits', () => {
  assert.equal(hamming('0'.repeat(64), 'f'.repeat(64)), 256);
  assert.equal(hamming('0'.repeat(63) + '1', '0'.repeat(64)), 1);
});

test('imageDhash asks the Images binding for a 17x16 squeezed PNG and survives its failure', async () => {
  const calls = [];
  const rows = rgbRows(HASH_W, HASH_H, (x, y, c) => Math.round(base[y * HASH_W + x]));
  const images = {
    input() {
      const step = {};
      calls.push(step);
      return { transform: (o) => ((step.options = o), { output: async (f) => ((step.format = f), { response: () => new Response(png({ width: HASH_W, height: HASH_H, color: 2, rows })) }) }) };
    }
  };
  const hash = await imageDhash(images, new Uint8Array([1, 2, 3]));
  assert.ok(hamming(hash, dhashFromGray(base)) <= 4, 'rounding to whole grey levels barely moves it');
  assert.deepEqual(calls[0].options, { width: 17, height: 16, fit: 'squeeze' });
  const quiet = console.error;
  console.error = () => {};
  try {
    const broken = { input: () => ({ transform: () => ({ output: async () => { throw new Error('down'); } }) }) };
    assert.equal(await imageDhash(broken, new Uint8Array([1])), null);
    const wrongSize = { input: () => ({ transform: () => ({ output: async () => ({ response: () => new Response(png({ width: 2, height: 2, color: 2, rows: rgbRows(2, 2, () => 9) })) }) }) }) };
    assert.equal(await imageDhash(wrongSize, new Uint8Array([1])), null);
  } finally {
    console.error = quiet;
  }
});

test('findDuplicate: identical file first, then closest look-alike within the limit, never blank pictures', () => {
  const index = { bySha: new Map([['same', 7]]), list: [{ postId: 1, dhash: dhashFromGray(base) }, { postId: 2, dhash: dhashFromGray(other) }] };
  assert.deepEqual(findDuplicate(index, { sha256: 'same', dhash: null }), { kind: 'exact', postId: 7, distance: 0 });
  const near = findDuplicate(index, { sha256: 'x', dhash: dhashFromGray(noisy) });
  assert.equal(near.kind, 'near');
  assert.equal(near.postId, 1);
  assert.equal(findDuplicate(index, { sha256: 'x', dhash: dhashFromGray(noisy) }, 0), null);
  const flat = '0'.repeat(64);
  assert.equal(findDuplicate({ bySha: new Map(), list: [{ postId: 9, dhash: flat }] }, { sha256: 'y', dhash: flat }), null);
  assert.equal(findDuplicate(index, { sha256: 'x', dhash: null }), null);
});

/* ---- in the ingest ---- */
const BASE = dhashFromGray(base);
const flip = (hex, n) => {
  let out = hex;
  for (let i = 0; i < n; i++) out = out.slice(0, i) + (parseInt(out[i], 16) ^ 1).toString(16) + out.slice(i + 1);
  return out;
};
const INVERTED = [...BASE].map((c) => (parseInt(c, 16) ^ 15).toString(16)).join('');
// Test files are told apart by the first character of their seed: a = the picture, b = a re-saved copy, c = something else.
const LOOKS = { a: BASE, b: flip(BASE, 2), c: INVERTED };
const hasher = async (_env, bytes) => ({ sha256: await sha256Hex(bytes), dhash: LOOKS[String.fromCharCode(bytes[32])] || null });
const quiet = { error() {} };

function setup(files) {
  const downloads = [];
  const captions = [];
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f', INGEST_BATCH: '10' };
  const drive = {
    files,
    async listImages() {
      return this.files;
    },
    async download(id) {
      downloads.push(id);
      return fakePng(800, 600, id.replace(/-copy$/, '')); // "a-copy" is byte-for-byte the same file as "a"
    }
  };
  const caption = async ({ hint }) => {
    captions.push(hint);
    return normalizeCaption({ title: `Title ${hint}`, alt_text: 'alt', description: 'd', filename: `meme-${hint.replace(/\W+/g, '-')}`, tags: [] });
  };
  const run = () => runIngest(env, { drive, caption, hasher, log: quiet });
  return { env, drive, run, downloads, captions };
}
const file = (id) => ({ id, name: `${id}.png`, mimeType: 'image/png', size: 64 });
// Each run of the real ingest remembers, per R2 binding, that fingerprinting is done; tests that reset it need a fresh binding.
const fresh = (env) => ({ ...env, MEDIA: Object.create(env.MEDIA) });
const rows = (env, sql) => env.DB.raw.prepare(sql).all();

test('an identical file is skipped before Claude is asked anything, and is not downloaded again', async () => {
  const t = setup([file('a'), file('a-copy')]);
  const r = await t.run();
  assert.equal(r.created.length, 1);
  assert.deepEqual(r.duplicates, [{ name: 'a-copy.png', kind: 'exact' }]);
  assert.equal(t.captions.length, 1);
  const row = rows(t.env, 'SELECT * FROM xm_duplicate')[0];
  assert.equal(row.status, 'skipped');
  assert.equal(row.kind, 'exact');
  assert.equal(row.post_id, rows(t.env, 'SELECT id FROM xm_post')[0].id);
  t.downloads.length = 0;
  await t.run();
  assert.equal(t.downloads.length, 0, 'a held file is not fetched on every run');
});

test('a look-alike waits for review; approving adds it, skipping drops it for good', async () => {
  const t = setup([file('a'), file('b'), file('c')]);
  const first = await t.run();
  assert.deepEqual(first.created.map((c) => c.title), ['Title a', 'Title c']);
  assert.deepEqual(first.duplicates, [{ name: 'b.png', kind: 'near' }]);
  assert.equal(t.captions.length, 2, 'no tokens are spent on the held file');
  const held = rows(t.env, 'SELECT * FROM xm_duplicate')[0];
  assert.equal(held.status, 'review');
  assert.equal(held.distance, 2);

  const deps = { verifySession: () => ({ personId: 1, level: 3, roles: ['r'] }), adminRoleId: 'r', loginEnabled: true };
  const call = (path, opts = {}) => handleSite(request(path, { session: 'x', ...opts }), t.env, deps);
  const list = await (await call('/api/site/admin/duplicates')).json();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].match.title, 'Title a');
  assert.match(list.items[0].driveUrl, /drive\.google\.com\/file\/d\/b\/view/);
  assert.ok((await collectAlerts({ ...t.env, ANTHROPIC_API_KEY: 'k' }, { now: new Date() })).some((a) => a.id === 'duplicates-review'));

  // Nothing changes until someone decides, even though the folder is unchanged.
  assert.equal((await t.run()).created.length, 0);

  assert.equal((await call('/api/site/admin/duplicates/decide', { method: 'POST', body: { id: 'b', action: 'add' } })).status, 200);
  const second = await t.run();
  assert.deepEqual(second.created.map((c) => c.title), ['Title b']);
  assert.equal(rows(t.env, "SELECT status FROM xm_duplicate WHERE drive_file_id = 'b'")[0].status, 'approved');
  assert.equal((await call('/api/site/admin/duplicates/decide', { method: 'POST', body: { id: 'b', action: 'add' } })).status, 404);
});

test('"skip it" is permanent, and an automatically skipped copy can still be added', async () => {
  const t = setup([file('a'), file('b'), file('a-copy')]);
  await t.run();
  const deps = { verifySession: () => ({ personId: 1, level: 3, roles: ['r'] }), adminRoleId: 'r', loginEnabled: true };
  const decide = (id, action) => handleSite(request('/api/site/admin/duplicates/decide', { method: 'POST', session: 'x', body: { id, action } }), t.env, deps);
  assert.equal((await decide('b', 'skip')).status, 200);
  assert.equal((await decide('a-copy', 'skip')).status, 404, 'identical copies are already skipped');
  assert.equal((await decide('a-copy', 'add')).status, 200);
  const r = await t.run();
  assert.deepEqual(r.created.map((c) => c.title), ['Title a copy']);
  assert.equal(rows(t.env, "SELECT status FROM xm_duplicate WHERE drive_file_id = 'b'")[0].status, 'dismissed');
  assert.equal((await t.run()).created.length, 0);
  assert.equal(rows(t.env, 'SELECT COUNT(*) AS n FROM xm_post')[0].n, 2);
});

test('decide checks its input and who is asking', async () => {
  const t = setup([]);
  const deps = { verifySession: (s) => (s === 'x' ? { personId: 1, level: 3, roles: ['r'] } : null), adminRoleId: 'r', loginEnabled: true };
  const post = (session, body) => handleSite(request('/api/site/admin/duplicates/decide', { method: 'POST', session, body }), t.env, deps);
  assert.equal((await post(undefined, { id: 'b', action: 'add' })).status, 403);
  assert.equal((await post('x', { id: 'b', action: 'delete' })).status, 400);
  assert.equal((await post('x', {})).status, 400);
  assert.equal((await handleSite(request('/api/site/admin/duplicates'), t.env, deps)).status, 403);
});

test('memes from before the feature are fingerprinted a few per run, then new copies of them are caught', async () => {
  const t = setup([file('a'), file('c')]);
  await t.run();
  t.env.DB.raw.prepare('DELETE FROM xm_image_hash').run(); // as if these memes predate the feature
  t.env.DB.raw.prepare("DELETE FROM xm_state WHERE key = 'hashes_done'").run();
  assert.equal(await unhashedCount(t.env.DB), 2);
  const again = fresh(t.env);
  assert.deepEqual(await backfillHashes(again, { hasher, limit: 1 }), { remaining: 1 });
  assert.equal(await unhashedCount(t.env.DB), 1);
  await backfillHashes(again, { hasher, limit: 1 });
  assert.equal((await backfillHashes(again, { hasher, limit: 1 })).remaining, 0);
  assert.equal(await unhashedCount(t.env.DB), 0);
  assert.equal(rows(t.env, "SELECT value FROM xm_state WHERE key = 'hashes_done'")[0].value, '1');
  const index = await loadHashIndex(t.env.DB);
  assert.equal(index.bySha.size, 2);
  assert.equal(index.list.length, 2);

  t.drive.files.push(file('a-copy'), file('b'));
  const r = await t.run();
  assert.deepEqual(r.duplicates.map((d) => d.kind).sort(), ['exact', 'near']);
  assert.equal(r.created.length, 0);
});

test('hidden memes are fingerprinted from their hidden/ copy', async () => {
  const t = setup([file('a')]);
  await t.run();
  t.env.DB.raw.prepare('DELETE FROM xm_image_hash').run();
  t.env.DB.raw.prepare("DELETE FROM xm_state WHERE key = 'hashes_done'").run();
  const key = rows(t.env, 'SELECT image_key FROM xm_post')[0].image_key;
  const object = t.env.MEDIA.objects.get(key);
  t.env.MEDIA.objects.set(`hidden/${key}`, object);
  t.env.MEDIA.objects.delete(key);
  await backfillHashes(fresh(t.env), { hasher });
  assert.equal(rows(t.env, 'SELECT sha256 FROM xm_image_hash')[0].sha256.length, 64);
});

test('a hashing failure never blocks a meme: without the Images binding only identical files are caught', async () => {
  const env = { DB: createD1(), MEDIA: createR2(), DRIVE_FOLDER_ID: 'f' };
  const drive = { listImages: async () => [file('a'), file('b')], download: async (id) => fakePng(800, 600, id) };
  const caption = async ({ hint }) => normalizeCaption({ title: hint, alt_text: 'a', description: '', filename: `m-${hint}`, tags: [] });
  const r = await runIngest(env, { drive, caption, log: quiet }); // the real hasher, no IMAGES binding
  assert.equal(r.created.length, 2);
  assert.equal(rows({ DB: env.DB }, 'SELECT dhash FROM xm_image_hash')[0].dhash, null);
  assert.equal(rows({ DB: env.DB }, 'SELECT sha256 FROM xm_image_hash')[0].sha256.length, 64);
});
