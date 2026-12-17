/**
 * The admin pages' door key.
 *
 * Members' sessions travel in the X-Engine9-Session header, which a browser does not send when
 * someone types or clicks an /admin/... address, so the Worker cannot tell who is loading the page.
 * When /api/site/me confirms an admin, it also sets this cookie, holding the same session token, and
 * the page routes check it before sending any /admin/... page.
 *
 * - Path=/admin: the browser sends it only with admin page loads, never to /api, so the API still
 *   authorizes from the header alone and stays clear of cross-site request forgery.
 * - HttpOnly, SameSite=Strict, Secure (on https): page scripts can't read it, and other sites can't
 *   make the browser send it.
 * - It is checked exactly like the header (signature, expiry, admin role and level), so it grants
 *   nothing the session doesn't. It only opens the page; every action on it still needs the header.
 */
export const ADMIN_COOKIE = 'xm_admin';
/** Refreshed on every /me call, so an admin browsing the site keeps it; a stale one lapses within hours. */
const MAX_AGE = 12 * 60 * 60;

function attributes(request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `Path=/admin; HttpOnly; SameSite=Strict${secure}`;
}

export function setAdminCookie(request, token) {
  return `${ADMIN_COOKIE}=${encodeURIComponent(token)}; Max-Age=${MAX_AGE}; ${attributes(request)}`;
}

export function clearAdminCookie(request) {
  return `${ADMIN_COOKIE}=; Max-Age=0; ${attributes(request)}`;
}

/** The session token in the request's admin cookie, or null. */
export function adminCookieToken(request) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== ADMIN_COOKIE) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim()) || null;
    } catch {
      return null;
    }
  }
  return null;
}
