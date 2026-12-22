import React from 'react';

import {
    Alert,
    Box,
    LinearProgress,
    Paper,
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableRow,
} from '@mui/material';
// important to make from package and not from some children.
// invalid
// import I18n from '@iobroker/gui-components/Components/I18n';
// valid
import { I18n } from '@iobroker/gui-components';
import { ConfigGeneric, type ConfigGenericProps, type ConfigGenericState } from '@iobroker/json-config';

const DAY = 24 * 60 * 60 * 1000;
/** Same as renewWindow in src/main.ts: from then on, every run tries to renew. */
const RENEW_WINDOW = 7 * DAY;

/** Colors of the theme, so they stay readable in the dark themes too */
const tone = {
    ok: { color: 'success.main' },
    warn: { color: 'warning.main' },
    error: { color: 'error.main' },
} as const;

const styles: { [name: string]: React.CSSProperties } = {
    muted: {
        opacity: 0.7,
    },
    secondary: {
        display: 'block',
        fontSize: 'smaller',
        opacity: 0.7,
    },
    lastRun: {
        marginBottom: 8,
    },
};

/** A collection as CertificateManager keeps it in `system.certificates` (only the fields shown here). */
interface StoredCollection {
    /** Namespace of the instance that ordered it, e.g. `acme.0` */
    from?: string;
    tsExpires: number;
    staging?: boolean;
    domains?: string[];
}

/** A row of the table in the Collections tab */
interface ConfiguredCollection {
    id: string;
    commonName?: string;
    altNames?: string;
}

/** Written by the adapter to `info.lastRun` at the end of every run, see src/lib/collections.ts */
interface RunReport {
    ts: number;
    error: string | null;
    collections: Record<string, { result: 'valid' | 'ordered' | 'failed'; error?: string }>;
}

interface AcmeComponentState extends ConfigGenericState {
    collections: Record<string, StoredCollection> | null;
    lastRun: RunReport | null;
}

export default class AcmeComponent extends ConfigGeneric<ConfigGenericProps, AcmeComponentState> {
    constructor(props: ConfigGenericProps) {
        super(props);
        this.state = {
            ...this.state,
            collections: null,
            lastRun: null,
        };
    }

    /** e.g. `acme.0` */
    private get namespace(): string {
        return `${this.props.oContext.adapterName}.${this.props.oContext.instance}`;
    }

    private get runReportId(): string {
        return `${this.namespace}.info.lastRun`;
    }

    async componentDidMount(): Promise<void> {
        await super.componentDidMount();
        const socket = this.props.oContext.socket;
        const [certificatesObj, runReportState] = await Promise.all([
            socket.getObject('system.certificates').catch(() => null),
            socket.getState(this.runReportId).catch(() => null),
        ]);
        this.setState({
            collections: AcmeComponent.parseCollections(certificatesObj),
            lastRun: AcmeComponent.parseRunReport(runReportState),
        });
        await socket.subscribeObject('system.certificates', this.onCertsChanged);
        await socket.subscribeState(this.runReportId, this.onRunReportChanged);
    }

    componentWillUnmount(): void {
        super.componentWillUnmount();
        const socket = this.props.oContext.socket;
        void socket.unsubscribeObject('system.certificates', this.onCertsChanged).catch(() => {});
        socket.unsubscribeState(this.runReportId, this.onRunReportChanged);
    }

    static parseCollections(obj: ioBroker.Object | null | undefined): Record<string, StoredCollection> {
        return (obj?.native?.collections as Record<string, StoredCollection> | undefined) || {};
    }

    static parseRunReport(state: ioBroker.State | null | undefined): RunReport | null {
        if (typeof state?.val !== 'string') {
            return null;
        }
        try {
            const report = JSON.parse(state.val) as Partial<RunReport> | null;
            if (!report || typeof report.ts !== 'number') {
                // The default value `{}`: the adapter has not run since this was added
                return null;
            }
            return { ts: report.ts, error: report.error || null, collections: report.collections || {} };
        } catch {
            return null;
        }
    }

    onCertsChanged = (id: string, obj: ioBroker.Object | null | undefined): void => {
        if (id === 'system.certificates' && obj) {
            this.setState({ collections: AcmeComponent.parseCollections(obj) });
        }
    };

    onRunReportChanged = (id: string, state: ioBroker.State | null | undefined): void => {
        if (id === this.runReportId) {
            this.setState({ lastRun: AcmeComponent.parseRunReport(state) });
        }
    };

    /** The collections as configured in the (possibly not yet saved) Collections tab */
    private getConfiguredCollections(): Map<string, ConfiguredCollection> {
        const configured = new Map<string, ConfiguredCollection>();
        const rows = this.props.data?.collections as ConfiguredCollection[] | undefined;
        if (Array.isArray(rows)) {
            for (const row of rows) {
                if (row?.id && !configured.has(row.id)) {
                    configured.set(row.id, row);
                }
            }
        }
        return configured;
    }

    /** Same split as generateCollection() in src/main.ts */
    static configuredDomains(collection: ConfiguredCollection): string[] {
        return [...(collection.commonName || '').split(','), ...(collection.altNames || '').split(',')]
            .map(domain => domain.trim())
            .filter(domain => domain);
    }

    /** "in 3 days", "tomorrow", "2 days ago": counted in calendar days, like the date next to it */
    static formatRelativeDays(ts: number, now: number): string {
        try {
            const startOfDay = (time: number): number => {
                const date = new Date(time);
                return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
            };
            // round: a day with a daylight saving change has 23 or 25 hours
            const days = Math.round((startOfDay(ts) - startOfDay(now)) / DAY) || 0;
            return new Intl.RelativeTimeFormat(I18n.getLanguage(), { numeric: 'auto' }).format(days, 'day');
        } catch {
            return '';
        }
    }

    private renderStatus(stored: StoredCollection | undefined, failed: boolean, now: number): React.JSX.Element {
        if (!stored) {
            return failed ? (
                <Box
                    component="span"
                    sx={tone.error}
                >
                    {I18n.t('custom_acme_failed')}
                </Box>
            ) : (
                <Box
                    component="span"
                    sx={tone.warn}
                >
                    {I18n.t('custom_acme_not_ordered')}
                </Box>
            );
        }
        if (stored.tsExpires <= now) {
            return (
                <Box
                    component="span"
                    sx={tone.error}
                >
                    {I18n.t('custom_acme_expired')}
                </Box>
            );
        }
        if (stored.tsExpires - now < RENEW_WINDOW) {
            return (
                <Box
                    component="span"
                    sx={tone.warn}
                >
                    {I18n.t('custom_acme_expires_soon')}
                </Box>
            );
        }
        if (stored.staging) {
            return (
                <Box
                    component="span"
                    sx={tone.warn}
                >
                    {I18n.t('custom_acme_staging')}
                </Box>
            );
        }
        return (
            <Box
                component="span"
                sx={tone.ok}
            >
                OK
            </Box>
        );
    }

    private renderRows(): React.JSX.Element[] {
        const collections = this.state.collections || {};
        const lastRun = this.state.lastRun;
        const configured = this.getConfiguredCollections();
        const now = Date.now();

        // Configured ones first, in their order, then whatever else is stored
        const ids = [
            ...configured.keys(),
            ...Object.keys(collections)
                .filter(id => !configured.has(id))
                .sort(),
        ];

        if (!ids.length) {
            return [
                <TableRow key="none">
                    <TableCell
                        colSpan={5}
                        style={styles.muted}
                    >
                        {I18n.t('custom_acme_none')}
                    </TableCell>
                </TableRow>,
            ];
        }

        const rows: React.JSX.Element[] = [];
        for (const id of ids) {
            const stored = collections[id] as StoredCollection | undefined;
            const config = configured.get(id);
            const result = lastRun?.collections[id];
            const own = stored?.from === this.namespace;
            const domains = stored ? stored.domains || [] : config ? AcmeComponent.configuredDomains(config) : [];
            const expires = stored?.tsExpires ? new Date(stored.tsExpires) : null;

            rows.push(
                <TableRow
                    key={id}
                    sx={result?.error ? { '& td, & th': { borderBottom: 0 } } : undefined}
                >
                    <TableCell
                        component="th"
                        scope="row"
                    >
                        {id}
                        {stored?.from && !own ? <span style={styles.secondary}>{stored.from}</span> : null}
                    </TableCell>
                    <TableCell>
                        {this.renderStatus(stored, result?.result === 'failed', now)}
                        {stored && own && !config ? (
                            <span style={styles.secondary}>{I18n.t('custom_acme_not_configured')}</span>
                        ) : null}
                    </TableCell>
                    <TableCell style={stored ? undefined : styles.muted}>{domains.join(', ')}</TableCell>
                    <TableCell sx={stored?.staging ? tone.warn : undefined}>{stored?.staging ? '✓' : ''}</TableCell>
                    <TableCell sx={expires && expires.getTime() <= now ? tone.error : undefined}>
                        {expires ? (
                            <>
                                {expires.toLocaleString()}
                                <span style={styles.secondary}>
                                    {AcmeComponent.formatRelativeDays(expires.getTime(), now)}
                                </span>
                            </>
                        ) : null}
                    </TableCell>
                </TableRow>,
            );

            if (lastRun && result?.error) {
                rows.push(
                    <TableRow key={`${id}_error`}>
                        <TableCell
                            colSpan={5}
                            sx={{ ...tone.error, wordBreak: 'break-word', whiteSpace: 'pre-wrap' }}
                        >
                            {I18n.t('custom_acme_last_error')} ({new Date(lastRun.ts).toLocaleString()}): {result.error}
                        </TableCell>
                    </TableRow>,
                );
            }
        }
        return rows;
    }

    renderItem(): React.JSX.Element {
        if (!this.state.collections) {
            return <LinearProgress />;
        }

        const lastRun = this.state.lastRun;

        return (
            <div
                style={{ width: '100%' }}
                id="acme-custom-component"
            >
                <h4>{I18n.t('custom_acme_title')}</h4>
                <div style={lastRun ? styles.lastRun : { ...styles.lastRun, ...styles.muted }}>
                    {lastRun
                        ? `${I18n.t('custom_acme_last_run')}: ${new Date(lastRun.ts).toLocaleString()}`
                        : I18n.t('custom_acme_no_run')}
                </div>
                {lastRun?.error ? (
                    <Alert
                        severity="error"
                        style={{ marginBottom: 8, wordBreak: 'break-word' }}
                    >
                        {I18n.t('custom_acme_run_failed')}: {lastRun.error}
                    </Alert>
                ) : null}
                <TableContainer
                    component={Paper}
                    style={{ width: '100%' }}
                >
                    <Table
                        style={{ width: '100%' }}
                        size="small"
                    >
                        <TableHead>
                            <TableRow>
                                <TableCell>{I18n.t('custom_acme_id')}</TableCell>
                                <TableCell>{I18n.t('custom_acme_status')}</TableCell>
                                <TableCell>{I18n.t('custom_acme_domains')}</TableCell>
                                <TableCell>{I18n.t('custom_acme_staging')}</TableCell>
                                <TableCell>{I18n.t('custom_acme_expires')}</TableCell>
                            </TableRow>
                        </TableHead>
                        <TableBody>{this.renderRows()}</TableBody>
                    </Table>
                </TableContainer>
            </div>
        );
    }
}
