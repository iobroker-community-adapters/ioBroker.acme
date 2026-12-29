import { Resolver } from 'node:dns/promises';

type Server = Pick<Resolver, 'resolveCname' | 'resolveTxt'>;
type Discovery = Pick<Resolver, 'resolveNs' | 'resolve4' | 'resolve6'>;

const normalize = (name: string): string => name.toLowerCase().replace(/\.$/, '');
const resolver = (): Resolver => new Resolver({ timeout: 2_000, tries: 1 });
const negative = (err: NodeJS.ErrnoException): boolean => err.code === 'ENODATA' || err.code === 'ENOTFOUND';

/** Find the closest zone, including a separately delegated _acme-challenge zone. */
export async function authoritativeServers(name: string, dns: Discovery = resolver()): Promise<Server[]> {
    const labels = name.split('.');
    while (labels.length > 1) {
        let hosts: string[];
        try {
            hosts = await dns.resolveNs(labels.join('.'));
        } catch (err) {
            // A timeout is not evidence that the parent owns this name.
            if (!negative(err)) {
                return [];
            }
            hosts = [];
        }
        if (hosts.length) {
            const addresses = await Promise.all(
                hosts.flatMap(host => [dns.resolve4(host).catch(() => []), dns.resolve6(host).catch(() => [])]),
            );
            return [...new Set(addresses.flat())].map(address => {
                const server = resolver();
                server.setServers([address]);
                return server;
            });
        }
        labels.shift();
    }
    return [];
}

interface DnsOptions {
    delay: (ms: number) => Promise<unknown>;
    log: (message: string) => void;
    discover?: (name: string) => Promise<Server[]>;
    system?: Server;
    now?: () => number;
}

/**
 * Check every reachable authoritative server. A negative DNS answer counts as
 * reachable: never hide a stale replica behind a successful recursive lookup.
 * A local resolver is the fallback where outbound DNS is blocked.
 */
export async function waitForDns(source: string, target: string, expected: string, options: DnsOptions): Promise<void> {
    const { delay, log, discover = authoritativeServers, system = resolver(), now = Date.now } = options;
    const destination = normalize(target);
    const servers = new Map<string, Server[]>();
    const fallback = new Set<string>();

    async function query(host: string, lookup: (server: Server) => Promise<string[]>): Promise<string[][]> {
        // An alias cannot be a zone apex. Start at its parent so a recursive
        // NS lookup cannot follow the CNAME to a different zone.
        const zone = host === destination ? host : host.slice(host.indexOf('.') + 1);
        let resolvers = servers.get(zone);
        if (!resolvers) {
            resolvers = await discover(zone);
            servers.set(zone, resolvers);
        }
        const answers = await Promise.all(
            resolvers.map(async server => {
                try {
                    return await lookup(server);
                } catch (err) {
                    return negative(err) ? [] : null;
                }
            }),
        );
        const reachable = answers.filter(answer => answer !== null);
        if (reachable.length) {
            return reachable;
        }
        if (!fallback.has(host)) {
            log(`No authoritative server reachable for ${host}; falling back to the system resolver`);
            fallback.add(host);
        }
        for (let attempt = 1; ; attempt++) {
            try {
                return [await lookup(system)];
            } catch (err) {
                if (negative(err)) {
                    return [[]];
                }
                if (attempt === 3) {
                    throw new Error(`DNS lookup failed for ${host} on the system resolver: ${err.message}`);
                }
                await delay(5_000);
            }
        }
    }

    // A CNAME is set up once by the user, not created by the provider.
    // Follow each hop in its own zone; do not ask the source NS for the target TXT.
    const seen = new Set<string>();
    let host = normalize(source);
    while (host !== destination) {
        if (seen.has(host) || seen.size >= 16) {
            throw new Error(`CNAME loop or too many hops from ${source} to ${target}`);
        }
        seen.add(host);
        for (let attempt = 1; ; attempt++) {
            const answers = await query(host, server => server.resolveCname(host));
            const next = answers[0]?.[0];
            if (next && answers.every(names => names.some(name => normalize(name) === normalize(next)))) {
                host = normalize(next);
                break;
            }
            if (attempt === 3) {
                throw new Error(`Missing or inconsistent CNAME at ${host}: ${source} must point to ${target}`);
            }
            log(`Waiting for CNAME delegation from ${host} to ${target}`);
            await delay(5_000);
        }
    }

    const deadline = now() + 20 * 60_000;
    for (;;) {
        const answers = await query(destination, async server =>
            (await server.resolveTxt(destination)).map(parts => parts.join('')),
        );
        const visible = answers.filter(values => values.includes(expected)).length;
        if (visible === answers.length) {
            log(`TXT confirmed for ${target} on ${visible} reachable resolver(s)`);
            return;
        }
        if (now() >= deadline) {
            throw new Error(
                `Timed out waiting for the expected TXT value at ${target} (${visible}/${answers.length} resolvers)`,
            );
        }
        log(`Waiting for TXT propagation at ${target} (${visible}/${answers.length} resolvers)`);
        await delay(5_000);
    }
}
