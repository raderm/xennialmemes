/** Test doubles: a D1-shaped wrapper over node:sqlite and an in-memory R2 bucket. */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { buildPrompts, setPrompts } from '../src/lib/prompts.js';
import { TEST_PROMPT_BODIES } from './fixtures/prompts.js';

// Calls that don't load prompts from a database (a direct captionImage, say) use the test set.
setPrompts(buildPrompts(TEST_PROMPT_BODIES));

class Statement {
  constructor(db, sql, args = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    return new Statement(this.db, this.sql, args);
  }
  async all() {
    return { results: this.db.prepare(this.sql).all(...this.args) };
  }
  async first() {
    return this.db.prepare(this.sql).get(...this.args) ?? null;
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.args);
    return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

/** A fresh database with every site migration, and the test prompts unless { prompts: false }. */
export function createD1({ prompts = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of ['0001_site.sql', '0002_tags.sql', '0003_image_lookup.sql', '0004_state.sql', '0005_rewrite.sql', '0006_tag_example.sql', '0007_pages.sql', '0008_usage.sql', '0009_alerts.sql', '0010_duplicates.sql', '0011_news.sql', '0012_sources.sql', '0013_tag_embeddings.sql', '0014_source_checks.sql', '0015_prompts.sql', '0016_listings.sql', '0017_listings_bonus.sql']) {
    db.exec(readFileSync(new URL(`../migrations-site/${file}`, import.meta.url), 'utf8'));
  }
  if (prompts) {
    const insert = db.prepare('INSERT INTO xm_prompt (key, body) VALUES (?, ?)');
    for (const [key, body] of Object.entries(TEST_PROMPT_BODIES)) insert.run(key, body);
  }
  return {
    raw: db,
    prepare: (sql) => new Statement(db, sql),
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  };
}

export function createR2() {
  const objects = new Map();
  return {
    objects,
    async put(key, value, opts = {}) {
      objects.set(key, { bytes: new Uint8Array(value), httpMetadata: opts.httpMetadata || {}, customMetadata: opts.customMetadata || {} });
    },
    async get(key) {
      const o = objects.get(key);
      if (!o) return null;
      return {
        httpMetadata: o.httpMetadata,
        customMetadata: o.customMetadata,
        arrayBuffer: async () => o.bytes.slice().buffer,
        text: async () => new TextDecoder().decode(o.bytes),
        body: new Blob([o.bytes]).stream(),
        httpEtag: '"etag"',
        writeHttpMetadata(headers) {
          if (o.httpMetadata.contentType) headers.set('content-type', o.httpMetadata.contentType);
          if (o.httpMetadata.cacheControl) headers.set('cache-control', o.httpMetadata.cacheControl);
        }
      };
    },
    async delete(keys) {
      for (const k of [].concat(keys)) objects.delete(k);
    }
  };
}

/** A 1x1-ish PNG header with the given size, enough for imageSize(). */
export function fakePng(width, height, seed = '') {
  const b = new Uint8Array(64);
  // A seed (such as the Drive file id) makes otherwise identical test images differ, as real files do.
  [...String(seed)].forEach((ch, i) => (b[32 + (i % 30)] = (b[32 + (i % 30)] * 31 + ch.charCodeAt(0)) & 255));
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const v = new DataView(b.buffer);
  v.setUint32(16, width);
  v.setUint32(20, height);
  return b;
}

/** Sessions in tests are just "person:<id>" or "admin:<id>". */
export function fakeVerify(token) {
  const m = /^(person|admin):(\d+)$/.exec(token || '');
  if (!m) return null;
  return { personId: Number(m[2]), email: m[1] === 'admin' ? 'boss@example.com' : `p${m[2]}@example.com` };
}

export function request(path, { method = 'GET', session, body, headers = {} } = {}) {
  const h = new Headers(headers);
  if (session) h.set('x-engine9-session', session);
  if (body !== undefined) h.set('content-type', 'application/json');
  return new Request(`https://xennialmemes.com${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}
