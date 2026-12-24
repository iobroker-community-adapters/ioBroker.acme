"use strict";
/*
 * DNS-01 challenge handler for Hostinger.
 *
 * There is no acme-dns-01-hostinger package on npm, so this implements the same
 * Greenlock plugin contract the acme-dns-01-* modules use.
 *
 * API (https://docs.hostinger.com/api-reference/endpoints/dns), cross-checked
 * against lego's providers/dns/hostinger:
 *
 *   auth    Authorization: Bearer <token>
 *   read    GET    /api/dns/v1/zones/{domain}
 *              -> [{name,type,ttl,records:[{content,is_disabled}]}]
 *   upsert  PUT    /api/dns/v1/zones/{domain}
 *              {"overwrite":<bool>,"zone":[{name,type,ttl,records:[{content}]}]}
 *   delete  DELETE /api/dns/v1/zones/{domain}
 *              {"filters":[{name,type}]}
 *
 * There is no endpoint listing the account's zones, so the zone is found by
 * reading each parent of the host until one answers; 404/422 mean "not a zone
 * on this account". A successful read does not prove the name is a zone,
 * though: Hostinger answers it for a subdomain too and only rejects the write
 * with 404 ("[DNS:4009] Domain not found"). set() therefore drops a zone whose
 * PUT fails with 404 and goes on with the next parent. Record names are
 * relative to the zone, or "@" at the apex.
 *
 * The API works on whole record sets (name + type). PUT with overwrite false
 * appends a value, which is what a domain and its wildcard need: both put a
 * value on one _acme-challenge name. Removing one value therefore means
 * writing back the rest with overwrite true, and only deleting the set once
 * nothing is left.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.Hostinger01Challenge = void 0;
exports.create = create;
const promises_1 = require("node:timers/promises");
const dns_01_hetzner_1 = require("./dns-01-hetzner");
const DEFAULT_BASE_URL = 'https://developers.hostinger.com';
const DEFAULT_TTL = 60;
class HostingerError extends Error {
    status;
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}
/** No (further) candidate answered as a zone. */
class NoZoneError extends Error {
}
/** A TXT content matches with or without the surrounding quotes. */
function sameValue(content, value) {
    return content === value || content === `"${value}"`;
}
class Hostinger01Challenge {
    token;
    baseUrl;
    ttl;
    log;
    doFetch;
    delay;
    zoneByHost = new Map();
    /** Zones whose PUT for this host failed with 404. */
    rejectedByHost = new Map();
    constructor(options) {
        if (!options?.token) {
            throw new Error('Hostinger DNS-01 needs a Hostinger API token (hPanel -> API) in the DNS-01 token field');
        }
        this.token = options.token;
        this.baseUrl = options.baseUrl || DEFAULT_BASE_URL;
        this.ttl = options.ttl || DEFAULT_TTL;
        this.log = options.log || (() => { });
        this.doFetch = options.fetch || fetch;
        this.delay = options.delay || promises_1.setTimeout;
    }
    async request(method, path, body, retried = false) {
        const headers = {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/json',
        };
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        const response = await this.doFetch(`${this.baseUrl}${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (response.status === 429 && !retried) {
            // Retry-After may legitimately be 0, so do not treat it as absent.
            const header = response.headers?.get?.('Retry-After');
            const parsed = header ? Number(header) : NaN;
            const after = Number.isFinite(parsed) && parsed >= 0 ? parsed : 1;
            this.log(`rate limited, retrying in ${after}s`);
            await this.delay(after * 1000);
            return this.request(method, path, body, true);
        }
        if (!response.ok) {
            // The body carries message, errors and correlation_id.
            const detail = await response.text().catch(() => '');
            throw new HostingerError(`Hostinger ${method} ${path} failed: ${response.status} ${response.statusText} ${detail}`.trim(), response.status);
        }
        const text = await response.text();
        return text ? JSON.parse(text) : null;
    }
    zonePath(zone) {
        return `/api/dns/v1/zones/${encodeURIComponent(zone)}`;
    }
    /** Walk up the labels until the account has a zone by that name. */
    async resolveZone(challenge) {
        const host = challenge.dnsHost || `_acme-challenge.${challenge.identifier?.value ?? ''}`;
        const cached = this.zoneByHost.get(host);
        if (cached) {
            return cached;
        }
        // Whatever the caller already worked out is worth trying first, unless a
        // PUT has already rejected it (the caller's dnsZone comes from zones()).
        const rejected = this.rejectedByHost.get(host);
        const all = challenge.dnsZone
            ? [challenge.dnsZone.toLowerCase(), ...(0, dns_01_hetzner_1.zoneCandidates)(host)]
            : (0, dns_01_hetzner_1.zoneCandidates)(host);
        const candidates = [...new Set(all)].filter(c => !rejected?.has(c));
        for (const candidate of candidates) {
            try {
                await this.request('GET', this.zonePath(candidate));
            }
            catch (err) {
                if (err instanceof HostingerError && (err.status === 404 || err.status === 422)) {
                    continue;
                }
                throw err;
            }
            this.zoneByHost.set(host, candidate);
            return candidate;
        }
        throw new NoZoneError(`No Hostinger zone found for ${host} (tried ${candidates.join(', ')})`);
    }
    async readTxtSet(zone, name) {
        const sets = await this.request('GET', this.zonePath(zone));
        return (sets || []).find(s => s.type === 'TXT' && s.name.toLowerCase() === name.toLowerCase());
    }
    init() {
        return Promise.resolve(null);
    }
    /** Zone names covering the given hosts, for the caller's dnsZone/dnsPrefix. */
    async zones(data) {
        const found = new Set();
        for (const host of data?.dnsHosts || []) {
            try {
                found.add(await this.resolveZone({ dnsHost: host }));
            }
            catch {
                // A host we cannot place is reported later, by set().
            }
        }
        return [...found];
    }
    async set(data) {
        const { challenge } = data;
        const host = challenge.dnsHost;
        const tried = [];
        let lastError;
        for (;;) {
            let zone;
            try {
                zone = await this.resolveZone(challenge);
            }
            catch (err) {
                if (lastError && err instanceof NoZoneError) {
                    throw new Error(`No Hostinger zone accepted TXT ${host} (tried ${tried.join(', ')}): ${lastError.message}`);
                }
                throw err;
            }
            this.log(`adding TXT ${host} in zone ${zone}`);
            try {
                await this.request('PUT', this.zonePath(zone), {
                    overwrite: false,
                    zone: [
                        {
                            name: (0, dns_01_hetzner_1.relativeName)(host, zone),
                            type: 'TXT',
                            ttl: this.ttl,
                            records: [{ content: challenge.dnsAuthorization }],
                        },
                    ],
                });
                return null;
            }
            catch (err) {
                // The read succeeds for a subdomain too; only the write tells it is no zone.
                if (!(err instanceof HostingerError) || err.status !== 404) {
                    throw err;
                }
                this.log(`zone ${zone} rejected TXT ${host}, trying the parent domain: ${err.message}`);
                tried.push(zone);
                lastError = err;
                this.zoneByHost.delete(host);
                const rejected = this.rejectedByHost.get(host) || new Set();
                rejected.add(zone);
                this.rejectedByHost.set(host, rejected);
            }
        }
    }
    async get(data) {
        const { challenge } = data;
        const host = challenge.dnsHost;
        const zone = await this.resolveZone(challenge);
        const set = await this.readTxtSet(zone, (0, dns_01_hetzner_1.relativeName)(host, zone));
        const hit = set?.records?.some(r => sameValue(r.content, challenge.dnsAuthorization));
        return hit ? { dnsAuthorization: challenge.dnsAuthorization } : null;
    }
    async remove(data) {
        const { challenge } = data;
        const host = challenge.dnsHost;
        const zone = await this.resolveZone(challenge);
        const name = (0, dns_01_hetzner_1.relativeName)(host, zone);
        const set = await this.readTxtSet(zone, name);
        // Keep any parallel wildcard challenge on the same name intact.
        const remaining = (set?.records || []).filter(r => !sameValue(r.content, challenge.dnsAuthorization));
        if (!set || remaining.length === (set.records || []).length) {
            this.log(`TXT ${host} in zone ${zone} is already gone`);
            return null;
        }
        this.log(`removing TXT ${host} in zone ${zone}`);
        if (remaining.length) {
            await this.request('PUT', this.zonePath(zone), {
                overwrite: true,
                zone: [
                    {
                        name,
                        type: 'TXT',
                        ttl: set.ttl || this.ttl,
                        records: remaining.map(r => ({ content: r.content })),
                    },
                ],
            });
        }
        else {
            await this.request('DELETE', this.zonePath(zone), {
                filters: [{ name, type: 'TXT' }],
            });
        }
        return null;
    }
}
exports.Hostinger01Challenge = Hostinger01Challenge;
/** Matches the acme-dns-01-* module convention. */
function create(options) {
    return new Hostinger01Challenge(options);
}
