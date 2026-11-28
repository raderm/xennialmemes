/**
 * Security headers for every response the Worker builds, chiefly the Content Security Policy.
 *
 * The policy lets pages run only scripts served from this site (plus Cloudflare Turnstile on /contact),
 * so a bug that lets someone put markup on a page (a comment, a title, the About page editor)
 * cannot also run their code. Styles may be inline because the engine9 login widget injects a <style>
 * into its shadow DOM and the mosaic sets an aspect ratio per tile; script is the part that matters.
 *
 * CSP_MODE in wrangler.jsonc: "enforce" (default), "report-only" (the browser logs what it would
 * have blocked, in its console, and blocks nothing) or "off".
 */
const DEFAULT_DELEGATE = 'https://delegate.engine9.ai';
const TURNSTILE = 'https://challenges.cloudflare.com';

const originOf = (url, fallback) => {
  try {
    return new URL(url).origin;
  } catch {
    return fallback;
  }
};

/** The policy text for a page. `path` decides whether Turnstile may load (only the contact form uses it). */
export function contentSecurityPolicy(env, { path = '/', secure = true } = {}) {
  const turnstile = path === '/contact' || path === '/contact/';
  const delegate = originOf(env.DELEGATE_URL, DEFAULT_DELEGATE);
  return [
    "default-src 'self'",
    `script-src 'self'${turnstile ? ` ${TURNSTILE}` : ''}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    // Login talks to the engine9 delegate (discovery and keys); everything else is this site's own API.
    `connect-src 'self' ${delegate}`,
    `frame-src ${turnstile ? TURNSTILE : "'none'"}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(secure ? ['upgrade-insecure-requests'] : [])
  ].join('; ');
}

/** What an uploaded image may do if someone opens its address directly: nothing but display. */
const IMAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const PERMISSIONS = 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()';

/**
 * The response with security headers added. Pages get the policy; images get a locked-down one;
 * everything gets nosniff. Returns a new Response, since some (redirects) have immutable headers.
 */
export function withSecurityHeaders(response, env, request) {
  if (!response) return response;
  const url = new URL(request.url);
  const res = new Response(response.body, response);
  const type = res.headers.get('content-type') || '';
  res.headers.set('x-content-type-options', 'nosniff');
  if (type.startsWith('text/html')) {
    const mode = String(env.CSP_MODE || 'enforce').toLowerCase();
    if (mode !== 'off') {
      res.headers.set(mode === 'report-only' ? 'content-security-policy-report-only' : 'content-security-policy', contentSecurityPolicy(env, { path: url.pathname, secure: url.protocol === 'https:' }));
    }
    res.headers.set('referrer-policy', 'strict-origin-when-cross-origin');
    res.headers.set('permissions-policy', PERMISSIONS);
    res.headers.set('x-frame-options', 'DENY');
    if (url.protocol === 'https:') res.headers.set('strict-transport-security', 'max-age=31536000');
  } else if (type.startsWith('image/')) {
    res.headers.set('content-security-policy', IMAGE_POLICY);
    res.headers.set('cross-origin-resource-policy', 'cross-origin'); // memes are meant to be embedded and shared
  }
  return res;
}
