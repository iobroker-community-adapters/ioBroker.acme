'use strict';

/*
 * Which stored collections a run deletes. Before this was extracted, every
 * expired collection of the instance was deleted, configured or not, although
 * the comment above the loop promised "not configured now and have also
 * expired".
 */

const { expect } = require('chai');
const { collectionsToPurge, RUN_REPORT_STATE } = require('../build/lib/collections');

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
