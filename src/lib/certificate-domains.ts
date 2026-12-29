import { domainToASCII } from 'node:url';

/** One representation for the CSR, DNS checks, stored names and renewal comparisons. */
export function normalizeDomain(input: string): string {
    const value = input.trim().replace(/\.$/, '');
    const wildcard = value.startsWith('*.');
    const host = wildcard ? value.slice(2) : value;
    // domainToASCII uses URL parsing: do not let it silently discard a path or a port.
    const ascii = /[\s/:@?#%\\]/.test(host) ? '' : domainToASCII(host).toLowerCase();
    if (
        !ascii ||
        ascii.length > 253 ||
        ascii.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ) {
        throw new Error(`Invalid DNS name: ${input}`);
    }
    return wildcard ? `*.${ascii}` : ascii;
}

export function certificateDomains(commonName: string, altNames = ''): string[] {
    const split = (value: string): string[] =>
        value
            .split(',')
            .filter(name => name.trim())
            .map(normalizeDomain);
    const primary = split(commonName);
    if (!primary.length) {
        throw new Error('No common name is configured');
    }
    return [...new Set([...primary, ...split(altNames)])];
}

export function sameAltNames(domains: string[], altNames: string[]): boolean {
    if (!Array.isArray(altNames)) {
        return false;
    }
    const names = new Set(altNames.map(normalizeDomain));
    return names.size === domains.length && domains.every(domain => names.has(domain));
}
