/*
 * Bridges the Greenlock / ACME.js challenge contract to acme-client.
 *
 * The twelve acme-dns-01-* plugins and our own http-01 challenge server are all
 * written against the ACME.js contract:
 *
 *   init(opts), zones({dnsHosts}), set({challenge}), get({challenge}), remove({challenge})
 *   + propagationDelay / skipChallengeTest properties
 *
 * acme-client instead expects two callbacks:
 *
 *   challengeCreateFn(authz, challenge, keyAuthorization)
 *   challengeRemoveFn(authz, challenge, keyAuthorization)
 *
 * Bridging the signatures is trivial; the actual work is that the plugins do
 * not agree on which fields they read off the challenge object -- cloudflare
 * wants dnsAuthorization/dnsPrefix/dnsZone, netcup wants dnsHost/identifier/sub
 * -- so the whole Greenlock challenge has to be synthesised, zone resolution
 * included. The zone matching below reproduces ACME.js' pluckZone semantics.
 *
 * For dns-01, acme-client's keyAuthorization is already
 * base64url(sha256(token + '.' + thumbprint)) -- byte-identical to what
 * Greenlock calls dnsAuthorization -- so no hashing happens here.
 */

import { resolveCname } from 'node:dns/promises';
import { setTimeout as defaultDelay } from 'node:timers/promises';

import type { Authorization, Challenge } from 'acme-client/types/rfc8555';

const DNS_PREFIX = '_acme-challenge';

/**
 * Bring the configured alias domain into the form the shim needs.
 *
 * Users copy it from the CNAME they created, so the challenge prefix, a
 * wildcard and a trailing dot are accepted and removed.
 *
 * @param alias alias domain as entered in the settings
 * @returns the bare domain, or undefined if none is configured
 */
export function normalizeDnsAlias(alias: string | null | undefined): string | undefined {
    const domain = (alias || '')
        .trim()
        .toLowerCase()
        .replace(/\.+$/, '')
        .replace(/^\*\./, '')
        .replace(/^_acme-challenge\./, '');
    return domain || undefined;
}

/** Matches example.com and foo.example.com, but not fooexample.com. */
function zoneRegExp(zonename: string): RegExp {
    return new RegExp(`(^|\\.)${zonename.replace(/\./g, '\\.')}$`);
}

/** ACME.js pluckZone: of all zones covering this host, the longest one wins. */
export function pluckZone(zonenames: string[], dnsHost: string): string | undefined {
    return zonenames.filter(z => zoneRegExp(z).test(dnsHost)).sort((a, b) => b.length - a.length)[0];
}

/**
 * Response shape the Greenlock plugins expect back from `request`.
 */
export interface GreenlockResponse {
    statusCode: number;
    headers: Record<string, string>;
    body: any;
}

/**
 * Options the Greenlock plugins pass to `request`.
 *
 * `json` doubles as a flag and as a payload: `true` only asks for JSON back,
 * anything else is the request body to serialise. Some plugins instead put an
 * object in `body` alongside `json: true`, so both are handled.
 */
export interface GreenlockRequestOptions {
    method?: string;
    url: string;
    headers?: Record<string, string>;
    json?: unknown;
    body?: unknown;
}

/**
 * A drop-in for the `request` helper ACME.js handed to challenge plugins.
 *
 * Five of the twelve acme-dns-01-* modules -- digitalocean, dnsimple, gandi,
 * namedotcom and route53 -- keep `opts.request` from init() and do all their
 * HTTP through it, as do desec and powerdns. ACME.js supplied `@root/request`
 * here (acme.js:1281, `presenter.init({type: '*', request: me.request})`).
 * acme-client has no equivalent, so this reimplements the same contract on
 * native fetch: `{statusCode, headers, body}` back, JSON parsed when asked
 * for, and non-2xx returned rather than thrown -- the plugins check
 * statusCode themselves.
 *
 * @param doFetch fetch implementation, overridable for testing
 */
export function createRequestHelper(doFetch: typeof fetch = fetch) {
    return async function request(options: GreenlockRequestOptions): Promise<GreenlockResponse> {
        const headers: Record<string, string> = { ...(options.headers || {}) };
        const wantsJson = !!options.json;
        let payload: string | undefined;

        if (wantsJson) {
            headers.Accept ??= 'application/json';
        }

        if (options.json !== undefined && options.json !== true && options.json !== false) {
            payload = JSON.stringify(options.json);
        } else if (options.body !== undefined) {
            payload = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
        }

        if (payload !== undefined) {
            headers['Content-Type'] ??= 'application/json';
        }

        const method = options.method || (payload === undefined ? 'GET' : 'POST');
        const response = await doFetch(options.url, { method, headers, body: payload });

        const text = await response.text();
        let body: any = text;
        if (wantsJson && text) {
            try {
                body = JSON.parse(text);
            } catch {
                // Leave it as text; the plugin will judge by statusCode.
            }
        }

        const outHeaders: Record<string, string> = {};
        response.headers?.forEach?.((value, key) => {
            outHeaders[key] = value;
        });

        return { statusCode: response.status, headers: outHeaders, body };
    };
}

/** The subset of the Greenlock plugin contract we rely on. */
export interface GreenlockPlugin {
    init?: (opts: Record<string, unknown>) => unknown;
    zones?: (opts: { dnsHosts: string[] }) => Promise<string[]> | string[];
    set: (data: { challenge: GreenlockChallenge }) => unknown;
    get?: (data: { challenge: GreenlockChallenge }) => unknown;
    remove: (data: { challenge: GreenlockChallenge }) => unknown;
    propagationDelay?: number;
    skipChallengeTest?: boolean;
}

/** The challenge object shape the plugins expect to be handed. */
export interface GreenlockChallenge {
    type: string;
    identifier: { type: string; value: string };
    wildcard: boolean;
    altname: string;
    hostname: string;
    token: string;
    url?: string;
    status?: string;
    keyAuthorization: string;
    dnsHost?: string;
    dnsAuthorization?: string;
    keyAuthorizationDigest?: string;
    dnsZone?: string;
    dnsPrefix?: string;
    sub?: string;
    [extra: string]: unknown;
}

export interface ChallengeShim {
    challengeCreateFn: (authz: Authorization, challenge: Challenge, keyAuthorization: string) => Promise<void>;
    challengeRemoveFn: (authz: Authorization, challenge: Challenge, keyAuthorization: string) => Promise<void>;
    readonly propagationDelay: number;
    readonly skipChallengeTest: boolean;
}

/**
 * Wrap a Greenlock-style challenge plugin so acme-client can drive it.
 *
 * @param plugin the acme-dns-01-* plugin instance, or our http-01 challenge server
 * @param options shim options
 * @param options.log sink for progress messages
 * @param options.propagationDelay overrides the delay the plugin reports
 * @param options.request overrides the HTTP helper handed to the plugin
 * @param options.warn sink for problems the user has to fix
 * @param options.delay waits the given time in ms; the adapter passes its own, which ends on unload
 * @param options.dnsAlias domain that receives the dns-01 records instead of the validated one, see normalizeDnsAlias()
 * @param options.verifyDns active DNS verification in place of a fixed delay
 * @param options.resolveCname CNAME lookup, overridable for testing
 */
export function createChallengeShim(
    plugin: GreenlockPlugin,
    options: {
        log?: (message: string) => void;
        propagationDelay?: number;
        request?: ReturnType<typeof createRequestHelper>;
        warn?: (message: string) => void;
        delay?: (ms: number) => Promise<unknown>;
        dnsAlias?: string;
        verifyDns?: (source: string, target: string, value: string) => Promise<void>;
        resolveCname?: (host: string) => Promise<string[]>;
    } = {},
): ChallengeShim {
    const log = options.log || ((): void => {});
    const warn = options.warn || log;
    const delay = options.delay || defaultDelay;
    const verifyDns = plugin.skipChallengeTest ? undefined : options.verifyDns;
    const lookupCname = options.resolveCname || resolveCname;
    // acme-client offers nowhere to keep state between create and remove, so we
    // hold on to the exact object handed to set() and give that same object
    // back to remove(). Plugins mutate it -- cloudflare sets challenge.removed
    // -- and rely on seeing their own object again.
    const pending = new Map<string, GreenlockChallenge>();
    const zonesByHost = new Map<string, Promise<string[]>>();
    const zoneErrors = new WeakMap<GreenlockChallenge, Error>();
    let initPromise: Promise<unknown> | null = null;

    const keyOf = (authz: Authorization, challenge: Challenge): string =>
        `${authz.identifier.value}|${challenge.token}`;

    // acme-client starts all pending authorizations together. Providers like
    // deSEC read the TXT set, edit it and write the entire set back. Serialize
    // those updates per record, including cleanup, but not the propagation wait.
    const writes = new Map<string, Promise<unknown>>();

    async function updateRecord(ch: GreenlockChallenge, action: 'set' | 'remove'): Promise<void> {
        if (!ch.dnsHost) {
            await plugin[action]({ challenge: ch });
            return;
        }
        const name = ch.dnsHost.toLowerCase().replace(/\.$/, '');
        const previous = writes.get(name) || Promise.resolve();
        // Reject only the caller that failed, not later updates to this name.
        const current = previous.catch(() => undefined).then(() => plugin[action]({ challenge: ch }));
        writes.set(name, current);
        try {
            await current;
        } finally {
            if (writes.get(name) === current) {
                writes.delete(name);
            }
        }
    }

    function ensureInit(): Promise<unknown> {
        if (!initPromise) {
            // ACME.js called init({type: '*', request: me.request}) and several
            // plugins keep that helper and do all their HTTP through it. Passing
            // nothing here breaks digitalocean, dnsimple, gandi, namedotcom and
            // route53 at the first request.
            initPromise = Promise.resolve(
                plugin.init ? plugin.init({ type: '*', request: options.request || createRequestHelper() }) : undefined,
            );
        }
        return initPromise;
    }

    // Some plugins enumerate the whole account, others only resolve the host
    // requested. Never reuse the first host’s result for an unrelated name.
    async function ensureZones(host: string, ch: GreenlockChallenge): Promise<string[]> {
        const key = host.toLowerCase().replace(/\.$/, '');
        let lookup = zonesByHost.get(key);
        if (!lookup) {
            lookup = Promise.resolve().then(() => plugin.zones?.({ dnsHosts: [host] }) ?? []);
            zonesByHost.set(key, lookup);
        }
        try {
            return await lookup;
        } catch (err) {
            if (zonesByHost.get(key) === lookup) {
                zonesByHost.delete(key);
            }
            // set() can still resolve the zone itself. Keep errors attached
            // to this challenge so concurrent lookups cannot mask one another.
            const error = err instanceof Error ? err : new Error(String(err));
            zoneErrors.set(ch, error);
            log(`zones() unavailable for ${host} (${error.message}) - continuing without zone resolution`);
            return [];
        }
    }

    /**
     * With an alias the CA only finds the record if the validated domain has a
     * CNAME to it, which the user has to create once. A missing one otherwise
     * shows up as "No TXT records found" for a name nobody wrote to. Only a
     * warning, because the resolver of this host may see another DNS than the CA.
     *
     * @param host challenge name of the validated domain
     * @param target challenge name of the alias domain
     */
    async function checkAlias(host: string, target: string): Promise<void> {
        const normalize = (name: string): string => name.toLowerCase().replace(/\.$/, '');
        const seen: string[] = [normalize(host)];
        if (seen[0] === target) {
            // The alias domain itself is part of the certificate
            return;
        }
        for (;;) {
            let next: string | undefined;
            try {
                next = (await lookupCname(seen[seen.length - 1]))[0];
            } catch {
                // No CNAME, or the lookup failed: both end the chain here
            }
            if (!next || seen.includes(normalize(next))) {
                break;
            }
            seen.push(normalize(next));
            if (seen[seen.length - 1] === target) {
                return;
            }
        }
        const found = seen.length > 1 ? `it points to ${seen.slice(1).join(' -> ')}` : 'no CNAME was found';
        warn(`${host} must be a CNAME to ${target} to use the DNS alias, but ${found}`);
    }

    async function buildChallenge(
        authz: Authorization,
        challenge: Challenge,
        keyAuthorization: string,
    ): Promise<GreenlockChallenge> {
        // Wildcard identifiers arrive from the CA as the base domain plus a flag.
        // With an alias, the plugins only ever get to see the alias domain: some
        // derive the record from dnsHost, others (duckdns) from identifier.value.
        const hostname = (challenge.type === 'dns-01' && options.dnsAlias) || authz.identifier.value;
        const wildcard = !!(authz as Authorization & { wildcard?: boolean }).wildcard;

        const ch: GreenlockChallenge = {
            type: challenge.type,
            identifier: { type: 'dns', value: hostname },
            wildcard,
            altname: wildcard ? `*.${hostname}` : hostname,
            // ACME.js exposed this alias of identifier.value; powerdns reads it.
            hostname,
            token: challenge.token,
            url: challenge.url,
            status: challenge.status,
            keyAuthorization,
        };

        if (challenge.type !== 'dns-01') {
            // http-01 only needs token + keyAuthorization, both already set.
            return ch;
        }

        const dnsHost = `${DNS_PREFIX}.${hostname}`;
        ch.dnsHost = dnsHost;
        // For dns-01 acme-client hands us the digest, which is exactly what
        // Greenlock calls dnsAuthorization.
        ch.dnsAuthorization = keyAuthorization;
        ch.keyAuthorizationDigest = keyAuthorization;

        const dnsZone = pluckZone(await ensureZones(dnsHost, ch), dnsHost);
        if (dnsZone) {
            ch.dnsZone = dnsZone;
            ch.dnsPrefix = dnsHost.replace(zoneRegExp(dnsZone), '').replace(/\.$/, '');
            ch.sub = ch.dnsPrefix;
        }

        return ch;
    }

    return {
        get propagationDelay(): number {
            if (typeof options.propagationDelay === 'number') {
                return options.propagationDelay;
            }
            return typeof plugin.propagationDelay === 'number' ? plugin.propagationDelay : 0;
        },

        get skipChallengeTest(): boolean {
            return !!plugin.skipChallengeTest || !!verifyDns;
        },

        async challengeCreateFn(authz: Authorization, challenge: Challenge, keyAuthorization: string): Promise<void> {
            await ensureInit();
            const ch = await buildChallenge(authz, challenge, keyAuthorization);
            pending.set(keyOf(authz, challenge), ch);
            if (!verifyDns && options.dnsAlias && ch.dnsHost) {
                await checkAlias(`${DNS_PREFIX}.${authz.identifier.value}`, ch.dnsHost);
            }
            log(`${challenge.type}: set ${ch.dnsHost || ch.altname}${ch.dnsZone ? ` (zone ${ch.dnsZone})` : ''}`);
            try {
                await updateRecord(ch, 'set');
            } catch (err) {
                // Without a zone, plugins that rely on dnsZone fail on the
                // missing value -- cloudflare 2 with "Cannot read properties of
                // undefined" -- which hides why the lookup failed, e.g. a
                // rejected token. Name that reason first.
                const zonesError = zoneErrors.get(ch);
                if (zonesError && !ch.dnsZone) {
                    throw new Error(`Zone lookup failed: ${zonesError.message} (${err.message})`);
                }
                throw err;
            }

            if (ch.dnsHost && verifyDns) {
                await verifyDns(`${DNS_PREFIX}.${authz.identifier.value}`, ch.dnsHost, keyAuthorization);
                return;
            }

            // acme-client verifies the challenge immediately after this callback
            // returns, so the propagation wait has to happen here. Plugins that
            // poll their own nameservers report 0 and are not delayed.
            const waitMs = this.propagationDelay;
            if (waitMs > 0) {
                log(`${challenge.type}: waiting ${Math.round(waitMs / 1000)}s for propagation`);
                await delay(waitMs);
            }
        },

        async challengeRemoveFn(authz: Authorization, challenge: Challenge, keyAuthorization: string): Promise<void> {
            await ensureInit();
            const k = keyOf(authz, challenge);
            const ch = pending.get(k) || (await buildChallenge(authz, challenge, keyAuthorization));
            pending.delete(k);
            log(`${challenge.type}: remove ${ch.dnsHost || ch.altname}`);
            await updateRecord(ch, 'remove');
        },
    };
}
