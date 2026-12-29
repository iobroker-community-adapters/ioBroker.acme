/**
 * What we persist between runs.
 *
 * `key` is the account private key in PEM. ACME.js stored a JWK plus its own
 * account object; that format cannot be handed to acme-client, so a saved
 * account in the old shape is discarded and re-registered once (see initAcme).
 */
export interface AcmeAccount {
    /** Account URL at the CA, e.g. https://.../acme/acct/12345 */
    url: string | null;
    /** Account private key, PEM encoded */
    key: string | null;
    /** The email this account was registered with, so a change can be detected */
    email: string | null;
}

/**
 * Older 5.x releases merged the new account into the ACME.js object.
 * A PEM key distinguishes a migrated account from the old JWK, even
 * when both objects still contain the legacy "full" property.
 */
export function readAccount(native?: Record<string, unknown> | null): AcmeAccount | null {
    if (typeof native?.key !== 'string' || !native.key) {
        return null;
    }
    return {
        key: native.key,
        url: typeof native.url === 'string' ? native.url : null,
        email: typeof native.email === 'string' ? native.email : null,
    };
}

/**
 * Whether a saved ACME account was registered at the CA server that is used now.
 *
 * Staging and production are separate servers with separate accounts. An account
 * URL of one is refused by the other ("KeyID header contained an invalid account
 * URL"), so after switching between them a new account has to be registered.
 *
 * @param accountUrl URL of the saved account, e.g. `https://acme-v02.api.letsencrypt.org/acme/acct/12345`
 * @param directoryUrl directory of the CA server in use
 * @returns false also if the URL is missing or not valid, because no order can be placed with such an account
 */
export function accountMatchesDirectory(accountUrl: string | null | undefined, directoryUrl: string): boolean {
    if (!accountUrl) {
        return false;
    }
    try {
        return new URL(accountUrl).host === new URL(directoryUrl).host;
    } catch {
        return false;
    }
}
