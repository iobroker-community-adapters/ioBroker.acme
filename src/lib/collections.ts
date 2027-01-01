/**
 * What a run leaves behind for the Status tab of the instance settings, which
 * collections it can order at all and which stored ones it may delete.
 */

/** State, relative to the instance, that holds the {@link RunReport} of the last run as JSON. */
export const RUN_REPORT_STATE = 'info.lastRun';

/** Outcome of one configured collection in a run. */
export interface CollectionRunResult {
    /**
     * - `valid`: the stored certificate is still good, nothing was ordered
     * - `ordered`: a new certificate was ordered and saved
     * - `failed`: no usable certificate was saved, see `error`
     */
    result: 'valid' | 'ordered' | 'failed';
    error?: string;
    retryable?: boolean;
    deferred?: boolean;
}

/** Written to {@link RUN_REPORT_STATE} at the end of every run. */
export interface RunReport {
    /** When the run ended (ms since epoch) */
    ts: number;
    /** Why the run could not process any collection, or null */
    error: string | null;
    /** Outcome per configured collection, keyed by collection ID. Empty if `error` is set. */
    collections: Record<string, CollectionRunResult>;
}

/**
 * Why no certificate can be ordered for these domains with the challenges that
 * are set up. Checked before an order is placed: the CA would refuse it anyway,
 * but only after other adapters were stopped and with an error that does not
 * name the setting to change.
 *
 * @param domains all domains of the collection
 * @param challengeTypes challenge types that are ready to use, e.g. `['http-01']`
 * @param duckDns DuckDNS settings, only when this provider is active
 * @param duckDns.alias configured alias domain, if any
 * @returns the reason, or null if nothing speaks against the order
 */
export function orderProblem(domains: string[], challengeTypes: string[], duckDns?: { alias?: string }): string | null {
    const wildcards = domains.filter(domain => domain.startsWith('*.'));
    if (wildcards.length && !challengeTypes.includes('dns-01')) {
        return `Wildcard domains can only be validated with a DNS-01 challenge, which is not set up: ${wildcards.join(', ')}`;
    }
    if (duckDns) {
        const names = new Set(domains.map(domain => domain.toLowerCase().replace(/\.$/, '')));
        const targets = new Set(Array.from(names, name => duckDns.alias || name.replace(/^\*\./, '')));
        if (targets.size < names.size) {
            return 'DuckDNS can hold only one TXT value per domain. Split the collection or use a provider supporting multiple TXT values.';
        }
    }
    return null;
}

/**
 * IDs of the stored collections a run should delete: those this instance
 * created, that are no longer configured and whose certificate has expired.
 *
 * A configured collection is never deleted, even when expired: the next run
 * renews it under the same ID, and until then the adapters using it keep a
 * certificate and the Status tab keeps showing it.
 *
 * @param collections all stored collections, keyed by ID, as `CertificateManager.getAllCollections()` returns them
 * @param options namespace of this instance (`acme.0`), the configured collection IDs and the current time
 * @param options.namespace namespace of this instance, e.g. `acme.0`
 * @param options.configuredIds IDs of the collections configured in this instance
 * @param options.now current time in ms, `Date.now()` if omitted
 */
export function collectionsToPurge(
    collections: Record<string, { from?: string; tsExpires?: number } | null | undefined>,
    options: { namespace: string; configuredIds: Iterable<string>; now?: number },
): string[] {
    const configured = new Set(options.configuredIds);
    const now = options.now ?? Date.now();
    return Object.entries(collections)
        .filter(
            ([id, collection]) =>
                collection?.from === options.namespace &&
                !configured.has(id) &&
                typeof collection.tsExpires === 'number' &&
                collection.tsExpires < now,
        )
        .map(([id]) => id);
}
