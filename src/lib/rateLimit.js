/**
 * Per-IP limits on the endpoints anyone can call without logging in (Workers Rate Limiting
 * bindings in wrangler.jsonc). Counts are per Cloudflare location and approximate: this stops
 * scripts hammering an endpoint, not a determined, distributed attacker.
 *
 * - Stats pings (/api/site/track/*): over the limit they are quietly dropped (204, as if counted),
 *   so a script inflating views or shares learns nothing.
 * - Contact form and login (/api/site/contact, /api/auth/*): over the limit they get 429.
 *
 * Without a binding (tests, local dev before the binding exists) nothing is limited.
 */
const RULES = [
  { binding: 'TRACK_LIMITER', quiet: true, match: (method, path) => method === 'POST' && path.startsWith('/api/site/track/') },
  { binding: 'FORM_LIMITER', match: (method, path) => method === 'POST' && path === '/api/site/contact' },
  { binding: 'LOGIN_LIMITER', match: (method, path) => method === 'POST' && path.startsWith('/api/auth/') }
];

/** A response to send instead when this request is over its limit, else null. */
export async function rateLimited(request, env) {
  const method = request.method.toUpperCase();
  const { pathname } = new URL(request.url);
  const rule = RULES.find((r) => r.match(method, pathname));
  const limiter = rule && env[rule.binding];
  const ip = request.headers.get('cf-connecting-ip');
  if (!limiter?.limit || !ip) return null;
  let success = true;
  try {
    ({ success } = await limiter.limit({ key: ip }));
  } catch {
    return null; // a limiter outage must not take the site down with it
  }
  if (success) return null;
  if (rule.quiet) return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  return new Response(JSON.stringify({ error: 'Too many tries. Wait a minute and try again.' }), {
    status: 429,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '60' }
  });
}
