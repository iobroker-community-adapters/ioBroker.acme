'use strict';

const { expect } = require('chai');
const hostinger = require('../build/lib/dns-01-hostinger');

const CHALLENGE = {
    dnsHost: '_acme-challenge.sub.example.com',
    dnsAuthorization: 'VALUE-A',
    identifier: { value: 'sub.example.com' },
};

const ZONE_URL = '/api/dns/v1/zones/example.com';

/** Records every call; routes by a (method, url-fragment) predicate. */
function recorder(handler) {
    const calls = [];
    const fn = (url, init = {}) => {
        const method = init.method || 'GET';
        const body = init.body ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body, headers: init.headers });
        const res = handler(method, url, body) || {};
        return Promise.resolve({
            ok: res.ok !== false,
            status: res.status || 200,
            statusText: res.statusText || 'OK',
            headers: { get: name => (res.headers || {})[name] },
            text: () => Promise.resolve(res.body === undefined ? '' : JSON.stringify(res.body)),
        });
    };
    fn.calls = calls;
    return fn;
}

/** Only example.com is a zone on the account; it holds the given record sets. */
function account(sets) {
    return recorder((method, url) => {
        if (url.endsWith(ZONE_URL)) {
            return { body: method === 'GET' ? sets : {} };
        }
        return { ok: false, status: 404, statusText: 'Not Found', body: { message: 'Not found' } };
    });
}

const SUB_URL = '/api/dns/v1/zones/sub.example.com';

/**
 * Like Hostinger with a subdomain: sub.example.com answers the read but
 * rejects the write with 404; the subdomain's own child is unprocessable.
 */
function subdomainAccount(subPutStatus = 404) {
    return recorder((method, url) => {
        if (url.endsWith(ZONE_URL)) {
            return { body: method === 'GET' ? [] : {} };
        }
        if (url.endsWith(SUB_URL)) {
            if (method === 'GET') {
                return { body: [] };
            }
            return {
                ok: false,
                status: subPutStatus,
                statusText: 'Error',
                body: { message: '[DNS:4009] Domain not found' },
            };
        }
        return { ok: false, status: 422, statusText: 'Unprocessable Entity' };
    });
}

describe('dns-01-hostinger', () => {
    it('requires a token', () => {
        expect(() => hostinger.create({})).to.throw(/token/);
    });

    it('finds the zone by walking up past 404s', async () => {
        const f = account([]);
        await hostinger.create({ token: 'tok', fetch: f }).set({ challenge: CHALLENGE });

        const gets = f.calls.filter(c => c.method === 'GET').map(c => c.url);
        expect(gets).to.deep.equal([
            'https://developers.hostinger.com/api/dns/v1/zones/_acme-challenge.sub.example.com',
            'https://developers.hostinger.com/api/dns/v1/zones/sub.example.com',
            `https://developers.hostinger.com${ZONE_URL}`,
        ]);
    });

    it('rethrows errors other than 404/422 during the zone walk', async () => {
        const f = recorder(() => ({ ok: false, status: 401, statusText: 'Unauthorized', body: { message: 'bad' } }));
        try {
            await hostinger.create({ token: 'tok', fetch: f }).set({ challenge: CHALLENGE });
            expect.fail('should have thrown');
        } catch (err) {
            expect(err.message).to.contain('401');
            expect(f.calls).to.have.lengthOf(1);
        }
    });

    it('appends the TXT value with overwrite false', async () => {
        const f = account([]);
        await hostinger.create({ token: 'tok', fetch: f }).set({ challenge: CHALLENGE });

        const put = f.calls.find(c => c.method === 'PUT');
        expect(put.url).to.contain(ZONE_URL);
        expect(put.headers.Authorization).to.equal('Bearer tok');
        expect(put.headers['Content-Type']).to.equal('application/json');
        expect(put.body).to.deep.equal({
            overwrite: false,
            zone: [{ name: '_acme-challenge.sub', type: 'TXT', ttl: 60, records: [{ content: 'VALUE-A' }] }],
        });
    });

    for (const content of ['VALUE-A', '"VALUE-A"']) {
        it(`finds the value stored as ${content}`, async () => {
            const f = account([
                { name: '_acme-challenge.sub', type: 'TXT', ttl: 60, records: [{ content, is_disabled: false }] },
            ]);
            const result = await hostinger.create({ token: 'tok', fetch: f }).get({ challenge: CHALLENGE });
            expect(result).to.deep.equal({ dnsAuthorization: 'VALUE-A' });
        });
    }

    it('reports a missing value as null', async () => {
        const f = account([{ name: '_acme-challenge.sub', type: 'TXT', records: [{ content: 'OTHER' }] }]);
        expect(await hostinger.create({ token: 'tok', fetch: f }).get({ challenge: CHALLENGE })).to.equal(null);
    });

    it('keeps the other value of the set when removing one', async () => {
        const f = account([
            {
                name: '_acme-challenge.sub',
                type: 'TXT',
                ttl: 120,
                records: [{ content: '"VALUE-A"' }, { content: 'VALUE-B' }],
            },
        ]);
        await hostinger.create({ token: 'tok', fetch: f }).remove({ challenge: CHALLENGE });

        expect(f.calls.filter(c => c.method === 'DELETE')).to.have.lengthOf(0);
        const put = f.calls.find(c => c.method === 'PUT');
        expect(put.body).to.deep.equal({
            overwrite: true,
            zone: [{ name: '_acme-challenge.sub', type: 'TXT', ttl: 120, records: [{ content: 'VALUE-B' }] }],
        });
    });

    it('deletes the set when removing its last value', async () => {
        const f = account([{ name: '_acme-challenge.sub', type: 'TXT', records: [{ content: 'VALUE-A' }] }]);
        await hostinger.create({ token: 'tok', fetch: f }).remove({ challenge: CHALLENGE });

        expect(f.calls.filter(c => c.method === 'PUT')).to.have.lengthOf(0);
        const del = f.calls.find(c => c.method === 'DELETE');
        expect(del.url).to.contain(ZONE_URL);
        expect(del.body).to.deep.equal({ filters: [{ name: '_acme-challenge.sub', type: 'TXT' }] });
    });

    it('is a no-op when the set is already gone', async () => {
        const f = account([{ name: 'www', type: 'TXT', records: [{ content: 'VALUE-A' }] }]);
        await hostinger.create({ token: 'tok', fetch: f }).remove({ challenge: CHALLENGE });
        expect(f.calls.filter(c => c.method !== 'GET')).to.have.lengthOf(0);
    });

    it('names the candidates it tried when no zone matches', async () => {
        const f = recorder(() => ({ ok: false, status: 422, statusText: 'Unprocessable Entity' }));
        try {
            await hostinger.create({ token: 'tok', fetch: f }).set({ challenge: CHALLENGE });
            expect.fail('should have thrown');
        } catch (err) {
            expect(err.message).to.contain('No Hostinger zone found');
            expect(err.message).to.contain('example.com');
        }
    });

    for (const dnsZone of [undefined, 'sub.example.com']) {
        it(`goes on with the parent when the PUT answers 404 (dnsZone ${dnsZone})`, async () => {
            const f = subdomainAccount();
            const logs = [];
            await hostinger
                .create({ token: 'tok', fetch: f, log: m => logs.push(m) })
                .set({ challenge: { ...CHALLENGE, dnsZone } });

            const puts = f.calls.filter(c => c.method === 'PUT');
            expect(puts.map(c => c.url)).to.deep.equal([
                `https://developers.hostinger.com${SUB_URL}`,
                `https://developers.hostinger.com${ZONE_URL}`,
            ]);
            expect(puts[1].body).to.deep.equal({
                overwrite: false,
                zone: [{ name: '_acme-challenge.sub', type: 'TXT', ttl: 60, records: [{ content: 'VALUE-A' }] }],
            });
            expect(logs.some(m => m.includes('sub.example.com rejected'))).to.equal(true);
        });
    }

    it('keeps the working zone for remove() and a second set()', async () => {
        const f = subdomainAccount();
        const handler = hostinger.create({ token: 'tok', fetch: f });
        await handler.set({ challenge: { ...CHALLENGE, dnsZone: 'sub.example.com' } });
        f.calls.length = 0;

        await handler.set({ challenge: { ...CHALLENGE, dnsAuthorization: 'VALUE-B', dnsZone: 'sub.example.com' } });
        await handler.remove({ challenge: CHALLENGE });

        expect(f.calls.length).to.be.greaterThan(0);
        expect(f.calls.every(c => c.url.endsWith(ZONE_URL))).to.equal(true);
    });

    it('throws a PUT error other than 404 without trying the parent', async () => {
        const f = subdomainAccount(422);
        try {
            await hostinger.create({ token: 'tok', fetch: f }).set({ challenge: CHALLENGE });
            expect.fail('should have thrown');
        } catch (err) {
            expect(err.message).to.contain('422');
            expect(f.calls.filter(c => c.method === 'PUT')).to.have.lengthOf(1);
            expect(f.calls.some(c => c.url.endsWith(ZONE_URL))).to.equal(false);
        }
    });

    it('names the zones it tried when every PUT answers 404', async () => {
        const f = recorder(method =>
            method === 'GET'
                ? { body: [] }
                : { ok: false, status: 404, statusText: 'Not Found', body: { message: '[DNS:4009] Domain not found' } },
        );
        try {
            await hostinger.create({ token: 'tok', fetch: f }).set({ challenge: CHALLENGE });
            expect.fail('should have thrown');
        } catch (err) {
            expect(err.message).to.contain('No Hostinger zone accepted');
            expect(err.message).to.contain('(tried _acme-challenge.sub.example.com, sub.example.com, example.com)');
            expect(err.message).to.contain('[DNS:4009] Domain not found');
        }
    });
});
