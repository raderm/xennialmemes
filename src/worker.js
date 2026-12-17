/*
  xennialmemes.com — one Cloudflare Worker for the whole site.

    /assets/*      static files from ./public (served by Workers Static Assets)
    /i/*           meme images from the MEDIA R2 bucket
    /api/site/*    favorites, comments, handles, feed, admin  (src/site/api.js)
    /api/*         engine9 core: people, login (/api/auth/*), health (/api/ok)
    everything else  server-rendered pages (src/site/routes.js)

  Cron triggers in wrangler.jsonc run the Google Drive ingest (every 10
  minutes, followed by up to three source lookups, src/ingest/sources.js)
  and the tag upkeep job (daily, followed by a check of source links).

  The engine9 part follows @engine9/core's cloudflare/worker.js: same
  PersonWorker, key store and createApi config. `npx e9core setup` fills in
  the D1 id, E9_ACCOUNT_ID and E9_PLUGIN_ID in wrangler.jsonc, and writes
  E9_PUBLIC_API_KEY, E9_ADMIN_API_KEY and SESSION_SECRET to .env.
*/
import PersonWorker from '@engine9/core/PersonWorker';
import pluginEntries, { packageVersions } from '@engine9/core/plugins/site';
import { createPluginRegistry } from '@engine9/core/pluginRegistry';
import { SqlApiKeyStore } from '@engine9/core/auth';
import { verifySessionToken } from '@engine9/core/auth/delegate';
import { roleSegmentId } from '@engine9/core/auth/roles';
import { BatchLogger, NullLogger, r2Sink } from '@engine9/core/logging';
import { createApi } from '@engine9/core/api';
import { PersonIdentifierDO } from '@engine9/core/id';
import { handleSite, notFound } from './site/routes.js';
import { runIngest } from './ingest/index.js';
import { runTagUpkeep } from './ingest/tagUpkeep.js';
import { fillFromSpares } from './lib/listings/listing.js';
import { checkSourceLinks, resolvePending } from './ingest/sources.js';
import { meter, routeName } from './lib/metered.js';
import { recordJobRun } from './lib/alerts.js';
import { withSecurityHeaders } from './lib/security.js';
import { rateLimited } from './lib/rateLimit.js';
import { servePage } from './lib/edgeCache.js';

export { PersonIdentifierDO };

/** Must match the second entry in wrangler.jsonc triggers.crons. */
const TAG_UPKEEP_CRON = '23 8 * * *';

const plugins = pluginEntries
  ? createPluginRegistry(pluginEntries, { packageVersions: packageVersions || {} })
  : null;

function engine9Api(env, ctx) {
  const worker = new PersonWorker({
    accountId: env.E9_ACCOUNT_ID || 'xennialmemes',
    d1: env.DB,
    personIds: env.PERSON_IDS,
    plugins
  });
  return createApi({
    worker,
    keyStore: new SqlApiKeyStore({ worker }),
    logger: env.LOG_BUCKET ? new BatchLogger({ sink: r2Sink(env.LOG_BUCKET) }) : new NullLogger(),
    delegate: env.SESSION_SECRET
      ? { sessionSecret: env.SESSION_SECRET, delegateUrl: env.DELEGATE_URL, domain: env.E9_DOMAIN }
      : null,
    config: {
      pluginId: env.E9_PLUGIN_ID,
      defaultRemoteInputId: 'website',
      upsertTables: ['person_name', 'person_email', 'person_phone', 'person_address', 'person_segment'],
      allowedOrigins: env.E9_ALLOWED_ORIGINS || '',
      // engine9's standard roles: the account's `admin` role segment. Members
      // get it in their session's roles at login (see src/site/api.js adminStatus).
      roles: 'standard'
    }
  });
}

function deps(env) {
  return {
    loginEnabled: !!env.SESSION_SECRET,
    adminRoleId: roleSegmentId(env.E9_ACCOUNT_ID || 'xennialmemes', 'admin'),
    verifySession: (token) => (env.SESSION_SECRET ? verifySessionToken(token, { secret: env.SESSION_SECRET }) : null),
    runIngest,
    runTagUpkeep
  };
}

export default {
  async fetch(request, env, ctx) {
    // Per-IP limits on the open endpoints (stats pings, contact form, login): src/lib/rateLimit.js.
    const limited = await rateLimited(request, env);
    if (limited) return withSecurityHeaders(limited, env, request);
    // Public pages come from Cloudflare's cache when it has them: src/lib/edgeCache.js.
    return servePage(request, env, ctx, () => respond(request, env, ctx));
  },

  async scheduled(controller, env, ctx) {
    return runScheduled(controller, env, ctx);
  }
};

async function respond(request, env, ctx) {
  // Count the D1 rows the site's own queries read for this request. Sent as
  // response headers (x-d1-rows-read) and, with LOG_D1_READS = "true", logged.
  const { db, stats } = meter(env.DB);
  const site = await handleSite(request, { ...env, DB: db }, deps(env));
  if (site) {
    const res = new Response(site.body, site);
    res.headers.set('x-d1-rows-read', String(stats.rowsRead));
    res.headers.set('x-d1-queries', String(stats.queries));
    if (env.LOG_D1_READS === 'true') {
      const route = routeName(new URL(request.url).pathname);
      console.log(JSON.stringify({ d1: route, rows_read: stats.rowsRead, rows_written: stats.rowsWritten, queries: stats.queries }));
    }
    return res;
  }

  const { pathname } = new URL(request.url);
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return engine9Api(env, ctx).handleFetch(request, { basePath: '/api', ctx });
  }
  return withSecurityHeaders(notFound(env), env, request);
}

async function runScheduled(controller, env, ctx) {
  // Two crons (wrangler.jsonc): Drive ingest every 10 minutes, tag upkeep once a day.
  const upkeep = controller.cron === TAG_UPKEEP_CRON;
  const [name, key, run] = upkeep ? ['tag upkeep', 'tag-upkeep', runTagUpkeep] : ['ingest', 'ingest', runIngest];
  // Source work rides along with each job. It never fails the job: lookup errors wait on /admin/sources.
  // Re-checking older credits (auditSources) is manual only, from the Sources page, to save Claude tokens.
  const extra = upkeep
    ? ['source links', checkSourceLinks]
    : ['source lookups', async (e) => ({ lookups: await resolvePending(e) })];
  const { db, stats } = meter(env.DB);
  ctx.waitUntil(
    (async () => {
      try {
        const summary = await run({ ...env, DB: db });
        console.log(name, JSON.stringify({ ...summary, d1: stats }));
        await recordJobRun(env.DB, key, { ok: true, summary: counts(summary) });
      } catch (err) {
        console.error(`${name} failed`, err?.message || err);
        await recordJobRun(env.DB, key, { ok: false, error: err?.message || String(err) });
      }
      try {
        console.log(extra[0], JSON.stringify(await extra[1]({ ...env, DB: db })));
      } catch (err) {
        console.error(`${extra[0]} failed`, err?.message || err);
      }
      // The Listings: today and tomorrow (Eastern) each get a grid, from the approved
      // spares if none was scheduled. This cron runs at 3:23 or 4:23 AM Eastern, so
      // tomorrow's grid is in place about 20 hours before it goes live.
      if (upkeep) {
        try {
          console.log('listings spares', JSON.stringify(await fillFromSpares(db)));
        } catch (err) {
          console.error('listings spares failed', err?.message || err);
        }
      }
    })()
  );
}

/** A job's result reduced to numbers: list lengths and counts, nothing else. */
function counts(summary) {
  if (!summary || typeof summary !== 'object') return undefined;
  return Object.fromEntries(
    Object.entries(summary)
      .map(([k, v]) => [k, Array.isArray(v) ? v.length : v])
      .filter(([, v]) => typeof v === 'number' || typeof v === 'boolean')
  );
}
