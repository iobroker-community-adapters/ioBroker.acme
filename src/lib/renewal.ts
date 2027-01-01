import { AuthorityKeyIdentifierExtension, X509Certificate } from '@peculiar/x509';
import { Client, type ClientOptions, type Order } from 'acme-client';
import { CronExpressionParser } from 'cron-parser';
import { setTimeout as sleep } from 'node:timers/promises';

const hour = 3_600_000;
const day = 24 * hour;

export interface RenewalPlan {
    id?: string;
    directory: string;
    account?: string;
    nextCheck: number;
    nextRenewal: number;
    ari: boolean;
    explanationURL?: string;
}

export function fallbackRenewal(start: number, end: number): number {
    const lifetime = end - start;
    if (!Number.isFinite(lifetime) || lifetime <= 0) {
        throw new Error('Invalid certificate validity interval');
    }
    return end - Math.floor(lifetime / (lifetime < 10 * day ? 2 : 3));
}

/** RFC 9773 section 4.1: restore the DER sign byte stripped by the X.509 parser. */
export function certificateId(aki: string, serial: string): string {
    const number = Buffer.from(serial, 'hex');
    const der = number[0] & 0x80 ? Buffer.concat([Buffer.from([0]), number]) : number;
    return `${Buffer.from(aki, 'hex').toString('base64url')}.${der.toString('base64url')}`;
}

export function dueBeforeNextRun(at: number, schedule?: string, now = Date.now()): boolean {
    let next = now + day;
    if (schedule) {
        try {
            next = CronExpressionParser.parse(schedule, { currentDate: now }).next().getTime();
        } catch {
            // Existing installations default to a daily run.
        }
    }
    return at <= now || at < next;
}

function checkAfter(value: string | null, now: number): number {
    if (!value) {
        return now + 6 * hour;
    }
    const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    return now + (Number.isFinite(delay) ? Math.min(day, Math.max(60_000, delay)) : 6 * hour);
}

interface PlannerOptions {
    directory: string;
    fetch?: typeof fetch;
    delay?: (ms: number) => Promise<unknown>;
    random?: () => number;
    log: (message: string) => void;
}

/** One planner per adapter run. Only public certificate identifiers are sent to the CA. */
export class RenewalPlanner {
    private endpoint?: Promise<string | undefined>;
    private readonly options: PlannerOptions;

    constructor(options: PlannerOptions) {
        this.options = options;
    }

    private async get(url: string): Promise<Response> {
        const request = this.options.fetch || fetch;
        for (let attempt = 0; ; attempt++) {
            try {
                const response = await request(url, { signal: AbortSignal.timeout(5_000), redirect: 'error' });
                if (response.status < 500 || attempt === 2) {
                    return response;
                }
            } catch (err) {
                if (attempt === 2) {
                    throw err;
                }
            }
            await (this.options.delay || sleep)(500 * 2 ** attempt);
        }
    }

    private async discover(): Promise<string | undefined> {
        const response = await this.get(this.options.directory);
        if (!response.ok) {
            throw new Error(`ACME directory: HTTP ${response.status}`);
        }
        const { renewalInfo } = (await response.json()) as { renewalInfo?: string };
        if (renewalInfo && new URL(renewalInfo).protocol === 'https:') {
            return renewalInfo.replace(/\/+$/, '');
        }
        return undefined;
    }

    async plan(pem: string, previous?: RenewalPlan, issuedBy?: string, now = Date.now()): Promise<RenewalPlan> {
        const cert = new X509Certificate(pem);
        const expires = cert.notAfter.getTime();
        const fallback = fallbackRenewal(cert.notBefore.getTime(), expires);
        const { directory, log } = this.options;
        const result: RenewalPlan = { directory, nextRenewal: fallback, nextCheck: now + 6 * hour, ari: false };
        if (expires <= now) {
            return result;
        }
        const aki = cert.getExtension(AuthorityKeyIdentifierExtension)?.keyId;
        if (!aki) {
            return result;
        }
        const id = certificateId(aki, cert.serialNumber);
        const cached = previous?.id === id && previous.directory === directory ? previous : undefined;
        if (
            cached &&
            !issuedBy &&
            cached.nextCheck > now &&
            cached.nextCheck <= now + day &&
            Number.isFinite(cached.nextRenewal) &&
            cached.nextRenewal < expires
        ) {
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
            const info = (await response.json()) as {
                suggestedWindow?: { start: string; end: string };
                explanationURL?: string;
            };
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
        } catch (err) {
            log(`ARI unavailable: ${err.message}; using local renewal schedule`);
            // A temporary outage must not postpone a previously announced urgent renewal.
            if (cached && Number.isFinite(cached.nextRenewal)) {
                result.nextRenewal = Math.min(fallback, cached.nextRenewal);
            }
        }
        return result;
    }
}

/** auto() calls the public createOrder method, but has no option for "replaces". */
export class ReplacementClient extends Client {
    private readonly replaces: string;

    constructor(options: ClientOptions, replaces: string) {
        super(options);
        this.replaces = replaces;
    }

    override async createOrder(data: Parameters<Client['createOrder']>[0]): Promise<Order> {
        const payload = { ...data, replaces: this.replaces };
        try {
            return await super.createOrder(payload);
        } catch (err) {
            // A prior order may have completed at the CA without being saved locally.
            if (!/already ?replaced/i.test(err.message)) {
                throw err;
            }
            return super.createOrder(data);
        }
    }
}
