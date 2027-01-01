'use strict';

const { expect } = require('chai');
const assert = require('node:assert/strict');
const { waitForDns, authoritativeServers } = require('../build/lib/dns-propagation');
const { createChallengeShim } = require('../build/lib/greenlock-challenge-shim');

const source = '_acme-challenge.example.org';
const target = '_acme-challenge.alias.example.net';
const failure = code => async () => {
    throw Object.assign(new Error(code), { code });
};
const txt = { resolveTxt: async () => [['unrelated'], ['VA', 'LUE']] };

function options(byName, system = {}) {
    let ms = 0;
    const logs = [];
    return {
        system,
        logs,
        log: message => logs.push(message),
        discover: async host => byName[host] || [],
        now: () => ms,
        delay: async interval => {
            ms += interval;
        },
    };
}

describe('authoritative DNS-01 propagation', () => {
    it('walks up to the nearest zone and deduplicates IPv4 and IPv6 addresses', async () => {
        const asked = [];
        const servers = await authoritativeServers(target, {
            resolveNs: async name => {
                asked.push(name);
                if (name === target) return failure('ENODATA')();
                return ['ns1.example.net', 'ns2.example.net'];
            },
            resolve4: async () => ['192.0.2.1'],
            resolve6: async () => ['2001:db8::1'],
        });
        expect(asked).to.deep.equal([target, 'alias.example.net']);
        expect(servers.flatMap(server => server.getServers())).to.have.members(['192.0.2.1', '2001:db8::1']);
    });

    it('follows a cross-zone CNAME chain and joins chunks within a TXT value', async () => {
        const opts = options({
            'example.org': [{ resolveCname: async () => ['Hop.example.com.'] }],
            'example.com': [{ resolveCname: async () => [target] }],
            [target]: [txt],
        });
        await waitForDns(source, target, 'VALUE', opts);
        expect(opts.now()).to.equal(0);
    });

    it('waits for all reachable replicas, including a negative response', async () => {
        let calls = 0;
        const lagging = { resolveTxt: async () => (++calls === 1 ? failure('ENOTFOUND')() : [['VALUE']]) };
        const opts = options({ [source]: [txt, lagging, { resolveTxt: failure('ETIMEOUT') }] }, txt);
        await waitForDns(source, source, 'VALUE', opts);
        expect(opts.now()).to.equal(5000);
    });

    it('uses the system resolver when direct queries are refused or discovery fails', async () => {
        const opts = options(
            { [target]: [{ resolveTxt: failure('EREFUSED') }] },
            {
                resolveCname: async () => [target],
                ...txt,
            },
        );
        await waitForDns(source, target, 'VALUE', opts);
        expect(opts.logs.filter(line => line.includes('falling back'))).to.have.length(2);
    });

    it('detects loops and inconsistent delegation rather than accepting a TXT at an unrelated alias', async () => {
        const loop = { resolveCname: async () => [source] };
        await assert.rejects(waitForDns(source, target, 'VALUE', options({ 'example.org': [loop] })), /loop/);
        const opts = options({ 'example.org': [loop, { resolveCname: async () => [target] }] });
        await assert.rejects(waitForDns(source, target, 'VALUE', opts), /inconsistent CNAME/);
        expect(opts.now()).to.equal(10000);
    });

    it('times out on stale values and never joins different records or logs the expected value', async () => {
        const opts = options({ [target]: [{ resolveTxt: async () => [['VA'], ['LUE']] }] }, txt);
        await assert.rejects(waitForDns(target, target, 'VALUE', opts), /Timed out/);
        expect(opts.now()).to.equal(1200000);
        expect(opts.logs.join(' ')).not.to.contain('VALUE');
    });

    it('runs after set instead of the fixed delay and the acme-client preflight', async () => {
        const events = [];
        const shim = createChallengeShim(
            { set: () => events.push('set'), propagationDelay: 120000 },
            {
                dnsAlias: 'alias.example.net',
                verifyDns: async (...args) => events.push(args),
                delay: async () => events.push('delay'),
            },
        );
        await shim.challengeCreateFn({ identifier: { value: 'example.org' } }, { type: 'dns-01', token: 'a' }, 'VALUE');
        expect(events).to.deep.equal(['set', [source, target, 'VALUE']]);
        expect(shim.skipChallengeTest).to.equal(true);
    });

    it('does not repeat a provider’s internal propagation check', async () => {
        const shim = createChallengeShim(
            { set() {}, skipChallengeTest: true },
            {
                verifyDns: async () => assert.fail('unexpected second check'),
            },
        );
        await shim.challengeCreateFn({ identifier: { value: 'example.org' } }, { type: 'dns-01', token: 'a' }, 'VALUE');
        expect(shim.skipChallengeTest).to.equal(true);
    });
});
