/* @engine9/id 1.19.0 (6169bc8), MIT license, see LICENSE. Built by scripts/build-id.js; do not edit. */
import { DelegateIdentityError, LOGIN_STOPS, SITE_KEY_REJECTED } from './errors.js';
import { trimSlash } from './url.js';
function defaultFetch(input, init) {
    if (typeof fetch !== 'function') {
        throw new DelegateIdentityError('crypto_unavailable', 'fetch is required for core');
    }
    return fetch(input, init);
}
function asJson(res) {
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('application/json')) return res.json();
    return res.text();
}
const KEY_ERROR_TEXT = /^unauthorized: (missing_key|unknown_key|inactive_key|expired_key)$/;
function coreError(res, body, code, fallbackMessage) {
    const rec = body && typeof body === 'object' ? body : {};
    const text = typeof rec.error === 'string' ? rec.error : '';
    const legacy = res.status === 401 ? KEY_ERROR_TEXT.exec(text) : null;
    const reason = typeof rec.reason === 'string' ? rec.reason : legacy?.[1];
    const hint = typeof rec.hint === 'string' ? rec.hint : undefined;
    const details = {
        status: res.status
    };
    if (reason) details.reason = reason;
    if (hint) details.hint = hint;
    if (reason && LOGIN_STOPS.includes(reason)) {
        return new DelegateIdentityError(reason, text || reason, details);
    }
    if (rec.kind === 'api_key' || legacy) {
        return new DelegateIdentityError(SITE_KEY_REJECTED, `@engine9/core refused this site's public API key (${reason ?? 'unauthorized'}). This is a site setup problem, not a sign-in problem.${hint ? ` ${hint}` : ''}`, details);
    }
    return new DelegateIdentityError(code, text || fallbackMessage, details);
}
function loginResult(body, fallbackToken, cookie = false) {
    if (!body || typeof body !== 'object') {
        if (cookie) return {
            session: {}
        };
        if (fallbackToken) return {
            token: fallbackToken,
            session: {}
        };
        throw new DelegateIdentityError('invalid_request', 'core login returned an empty body');
    }
    const rec = body;
    const session = rec.session && typeof rec.session === 'object' ? rec.session : rec;
    if (cookie) return {
        session
    };
    const token = typeof rec.token === 'string' && rec.token || typeof rec.session_token === 'string' && rec.session_token || fallbackToken;
    if (!token) {
        throw new DelegateIdentityError('invalid_request', 'core login did not return a session token');
    }
    return {
        token,
        session
    };
}
function sameHost(apiUrl) {
    if (typeof location === 'undefined') return true;
    try {
        return new URL(apiUrl, location.href).host === location.host;
    } catch  {
        return false;
    }
}
function applyCoreHeaders(headers, publicApiKey, sessionToken) {
    headers.set('Authorization', `Bearer ${publicApiKey}`);
    headers.set('X-API-Key', publicApiKey);
    if (sessionToken) headers.set('X-Engine9-Session', sessionToken);
}
export const CORE_MIN_LEVEL = 2;
export function createCoreClient(opts) {
    const apiUrl = trimSlash(opts.apiUrl);
    const fetchImpl = opts.fetchImpl ?? defaultFetch;
    const cookie = opts.session === 'cookie';
    if (cookie && !sameHost(apiUrl) && typeof console !== 'undefined') {
        console.error('[engine9/id]', `core.session is 'cookie', but core.apiUrl (${apiUrl}) is not on this page's host, so the browser will not send core's session cookie to it. Serve core on this host (for example /api), or use session: 'token'.`);
    }
    const sessionToken = ()=>cookie ? null : opts.getSessionToken?.() ?? null;
    const request = async (path, init = {})=>{
        const url = path.startsWith('http') ? path : `${apiUrl}${path.startsWith('/') ? path : `/${path}`}`;
        const headers = new Headers(init.headers);
        applyCoreHeaders(headers, opts.publicApiKey, sessionToken());
        if (init.body && !headers.has('Content-Type')) {
            headers.set('Content-Type', 'application/json');
        }
        return fetchImpl(url, {
            ...init,
            headers
        });
    };
    let keyReported = false;
    const fail = (res, body, code, message)=>{
        const error = coreError(res, body, code, message);
        if (error.code === SITE_KEY_REJECTED && !keyReported && typeof console !== 'undefined') {
            keyReported = true;
            console.error('[engine9/id]', error.message);
        }
        return error;
    };
    return {
        session: cookie ? 'cookie' : 'token',
        async begin () {
            const res = await request('/auth/begin', {
                method: 'POST',
                body: '{}'
            });
            const body = await asJson(res);
            if (!res.ok) {
                throw fail(res, body, 'invalid_request', `core could not start a sign-in (${res.status})`);
            }
            const rec = body && typeof body === 'object' ? body : {};
            if (typeof rec.state !== 'string' || typeof rec.nonce !== 'string') {
                throw new DelegateIdentityError('invalid_request', 'core POST /auth/begin did not return a state and nonce. @engine9/core 1.18.0 or later is needed for session: \'cookie\'.', {
                    status: res.status
                });
            }
            return {
                state: rec.state,
                nonce: rec.nonce
            };
        },
        async login () {
            const delegateToken = opts.getDelegateToken();
            if (!delegateToken) {
                throw new DelegateIdentityError('login_required', 'No Identity Token. Call requestIdentity() first.');
            }
            const payload = {
                delegate_token: delegateToken
            };
            if (cookie) {
                payload.cookie = true;
                payload.state = opts.getLoginState?.() ?? undefined;
                opts.clearLoginState?.();
            }
            const res = await request('/auth/login', {
                method: 'POST',
                body: JSON.stringify(payload)
            });
            const body = await asJson(res);
            if (!res.ok) {
                throw fail(res, body, 'invalid_request', `core login failed (${res.status})`);
            }
            const result = loginResult(body, undefined, cookie);
            opts.setSessionToken?.(result.token ?? null);
            return result;
        },
        async addAddress () {
            const delegateToken = opts.getDelegateToken();
            if (!delegateToken) {
                throw new DelegateIdentityError('login_required', 'No Identity Token for the new address. Sign in to it first.');
            }
            const state = opts.getLoginState?.() ?? undefined;
            opts.clearLoginState?.();
            const res = await request('/auth/add-address', {
                method: 'POST',
                body: JSON.stringify({
                    delegate_token: delegateToken,
                    state
                })
            });
            const body = await asJson(res);
            if (!res.ok) throw fail(res, body, 'access_denied', `core could not add the address (${res.status})`);
            return body;
        },
        async retireAddress (email) {
            const res = await request('/auth/retire-address', {
                method: 'POST',
                body: JSON.stringify({
                    email
                })
            });
            if (!res.ok) throw fail(res, await asJson(res), 'access_denied', `core could not stop that address (${res.status})`);
        },
        async logout () {
            const res = await request('/auth/logout', {
                method: 'POST',
                body: '{}'
            });
            opts.setSessionToken?.(null);
            if (!res.ok) {
                throw fail(res, await asJson(res), 'invalid_request', `core logout failed (${res.status})`);
            }
        },
        async me () {
            const res = await request('/auth/me', {
                method: 'GET'
            });
            const body = await asJson(res);
            if (!res.ok) {
                throw fail(res, body, 'login_required', 'core /auth/me failed');
            }
            return body && typeof body === 'object' ? body : {};
        },
        async changeRole (roleId) {
            const res = await request('/auth/role', {
                method: 'POST',
                body: JSON.stringify({
                    role_id: roleId
                })
            });
            const body = await asJson(res);
            if (!res.ok) {
                throw fail(res, body, 'access_denied', 'core changeRole failed');
            }
            const result = loginResult(body, sessionToken() ?? undefined, cookie);
            if (result.token) opts.setSessionToken?.(result.token);
            return result;
        },
        fetch (path, init) {
            return request(path, init);
        }
    };
}


//# sourceURL=core.ts