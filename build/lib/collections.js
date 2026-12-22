"use strict";
/**
 * What a run leaves behind for the Status tab of the instance settings, and
 * which stored collections a run may delete.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.RUN_REPORT_STATE = void 0;
exports.collectionsToPurge = collectionsToPurge;
/** State, relative to the instance, that holds the {@link RunReport} of the last run as JSON. */
exports.RUN_REPORT_STATE = 'info.lastRun';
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
function collectionsToPurge(collections, options) {
    const configured = new Set(options.configuredIds);
    const now = options.now ?? Date.now();
    return Object.entries(collections)
        .filter(([id, collection]) => collection?.from === options.namespace &&
        !configured.has(id) &&
        typeof collection.tsExpires === 'number' &&
        collection.tsExpires < now)
        .map(([id]) => id);
}
