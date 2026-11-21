// Synthetic market fixtures for the console tests (shapes of `console-demo` / `console-build` intake results; no real data).
export const ME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const PA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const VID = '0f0e0d0c-0b0a-4908-8706-050403020100';
export const SHA = 'ab'.repeat(32);
export const INT = (n: string) => `sha512-${n.padEnd(86, 'A')}==`;

export const meta = (o: Record<string, unknown> = {}) => ({
  source: 'tenant', versionId: VID, entryId: '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e', entryTitle: '控制台演示（合成）', packageName: '@guling-e2e/console-demo', version: '1.0.0',
  state: 'pending-review', rejectCode: null, installSuspended: false, submittedBy: OTHER, reviewerId: ME, fallbackReview: false, createdAt: '2026-11-21T01:00:00Z', decidedAt: null, sha256: SHA, origin: 'upload', ...o,
});

export const content = () => ({
  intake: {
    outcome: 'pending-review', codes: [],
    findings: [{ package: 1, path: 'data/sample.txt', rule: 'cn-mobile', count: 1, location: 'file' }, { package: 0, path: 'README.md', rule: 'cn-id', count: 2, location: 'file' }],
    hints: [{ kind: 'network-address', package: 0, path: 'index.js', detail: 'example.internal' }, { kind: 'child-process', package: 0, path: 'run.js' }],
    vulns: [{ id: 'CVE-2099-0001', severity: 'HIGH', name: '@guling-e2e/console-dep', version: '1.0.0' }],
    builds: [{ name: '@guling-e2e/console-build-dep', version: '1.0.0', integrity: INT('b'), scripts: ['install'] }],
    classification: { executable: true, reasons: ['host-tool'] },
  },
  packages: [{ name: '@guling-e2e/console-demo', version: '1.0.0', integrity: INT('a') }, { name: '@guling-e2e/console-dep', version: '1.0.0', integrity: INT('d') }],
  files: [{ package: '@guling-e2e/console-demo', version: '1.0.0', path: 'README.md', size: 12, sha256: 'cd'.repeat(32) }, { package: '@guling-e2e/console-dep', version: '1.0.0', path: 'data/sample.txt', size: 40, sha256: 'ef'.repeat(32) }],
  referenceRows: { '0.2.2-rc.1': { personal: [{ id: 'fx-console-demo' }] } },
  kernelVersions: ['0.2.2-rc.1'],
  inheritedDecisions: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', kind: 'sensitive-exemption', name: '@guling-e2e/console-dep', version: '1.0.0', integrity: INT('d') }],
});
