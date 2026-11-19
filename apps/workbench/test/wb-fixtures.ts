// Spec 042 workbench test data (synthetic).
import { SPACE } from './helpers.tsx';

export const ENTRY = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
export const ENTRY2 = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
export const VERSION = '12121212-1212-4121-8121-121212121212';
export const SHA = 'ab'.repeat(32);

export const plugin = (over: Record<string, unknown> = {}) => ({
  installId: 'i-1', scope: 'member', source: 'tenant', entryId: ENTRY, versionId: VERSION, packageName: '@demo/wb', version: '1.0.0', sha256: SHA, executable: true, withdrawn: false,
  title: '示例插件', description: '合成说明', status: 'active', canManage: true, latestVersionId: null, latestVersion: null, contentKinds: ['host-code', 'skill'], notes: [],
  rows: [{ id: 'fx-wb-tool', defaultEnabled: true }, { id: 'fx-wb-skills', defaultEnabled: true }], skills: ['wb-notes'],
  ...over,
});

export const myPlugins = (over: Record<string, unknown> = {}) => ({
  spaceId: SPACE, plugins: [plugin()], overridden: [], disabled: [], disabledPlugins: [], disabledRows: [], installScopes: ['member'], pendingRebuild: false, ...over,
});

export const version = (over: Record<string, unknown> = {}) => ({
  versionId: VERSION, version: '1.0.0', state: 'published', sha256: SHA, kernelVersions: ['0.2.2-rc.1'], publishedAt: '2026-11-19T00:00:00Z', reviewerId: null, decidedAt: '2026-11-19T00:00:00Z',
  installSuspended: false, executable: true, contentKinds: ['host-code', 'skill'], hints: ['subprocess'], notes: [], skills: [{ name: 'wb-notes', description: '合成' }], ...over,
});

export const detail = (over: Record<string, unknown> = {}) => ({
  source: 'tenant', entryId: ENTRY, packageName: '@demo/wb', title: '示例插件', description: '合成说明', authorLabel: null, categories: [], labels: [], updatedAt: '2026-11-19T00:00:00Z', latestVersion: '1.0.0',
  readme: '# 示例\n正文 **加粗**', icon: null, versions: [version()], ...over,
});

export const instance = (over: Record<string, unknown> = {}) => ({
  id: 'pi-abc123', kernelVersion: '0.2.2-rc.1', dialect: 'dsh-0.2.2', status: 'ready', activeSessions: 1, instanceClass: 'personal', memberId: null, spaceId: SPACE, purpose: 'clinical',
  compositionHash: 'abcdefabcdef', pendingComposition: false, domainOnly: false, memoryBytes: null, dataUsedBytes: null, hostId: null, dataRetained: true, startedAt: '2026-11-19T00:00:00Z',
  capabilityPolicy: 'personal', profileGeneration: 1, preparation: null, pendingRebuild: false, lastRebuild: null, ...over,
});
