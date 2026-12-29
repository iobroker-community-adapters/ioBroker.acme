"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeDomain = normalizeDomain;
exports.certificateDomains = certificateDomains;
exports.sameAltNames = sameAltNames;
const node_url_1 = require("node:url");
/** One representation for the CSR, DNS checks, stored names and renewal comparisons. */
function normalizeDomain(input) {
    const value = input.trim().replace(/\.$/, '');
    const wildcard = value.startsWith('*.');
    const host = wildcard ? value.slice(2) : value;
    // domainToASCII uses URL parsing: do not let it silently discard a path or a port.
    const ascii = /[\s/:@?#%\\]/.test(host) ? '' : (0, node_url_1.domainToASCII)(host).toLowerCase();
    if (!ascii ||
        ascii.length > 253 ||
        ascii.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
        throw new Error(`Invalid DNS name: ${input}`);
    }
    return wildcard ? `*.${ascii}` : ascii;
}
function certificateDomains(commonName, altNames = '') {
    const split = (value) => value
        .split(',')
        .filter(name => name.trim())
        .map(normalizeDomain);
    const primary = split(commonName);
    if (!primary.length) {
        throw new Error('No common name is configured');
    }
    return [...new Set([...primary, ...split(altNames)])];
}
function sameAltNames(domains, altNames) {
    if (!Array.isArray(altNames)) {
        return false;
    }
    const names = new Set(altNames.map(normalizeDomain));
    return names.size === domains.length && domains.every(domain => names.has(domain));
}
