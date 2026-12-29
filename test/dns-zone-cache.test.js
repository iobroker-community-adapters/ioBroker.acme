'use strict';

const assert = require('node:assert/strict');
const { createChallengeShim } = require('../build/lib/greenlock-challenge-shim');

function start(shim, name, token = name) {
    return shim.challengeCreateFn({ identifier: { type: 'dns', value: name } }, { type: 'dns-01', token }, 'value');
}

describe('DNS zone cache', () => {
    it('shares in-flight lookups only for the same host and resolves other zones independently', async () => {
        const calls = [];
        const seen = [];
        const shim = createChallengeShim({
            zones: async ({ dnsHosts }) => {
                calls.push(...dnsHosts);
                return [dnsHosts[0].split('.').slice(-2).join('.')];
            },
            set: ({ challenge }) => seen.push([challenge.dnsZone, challenge.dnsPrefix]),
        });
        await Promise.all([
            start(shim, 'example.org'),
            start(shim, 'example.org', 'wildcard'),
            start(shim, 'sub.other.net'),
        ]);
        await start(shim, 'example.org', 'later');
        assert.equal(calls.length, 2);
        assert.deepEqual(seen.sort(), [
            ['example.org', '_acme-challenge'],
            ['example.org', '_acme-challenge'],
            ['example.org', '_acme-challenge'],
            ['other.net', '_acme-challenge.sub'],
        ]);
    });

    it('isolates lookup errors, allows plugin fallback and retries after a transient failure', async () => {
        let count = 0;
        const shim = createChallengeShim({
            zones({ dnsHosts: [host] }) {
                if (host.endsWith('org') && !count++) throw new Error('zone unavailable');
                return host.endsWith('org') ? ['example.org'] : [];
            },
            set({ challenge }) {
                if (!challenge.dnsZone) throw new Error('missing zone');
            },
        });
        await Promise.all([
            assert.rejects(start(shim, 'example.org'), /zone unavailable/),
            assert.rejects(start(shim, 'other.net'), { message: 'missing zone' }),
        ]);
        await start(shim, 'example.org', 'retry');
        assert.equal(count, 2);
    });
});
