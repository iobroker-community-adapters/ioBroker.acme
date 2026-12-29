'use strict';

const assert = require('node:assert/strict');
const acme = require('acme-client');
const x509 = require('@peculiar/x509');
const {
    certificateId,
    dueBeforeNextRun,
    fallbackRenewal,
    RenewalPlanner,
    ReplacementClient,
} = require('../build/lib/renewal');
const day = 86400000;
const start = Date.UTC(2026, 0, 1);
const directory = 'https://ca.example.org/directory';
const endpoint = 'https://ca.example.org/renewals';
const account = 'https://ca.example.org/acct/1';
const iso = days => new Date(start + days * day).toISOString();
const window = { start: iso(58), end: iso(62) };

function fixture(response, opts = {}) {
    const calls = [];
    const waits = [];
    const planner = new RenewalPlanner({
        directory,
        random: () => 0.25,
        delay: async ms => waits.push(ms),
        log() {},
        fetch: async (url, init) => {
            calls.push(url);
            assert.equal(init.redirect, 'error');
            if (url === directory) return Response.json({ renewalInfo: endpoint + '/' });
            return response();
        },
        ...opts,
    });
    return { planner, calls, waits };
}

describe('ACME Renewal Information', () => {
    let pem, aki;
    before(async () => {
        const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const ext = await x509.AuthorityKeyIdentifierExtension.create(keys.publicKey);
        aki = ext.keyId;
        const cert = await x509.X509CertificateGenerator.createSelfSigned({
            serialNumber: '0087654321',
            name: 'CN=example.org',
            notBefore: new Date(start),
            notAfter: new Date(iso(90)),
            keys,
            signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
            extensions: [ext],
        });
        pem = cert.toString('pem');
    });

    it('matches the RFC 9773 example including the leading DER sign byte', () => {
        assert.equal(
            certificateId('69885b6b87464041e1b37b847ba0ae2cde01c8d4', '87654321'),
            'aYhba4dGQEHhs3uEe6CuLN4ByNQ.AIdlQyE',
        );
        assert.equal(certificateId('01', '7f'), 'AQ.fw');
    });

    it('handles normal and short-lived certificates without a seven-day constant', () => {
        for (const [days, when] of [
            [90, 60],
            [45, 30],
            [6, 3],
            [1, 0.5],
        ]) {
            assert.equal(fallbackRenewal(start, start + days * day), start + when * day);
        }
        assert.throws(() => fallbackRenewal(start, start));
    });

    it('renews before the next scheduled run, including a custom schedule', () => {
        const now = new Date(2026, 0, 1, 1, 0).getTime();
        assert.equal(dueBeforeNextRun(now + day / 6, '0 */6 * * *', now), true);
        assert.equal(dueBeforeNextRun(now + day / 4, '0 */6 * * *', now), false);
        assert.equal(dueBeforeNextRun(now + day / 4, '0 0 * * *', now), true);
        assert.equal(dueBeforeNextRun(now - 1, 'invalid', now), true);
    });

    it('uses the advertised endpoint and preserves the chosen time and account across restarts', async () => {
        const respond = () =>
            Response.json(
                { suggestedWindow: window, explanationURL: 'https://ca.example.org/help' },
                { headers: { 'retry-after': '21600' } },
            );
        const a = fixture(respond);
        const plan = await a.planner.plan(pem, undefined, account, start);
        assert.deepEqual(a.calls, [directory, endpoint + '/' + certificateId(aki, '87654321')]);
        assert.equal(plan.nextRenewal, start + 59 * day);
        assert.equal(plan.nextCheck, start + day / 4);
        assert.equal(plan.explanationURL, 'https://ca.example.org/help');
        const b = fixture(respond);
        assert.deepEqual(await b.planner.plan(pem, JSON.parse(JSON.stringify(plan)), undefined, start + 1), plan);
        assert.equal(b.calls.length, 0);
        const refreshed = await b.planner.plan(pem, plan, undefined, plan.nextCheck);
        assert.equal(refreshed.account, account);
        assert.equal(b.calls.length, 2);
    });

    it('honours HTTP-date Retry-After, clamps the interval and isolates certificates', async () => {
        for (const [header, delta] of [
            [new Date(start + 3600000).toUTCString(), 3600000],
            ['0', 60000],
            ['1234567', day],
            ['invalid', day / 4],
        ]) {
            const { planner, calls } = fixture(() =>
                Response.json({ suggestedWindow: window }, { headers: { 'Retry-After': header } }),
            );
            const plan = await planner.plan(
                pem,
                { id: 'different', directory, nextCheck: start + day, nextRenewal: start + 1 },
                undefined,
                start,
            );
            assert.equal(plan.nextCheck, start + delta);
            assert.equal(calls.length, 2);
            assert.equal(plan.nextRenewal, start + 59 * day);
        }
    });

    it('does not contact the CA for expired certificates', async () => {
        const { planner, calls } = fixture(() => assert.fail());
        const plan = await planner.plan(pem, undefined, undefined, start + 90 * day);
        assert.equal(plan.ari, false);
        assert.equal(calls.length, 0);
    });

    it('uses the local schedule for invalid windows and missing or unavailable ARI', async () => {
        for (const response of [
            () => Response.json({ suggestedWindow: { start: iso(70), end: iso(60) } }),
            () => Response.json({}),
            () => new Response('', { status: 404 }),
        ]) {
            const { planner, waits } = fixture(response);
            const plan = await planner.plan(pem, undefined, undefined, start);
            assert.equal(plan.ari, false);
            assert.equal(plan.nextRenewal, start + 60 * day);
            assert.deepEqual(waits, []);
        }
        const { planner } = fixture(null, { fetch: async () => Response.json({}) });
        assert.equal((await planner.plan(pem, undefined, undefined, start)).ari, false);
    });

    it('backs off on 5xx without postponing a previous urgent plan', async () => {
        const { planner, waits } = fixture(() => new Response('', { status: 503 }));
        const previous = { id: certificateId(aki, '87654321'), directory, nextCheck: start, nextRenewal: start + day };
        const plan = await planner.plan(pem, previous, undefined, start);
        assert.deepEqual(waits, [500, 1000]);
        assert.equal(plan.nextRenewal, start + day);
    });

    it('adds replaces through real auto() and only retries a rejected already-replaced order', async () => {
        const accountKey = await acme.crypto.createPrivateKey();
        const [, csr] = await acme.crypto.createCsr({ commonName: 'example.org' });
        const client = new ReplacementClient(
            { directoryUrl: directory, accountKey, accountUrl: account },
            'previous.id',
        );
        const calls = [];
        client.api.createOrder = async payload => {
            calls.push(payload);
            if (calls.length === 1) throw new Error('certificate already replaced');
            return { headers: { location: 'order' }, data: {} };
        };
        client.getAuthorizations = async () => [];
        client.finalizeOrder = async () => ({});
        client.getCertificate = async () => pem;
        await client.auto({ csr });
        assert.equal(calls[0].replaces, 'previous.id');
        assert.ok(!('replaces' in calls[1]));
        assert.equal(calls.length, 2);
        client.api.createOrder = async () => {
            throw new Error('rate limited');
        };
        await assert.rejects(client.auto({ csr }), /rate limited/);
    });
});
