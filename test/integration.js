const path = require('path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');

const DAY = 24 * 60 * 60 * 1000;

async function waitFor(condition, timeout, what) {
    const start = Date.now();
    while (!condition()) {
        if (Date.now() - start > timeout) {
            throw new Error(`Timeout waiting for ${what}`);
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    allowedExitCodes: [11],
    defineAdditionalTests({ suite }) {
        suite('Run report and purge of expired collections', getHarness => {
            it('keeps expired collections that are still configured and reports why nothing was ordered', async function () {
                this.timeout(90_000);
                const harness = getHarness();

                // No challenge enabled: the run stops before contacting any CA,
                // but still purges and writes its report.
                const stored = (from, tsExpires) => ({
                    from,
                    tsExpires,
                    key: '',
                    cert: '',
                    chain: [],
                    domains: ['example.com'],
                    staging: false,
                });
                const certificates = (await harness.objects.getObject('system.certificates')) || {
                    _id: 'system.certificates',
                    type: 'config',
                    common: { name: 'certificates' },
                    native: {},
                };
                certificates.native.collections = {
                    configured: stored('acme.0', Date.now() - DAY),
                    deconfigured: stored('acme.0', Date.now() - DAY),
                    stillValid: stored('acme.0', Date.now() + 30 * DAY),
                    otherInstance: stored('acme.1', Date.now() - DAY),
                };
                await harness.objects.setObject('system.certificates', certificates);

                await harness.changeAdapterConfig('acme', {
                    native: {
                        maintainerEmail: 'test@example.com',
                        http01Active: false,
                        dns01Active: false,
                        collections: [{ id: 'configured', commonName: 'example.com', altNames: '' }],
                    },
                });

                const started = Date.now();
                await harness.startAdapter();
                await waitFor(() => harness.didAdapterStop(), 60_000, 'the adapter to finish its run');

                const after = await harness.objects.getObject('system.certificates');
                expect(Object.keys(after.native.collections).sort()).to.deep.equal([
                    'configured',
                    'otherInstance',
                    'stillValid',
                ]);

                const state = await harness.states.getState('acme.0.info.lastRun');
                expect(state, 'info.lastRun').to.be.ok;
                expect(state.ack).to.equal(true);
                const report = JSON.parse(state.val);
                expect(report.ts).to.be.at.least(started);
                expect(report.error).to.equal(
                    'Failed to initiate any challenges: neither http-01 nor dns-01 is enabled',
                );
                expect(report.collections).to.deep.equal({});
                expect(report.health.overall.renewalFailed).to.equal(true);
                expect(report.health.collections.configured.lastError).to.equal(report.error);
                for (const prefix of ['acme.0.info', 'acme.0.info.collections.configured']) {
                    expect((await harness.states.getState(`${prefix}.renewalFailed`)).val).to.equal(true);
                    expect((await harness.states.getState(`${prefix}.daysUntilExpiry`)).val).to.be.below(0);
                    expect((await harness.states.getState(`${prefix}.lastError`)).val).to.equal(report.error);
                }
            });
        });
    },
});
