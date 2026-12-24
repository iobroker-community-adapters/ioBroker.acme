'use strict';

/*
 * DNS alias: the record is created for another domain than the validated one,
 * which points there with a CNAME. The plugins read the name from different
 * fields, so all of them have to carry the alias.
 */

const { expect } = require('chai');
const { createChallengeShim, normalizeDnsAlias } = require('../build/lib/greenlock-challenge-shim');
const hetzner = require('../build/lib/dns-01-hetzner');

const ALIAS = 'alias.example.net';
const authz = { identifier: { type: 'dns', value: 'example.com' }, wildcard: false };
const dns01 = { type: 'dns-01', token: 'tok', url: 'u', status: 'pending' };

/** A plugin that only records what it is handed. */
function probe(extra = {}) {
    const seen = { set: [], remove: [], zones: [] };
    return {
        seen,
        zones: ({ dnsHosts }) => {
            seen.zones.push(...dnsHosts);
            return ['example.com', 'example.net'];
        },
        set: d => void seen.set.push(d.challenge),
        remove: d => void seen.remove.push(d.challenge),
        ...extra,
    };
}

/** CNAME lookup from a plain table; rejects like node for a name without one. */
const cnames = table => name =>
    table[name] ? Promise.resolve([table[name]]) : Promise.reject(new Error(`queryCname ENODATA ${name}`));

const good = cnames({ '_acme-challenge.example.com': `_acme-challenge.${ALIAS}` });

describe('normalizeDnsAlias', () => {
    it('accepts what users copy from their CNAME record', () => {
        for (const input of [
            ALIAS,
            ` ${ALIAS} `,
            'Alias.Example.NET',
            `${ALIAS}.`,
            `_acme-challenge.${ALIAS}`,
            `*.${ALIAS}`,
        ]) {
            expect(normalizeDnsAlias(input), input).to.equal(ALIAS);
        }
    });

    it('is undefined if nothing is configured', () => {
        for (const input of [undefined, null, '', '  ']) {
            expect(normalizeDnsAlias(input)).to.equal(undefined);
        }
    });
});

describe('dns-01 alias through the shim', () => {
    it('hands the alias to the plugin in every field that names the record', async () => {
        const plugin = probe();
        const shim = createChallengeShim(plugin, { dnsAlias: ALIAS, resolveCname: good });
        await shim.challengeCreateFn(authz, dns01, 'VALUE-A');

        const [ch] = plugin.seen.set;
        expect(ch.dnsHost).to.equal(`_acme-challenge.${ALIAS}`);
        expect(ch.identifier.value).to.equal(ALIAS);
        expect(ch.hostname).to.equal(ALIAS);
        expect(ch.altname).to.equal(ALIAS);
        expect(ch.dnsZone).to.equal('example.net');
        expect(ch.dnsPrefix).to.equal('_acme-challenge.alias');
        expect(ch.dnsAuthorization).to.equal('VALUE-A');
        expect(plugin.seen.zones).to.deep.equal([`_acme-challenge.${ALIAS}`]);
        // acme-client verifies the original domain with this object afterwards
        expect(authz.identifier.value).to.equal('example.com');
    });

    it('removes exactly what it created, also with several domains on one alias', async () => {
        const plugin = probe();
        const shim = createChallengeShim(plugin, { dnsAlias: ALIAS, resolveCname: good });
        const other = { identifier: { type: 'dns', value: 'example.org' }, wildcard: false };
        await shim.challengeCreateFn(authz, dns01, 'VALUE-A');
        await shim.challengeCreateFn(other, dns01, 'VALUE-B');
        await shim.challengeRemoveFn(authz, dns01, 'VALUE-A');
        await shim.challengeRemoveFn(other, dns01, 'VALUE-B');
        expect(plugin.seen.remove[0]).to.equal(plugin.seen.set[0]);
        expect(plugin.seen.remove[1]).to.equal(plugin.seen.set[1]);
        expect(plugin.seen.remove.map(ch => ch.dnsAuthorization)).to.deep.equal(['VALUE-A', 'VALUE-B']);
    });

    it('leaves http-01 and an installation without alias alone', async () => {
        const http = probe();
        await createChallengeShim(http, { dnsAlias: ALIAS, resolveCname: good }).challengeCreateFn(
            authz,
            { ...dns01, type: 'http-01' },
            'tok.thumb',
        );
        expect(http.seen.set[0].identifier.value).to.equal('example.com');

        const plain = probe();
        const failing = () => {
            throw new Error('must not be asked');
        };
        await createChallengeShim(plain, { resolveCname: failing }).challengeCreateFn(authz, dns01, 'VALUE-A');
        expect(plain.seen.set[0].dnsHost).to.equal('_acme-challenge.example.com');
    });

    it('creates the record in the zone of the alias with a real provider', async () => {
        const calls = [];
        const fetch = (url, init = {}) => {
            calls.push({ method: init.method || 'GET', url });
            const zones = url.endsWith('/zones?name=example.net') ? [{ id: 7, name: 'example.net' }] : [];
            return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ zones })) });
        };
        const shim = createChallengeShim(hetzner.create({ token: 't', fetch }), { dnsAlias: ALIAS, resolveCname: good });
        await shim.challengeCreateFn(authz, dns01, 'VALUE-A');
        expect(calls.find(c => c.method === 'POST').url).to.contain(
            '/zones/7/rrsets/_acme-challenge.alias/TXT/actions/add_records',
        );
        expect(calls.some(c => c.url.includes('example.com'))).to.equal(false);
    });

    describe('check of the CNAME', () => {
        const warningsFor = async (table, domain = 'example.com') => {
            const warnings = [];
            const plugin = probe();
            await createChallengeShim(plugin, {
                dnsAlias: ALIAS,
                warn: message => warnings.push(message),
                resolveCname: cnames(table),
            }).challengeCreateFn({ identifier: { type: 'dns', value: domain }, wildcard: false }, dns01, 'VALUE-A');
            // Only a warning: the CA may see another DNS than this host
            expect(plugin.seen.set).to.have.length(1);
            return warnings;
        };

        it('is silent if the CNAME is right, directly or through other names', async () => {
            expect(await warningsFor({ '_acme-challenge.example.com': `_acme-challenge.${ALIAS}` })).to.deep.equal([]);
            expect(
                await warningsFor({
                    '_acme-challenge.example.com': 'Hop.example.org.',
                    'hop.example.org': `_acme-challenge.${ALIAS}.`,
                }),
            ).to.deep.equal([]);
        });

        it('is silent for the alias domain itself', async () => {
            expect(await warningsFor({}, ALIAS)).to.deep.equal([]);
        });

        it('names both ends if the CNAME is missing', async () => {
            const [warning] = await warningsFor({});
            expect(warning).to.contain('_acme-challenge.example.com must be a CNAME to _acme-challenge.alias.example.net');
            expect(warning).to.contain('no CNAME was found');
        });

        it('names where a wrong CNAME points to', async () => {
            const [warning] = await warningsFor({ '_acme-challenge.example.com': ALIAS });
            expect(warning).to.contain(`it points to ${ALIAS}`);
        });

        it('ends on a CNAME loop', async () => {
            const warnings = await warningsFor({
                '_acme-challenge.example.com': 'a.example.org',
                'a.example.org': '_acme-challenge.example.com',
            });
            expect(warnings).to.have.length(1);
        });
    });
});

describe('propagation delay through the shim', () => {
    it('waits with the function of the adapter', async () => {
        const waits = [];
        const delay = ms => {
            waits.push(ms);
            return Promise.resolve();
        };
        await createChallengeShim(probe({ propagationDelay: 120_000 }), { delay }).challengeCreateFn(
            authz,
            dns01,
            'VALUE-A',
        );
        expect(waits).to.deep.equal([120_000]);
    });
});
