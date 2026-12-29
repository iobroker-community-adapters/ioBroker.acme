'use strict';

const { expect } = require('chai');
const { createChallengeShim } = require('../build/lib/greenlock-challenge-shim');

const auth = (value, wildcard = false) => ({ identifier: { type: 'dns', value }, wildcard });
const challenge = token => ({ type: 'dns-01', token });
const first = [auth('example.org'), challenge('one'), 'A'];
const second = [auth('example.org', true), challenge('two'), 'B'];
const third = [auth('other.example.org'), challenge('three'), 'C'];

describe('concurrent DNS-01 updates', () => {
    it('keeps all deSEC values during creation and removes only its own values on cleanup', async () => {
        let records = ['"unrelated"'];
        // Give each GET its own snapshot, just as separate HTTP responses would.
        const request = async ({ method, url, body }) => {
            const ok = data => ({ statusCode: 200, body: data });
            if (url.endsWith('/domains/')) return ok([{ name: 'alias.example.net' }]);
            if (url.endsWith('/domains/alias.example.net/')) return ok({ minimum_ttl: 60 });
            if (method === 'GET') return ok([{ records: records.slice() }]);
            records = (method === 'PUT' ? body[0] : body).records.slice();
            return ok(body);
        };
        const plugin = require('acme-dns-01-desec').create({ token: 'test' });
        const shim = createChallengeShim(plugin, {
            request,
            dnsAlias: 'alias.example.net',
            resolveCname: async () => ['_acme-challenge.alias.example.net'],
        });
        const entries = [first, second, third];
        await Promise.all(entries.map(args => shim.challengeCreateFn(...args)));
        expect(records).to.have.members(['"unrelated"', '"A"', '"B"', '"C"']);
        await Promise.all(entries.map(args => shim.challengeRemoveFn(...args)));
        expect(records).to.deep.equal(['"unrelated"']);
    });

    it('does not block a different record or hold the lock during propagation', async () => {
        const started = [];
        let release;
        const wait = new Promise(resolve => {
            release = resolve;
        });
        const shim = createChallengeShim(
            {
                set: ({ challenge }) => started.push(challenge.token),
                propagationDelay: 100,
            },
            { delay: () => wait },
        );
        const all = [first, second, third].map(args => shim.challengeCreateFn(...args));
        await new Promise(resolve => setImmediate(resolve));
        expect(started).to.have.members(['one', 'two', 'three']);
        release();
        await Promise.all(all);
    });

    it('lets an independent name run while a write is blocked, and recovers after failure', async () => {
        const started = [];
        let fail;
        const blocked = new Promise((resolve, reject) => {
            fail = reject;
        });
        const shim = createChallengeShim({
            set: ({ challenge: ch }) => {
                started.push(ch.token);
                if (ch.token === 'one') return blocked;
            },
            remove: () => started.push('remove'),
        });
        const a = shim.challengeCreateFn(...first);
        await new Promise(resolve => setImmediate(resolve));
        const other = shim.challengeCreateFn(...third);
        const b = shim.challengeCreateFn(...second);
        const cleanup = shim.challengeRemoveFn(...first);
        await new Promise(resolve => setImmediate(resolve));
        expect(started).to.deep.equal(['one', 'three']);
        fail(new Error('provider failed'));
        const results = await Promise.allSettled([a, b, other, cleanup]);
        expect(results.map(r => r.status)).to.deep.equal(['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
        expect(started.slice(2)).to.have.members(['two', 'remove']);
    });
});
