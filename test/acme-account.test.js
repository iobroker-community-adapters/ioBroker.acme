'use strict';

/*
 * Whether the saved account can be used with the CA server that is selected
 * now. Before this check, the account of the staging server was sent to the
 * production server after "Use staging server" was switched off, and every order
 * failed until the object acme.0.account was deleted by hand.
 */

const { expect } = require('chai');
const { directory } = require('acme-client');
const { accountMatchesDirectory, readAccount } = require('../build/lib/acme-account');

const { staging, production } = directory.letsencrypt;
const stagingAccount = 'https://acme-staging-v02.api.letsencrypt.org/acme/acct/12345';
const productionAccount = 'https://acme-v02.api.letsencrypt.org/acme/acct/12345';

describe('accountMatchesDirectory', () => {
    it('keeps an account of the server in use', () => {
        expect(accountMatchesDirectory(stagingAccount, staging)).to.equal(true);
        expect(accountMatchesDirectory(productionAccount, production)).to.equal(true);
    });

    it('refuses a staging account at the production server', () => {
        expect(accountMatchesDirectory(stagingAccount, production)).to.equal(false);
    });

    it('refuses a production account at the staging server', () => {
        expect(accountMatchesDirectory(productionAccount, staging)).to.equal(false);
    });

    it('refuses an account without a usable URL', () => {
        for (const url of [null, undefined, '', 'acct/12345']) {
            expect(accountMatchesDirectory(url, production)).to.equal(false);
        }
    });
});

describe('ACME.js migration', () => {
    const legacy = { full: { contact: ['mailto:old@example.org'] }, key: { kty: 'EC' } };
    const current = { url: productionAccount, key: 'PEM key', email: 'new@example.org' };

    it('does not reuse a JWK or an empty account', () => {
        for (const saved of [legacy, {}, undefined, { key: '' }]) {
            expect(readAccount(saved)).to.equal(null);
        }
    });

    it('recognises the account merged by earlier 5.x runs and drops the stale fields', () => {
        const merged = { ...legacy, ...current };
        const saved = readAccount(merged);
        expect(saved).to.deep.equal(current);
        expect(readAccount(saved)).to.deep.equal(current);
        expect(accountMatchesDirectory(saved.url, staging)).to.equal(false);
    });
});
