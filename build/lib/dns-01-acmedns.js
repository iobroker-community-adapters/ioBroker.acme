"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AcmeDns = void 0;
const promises_1 = require("node:dns/promises");
const defaultServer = 'https://auth.acme-dns.io';
function serverUrl(value = defaultServer) {
    let url;
    try {
        url = new URL(value.trim() || defaultServer);
    }
    catch {
        throw new Error('acme-dns: invalid server URL');
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('acme-dns: use an HTTP(S) base URL without credentials, query or fragment');
    }
    return url.href.replace(/\/+$/, '');
}
function parseObject(value) {
    try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    }
    catch {
        // JSON errors can include the password. Never echo the input.
    }
    throw new Error('acme-dns: expected credentials as a JSON object');
}
function accountFrom(value, baseUrl) {
    const data = value;
    const field = (name) => {
        const entry = data?.[name];
        if (typeof entry !== 'string' || !entry.trim()) {
            throw new Error(`acme-dns: missing ${name} in account data`);
        }
        return entry.trim();
    };
    const subdomain = field('subdomain');
    const fulldomain = field('fulldomain').toLowerCase().replace(/\.$/, '');
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(fulldomain) || !fulldomain.startsWith(`${subdomain.toLowerCase()}.`)) {
        throw new Error('acme-dns: invalid fulldomain for this subdomain');
    }
    return { baseUrl, username: field('username'), password: field('password'), subdomain, fulldomain };
}
/** acme-dns serves the registered name directly, not _acme-challenge.<alias>. */
class AcmeDns {
    account;
    options;
    constructor(options) {
        this.options = options;
    }
    async post(baseUrl, action, body, headers = {}) {
        const request = this.options.fetch || fetch;
        const response = await request(`${baseUrl}/${action}`, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
        });
        if (!response.ok) {
            throw new Error(`acme-dns: ${action} failed (HTTP ${response.status})`);
        }
        return response;
    }
    async getAccount(id) {
        const baseUrl = serverUrl(this.options.baseUrl);
        const manual = parseObject(this.options.credentials?.trim() || '{}');
        if (Object.prototype.hasOwnProperty.call(manual, id)) {
            const entry = manual[id];
            const account = accountFrom(entry, serverUrl(entry?.baseUrl || baseUrl));
            if (account.baseUrl === defaultServer && !account.fulldomain.endsWith('.auth.acme-dns.io')) {
                throw new Error('acme-dns: specify the API base URL for this private server');
            }
            return account;
        }
        if (Object.values(manual).some(entry => typeof entry !== 'object' || !entry || Array.isArray(entry))) {
            throw new Error('acme-dns: key the registration response by collection ID');
        }
        const stored = await this.options.load(id);
        if (stored !== undefined) {
            const data = parseObject(stored);
            if (data.baseUrl !== baseUrl) {
                throw new Error(`acme-dns: server changed for ${id}. Restore the previous URL or supply new credentials.`);
            }
            return accountFrom(data, baseUrl);
        }
        const response = await this.post(baseUrl, 'register', {});
        const account = accountFrom(parseObject(await response.text()), baseUrl);
        await this.options.save(id, JSON.stringify(account), account.fulldomain);
        return account;
    }
    // Collections run sequentially, authorizations within one order concurrently.
    // Bind only after every name in the collection has passed the delegation check.
    async prepare(id, domains) {
        this.account = undefined;
        if (!/^[a-z0-9]+$/i.test(id)) {
            throw new Error('acme-dns: expected an alphanumeric collection ID');
        }
        const names = new Set(domains.map(domain => domain.toLowerCase().replace(/\.$/, '')));
        if (names.size > 2) {
            throw new Error('acme-dns supports two TXT values per account. Split this collection into at most two names per certificate.');
        }
        const account = await this.getAccount(id);
        const hosts = new Set(Array.from(names, name => `_acme-challenge.${name.replace(/^\*\./, '')}`));
        const lookup = this.options.lookup || promises_1.resolveCname;
        const missing = [];
        for (const host of hosts) {
            const targets = await lookup(host).catch((err) => {
                if (err.code !== 'ENODATA' && err.code !== 'ENOTFOUND') {
                    throw new Error(`acme-dns: cannot check CNAME ${host} -> ${account.fulldomain} (${err.code})`);
                }
                return [];
            });
            if (!targets.some(target => target.toLowerCase().replace(/\.$/, '') === account.fulldomain)) {
                missing.push(host);
            }
        }
        if (missing.length) {
            throw new Error(`acme-dns: set CNAME for ${missing.join(', ')} to ${account.fulldomain} and run again once visible.`);
        }
        this.account = account;
    }
    async set({ challenge }) {
        const account = this.account;
        if (!account || !challenge.dnsAuthorization) {
            throw new Error('acme-dns: missing account or DNS challenge value');
        }
        await this.post(account.baseUrl, 'update', {
            subdomain: account.subdomain,
            txt: challenge.dnsAuthorization,
        }, { 'X-Api-User': account.username, 'X-Api-Key': account.password });
    }
    remove() {
        // There is no delete endpoint. /update requires a 43-character value;
        // the server rotates the two most recent values itself.
    }
}
exports.AcmeDns = AcmeDns;
