/* @engine9/id 1.19.0 (6169bc8), MIT license, see LICENSE. Built by scripts/build-id.js; do not edit. */
function providerList(providers) {
    if (!providers) return [
        'google'
    ];
    const list = (Array.isArray(providers) ? providers : providers.split(',')).map((name)=>name.trim().toLowerCase()).filter(Boolean);
    return list.length ? list : [
        'google'
    ];
}
export function skipDowngrades(req) {
    const reasons = [];
    if (req.mode === 'popup') {
        reasons.push("Delegate will show its provider screen because this is a popup. A browser blocks a window opened without a click. Use a full-page login (mode: 'redirect', or signIn()).");
    }
    const providers = providerList(req.loginProviders);
    if (providers.length > 1) {
        reasons.push(`Delegate will show its provider screen because loginProviders is ${providers.join(',')}. The visitor has to pick.`);
    }
    if (req.loginLevel === 2 && (req.minLevel ?? 0) < 3) {
        reasons.push('Delegate will show its provider screen because loginLevel 2 adds an email sign-in field.');
    }
    if (req.prompt === 'consent') {
        reasons.push("Delegate will show its provider screen because prompt 'consent' asks to review Continue or another account.");
    }
    return reasons;
}
export function isLocalPage(href) {
    try {
        const host = new URL(href).hostname.toLowerCase();
        return host === 'localhost' || host === '127.0.0.1';
    } catch  {
        return false;
    }
}


//# sourceURL=skip.ts