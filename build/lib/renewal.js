"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ReplacementClient = exports.RenewalPlanner = void 0;
exports.fallbackRenewal = fallbackRenewal;
exports.certificateId = certificateId;
exports.dueBeforeNextRun = dueBeforeNextRun;
const x509_1 = require("@peculiar/x509");
const acme_client_1 = require("acme-client");
const cron_parser_1 = require("cron-parser");
const promises_1 = require("node:timers/promises");
const hour = 3_600_000;
const day = 24 * hour;
function fallbackRenewal(start, end) {
    const lifetime = end - start;
    if (!Number.isFinite(lifetime) || lifetime <= 0) {
        throw new Error('Invalid certificate validity interval');
    }
    return end - Math.floor(lifetime / (lifetime < 10 * day ? 2 : 3));
}
/** RFC 9773 section 4.1: restore the DER sign byte stripped by the X.509 parser. */
function certificateId(aki, serial) {
    const number = Buffer.from(serial, 'hex');
    const der = number[0] & 0x80 ? Buffer.concat([Buffer.from([0]), number]) : number;
    return `${Buffer.from(aki, 'hex').toString('base64url')}.${der.toString('base64url')}`;
}
function dueBeforeNextRun(at, schedule, now = Date.now()) {
    let next = now + day;
    if (schedule) {
        try {
            next = cron_parser_1.CronExpressionParser.parse(schedule, { currentDate: now }).next().getTime();
        }
        catch {
            // Existing installations default to a daily run.
        }
    }
    return at <= now || at < next;
}
function checkAfter(value, now) {
    if (!value) {
        return now + 6 * hour;
    }
    const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    return now + (Number.isFinite(delay) ? Math.min(day, Math.max(60_000, delay)) : 6 * hour);
}
/** One planner per adapter run. Only public certificate identifiers are sent to the CA. */
class RenewalPlanner {
    endpoint;
    options;
    constructor(options) {
        this.options = options;
    }
    async get(url) {
        const request = this.options.fetch || fetch;
        for (let attempt = 0;; attempt++) {
            try {
                const response = await request(url, { signal: AbortSignal.timeout(5_000), redirect: 'error' });
                if (response.status < 500 || attempt === 2) {
                    return response;
                }
            }
            catch (err) {
                if (attempt === 2) {
                    throw err;
                }
            }
            await (this.options.delay || promises_1.setTimeout)(500 * 2 ** attempt);
        }
    }
    async discover() {
        const response = await this.get(this.options.directory);
        if (!response.ok) {
            throw new Error(`ACME directory: HTTP ${response.status}`);
        }
        const { renewalInfo } = (await response.json());
        if (renewalInfo && new URL(renewalInfo).protocol === 'https:') {
            return renewalInfo.replace(/\/+$/, '');
        }
        return undefined;
    }
    async plan(pem, previous, issuedBy, now = Date.now()) {
        const cert = new x509_1.X509Certificate(pem);
        const expires = cert.notAfter.getTime();
        const fallback = fallbackRenewal(cert.notBefore.getTime(), expires);
        const { directory, log } = this.options;
        const result = { directory, nextRenewal: fallback, nextCheck: now + 6 * hour, ari: false };
        if (expires <= now) {
            return result;
        }
        const aki = cert.getExtension(x509_1.AuthorityKeyIdentifierExtension)?.keyId;
        if (!aki) {
            return result;
        }
        const id = certificateId(aki, cert.serialNumber);
        const cached = previous?.id === id && previous.directory === directory ? previous : undefined;
        if (cached &&
            !issuedBy &&
            cached.nextCheck > now &&
            cached.nextCheck <= now + day &&
            Number.isFinite(cached.nextRenewal) &&
            cached.nextRenewal < expires) {
            return cached;
        }
        result.id = id;
        result.account = issuedBy || cached?.account;
        try {
            this.endpoint ??= this.discover();
            const endpoint = await this.endpoint;
            if (!endpoint) {
                return result;
            }
            const response = await this.get(`${endpoint}/${id}`);
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const info = (await response.json());
            const start = Date.parse(info.suggestedWindow?.start || '');
            const end = Date.parse(info.suggestedWindow?.end || '');
            if (!(start < end && end <= expires)) {
                throw new Error('Invalid ARI window');
            }
            result.nextCheck = checkAfter(response.headers.get('retry-after'), now);
            result.nextRenewal = Math.floor(start + (this.options.random || Math.random)() * (end - start));
            result.ari = true;
            if (typeof info.explanationURL === 'string' && info.explanationURL.startsWith('https://')) {
                result.explanationURL = info.explanationURL;
            }
        }
        catch (err) {
            log(`ARI unavailable: ${err.message}; using local renewal schedule`);
            // A temporary outage must not postpone a previously announced urgent renewal.
            if (cached && Number.isFinite(cached.nextRenewal)) {
                result.nextRenewal = Math.min(fallback, cached.nextRenewal);
            }
        }
        return result;
    }
}
exports.RenewalPlanner = RenewalPlanner;
/** auto() calls the public createOrder method, but has no option for "replaces". */
class ReplacementClient extends acme_client_1.Client {
    replaces;
    constructor(options, replaces) {
        super(options);
        this.replaces = replaces;
    }
    async createOrder(data) {
        const payload = { ...data, replaces: this.replaces };
        try {
            return await super.createOrder(payload);
        }
        catch (err) {
            // A prior order may have completed at the CA without being saved locally.
            if (!/already ?replaced/i.test(err.message)) {
                throw err;
            }
            return super.createOrder(data);
        }
    }
}
exports.ReplacementClient = ReplacementClient;
