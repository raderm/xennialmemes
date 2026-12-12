/* @engine9/id 1.19.0 (6169bc8), MIT license, see LICENSE. Built by scripts/build-id.js; do not edit. */
import { bytesToBase64Url } from './base64url.js';
import { randomId } from './random.js';
export const MCP_PROTOCOL_VERSION = '2025-06-18';
export class McpError extends Error {
    code;
    status;
    constructor(code, message, status){
        super(message);
        this.name = 'McpError';
        this.code = code;
        this.status = status;
    }
}
export function isMcpSignedOut(error) {
    return error instanceof McpError && error.code === 'signed_out';
}
const KEY_PREFIX = 'engine9_mcp';
const FLOW_TTL_MS = 20 * 60 * 1000;
const POPUP_MESSAGE = 'engine9-mcp-signed-in';
function memoryStore() {
    const map = new Map();
    return {
        get: (k)=>map.get(k) ?? null,
        set: (k, v)=>void map.set(k, v),
        remove: (k)=>void map.delete(k),
        keys: ()=>[
                ...map.keys()
            ]
    };
}
function webStore(kind) {
    try {
        const area = typeof window === 'undefined' ? undefined : window[kind];
        if (!area) return null;
        return {
            get: (k)=>{
                try {
                    return area.getItem(k);
                } catch  {
                    return null;
                }
            },
            set: (k, v)=>{
                try {
                    area.setItem(k, v);
                } catch  {}
            },
            remove: (k)=>{
                try {
                    area.removeItem(k);
                } catch  {}
            },
            keys: ()=>{
                try {
                    return Array.from({
                        length: area.length
                    }, (_, i)=>area.key(i) ?? '').filter(Boolean);
                } catch  {
                    return [];
                }
            }
        };
    } catch  {
        return null;
    }
}
function readJson(store, key) {
    const raw = store.get(key);
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch  {
        return null;
    }
}
function defaultFetch(input, init) {
    if (typeof fetch !== 'function') throw new McpError('unsupported', 'fetch is required');
    return fetch(input, init);
}
export function normalizeServer(server) {
    const raw = typeof server === 'string' ? {
        url: server
    } : server;
    let url;
    try {
        url = new URL(raw.url);
    } catch  {
        throw new McpError('invalid_server', `Not a URL: ${raw.url}`);
    }
    if (url.protocol !== 'https:' && ![
        'localhost',
        '127.0.0.1',
        '[::1]'
    ].includes(url.hostname)) {
        throw new McpError('invalid_server', `An engine9 MCP server must use https: ${raw.url}`);
    }
    if (url.pathname === '/' || url.pathname === '') url.pathname = '/mcp';
    url.hash = '';
    url.search = '';
    return {
        url: url.toString(),
        ...raw.name ? {
            name: raw.name
        } : {}
    };
}
export function serverLabel(server) {
    return server.name || new URL(server.url).host;
}
async function pkceChallenge(verifier) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return bytesToBase64Url(new Uint8Array(digest));
}
function pageWithoutQuery() {
    const { origin, pathname } = window.location;
    return `${origin}${pathname}`;
}
function toAccounts(map) {
    if (!map || typeof map !== 'object') return [];
    return Object.entries(map).map(([id, a])=>({
            id,
            name: typeof a?.name === 'string' && a.name ? a.name : id,
            type: typeof a?.type === 'string' ? a.type : null,
            parentIds: Array.isArray(a?.parent_ids) ? a.parent_ids.map(String) : [],
            disabled: a?.disabled === true,
            tags: Array.isArray(a?.tags) ? a.tags.map(String) : [],
            level: typeof a?.level === 'string' ? a.level : null
        }));
}
async function readRpc(response, id) {
    const type = response.headers.get('content-type') || '';
    const text = await response.text();
    if (!text.trim()) return null;
    if (!type.includes('text/event-stream')) return JSON.parse(text);
    let found = null;
    for (const block of text.split(/\r?\n\r?\n/)){
        const data = block.split(/\r?\n/).filter((line)=>line.startsWith('data:')).map((line)=>line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        try {
            const message = JSON.parse(data);
            if (message.id === id) found = message;
        } catch  {}
    }
    return found;
}
export function toolResultValue(result) {
    if (!result) return null;
    if (result.structuredContent !== undefined) return result.structuredContent;
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content.find((c)=>c?.type === 'text')?.text;
    if (typeof text !== 'string') return content;
    try {
        return JSON.parse(text);
    } catch  {
        return text;
    }
}
export function connectMcp(options) {
    if (!options || !Array.isArray(options.servers) || options.servers.length === 0) {
        throw new McpError('invalid_request', 'connectMcp needs at least one server');
    }
    const fetchImpl = options.fetchImpl ?? defaultFetch;
    const navigate = options.navigate ?? ((url)=>window.location.assign(url));
    const store = (options.storage === 'memory' ? null : webStore(options.storage === 'session' ? 'sessionStorage' : 'localStorage')) ?? memoryStore();
    const flowStore = webStore('localStorage') ?? store;
    const servers = [];
    const addKnown = (server)=>{
        const existing = servers.find((s)=>s.url === server.url);
        if (existing) return existing;
        servers.push(server);
        return server;
    };
    for (const s of options.servers)addKnown(normalizeServer(s));
    if (options.allowCustomServer) {
        for (const url of readJson(store, `${KEY_PREFIX}_custom_servers`) ?? []){
            try {
                addKnown(normalizeServer(url));
            } catch  {}
        }
    }
    const tokenKey = (url)=>`${KEY_PREFIX}_token:${url}`;
    const accountKey = (url)=>`${KEY_PREFIX}_account:${url}`;
    const selectedKey = `${KEY_PREFIX}_server`;
    let selected = (()=>{
        const saved = store.get(selectedKey);
        return saved && servers.some((s)=>s.url === saved) ? saved : servers[0].url;
    })();
    const sessions = new Map();
    const users = new Map();
    const endpoints = new Map();
    const listeners = new Set();
    let rpcId = 1;
    const resolveServer = (url)=>{
        if (url) return normalizeServer(url).url;
        if (!selected) throw new McpError('invalid_request', 'No engine9 server selected');
        return selected;
    };
    const readToken = (url)=>{
        const stored = readJson(store, tokenKey(url));
        if (!stored?.token) return null;
        if (stored.expiresAt && stored.expiresAt <= Date.now()) {
            store.remove(tokenKey(url));
            return null;
        }
        return stored;
    };
    const cachedEmail = new Map();
    const state = ()=>{
        const server = servers.find((s)=>s.url === selected) ?? null;
        const signedIn = server ? Boolean(readToken(server.url)) : false;
        return {
            server,
            signedIn,
            email: server && signedIn ? cachedEmail.get(server.url) ?? null : null,
            account: server && signedIn ? store.get(accountKey(server.url)) : null
        };
    };
    const emit = ()=>{
        const s = state();
        for (const listener of [
            ...listeners
        ]){
            try {
                listener(s);
            } catch  {}
        }
    };
    const forget = (url)=>{
        store.remove(tokenKey(url));
        sessions.delete(url);
        users.delete(url);
        cachedEmail.delete(url);
    };
    async function discover(url) {
        let pending = endpoints.get(url);
        if (!pending) {
            pending = (async ()=>{
                const mcpUrl = new URL(url);
                let issuer = mcpUrl.origin;
                try {
                    const prm = await fetchImpl(`${mcpUrl.origin}/.well-known/oauth-protected-resource${mcpUrl.pathname}`, {
                        headers: {
                            Accept: 'application/json'
                        }
                    });
                    if (prm.ok) {
                        const doc = await prm.json();
                        if (doc.authorization_servers?.[0]) issuer = doc.authorization_servers[0].replace(/\/$/, '');
                    }
                } catch  {}
                try {
                    const asm = await fetchImpl(`${issuer}/.well-known/oauth-authorization-server`, {
                        headers: {
                            Accept: 'application/json'
                        }
                    });
                    if (asm.ok) {
                        const doc = await asm.json();
                        if (doc.authorization_endpoint && doc.token_endpoint) return doc;
                    }
                } catch  {}
                return {
                    authorization_endpoint: `${issuer}/oauth/authorize`,
                    token_endpoint: `${issuer}/oauth/token`,
                    revocation_endpoint: `${issuer}/oauth/revoke`
                };
            })();
            pending.catch(()=>endpoints.delete(url));
            endpoints.set(url, pending);
        }
        return pending;
    }
    function clientIdFor() {
        return options.clientId ?? `${window.location.origin}/`;
    }
    async function signIn(opts = {}) {
        const url = resolveServer(opts.server);
        const popup = (opts.mode ?? options.mode ?? 'redirect') === 'popup';
        const win = popup ? window.open('about:blank', 'engine9-mcp-sign-in', 'width=520,height=720') : null;
        if (popup && !win) throw new McpError('popup_blocked', 'The browser blocked the sign-in window');
        try {
            const meta = await discover(url);
            const verifier = randomId(48);
            const stateValue = randomId(16);
            const redirectUri = options.redirectUri ?? pageWithoutQuery();
            const flow = {
                state: stateValue,
                verifier,
                server: url,
                clientId: clientIdFor(),
                redirectUri,
                tokenEndpoint: meta.token_endpoint,
                returnTo: popup ? null : opts.returnTo ?? window.location.href,
                popup,
                createdAt: Date.now()
            };
            flowStore.set(`${KEY_PREFIX}_flow:${stateValue}`, JSON.stringify(flow));
            const authorize = new URL(meta.authorization_endpoint);
            authorize.searchParams.set('response_type', 'code');
            authorize.searchParams.set('client_id', flow.clientId);
            authorize.searchParams.set('redirect_uri', redirectUri);
            authorize.searchParams.set('code_challenge', await pkceChallenge(verifier));
            authorize.searchParams.set('code_challenge_method', 'S256');
            authorize.searchParams.set('state', stateValue);
            authorize.searchParams.set('resource', url);
            if (!popup) {
                navigate(authorize.toString());
                return;
            }
            win.location.href = authorize.toString();
            await waitForPopup(win, url);
        } catch (error) {
            win?.close();
            throw error;
        }
    }
    function waitForPopup(win, url) {
        return new Promise((resolve, reject)=>{
            const done = (fn)=>{
                window.removeEventListener('message', onMessage);
                window.clearInterval(timer);
                fn();
            };
            const onMessage = (event)=>{
                if (event.origin !== window.location.origin) return;
                const data = event.data;
                if (data?.type !== POPUP_MESSAGE || data.server !== url) return;
                done(()=>{
                    if (data.error) reject(new McpError('sign_in_failed', data.error));
                    else {
                        emit();
                        resolve();
                    }
                });
            };
            const timer = window.setInterval(()=>{
                if (!win.closed) return;
                done(()=>{
                    if (readToken(url)) {
                        emit();
                        resolve();
                    } else reject(new McpError('sign_in_cancelled', 'The sign-in window was closed'));
                });
            }, 500);
            window.addEventListener('message', onMessage);
        });
    }
    async function handleCallback(search = typeof window === 'undefined' ? '' : window.location.search) {
        const params = new URLSearchParams(search);
        const stateValue = params.get('state');
        if (!stateValue) return false;
        const key = `${KEY_PREFIX}_flow:${stateValue}`;
        const flow = readJson(flowStore, key);
        if (!flow) return false;
        flowStore.remove(key);
        const cleanUrl = ()=>{
            if (typeof history !== 'undefined' && typeof window !== 'undefined') {
                const url = new URL(window.location.href);
                for (const name of [
                    'code',
                    'state',
                    'error',
                    'error_description',
                    'iss'
                ])url.searchParams.delete(name);
                history.replaceState(history.state, '', url.toString());
            }
        };
        const finishPopup = (error)=>{
            if (flow.popup && window.opener && !window.opener.closed) {
                window.opener.postMessage({
                    type: POPUP_MESSAGE,
                    server: flow.server,
                    ...error ? {
                        error
                    } : {}
                }, window.location.origin);
                window.close();
            }
        };
        try {
            if (Date.now() - flow.createdAt > FLOW_TTL_MS) throw new McpError('sign_in_expired', 'This sign-in took too long. Sign in again.');
            const error = params.get('error');
            if (error) {
                throw new McpError(error === 'access_denied' ? 'access_denied' : 'sign_in_failed', params.get('error_description') || `Sign-in was not completed (${error})`);
            }
            const code = params.get('code');
            if (!code) throw new McpError('sign_in_failed', 'The server did not return a code');
            const response = await fetchImpl(flow.tokenEndpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json'
                },
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    code,
                    code_verifier: flow.verifier,
                    redirect_uri: flow.redirectUri,
                    client_id: flow.clientId
                }).toString()
            });
            const json = await response.json().catch(()=>({}));
            if (!response.ok || !json.access_token) {
                throw new McpError('sign_in_failed', json.error_description || json.error || `Token request failed (${response.status})`);
            }
            const stored = {
                token: json.access_token,
                expiresAt: typeof json.expires_in === 'number' ? Date.now() + json.expires_in * 1000 : null
            };
            forget(flow.server);
            store.set(tokenKey(flow.server), JSON.stringify(stored));
            if (!servers.some((s)=>s.url === flow.server)) addKnown({
                url: flow.server
            });
            selected = flow.server;
            store.set(selectedKey, flow.server);
            cleanUrl();
            finishPopup();
            emit();
            if (!flow.popup && flow.returnTo && flow.returnTo !== window.location.href) {
                try {
                    const back = new URL(flow.returnTo);
                    if (back.origin === window.location.origin) navigate(back.toString());
                } catch  {}
            }
            return true;
        } catch (error) {
            cleanUrl();
            finishPopup(error instanceof Error ? error.message : String(error));
            throw error;
        }
    }
    async function post(url, message, sessionId) {
        const token = readToken(url);
        if (!token) throw new McpError('signed_out', `Not signed in to ${new URL(url).host}`);
        const headers = {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${token.token}`,
            'MCP-Protocol-Version': MCP_PROTOCOL_VERSION
        };
        if (sessionId) headers['mcp-session-id'] = sessionId;
        const response = await fetchImpl(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(message)
        });
        if (response.status === 401) {
            forget(url);
            emit();
            throw new McpError('signed_out', 'The engine9 session ended. Sign in again.', 401);
        }
        return response;
    }
    function mcpSession(url) {
        let pending = sessions.get(url);
        if (!pending) {
            pending = (async ()=>{
                const id = rpcId++;
                const response = await post(url, {
                    jsonrpc: '2.0',
                    id,
                    method: 'initialize',
                    params: {
                        protocolVersion: MCP_PROTOCOL_VERSION,
                        capabilities: {},
                        clientInfo: {
                            name: options.clientName ?? (typeof location !== 'undefined' ? location.host : 'engine9-id'),
                            version: '1'
                        }
                    }
                }, null);
                if (!response.ok) throw new McpError('mcp_error', `MCP initialize failed (${response.status})`, response.status);
                const sessionId = response.headers.get('mcp-session-id');
                await readRpc(response, id);
                await post(url, {
                    jsonrpc: '2.0',
                    method: 'notifications/initialized'
                }, sessionId);
                return sessionId;
            })();
            pending.catch(()=>sessions.delete(url));
            sessions.set(url, pending);
        }
        return pending;
    }
    async function request(method, params, opts = {}) {
        const url = resolveServer(opts.server);
        for(let attempt = 0; attempt < 2; attempt += 1){
            const sessionId = await mcpSession(url);
            const id = rpcId++;
            const response = await post(url, {
                jsonrpc: '2.0',
                id,
                method,
                ...params === undefined ? {} : {
                    params
                }
            }, sessionId);
            if ((response.status === 404 || response.status === 400) && attempt === 0 && sessionId) {
                sessions.delete(url);
                continue;
            }
            if (!response.ok) throw new McpError('mcp_error', `MCP ${method} failed (${response.status})`, response.status);
            const message = await readRpc(response, id);
            if (!message) throw new McpError('mcp_error', `MCP ${method} returned nothing`);
            if (message.error) {
                const err = message.error;
                throw new McpError('mcp_error', err.message || `MCP ${method} failed`);
            }
            return message.result;
        }
        throw new McpError('mcp_error', `MCP ${method} failed`);
    }
    async function call(tool, args = {}, opts = {}) {
        const url = resolveServer(opts.server);
        const accountId = opts.accountId === undefined ? store.get(accountKey(url)) : opts.accountId;
        const finalArgs = accountId && args.account_id === undefined ? {
            ...args,
            account_id: accountId
        } : args;
        const result = await request('tools/call', {
            name: tool,
            arguments: finalArgs
        }, {
            server: url
        });
        const value = toolResultValue(result);
        if (result?.isError) {
            const message = typeof value === 'string' ? value : value?.error ?? value?.message ?? `${tool} failed`;
            throw new McpError('tool_error', String(message));
        }
        return value;
    }
    function user(opts = {}) {
        const url = resolveServer(opts.server);
        let pending = opts.refresh ? undefined : users.get(url);
        if (!pending) {
            pending = call('user', {}, {
                server: url,
                accountId: null
            }).then((data)=>{
                const u = {
                    uid: String(data?.uid ?? ''),
                    email: typeof data?.email === 'string' ? data.email : null,
                    isSuperadmin: data?.isSuperadmin === true,
                    accounts: toAccounts(data?.accounts)
                };
                cachedEmail.set(url, u.email);
                const chosen = store.get(accountKey(url));
                if (chosen && !u.accounts.some((a)=>a.id === chosen)) store.remove(accountKey(url));
                emit();
                return u;
            });
            pending.catch(()=>users.delete(url));
            users.set(url, pending);
        }
        return pending;
    }
    const connection = {
        options,
        ready: Promise.resolve(),
        callbackError: null,
        servers: ()=>[
                ...servers
            ],
        addServer (url) {
            if (!options.allowCustomServer) throw new McpError('invalid_request', 'Custom servers are not allowed here');
            const server = addKnown(normalizeServer(url));
            const custom = servers.filter((s)=>!options.servers.some((o)=>normalizeServer(o).url === s.url));
            store.set(`${KEY_PREFIX}_custom_servers`, JSON.stringify(custom.map((s)=>s.url)));
            emit();
            return server;
        },
        server: ()=>servers.find((s)=>s.url === selected) ?? null,
        selectServer (url) {
            const normalized = normalizeServer(url).url;
            if (!servers.some((s)=>s.url === normalized)) throw new McpError('invalid_request', `Unknown server: ${url}`);
            selected = normalized;
            store.set(selectedKey, normalized);
            emit();
        },
        isSignedIn: (url)=>Boolean(readToken(resolveServer(url))),
        state,
        signIn,
        handleCallback,
        async signOut (url) {
            const target = resolveServer(url);
            const token = readToken(target);
            forget(target);
            store.remove(accountKey(target));
            emit();
            if (!token) return;
            try {
                const meta = await discover(target);
                if (meta.revocation_endpoint) {
                    await fetchImpl(meta.revocation_endpoint, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/x-www-form-urlencoded'
                        },
                        body: new URLSearchParams({
                            token: token.token
                        }).toString()
                    });
                }
            } catch  {}
        },
        user,
        async accounts (opts = {}) {
            const u = await user({
                refresh: opts.refresh,
                server: opts.server
            });
            return u.accounts.filter((a)=>opts.includeDisabled || !a.disabled).sort((a, b)=>a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        },
        account: ()=>selected && readToken(selected) ? store.get(accountKey(selected)) : null,
        setAccount (accountId) {
            const url = resolveServer();
            if (accountId) store.set(accountKey(url), accountId);
            else store.remove(accountKey(url));
            emit();
        },
        call,
        request,
        getToken: (url)=>readToken(resolveServer(url))?.token ?? null,
        onChange (listener) {
            listeners.add(listener);
            return ()=>listeners.delete(listener);
        }
    };
    for (const key of flowStore.keys()){
        if (!key.startsWith(`${KEY_PREFIX}_flow:`)) continue;
        const flow = readJson(flowStore, key);
        if (!flow || Date.now() - flow.createdAt > FLOW_TTL_MS) flowStore.remove(key);
    }
    const ready = typeof window === 'undefined' ? Promise.resolve() : handleCallback().then(()=>undefined, (error)=>{
        connection.callbackError = error instanceof McpError ? error : new McpError('sign_in_failed', String(error));
        if (typeof console !== 'undefined') console.warn('[engine9/id mcp]', error);
        emit();
    });
    connection.ready = ready;
    return connection;
}


//# sourceURL=mcp.ts