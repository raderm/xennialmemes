/**
 * Count D1 rows read and written by the site's own queries during one request
 * or cron run, from the `meta` D1 returns with every result.
 *
 * `first()` is answered through `all()` because D1's `first()` doesn't return
 * `meta`; every `first()` in this codebase targets one row (a key, a unique
 * column, or LIMIT 1), so the result is the same.
 */
export function meter(db) {
  const stats = { rowsRead: 0, rowsWritten: 0, queries: 0 };
  const add = (meta) => {
    stats.queries++;
    if (meta) {
      stats.rowsRead += Number(meta.rows_read) || 0;
      stats.rowsWritten += Number(meta.rows_written) || 0;
    }
  };

  const wrap = (stmt) => ({
    _inner: stmt,
    bind: (...args) => wrap(stmt.bind(...args)),
    async all() {
      const result = await stmt.all();
      add(result.meta);
      return result;
    },
    async run() {
      const result = await stmt.run();
      add(result.meta);
      return result;
    },
    async first(column) {
      const result = await stmt.all();
      add(result.meta);
      const row = result.results?.[0] ?? null;
      return column !== undefined && row ? row[column] : row;
    },
    raw: (...args) => stmt.raw(...args)
  });

  const metered = {
    prepare: (sql) => wrap(db.prepare(sql)),
    async batch(statements) {
      const results = await db.batch(statements.map((s) => s?._inner ?? s));
      for (const result of results || []) add(result?.meta);
      return results;
    },
    exec: (...args) => db.exec(...args)
  };
  if (db.raw) metered.raw = db.raw; // test helper access
  return { db: metered, stats };
}

/** A short name for the kind of request, for grouping reads in logs. */
export function routeName(pathname) {
  if (pathname === '/') return 'home';
  if (pathname.startsWith('/i/')) return 'image';
  if (pathname.startsWith('/p/')) return 'post';
  if (pathname.startsWith('/tag/')) return 'tag';
  if (pathname === '/tags' || pathname === '/tags/') return 'topics';
  if (pathname === '/news' || pathname.startsWith('/news/')) return 'news';
  if (pathname.startsWith('/api/site/')) return `api:${pathname.slice(10).split('/')[0] || '-'}`;
  return pathname.replace(/^\//, '') || 'other';
}
