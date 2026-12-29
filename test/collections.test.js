'use strict';

/*
 * Which stored collections a run deletes. Before this was extracted, every
 * expired collection of the instance was deleted, configured or not, although
 * the comment above the loop promised "not configured now and have also
 * expired".
 */

const { expect } = require('chai');
const { collectionsToPurge, orderProblem, RUN_REPORT_STATE } = require('../build/lib/collections');

const now = Date.UTC(2026, 11, 22);
const day = 24 * 60 * 60 * 1000;
const expired = now - day;
const valid = now + 30 * day;

describe('collectionsToPurge', () => {
    const purge = (collections, configuredIds) =>
        collectionsToPurge(collections, { namespace: 'acme.0', configuredIds, now });

    it('deletes an expired collection that is no longer configured', () => {
        expect(purge({ old: { from: 'acme.0', tsExpires: expired } }, ['web'])).to.deep.equal(['old']);
    });

    it('keeps an expired collection that is still configured', () => {
        expect(purge({ web: { from: 'acme.0', tsExpires: expired } }, ['web'])).to.deep.equal([]);
    });

    it('keeps a valid collection that is no longer configured', () => {
        expect(purge({ old: { from: 'acme.0', tsExpires: valid } }, [])).to.deep.equal([]);
    });

    it('keeps collections of other instances and adapters', () => {
        expect(
            purge(
                {
                    other: { from: 'acme.1', tsExpires: expired },
                    manual: { tsExpires: expired },
                },
                [],
            ),
        ).to.deep.equal([]);
    });

    it('keeps a collection without an expiry date', () => {
        expect(purge({ odd: { from: 'acme.0' }, empty: null }, [])).to.deep.equal([]);
    });

    it('sorts a mixed store correctly', () => {
        expect(
            purge(
                {
                    web: { from: 'acme.0', tsExpires: expired },
                    old: { from: 'acme.0', tsExpires: expired },
                    spare: { from: 'acme.0', tsExpires: valid },
                    other: { from: 'acme.1', tsExpires: expired },
                },
                new Set(['web']),
            ),
        ).to.deep.equal(['old']);
    });

    it('reports into the state the Status tab reads', () => {
        expect(RUN_REPORT_STATE).to.equal('info.lastRun');
    });
});

describe('orderProblem', () => {
    it('refuses a wildcard if only http-01 is available and names it', () => {
        const problem = orderProblem(['example.com', '*.example.com'], ['http-01']);
        expect(problem).to.contain('DNS-01');
        expect(problem).to.contain('*.example.com');
    });

    it('accepts a wildcard if dns-01 is available', () => {
        expect(orderProblem(['example.com', '*.example.com'], ['http-01', 'dns-01'])).to.equal(null);
    });

    it('accepts plain domains with http-01', () => {
        expect(orderProblem(['example.com', 'www.example.com'], ['http-01'])).to.equal(null);
    });
});

describe('DuckDNS limits', () => {
    const alias = { alias: 'myalias.duckdns.org' };

    it('checks collisions but allows distinct DuckDNS names without an alias', () => {
        expect(orderProblem(['a.duckdns.org', '*.a.duckdns.org'], ['dns-01'], {})).to.contain('DuckDNS');
        expect(orderProblem(['a.duckdns.org', 'b.duckdns.org'], ['dns-01'], {})).to.equal(null);
    });

    it('rejects a second authorization sharing the same single-value alias', () => {
        for (const other of ['*.example.com', 'other.example.org']) {
            expect(orderProblem(['example.com', other], ['http-01', 'dns-01'], alias)).to.contain('DuckDNS');
        }
    });

    it('allows one wildcard, duplicate names and providers supporting multiple values', () => {
        expect(orderProblem(['*.example.org'], ['dns-01'], alias)).to.equal(null);
        expect(orderProblem(['example.org', 'Example.org'], ['dns-01'], alias)).to.equal(null);
        expect(orderProblem(['example.org', '*.example.org'], ['dns-01'])).to.equal(null);
    });
});
