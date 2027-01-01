'use strict';

const assert = require('node:assert/strict');
const { AcmeDns } = require('../build/lib/dns-01-acmedns');
const { createChallengeShim } = require('../build/lib/greenlock-challenge-shim');

const registration = {
    username: 'test-user',
    password: 'test-password',
    subdomain: 'abc123',
    fulldomain: 'abc123.auth.acme-dns.io',
};
const domains = ['example.org', '*.example.org'];
const payload = { challenge: { dnsAuthorization: 'A'.repeat(43) } };

function fixture(overrides = {}) {
    const calls = [];
    const storage = new Map();
    const options = {
        lookup: async () => [registration.fulldomain],
        load: async id => storage.get(id),
        save: async (id, value, target) => {
            assert.equal(JSON.parse(value).fulldomain, target);
            storage.set(id, value);
        },
        fetch: async (url, init) => {
            calls.push({ url, ...init, body: JSON.parse(init.body) });
            return Response.json(url.endsWith('/register') ? registration : { txt: JSON.parse(init.body).txt });
        },
        ...overrides,
    };
    return { options, calls, storage, provider: new AcmeDns(options) };
}

describe('acme-dns', () => {
    it('saves before reporting the missing CNAME, then reuses the registration after a restart', async () => {
        const { provider, options, calls, storage } = fixture({
            lookup: async () => {
                throw Object.assign(new Error('no record'), { code: 'ENODATA' });
            },
        });
        await assert.rejects(
            provider.prepare('web', domains),
            /_acme-challenge.example.org to abc123.auth.acme-dns.io/,
        );
        assert.equal(storage.size, 1);
        assert.equal(calls[0].url, 'https://auth.acme-dns.io/register');
        assert.equal(calls[0].method, 'POST');
        assert.deepEqual(calls[0].body, {});
        await assert.rejects(provider.set(payload), /missing account/);
        const lookups = [];
        const restarted = new AcmeDns({
            ...options,
            lookup: async host => {
                lookups.push(host);
                return ['ABC123.auth.acme-dns.io.'];
            },
        });
        await restarted.prepare('web', domains);
        assert.deepEqual(lookups, ['_acme-challenge.example.org']);
        assert.equal(calls.length, 1);
    });

    it('submits both TXT values through the shim without an empty update on removal', async () => {
        const { provider, calls } = fixture({ baseUrl: 'https://auth.example.net/api/' });
        await provider.prepare('web', domains);
        const shim = createChallengeShim(provider);
        const entries = domains.map((domain, i) => [
            { identifier: { type: 'dns', value: 'example.org' }, wildcard: domain.startsWith('*.') },
            { type: 'dns-01', token: String(i) },
            (i ? 'B' : 'A').repeat(43),
        ]);
        await Promise.all(entries.map(args => shim.challengeCreateFn(...args)));
        await Promise.all(entries.map(args => shim.challengeRemoveFn(...args)));
        assert.equal(calls.length, 3);
        assert.equal(calls[0].url, 'https://auth.example.net/api/register');
        for (const [i, request] of calls.slice(1).entries()) {
            assert.equal(request.url, 'https://auth.example.net/api/update');
            assert.equal(request.headers['X-Api-User'], registration.username);
            assert.equal(request.headers['X-Api-Key'], registration.password);
            assert.equal(request.redirect, 'error');
            assert.deepEqual(request.body, { subdomain: 'abc123', txt: entries[i][2] });
        }
        assert.equal(shim.skipChallengeTest, false);
    });

    it('keeps registrations separate and does not reuse credentials after failed preparation', async () => {
        const { provider, storage, calls } = fixture();
        await provider.prepare('web', domains);
        await provider.prepare('admin', domains);
        assert.deepEqual([...storage.keys()], ['web', 'admin']);
        await assert.rejects(provider.prepare('bad', [...domains, 'third.example.org']), /two TXT/);
        await assert.rejects(provider.set(payload), /missing account/);
        assert.equal(calls.length, 2);
    });

    it('checks both CNAMEs and refuses a prefixed or wrong target', async () => {
        const { provider } = fixture({
            lookup: async host => [
                host.includes('www.') ? '_acme-challenge.' + registration.fulldomain : registration.fulldomain,
            ],
        });
        await assert.rejects(
            provider.prepare('web', ['example.org', 'www.example.org']),
            /for _acme-challenge.www.example.org to abc123/,
        );
    });

    it('uses a manual entry only for the matching ID, with its own API URL', async () => {
        const { provider, calls, storage } = fixture({
            credentials: JSON.stringify({
                web: { ...registration, baseUrl: 'https://private.example.org', username: 'manual' },
            }),
        });
        await provider.prepare('web', domains);
        await provider.set(payload);
        assert.equal(calls[0].url, 'https://private.example.org/update');
        assert.equal(calls[0].headers['X-Api-User'], 'manual');
        assert.equal(storage.size, 0);
        await provider.prepare('admin', domains);
        await provider.set(payload);
        assert.equal(calls[2].headers['X-Api-User'], registration.username);
    });

    it('does not forward saved credentials after switching servers', async () => {
        const { provider, options, calls } = fixture();
        await provider.prepare('web', domains);
        const changed = new AcmeDns({ ...options, baseUrl: 'https://new.example.org' });
        await assert.rejects(changed.prepare('web', domains), /server changed/);
        assert.equal(calls.length, 1);
    });

    it('rejects invalid manual credentials without exposing secrets or registering', async () => {
        for (const credentials of [
            '{bad-test-password',
            JSON.stringify(registration),
            JSON.stringify({ web: { ...registration, password: '' } }),
        ]) {
            const { provider, calls } = fixture({ credentials });
            await assert.rejects(provider.prepare('web', domains), err => !err.message.includes('test-password'));
            assert.equal(calls.length, 0);
        }
    });

    it('rejects malformed or failed registration responses without storing or logging their content', async () => {
        for (const response of [
            new Response('test-password', { status: 403 }),
            Response.json({ password: 'test-password' }),
            new Response('test-password'),
        ]) {
            const { provider, storage } = fixture({ fetch: async () => response });
            await assert.rejects(provider.prepare('web', domains), err => !err.message.includes('test-password'));
            assert.equal(storage.size, 0);
        }
    });

    it('protects the manual configuration and ignores unrelated modules in the UI', () => {
        const pkg = require('../io-package.json');
        assert.ok(pkg.encryptedNative.includes('acmeDnsCredentials'));
        assert.ok(pkg.protectedNative.includes('acmeDnsCredentials'));
        const settings = require('../admin/jsonConfig.json').items.challengesTab.items;
        assert.equal(settings.acmeDnsCredentials.type, 'password');
        assert.ok(settings.dns01Module.options.some(item => item.value === 'acme-dns-01-acmedns'));
    });
});
