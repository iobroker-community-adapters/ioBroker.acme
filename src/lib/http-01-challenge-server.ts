// Based on https://www.npmjs.com/package/acme-http-01-standalone

import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';

interface ChallengeServerConfig {
    log: ioBroker.Log;
    port: number;
    address: string;
    beforeListen?: () => Promise<void>;
    onStartError?: () => Promise<void>;
}

interface ChallengeData {
    challenge: {
        token: string;
        keyAuthorization: string;
    };
}

interface ChallengeServer {
    init: (opts: Record<string, unknown>) => Promise<null>;
    set: (data: ChallengeData) => Promise<null>;
    get: (data: ChallengeData) => Promise<{ keyAuthorization: string } | null>;
    remove: (data: ChallengeData) => Promise<null>;
    shutdown: () => void;
}

/**
 * Encapsulates the HTTP-01 ACME challenge server.
 * Each instance manages its own state, making it testable and reusable.
 */
class Http01ChallengeServer implements ChallengeServer {
    private readonly config: ChallengeServerConfig;
    private readonly memdb: Record<string, { keyAuthorization: string }> = {};
    private server: Server | null = null;
    private closed = false;

    constructor(config: ChallengeServerConfig) {
        this.config = config;
    }

    private getChallengeKey(data: ChallengeData): string {
        return data.challenge.token;
    }

    private createServer(): void {
        this.server = createServer();

        this.server.on('error', (err: Error) => {
            this.config.log.error(`Challenge server error: ${err.message}`);
        });

        this.server.on('request', (req: IncomingMessage, res: ServerResponse) => {
            let response = '';
            this.config.log.debug(`challengeServer request: ${req.url}`);
            const regexp = /^\/.well-known\/acme-challenge\/(.*)/;
            const matches = req.url?.match(regexp);
            if (!matches || !Array.isArray(matches) || matches.length !== 2) {
                res.statusCode = 400;
                this.config.log.warn("Challenge server request doesn't look like ACME challenge");
            } else {
                const token = matches[1];
                this.config.log.debug(`Got challenge for ${token}`);
                const tokenChallenge = this.memdb[token];
                if (!tokenChallenge) {
                    res.statusCode = 404;
                    this.config.log.warn(`Challenge server request token not in DB: ${token}`);
                } else {
                    res.statusCode = 200;
                    response = tokenChallenge.keyAuthorization;
                }
            }
            this.config.log.debug(`Challenge server status & response: ${res.statusCode} ${response}`);
            res.end(response);
        });
    }

    async init(): Promise<null> {
        try {
            await this.config.beforeListen?.();
            if (this.closed) {
                throw new Error('HTTP-01 server shut down during startup');
            }
            return await this.listen();
        } catch (err) {
            this.shutdown();
            await this.config.onStartError?.();
            throw err;
        }
    }

    private listen(): Promise<null> {
        return new Promise((resolve, reject) => {
            if (this.server) {
                this.config.log.warn('Server already running!');
                resolve(null);
            } else {
                this.createServer();
                this.server!.listen(this.config.port, this.config.address, () => {
                    this.config.log.info(
                        `challengeServer listening on ${this.config.address} port ${this.config.port}`,
                    );
                    resolve(null);
                });
                this.server!.on('error', (err: Error) => {
                    this.config.log.error(`Challenge server failed to start: ${err.message}`);
                    reject(err);
                });
            }
        });
    }

    set(data: ChallengeData): Promise<null> {
        this.config.log.debug(`set: ${JSON.stringify(data)}`);
        const key = this.getChallengeKey(data);
        this.memdb[key] = data.challenge;
        this.config.log.debug(`Added ${key} - DB now contains: ${Object.keys(this.memdb).length}`);
        return Promise.resolve(null);
    }

    get(data: ChallengeData): Promise<{ keyAuthorization: string } | null> {
        this.config.log.debug(`get: ${JSON.stringify(data)}`);
        const key = this.getChallengeKey(data);
        if (this.memdb[key]) {
            return Promise.resolve({ keyAuthorization: this.memdb[key].keyAuthorization });
        }
        return Promise.resolve(null);
    }

    remove(data: ChallengeData): Promise<null> {
        this.config.log.debug(`remove: ${JSON.stringify(data)}`);
        const key = this.getChallengeKey(data);
        delete this.memdb[key];
        this.config.log.debug(`DB now contains: ${Object.keys(this.memdb).length}`);
        return Promise.resolve(null);
    }

    shutdown(): void {
        this.closed = true;
        if (this.server) {
            this.config.log.info('Shutting down challengeServer');
            this.server.close();
            this.server = null;
        }
        // Clear all stored challenges
        for (const key of Object.keys(this.memdb)) {
            delete this.memdb[key];
        }
    }
}

export function create(config: ChallengeServerConfig): ChallengeServer {
    return new Http01ChallengeServer(config);
}
