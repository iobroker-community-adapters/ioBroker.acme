'use strict';

const assert = require('node:assert/strict');
const { certificateDomains, sameAltNames } = require('../build/lib/certificate-domains');
const { crypto } = require('acme-client');

describe('certificate names', () => {
    it('uses the first common name and deduplicates both lists while preserving order', () => {
        const domains = certificateDomains(' Example.org., www.example.org ', 'EXAMPLE.ORG,*.Example.org, ,');
        assert.deepEqual(domains, ['example.org', 'www.example.org', '*.example.org']);
        assert.ok(sameAltNames(domains, ['*.example.org', 'WWW.example.org.', 'example.org', 'example.org']));
        assert.ok(!sameAltNames(domains, ['www.example.org', 'example.org']));
        assert.ok(!sameAltNames(domains, [...domains, 'other.example.org']));
    });

    it('round-trips Unicode, punycode, and wildcards through a real CSR', async () => {
        const domains = certificateDomains('bücher.example.org', 'xn--bcher-kva.example.org,*.BÜCHER.example.org');
        const [, csr] = await crypto.createCsr({ commonName: domains[0], altNames: domains.slice(1) });
        const parsed = crypto.readCsrDomains(csr);
        assert.equal(parsed.commonName, 'xn--bcher-kva.example.org');
        assert.deepEqual(parsed.altNames, ['xn--bcher-kva.example.org', '*.xn--bcher-kva.example.org']);
        assert.ok(sameAltNames(domains, parsed.altNames));
    });

    it('does not silently turn an invalid name into a different order', () => {
        for (const value of [', ,', 'example.org/path', 'foo bar.com', 'foo..bar', 'a.*.com', 'host:123']) {
            assert.throws(() => certificateDomains(value, 'another.example.org'));
        }
    });
});
