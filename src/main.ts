/*
 * Created with @iobroker/create-adapter v2.3.0
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
import * as utils from '@iobroker/adapter-core';
import { CertificateManager, registerUsedPort, type CertificateCollection } from '@iobroker/webserver';
import * as acme from 'acme-client';
import x509 from 'x509.js';

import type { AdapterOptions } from '@iobroker/adapter-core';

import pkg from '../package.json';

import {
    collectionHealth,
    deferred,
    needsNotification,
    orderKey,
    publishHealth,
    summarize,
    type HealthReport,
} from './lib/renewal-health';
import { dueBeforeNextRun, RenewalPlanner, ReplacementClient, type RenewalPlan } from './lib/renewal';
import { create as createHttp01ChallengeServer } from './lib/http-01-challenge-server';
import {
    create as createHttp01ChallengePublisher,
    probeHttp01Endpoint,
    HTTP01_CHALLENGE_STATE,
    type ChallengePublisher,
    type PublishedChallenges,
} from './lib/http-01-challenge-publisher';
import { createChallengeShim, normalizeDnsAlias, type ChallengeShim } from './lib/greenlock-challenge-shim';
import { create as createIonosChallenge } from './lib/dns-01-ionos';
import { create as createHetznerChallenge } from './lib/dns-01-hetzner';
import { create as createDynuChallenge } from './lib/dns-01-dynu';
import { create as createHostingerChallenge } from './lib/dns-01-hostinger';
import { accountMatchesDirectory } from './lib/acme-account';
import {
    collectionsToPurge,
    orderProblem,
    RUN_REPORT_STATE,
    type CollectionRunResult,
    type RunReport,
} from './lib/collections';

/**
 * DNS-01 providers implemented in this adapter because no acme-dns-01-*
 * package exists for them on npm. They follow the same plugin contract, so
 * everything downstream treats them like any other module.
 */
const localDns01Modules: Record<string, (options: any) => unknown> = {
    'acme-dns-01-ionos': createIonosChallenge,
    'acme-dns-01-hetzner': createHetznerChallenge,
    'acme-dns-01-dynu': createDynuChallenge,
    'acme-dns-01-hostinger': createHostingerChallenge,
};
import type { AcmeAdapterConfig } from './types';

const accountObjectId = 'account';

/**
 * What we persist between runs.
 *
 * `key` is the account private key in PEM. ACME.js stored a JWK plus its own
 * account object; that format cannot be handed to acme-client, so a saved
 * account in the old shape is discarded and re-registered once (see initAcme).
 */
interface AcmeAccount {
    /** Account URL at the CA, e.g. https://.../acme/acct/12345 */
    url: string | null;
    /** Account private key, PEM encoded */
    key: string | null;
    /** The email this account was registered with, so a change can be detected */
    email: string | null;
}

interface ChallengeHandler {
    init: (opts: Record<string, unknown>) => Promise<null>;
    set: (data: any) => Promise<null>;
    get: (data: any) => Promise<any>;
    remove: (data: any) => Promise<null>;
    shutdown: () => void;
}

class AcmeAdapter extends utils.Adapter {
    declare config: AcmeAdapterConfig;
    private account: AcmeAccount;
    private readonly challenges: Record<string, ChallengeHandler>;
    private readonly toShutdown: ChallengeHandler[];
    private donePortCheck: boolean;
    private certManager: CertificateManager | undefined;
    private acme: acme.Client | null = null;
    private readonly renewals: Record<string, RenewalPlan> = Object.create(null);
    private planner?: RenewalPlanner;
    private previousHealth?: HealthReport;
    private retryNow = false;
    /** Greenlock plugins wrapped for acme-client, keyed by challenge type. */
    private readonly shims: Record<string, ChallengeShim> = {};
    private stoppedAdapters: string[] | null | undefined;
    /**
     * Only true when http-01 tokens are delivered by our own listener, which is
     * the one case in which whatever else holds that port has to give way.
     */
    private http01NeedsPort = false;
    /** Kept apart from the challenge handler so the state is cleared either way. */
    private http01Publisher: ChallengePublisher | null = null;
    /** Why a configured challenge could not be set up, for the run report. */
    private readonly challengeErrors: string[] = [];

    /**
     * Safely extract an error message from an unknown error value.
     */
    private static getErrorMessage(err: unknown): string {
        if (err instanceof Error) {
            return err.message;
        }
        return String(err);
    }

    constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({
            ...options,
            name: 'acme',
        });

        this.account = {
            url: null,
            key: null,
            email: null,
        };
        this.challenges = {};
        this.toShutdown = [];
        this.donePortCheck = false;

        this.on('ready', this.onReady.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     */
    private onUnload(callback: () => void): void {
        try {
            this.log.debug('Cleaning up resources...');
            for (const challenge of this.toShutdown) {
                challenge.shutdown();
            }
        } catch {
            // ignore
        } finally {
            callback();
        }
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady(): Promise<void> {
        // Redact sensitive fields before logging
        const safeConfig = { ...this.config };
        const sensitiveKeys = ['dns01OapiKey', 'dns01OapiPassword', 'dns01Okey', 'dns01Osecret', 'dns01Otoken'];
        for (const key of sensitiveKeys) {
            if ((safeConfig as Record<string, unknown>)[key]) {
                (safeConfig as Record<string, unknown>)[key] = '***REDACTED***';
            }
        }
        this.log.debug(`config: ${JSON.stringify(safeConfig)}`);

        this.certManager = new CertificateManager({ adapter: this });

        // Keep ARI Retry-After deadlines across scheduled runs and transient setup errors.
        try {
            const previous = await this.getStateAsync(RUN_REPORT_STATE);
            if (typeof previous?.val === 'string') {
                const last = JSON.parse(previous.val);
                this.previousHealth = last?.health;
                const plans = last?.renewals;
                for (const { id } of this.config.collections || []) {
                    if (plans?.[id]?.id) {
                        this.renewals[id] = plans[id];
                    }
                }
            }
        } catch {
            this.log.debug('No previous renewal information available');
        }

        try {
            await this.setObjectNotExistsAsync('info.retryNow', {
                type: 'state',
                common: {
                    name: 'Ignore retry backoff on next run',
                    type: 'boolean',
                    role: 'button',
                    read: true,
                    write: true,
                    def: false,
                },
                native: {},
            });
            this.retryNow = (await this.getStateAsync('info.retryNow'))?.val === true;
            if (this.retryNow) {
                await this.setStateAsync('info.retryNow', false, true);
            }
        } catch (err) {
            this.log.warn(`Cannot read retry override: ${AcmeAdapter.getErrorMessage(err)}`);
        }

        // Shown in the Status tab of the instance settings
        const report: RunReport = { ts: 0, error: null, collections: Object.create(null) };

        if (!this.config?.collections?.length) {
            report.error = 'No collections configured - nothing to order';
            await this.saveRunReport(report);
            this.terminate(report.error);
            return;
        } else if (!this.config.maintainerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.config.maintainerEmail)) {
            report.error = 'Invalid or missing maintainer email address';
            await this.saveRunReport(report);
            this.terminate(report.error);
            return;
        }
        // Setup challenges
        try {
            await this.initChallenges();
        } catch (err) {
            report.error = `Challenge setup failed: ${AcmeAdapter.getErrorMessage(err)}`;
            this.log.error(report.error);
        }

        if (!report.error && !Object.keys(this.challenges).length) {
            const reasons = this.challengeErrors.length
                ? this.challengeErrors.join('; ')
                : 'neither http-01 nor dns-01 is enabled';
            report.error = `Failed to initiate any challenges: ${reasons}`;
            this.log.error(report.error);
        } else if (!report.error) {
            try {
                // Init ACME/account, etc
                await this.initAcme();
            } catch (err) {
                report.error = `Failed in ACME init: ${AcmeAdapter.getErrorMessage(err)}`;
                this.log.error(report.error);
            }

            if (!report.error) {
                // Loop round collections and generate certs. One collection
                // failing must not keep the others from being renewed.
                for (const collection of this.config.collections) {
                    try {
                        const previous = this.previousHealth?.collections?.[collection.id];
                        if (!this.retryNow && deferred(previous, this.orderKey(collection), Date.now())) {
                            report.collections[collection.id] = {
                                result: 'failed',
                                error: previous?.lastError,
                                deferred: true,
                            };
                        } else {
                            report.collections[collection.id] = await this.generateCollection(collection);
                        }
                    } catch (err) {
                        const error = AcmeAdapter.getErrorMessage(err);
                        this.log.error(`Collection ${collection.id} failed: ${error}`);
                        report.collections[collection.id] = { result: 'failed', error };
                    }
                }
            }
        }

        // Purge any collections we created in the past but are not configured now and have also expired.
        try {
            const collections = await this.certManager.getAllCollections();
            if (collections) {
                this.log.debug(`existingCollectionIds: ${JSON.stringify(Object.keys(collections))}`);
                const toPurge = collectionsToPurge(collections, {
                    namespace: this.namespace,
                    configuredIds: (this.config.collections || []).map(collection => collection.id),
                });
                for (const collectionId of toPurge) {
                    this.log.info(`Removing expired and de-configured collection ${collectionId}`);
                    await this.certManager.delCollection(collectionId);
                }
            } else {
                this.log.debug(`No collections found`);
            }
        } catch (err) {
            this.log.error(`Failed in existing collection check/purge: ${AcmeAdapter.getErrorMessage(err)}`);
        }

        this.log.debug('Shutdown...');

        for (const challenge of this.toShutdown) {
            challenge.shutdown();
        }

        try {
            // shutdown() is synchronous, but the state write is not, and we are
            // about to terminate - so wait for it here.
            await this.http01Publisher?.clear();
        } catch (err) {
            this.log.error(`Failed to withdraw published challenges: ${AcmeAdapter.getErrorMessage(err)}`);
        }

        try {
            await this.restoreAdaptersOnSamePort();
        } catch (err) {
            this.log.error(`Failed to restore adapters on same port: ${AcmeAdapter.getErrorMessage(err)}`);
        }

        await this.saveRunReport(report);

        this.terminate('Processing complete');
    }

    /**
     * Keep the outcome of this run for the Status tab of the instance settings.
     * A failure here is only logged: it must not hide the outcome in the log.
     *
     * @param report what this run did; `ts` is set here
     */
    private async saveRunReport(report: RunReport): Promise<void> {
        report.ts = Date.now();
        try {
            await this.createInfoState(RUN_REPORT_STATE, 'Result of the last run');
            const health = await this.getHealthReport(report);
            await this.setStateAsync(
                RUN_REPORT_STATE,
                JSON.stringify({ ...report, renewals: this.renewals, health }),
                true,
            );
            await this.publishHealthReport(health);
        } catch (err) {
            this.log.warn(`Failed to save the result of this run: ${AcmeAdapter.getErrorMessage(err)}`);
        }
    }

    private orderKey(collection: AcmeAdapterConfig['collections'][number]): string {
        return orderKey(
            [...(collection.commonName || '').split(','), ...(collection.altNames || '').split(',')],
            this.config.useStaging,
        );
    }

    private async getHealthReport(report: RunReport): Promise<HealthReport> {
        const stored = await this.certManager?.getAllCollections();
        const collections: HealthReport['collections'] = Object.create(null);
        for (const collection of this.config.collections || []) {
            const id = collection.id;
            const result = report.collections[id] || { result: 'failed', error: report.error || 'Not checked' };
            collections[id] = collectionHealth({
                now: report.ts,
                order: this.orderKey(collection),
                result,
                expires: stored?.[id]?.tsExpires,
                nextRenewal: this.renewals[id]?.nextRenewal,
                previous: this.previousHealth?.collections?.[id],
            });
        }
        return {
            collections,
            overall: summarize(
                Object.values(collections),
                report.error,
                report.ts,
                this.previousHealth?.overall?.lastSuccess,
            ),
        };
    }

    private async publishHealthReport(health: HealthReport): Promise<void> {
        await publishHealth(this, 'info', health.overall);
        await this.setObjectNotExistsAsync('info.collections', {
            type: 'folder',
            common: { name: 'Certificate collections' },
            native: {},
        });
        for (const [id, current] of Object.entries(health.collections)) {
            if (!/^[a-z0-9]+$/i.test(id)) {
                continue;
            }
            const prefix = `info.collections.${id}`;
            await this.setObjectNotExistsAsync(prefix, { type: 'channel', common: { name: id }, native: {} });
            await publishHealth(this, prefix, current);
            if (needsNotification(current, this.previousHealth?.collections?.[id])) {
                const remaining =
                    current.daysUntilExpiry === null
                        ? 'No certificate'
                        : `Days until expiry: ${current.daysUntilExpiry}`;
                try {
                    await this.registerNotification(
                        'acme',
                        'renewalFailed',
                        `Certificate check or order failed for ${id}. ${remaining}. See ${this.namespace}.info.lastRun`,
                    );
                } catch (err) {
                    this.log.warn(`Failed to register notification: ${AcmeAdapter.getErrorMessage(err)}`);
                }
            }
        }
    }

    private async planRenewal(id: string, pem: string, issued = false): Promise<RenewalPlan> {
        this.planner ??= new RenewalPlanner({
            directory: this.config.useStaging
                ? acme.directory.letsencrypt.staging
                : acme.directory.letsencrypt.production,
            delay: ms => this.delay(ms),
            log: message => this.log.debug(message),
        });
        const plan = await this.planner.plan(
            pem,
            this.renewals[id],
            issued ? this.account.url || undefined : undefined,
        );
        this.renewals[id] = plan;
        this.log.debug(
            `Collection ${id}: ${plan.ari ? 'ARI' : 'local'} renewal target ${new Date(plan.nextRenewal).toISOString()}`,
        );
        if (plan.explanationURL) {
            this.log.info(`Collection ${id}: CA renewal information: ${plan.explanationURL}`);
        }
        return plan;
    }

    async initChallenges(): Promise<void> {
        if (this.config.http01Active) {
            const mode = this.config.http01Mode || 'auto';
            this.log.debug(`Init http-01 challenge (delivery: ${mode})`);
            this.challenges['http-01'] = await this.initHttp01Challenge(mode);
            this.toShutdown.push(this.challenges['http-01']);
        }

        if (this.config.dns01Active) {
            this.log.debug('Init dns-01 challenge');

            // TODO: Is there a better way?
            // Just add all the DNS-01 options blindly for all the modules and see what sticks ;)
            const dns01Options: Record<string, any> = {};
            const dns01Props: Record<string, any> = {};
            for (const [key, value] of Object.entries(this.config)) {
                if (key.startsWith('dns01O')) {
                    // An option...
                    dns01Options[key.slice(6)] = value;
                } else if (key.startsWith('dns01P')) {
                    // A property to add after creation
                    dns01Props[key.slice(6)] = value;
                }
            }

            // Add the module-specific options
            switch (this.config.dns01Module) {
                case 'acme-dns-01-namecheap':
                    dns01Options.baseUrl = 'https://api.namecheap.com/xml.response';
                    break;
                case 'acme-dns-01-netcup':
                    // Netcup's set() polls until the TXT record is visible on
                    // authoritative, public, and system resolvers — the NPM
                    // package handles propagation internally and sets its own
                    // propagationDelay to 0; don't let the generic default
                    // from io-package.json override it.
                    dns01Options.verifyPropagation = true;
                    delete dns01Props.propagationDelay;
                    break;
                case 'acme-dns-01-ionos':
                case 'acme-dns-01-hetzner':
                case 'acme-dns-01-dynu':
                case 'acme-dns-01-hostinger':
                    // Implemented in this repository, not on npm. None reports a
                    // propagation delay of its own, so the generic default from
                    // io-package.json applies.
                    dns01Options.log = (message: string) => this.log.debug(`dns-01: ${message}`);
                    dns01Options.delay = (ms: number) => this.delay(ms);
                    break;
                case 'acme-dns-01-ednsde':
                    // eDNS' set() polls the zone's authoritative nameservers
                    // until they all serve the record, so it reports
                    // propagationDelay 0 and skipChallengeTest itself. Keep the
                    // generic default from io-package.json from overwriting
                    // that, or acme.js waits another two minutes for nothing.
                    delete dns01Props.propagationDelay;
                    // eDNS answers a name it has already published from a cache
                    // with the record's 300s TTL, so a certificate covering a
                    // domain and its wildcard waits that out once. Without
                    // somewhere to report that, the log simply goes quiet for
                    // minutes and looks like a hang.
                    dns01Options.log = (message: string) => this.log.debug(`dns-01: ${message}`);
                    break;
            }

            // Log dns-01 options with sensitive values redacted
            const safeOpts = { ...dns01Options };
            const sensitiveOptKeys = ['apiKey', 'apiPassword', 'key', 'secret', 'token'];
            for (const k of sensitiveOptKeys) {
                if (safeOpts[k]) {
                    safeOpts[k] = '***REDACTED***';
                }
            }
            this.log.debug(`dns-01 options: ${JSON.stringify(safeOpts)}`);

            // Do this inside try... catch as the module is configurable
            let thisChallenge: ChallengeHandler | undefined;
            try {
                const localFactory = localDns01Modules[this.config.dns01Module];
                if (localFactory) {
                    // Shipped with the adapter rather than pulled from npm.
                    thisChallenge = localFactory(dns01Options) as ChallengeHandler;
                } else {
                    // Dynamic import - module name comes from config
                    const dns01Module = await import(this.config.dns01Module);
                    if (dns01Module.default) {
                        thisChallenge = dns01Module.default.create(dns01Options);
                    } else {
                        thisChallenge = dns01Module.create(dns01Options);
                    }
                }
            } catch (err) {
                const error = `Failed to load dns-01 challenge module '${this.config.dns01Module}': ${AcmeAdapter.getErrorMessage(err)}`;
                this.log.error(error);
                this.challengeErrors.push(error);
            }

            if (thisChallenge) {
                // Add extra properties
                // TODO: only add where needed?
                for (const [key, value] of Object.entries(dns01Props)) {
                    (thisChallenge as any)[key] = value;
                }
                // The Netcup set() method polls until the TXT record is confirmed
                // on public DNS (1.1.1.1/8.8.8.8), so no additional propagation
                // delay is needed. Forcing 0 prevents acme.js from waiting an
                // extra propagationDelay ms before its Pre-Flight DNS check,
                // which could race against DNS cache expiry on 1.1.1.1.
                if (this.config.dns01Module === 'acme-dns-01-netcup') {
                    (thisChallenge as any).propagationDelay = 0;
                    this.log.debug(
                        'dns-01: propagationDelay set to 0 for Netcup (set() handles propagation internally)',
                    );
                }
                this.challenges['dns-01'] = thisChallenge;
            }
        }
    }

    /**
     * Decide how http-01 tokens reach the CA and return the handler that does it.
     *
     * Publishing (see http-01-challenge-publisher.ts) is preferred because it
     * needs no port of its own and therefore does not have to stop whatever is
     * on port 80. Whether it works cannot be assumed, though - it takes a web
     * or admin instance with a recent enough `@iobroker/webserver`, or a
     * reverse proxy forwarding the path to one - so 'auto' asks the port
     * directly and only falls back to the old behaviour if it does not answer.
     *
     * @param mode the configured delivery mode
     */
    private async initHttp01Challenge(mode: 'auto' | 'standalone' | 'external'): Promise<ChallengeHandler> {
        if (mode !== 'external') {
            // 'auto' falls back to the own server whenever nothing else answers on
            // the port, so in both modes the port is possibly taken by this instance
            await this.reportChallengePort();
        }

        const startOwnServer = (): ChallengeHandler => {
            this.http01NeedsPort = true;
            // Creating it does not make it listen - that happens on the first
            // set() - so nothing is bound before we know a cert is due.
            return createHttp01ChallengeServer({
                port: this.config.port,
                address: this.config.bind,
                log: this.log,
            });
        };

        if (mode === 'standalone') {
            this.log.debug('http-01: own challenge server requested by configuration');
            return startOwnServer();
        }

        await this.createHttp01ChallengeState();
        const publisher = createHttp01ChallengePublisher({
            log: this.log,
            write: challenges => this.publishHttp01Challenges(challenges),
        });
        // Held on to even when it does not end up being the handler: the probe
        // below publishes through it, and that has to be cleaned up.
        this.http01Publisher = publisher;

        if (mode === 'external') {
            this.log.info('http-01: challenges are published for an external responder - no port will be opened');
            return publisher;
        }

        const answers = await probeHttp01Endpoint({
            publisher,
            address: this.config.bind,
            port: this.config.port,
            log: this.log,
        });

        if (answers) {
            this.log.info(
                `http-01: published challenges are already served on port ${this.config.port} - no adapter has to be stopped`,
            );
            return publisher;
        }

        // Nothing to fix if the port is simply ours - the hint about who could
        // have answered belongs where a conflicting adapter is actually found.
        this.log.info(
            `http-01: nothing serves published challenges on port ${this.config.port} - using an own challenge server`,
        );
        return startOwnServer();
    }

    /**
     * Report the port of the own challenge server to the used resources registry
     * of js-controller 8 (`common.declareUsedResources` is true).
     *
     * The server only listens while a certificate is ordered, and the instance
     * itself runs only for a moment once a day. But whenever a certificate is due
     * it takes the port - stopping whatever else holds it - so the port is
     * reported on every run that could use the own server, not only when it
     * really opens. While the instance runs, the host marks the entry as
     * blocking; afterwards it keeps it as possibly blocking ("would occupy it
     * when started").
     *
     * `registerUsedPort` does nothing on an older js-controller and only logs a
     * failure, so this never keeps a certificate from being ordered.
     */
    private async reportChallengePort(): Promise<void> {
        const port = Number(this.config.port);
        if (!Number.isInteger(port) || port < 1 || port > 65_535) {
            return;
        }
        const bind = typeof this.config.bind === 'string' ? this.config.bind.trim() : '';
        await registerUsedPort(this, bind ? { port, bind } : { port });
    }

    /**
     * The state is read by other adapters, so it has to exist even on an
     * instance that was created before this feature.
     */
    private async createHttp01ChallengeState(): Promise<void> {
        await this.createInfoState(HTTP01_CHALLENGE_STATE, 'Pending HTTP-01 challenge tokens');
    }

    /**
     * Create a JSON state below `info`. It is listed in the instanceObjects of
     * io-package.json too, but an instance created before the state was added
     * does not get it from there.
     *
     * @param id state ID relative to the instance
     * @param name name of the state
     */
    private async createInfoState(id: string, name: string): Promise<void> {
        await this.setObjectNotExistsAsync('info', {
            type: 'channel',
            common: { name: 'Information' },
            native: {},
        });
        await this.setObjectNotExistsAsync(id, {
            type: 'state',
            common: {
                name,
                type: 'string',
                role: 'json',
                read: true,
                write: false,
                def: '{}',
            },
            native: {},
        });
    }

    /**
     * @param challenges the tokens currently valid, keyed by token
     */
    private async publishHttp01Challenges(challenges: PublishedChallenges): Promise<void> {
        await this.setStateAsync(HTTP01_CHALLENGE_STATE, JSON.stringify(challenges), true);
    }

    async initAcme(): Promise<void> {
        if (this.acme) {
            return;
        }

        const directoryUrl = this.config.useStaging
            ? acme.directory.letsencrypt.staging
            : acme.directory.letsencrypt.production;
        this.log.debug(`Using URL: ${directoryUrl}`);

        // Route the library's own diagnostics into the adapter log.
        acme.setLogger(message => this.log.debug(`acme-client: ${message}`));

        // ACME.js sent a packageAgent; keep identifying ourselves to the CA.
        acme.axios.defaults.headers.common['User-Agent'] = `${pkg.name}/${pkg.version}`;

        const dnsAlias = normalizeDnsAlias(this.config.dns01Alias);
        if (dnsAlias && this.challenges['dns-01']) {
            this.log.debug(`dns-01: records are created for the alias domain ${dnsAlias}`);
        }

        // Wrap every challenge handler so acme-client can drive it.
        for (const [type, handler] of Object.entries(this.challenges)) {
            this.shims[type] = createChallengeShim(handler, {
                log: message => this.log.debug(`${type}: ${message}`),
                warn: message => this.log.warn(`${type}: ${message}`),
                delay: ms => this.delay(ms),
                dnsAlias,
            });
        }

        // Try and load a saved account
        const accountObject = await this.getObjectAsync(accountObjectId);
        const saved = accountObject?.native as Partial<AcmeAccount> & { full?: unknown };
        if (saved) {
            if (saved.full !== undefined || typeof saved.key !== 'string') {
                // Pre-migration account: ACME.js kept a JWK plus its own account
                // object, neither of which acme-client can use. Registering a
                // fresh account is cheap and happens once per installation.
                this.log.info('Saved ACME account is in the old ACME.js format - registering a new one.');
            } else if (saved.email && saved.email !== this.config.maintainerEmail) {
                this.log.warn('Saved account does not match maintainer email, will recreate.');
            } else if (!accountMatchesDirectory(saved.url, directoryUrl)) {
                // Usually "Use staging server" was switched since the last run.
                this.log.info(
                    `Saved ACME account was not registered at ${new URL(directoryUrl).host} - registering a new one.`,
                );
            } else {
                this.account = {
                    url: saved.url ?? null,
                    key: saved.key,
                    email: saved.email ?? null,
                };
                this.log.debug(`Loaded existing ACME account: ${this.account.url}`);
            }
        }

        if (!this.account.key) {
            this.log.info('Registering new ACME account...');
            const accountKey = await acme.crypto.createPrivateKey();
            this.account.key = accountKey.toString();
            this.account.email = this.config.maintainerEmail;

            this.acme = new acme.Client({
                directoryUrl,
                accountKey: this.account.key,
            });
            await this.acme.createAccount({
                termsOfServiceAgreed: true,
                contact: [`mailto:${this.config.maintainerEmail}`],
            });
            this.account.url = this.acme.getAccountUrl();
            this.log.debug(`Created account: ${this.account.url}`);

            await this.extendObjectAsync(accountObjectId, {
                native: this.account,
            });
        } else {
            this.acme = new acme.Client({
                directoryUrl,
                accountKey: this.account.key,
                accountUrl: this.account.url ?? undefined,
            });
        }
    }

    async stopAdaptersOnSamePort(): Promise<void> {
        // TODO: Maybe this should be in some sort of utility so other adapters can 'grab' a port in use?
        // Stop conflicting adapters using our challenge server port only if we are going to need it and haven't already checked.
        // With published challenges nobody has to give the port up, so http01NeedsPort stays false and this is skipped entirely.
        if (this.http01NeedsPort && !this.donePortCheck) {
            // TODO: is there a better way than hardcoding this 'system.adapter.' part?
            const us = `system.adapter.${this.namespace}`;
            const host = this.host;
            const bind = this.config.bind;
            const port = this.config.port;
            this.log.debug(
                `Checking for adapter other than us (${us}) on our host/bind/port ${host}/${bind}/${port}...`,
            );
            const result = await this.getObjectViewAsync('system', 'instance', {
                startkey: 'system.adapter.',
                endkey: 'system.adapter.\u9999',
            });
            const instances = result.rows.map(row => row.value);
            const adapters = instances.filter(
                instance =>
                    // (this.log.debug(`id: ${instance._id}, enabled: ${instance.common.enabled}, host: ${instance.common.host}, port: ${instance.native.port}, bind: ${instance.native.bind}, `)) &&
                    instance &&
                    // Instance isn't ours
                    instance._id !== us &&
                    // Instance is enabled
                    instance.common.enabled &&
                    // Instance is on the same host as us
                    instance.common.host === host &&
                    instance.native &&
                    // Instance has a bind address
                    typeof instance.native.bind === 'string' &&
                    // Instance is on our bind address, or...
                    (instance.native.bind === bind ||
                        // We are using v4 address, and the instance is on all v4 interfaces, or...
                        (bind.includes('.') && instance.native.bind === '0.0.0.0') ||
                        // Instance is on v4 address, and we will listen on all, or...
                        (instance.native.bind.includes('.') && bind === '0.0.0.0') ||
                        // We are using v6 address, and the instance is on all v4 interfaces, or...
                        (bind.includes(':') && instance.native.bind === '::') ||
                        // Instance is on v6 address, and we will listen on all, or...
                        (instance.native.bind.includes(':') && bind === '::') ||
                        // TODO: These last two seem odd and maybe needs further investigation, but...
                        // Instance is on all v6 and we want all v4, or...
                        (instance.native.bind === '::' && bind === '0.0.0.0') ||
                        // Instance is on all v4, and we want all v6, or...
                        (instance.native.bind === '0.0.0.0' && bind === '::')) &&
                    // Port numbers are sometimes string and sometimes integer, so don't use '==='!
                    // Instance wants the same port as us, or...
                    (instance.native.port == port ||
                        // Instance is using LE still and it wants same port as us
                        (instance.native.secure &&
                            instance.native.leEnabled &&
                            instance.native.leUpdate &&
                            instance.native.leCheckPort == port)),
            );

            if (!adapters.length) {
                this.log.debug('No adapters found on same port, nothing to stop');
            } else {
                this.log.info(`Stopping adapter(s) on our host/bind/port ${host}/${bind}/${port}...`);
                this.log.info(
                    'This outage is avoidable: on a web/admin version whose @iobroker/webserver serves published ' +
                        'ACME challenges, nothing has to be stopped.',
                );
                this.stoppedAdapters = adapters.map(adapter => adapter._id);
                for (let i = 0; i < this.stoppedAdapters.length; i++) {
                    const config = await this.getForeignObjectAsync(this.stoppedAdapters[i]);
                    if (config) {
                        this.log.info(`Stopping ${config._id}`);
                        config.common.enabled = false;
                        await this.setForeignObjectAsync(config._id, config);
                    }
                }
            }
            this.donePortCheck = true;
        }
    }

    async restoreAdaptersOnSamePort(): Promise<void> {
        if (!this.stoppedAdapters) {
            this.log.debug('No previously shutdown adapters to restart');
        } else {
            this.log.info('Starting adapter(s) previously shutdown...');
            for (let i = 0; i < this.stoppedAdapters.length; i++) {
                const config = await this.getForeignObjectAsync(this.stoppedAdapters[i]);
                if (config) {
                    this.log.info(`Starting ${config._id}`);
                    config.common.enabled = true;
                    await this.setForeignObjectAsync(config._id, config);
                }
            }
            this.stoppedAdapters = null;
            this.donePortCheck = false;
        }
    }

    /**
     * Compare two arrays for matching content regardless of order.
     * Correctly handles duplicates by sorting both arrays before comparison.
     */
    private arraysMatch(arr1: unknown, arr2: unknown): boolean {
        if (!Array.isArray(arr1) || !Array.isArray(arr2)) {
            // How can they be matching arrays if not even arrays?
            return false;
        }

        if (arr1 === arr2) {
            // Some dummy passed in the same objects so of course they are the same!
            return true;
        }

        if (arr1.length !== arr2.length) {
            // Cannot be the same if the length doesn't match.
            return false;
        }

        const sorted1 = [...arr1].sort();
        const sorted2 = [...arr2].sort();
        return sorted1.every((val, idx) => val === sorted2[idx]);
    }

    /**
     * Order a certificate for a configured collection if there is none yet, it
     * is due for renewal or no longer matches the configuration.
     *
     * @param collection the configured collection
     * @param collection.id ID of the collection, also its key in the certificate store
     * @param collection.commonName domain(s) for the common name, comma separated
     * @param collection.altNames further domains, comma separated
     * @returns what happened, for the run report
     */
    async generateCollection(collection: {
        id: string;
        commonName: string;
        altNames: string;
    }): Promise<CollectionRunResult> {
        this.log.debug(`Collection: ${JSON.stringify(collection)}`);

        // The settings refuse this, but only while the Collections tab is open (#59).
        if (!collection.commonName?.trim()) {
            const error = 'No common name is configured';
            this.log.error(`Collection ${collection.id}: ${error}`);
            return { result: 'failed', error };
        }

        // Create domains now as will be used to test any existing collection.
        const domains = collection.commonName
            .split(',')
            .map(d => d.trim())
            .filter(n => n);
        if (collection.altNames) {
            domains.push(
                ...collection.altNames
                    .replace(/\s/g, '')
                    .split(',')
                    .filter(n => n),
            );
        }
        this.log.debug(`domains: ${JSON.stringify(domains)}`);

        // Get an existing collection & see if it needs renewing
        let create = false;
        let replaces: string | undefined;
        const existingCollection = (await this.certManager?.getCollection(collection.id)) as
            CertificateCollection | null | undefined;
        if (!existingCollection) {
            this.log.info(`Collection ${collection.id} does not exist - will create`);
            create = true;
        } else {
            this.log.debug(`Existing: ${collection.id}: ${JSON.stringify(existingCollection)}`);

            try {
                // Decode certificate to check not due for renewal and parts match what is configured.
                const crt = x509.parseCert(existingCollection.cert.toString());
                this.log.debug(`Existing cert: ${JSON.stringify(crt)}`);

                if (Date.now() >= Date.parse(crt.notAfter)) {
                    this.log.info(`Collection ${collection.id} expired - will renew`);
                    create = true;
                } else if (collection.commonName !== crt.subject.commonName) {
                    this.log.info(`Collection ${collection.id} common name does not match - will renew`);
                    create = true;
                } else if (!this.arraysMatch(domains, crt.altNames)) {
                    this.log.info(`Collection ${collection.id} alt names do not match - will renew`);
                    create = true;
                } else if (this.config.useStaging !== existingCollection.staging) {
                    this.log.info(`Collection ${collection.id} staging flags do not match - will renew`);
                    create = true;
                } else {
                    const plan = await this.planRenewal(collection.id, existingCollection.cert.toString());
                    create = dueBeforeNextRun(plan.nextRenewal, this.common?.schedule);
                    if (create && plan.ari && plan.account === this.account.url) {
                        replaces = plan.id;
                    }
                }
            } catch (err) {
                this.log.error(
                    `Collection ${collection.id} exists but looks invalid (${AcmeAdapter.getErrorMessage(err)}) - will renew`,
                );
                create = true;
            }
        }

        if (create) {
            const problem = orderProblem(domains, Object.keys(this.challenges));
            if (problem) {
                this.log.error(`Collection ${collection.id}: ${problem}`);
                return { result: 'failed', error: problem };
            }

            // stopAdaptersOnSamePort can be called many times as has its own checks to prevent unnecessary action.
            await this.stopAdaptersOnSamePort();

            if (!this.acme) {
                this.log.error('ACME client not initialized');
                return { result: 'failed', error: 'ACME client not initialized' };
            }

            // Replaces Keypairs.generate + export + import + CSR.csr + PEM.packBlock.
            const [serverKeyBuf, csr] = await acme.crypto.createCsr({
                commonName: domains[0],
                altNames: domains.slice(1),
            });
            const serverPem = serverKeyBuf.toString();

            // If any plugin verifies propagation itself, skip acme-client's own
            // pre-flight DNS check: it uses the system resolver and can trip
            // over negative caching.
            const skipChallengeVerification = Object.values(this.shims).some(shim => shim.skipChallengeTest);
            if (skipChallengeVerification) {
                this.log.debug('skipChallengeVerification=true (plugin verifies propagation internally)');
            }

            let certPem: string | undefined;
            try {
                // Keep replacement metadata scoped to this order and CA account.
                const client =
                    replaces && this.account.key && this.account.url
                        ? new ReplacementClient(
                              {
                                  directoryUrl: this.renewals[collection.id].directory,
                                  accountKey: this.account.key,
                                  accountUrl: this.account.url,
                              },
                              replaces,
                          )
                        : this.acme;
                certPem = await client.auto({
                    csr,
                    email: this.config.maintainerEmail,
                    termsOfServiceAgreed: true,
                    skipChallengeVerification,
                    // Prefer dns-01 when configured: it is the only one that can
                    // validate wildcards, and needs no inbound port.
                    challengePriority: Object.keys(this.shims).sort(),
                    challengeCreateFn: (authz, challenge, keyAuthorization) => {
                        const shim = this.shims[challenge.type];
                        if (!shim) {
                            return Promise.reject(new Error(`No handler for ${challenge.type} challenge`));
                        }
                        return shim.challengeCreateFn(authz, challenge, keyAuthorization);
                    },
                    challengeRemoveFn: (authz, challenge, keyAuthorization) => {
                        const shim = this.shims[challenge.type];
                        if (!shim) {
                            return Promise.resolve();
                        }
                        return shim.challengeRemoveFn(authz, challenge, keyAuthorization);
                    },
                });
            } catch (err) {
                const error = AcmeAdapter.getErrorMessage(err);
                this.log.error(`Certificate request for ${collection.id} (${domains?.join(', ')}) failed: ${error}`);
                return { result: 'failed', error, retryable: true };
            }

            this.log.debug('Done');

            if (!certPem) {
                this.log.error(`No certificate returned for ${collection.id}`);
                return { result: 'failed', error: 'No certificate returned' };
            }

            // auto() returns the full chain; the leaf is the first block.
            const chainParts = acme.crypto.splitPemChain(certPem);
            const collectionToSet: CertificateCollection = {
                from: this.namespace,
                key: serverPem,
                cert: chainParts[0],
                chain: chainParts,
                domains,
                staging: this.config.useStaging,
                tsExpires: 0,
            };

            // Decode certificate to get expiry.
            // Kind of handy that this happens to verify certificate looks good too.
            try {
                const crt = x509.parseCert(collectionToSet.cert.toString());
                this.log.debug(`New certs notBefore ${crt.notBefore} notAfter ${crt.notAfter}`);
                collectionToSet.tsExpires = Date.parse(crt.notAfter);
            } catch {
                this.log.error(`Certificate returned for ${collection.id} looks invalid - not saving`);
                return { result: 'failed', error: 'The certificate returned by the CA looks invalid' };
            }

            this.log.debug(`${collection.id} is ${JSON.stringify(collectionToSet)}`);
            // Save it
            await this.certManager?.setCollection(collection.id, collectionToSet);
            delete this.renewals[collection.id];
            try {
                await this.planRenewal(collection.id, collectionToSet.cert.toString(), true);
            } catch (err) {
                this.log.warn(`Could not plan next renewal: ${AcmeAdapter.getErrorMessage(err)}`);
            }
            this.log.info(`Collection ${collection.id} order success`);
            return { result: 'ordered' };
        }

        return { result: 'valid' };
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<AdapterOptions> | undefined) => new AcmeAdapter(options);
} else {
    // otherwise start the instance directly
    (() => new AcmeAdapter())();
}
