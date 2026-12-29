'use strict';

const assert = require('node:assert/strict');
const {
    collectionHealth,
    deferred,
    needsNotification,
    orderKey,
    publishHealth,
    summarize,
} = require('../build/lib/renewal-health');
const hour = 3600000;
const now = Date.UTC(2026, 9, 20);
const order = orderKey(['a.example', 'b.example'], false);
const success = { result: 'valid' };
const failure = { result: 'failed', error: 'DNS timeout', retryable: true };

describe('renewal monitoring and retry policy', () => {
    it('backs off per order across restarts without extending the wait on skipped runs', () => {
        let previous;
        for (const hours of [1, 2, 4, 8, 16, 24, 24]) {
            const at = previous?.nextRetry || now;
            const failed = collectionHealth({ order, now: at, previous, result: failure });
            assert.equal(failed.nextRetry, at + hours * hour);
            assert.ok(deferred(failed, order, at + 1));
            assert.ok(!deferred(failed, order, failed.nextRetry));
            previous = collectionHealth({
                order,
                now: at + 1,
                previous: JSON.parse(JSON.stringify(failed)),
                result: { ...failure, deferred: true },
            });
            assert.equal(previous.nextRetry, failed.nextRetry);
            assert.equal(previous.failures, failed.failures);
        }
        const ok = collectionHealth({ order, now, previous, result: success });
        assert.equal(ok.nextRetry, 0);
        assert.equal(ok.failures, 0);
        assert.equal(ok.lastError, '');
    });

    it('does not delay a different order or a setup correction', () => {
        const failed = collectionHealth({ order, now, result: failure });
        assert.equal(order, orderKey(['B.example', 'a.example', 'b.example'], false));
        assert.ok(!deferred(failed, orderKey(['a.example', 'b.example'], true), now));
        assert.ok(!deferred(failed, orderKey(['x.example'], false), now));
        assert.equal(collectionHealth({ order, now, result: { result: 'failed', error: 'setup' } }).nextRetry, 0);
    });

    it('notifies once per outage, once on expiry, and again only after recovery', () => {
        const good = collectionHealth({ order, now, result: success });
        const failed = collectionHealth({ order, now: now + 1, result: failure, previous: good, expires: now + hour });
        assert.equal(failed.lastSuccess, now);
        assert.ok(needsNotification(failed, good));
        assert.ok(!needsNotification(failed, failed));
        const expired = { ...failed, daysUntilExpiry: -1 };
        assert.ok(needsNotification(expired, failed));
        assert.ok(!needsNotification(expired, expired));
        assert.ok(!needsNotification(good, expired));
        assert.ok(needsNotification(failed, good));
    });

    it('summarizes mixed results and never publishes infinite deadlines', async () => {
        const good = collectionHealth({
            order,
            now,
            result: success,
            expires: now + 48 * hour,
            nextRenewal: now + hour,
        });
        const failed = collectionHealth({ order, now, result: failure });
        const all = summarize([good, failed], null, now, now - 1);
        assert.deepEqual(all, {
            renewalFailed: true,
            lastError: failure.error,
            lastSuccess: now - 1,
            nextRenewal: now + hour,
            nextRetry: now + hour,
            daysUntilExpiry: 2,
        });
        const empty = summarize([], 'no config', now);
        assert.equal(empty.nextRetry, 0);
        assert.equal(empty.daysUntilExpiry, null);
        const writes = {};
        await publishHealth(
            {
                setObjectNotExistsAsync: async (id, obj) => assert.equal(obj.common.write, false),
                setStateChangedAsync: async (id, value, ack) => {
                    assert.ok(ack);
                    writes[id] = value;
                },
            },
            'info',
            failed,
        );
        assert.equal(Object.keys(writes).length, 6);
        assert.equal(writes['info.renewalFailed'], true);
        assert.equal(writes['info.daysUntilExpiry'], null);
    });
});
