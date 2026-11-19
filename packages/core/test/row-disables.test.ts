// Spec 042 AC6: effective member row disables (plugin rows only), the composition hash, expected rows and the rebuild rule.
// Synthetic data only.
import { describe, expect, it } from 'vitest';
import { KernelProfile, type KernelRow } from '@guling/kernel-port';
import type { PluginArchiveRef } from '../src/dsh-plugins/effective-set.ts';
import { expectedRows, needsRebuild } from '../src/dsh-plugins/preparation.ts';
import { memberDisabledRows } from '../src/market/effective.ts';
import { compositionHash } from '../src/personal-instances.ts';

const row = (id: string, bundle = '@x/wb', enabled = true): KernelRow => ({ id, bundle, enabled });
const ref = (sha: string, name: string, rows: KernelRow[], executable = true): PluginArchiveRef => ({
  sha256: sha, label: name, root: { name, version: '1.0.0' }, executableStatic: executable, hasSkills: false, skills: [], packages: [], referenceRows: { k: { personal: rows } },
});
const wb = ref('a'.repeat(64), '@x/wb', [row('fx-wb-tool'), row('fx-wb-skills'), row('tool-bash', '@deepseek-ai/dsh-base')]);
const other = ref('b'.repeat(64), '@x/other', [row('fx-other')], false);
const base = new Set(['tool-bash', 'acp']);

const prev = (disabled: string[], executable = true) => ({ kernelVersion: 'k', plugins: [{ sha256: wb.sha256, name: '@x/wb', version: '1.0.0', executable }, { sha256: other.sha256, name: '@x/other', version: '1.0.0', executable: false }], memberDisabledRows: disabled });
const next = (disabled: string[]) => ({ kernelVersion: 'k', plugins: [{ sha256: wb.sha256 }, { sha256: other.sha256 }], memberDisabledRows: disabled, rowArchive: new Map([['fx-wb-tool', wb.sha256], ['fx-wb-skills', wb.sha256], ['fx-other', other.sha256]]) });

describe('规格 042 AC6 按行停用', () => {
  it('REQ-PLG-003 生效的行停用只取插件行，方言拒绝基础行', () => {
    const stored = [
      { id: '1', packageName: '@x/wb', rowId: 'fx-wb-tool' },
      { id: '2', packageName: '@x/wb', rowId: 'tool-bash' },
      { id: '3', packageName: '@x/wb', rowId: 'gone-row' },
      { id: '4', packageName: '@x/missing', rowId: 'fx-other' },
      { id: '5', packageName: '@x/other', rowId: 'fx-other' },
    ];
    const r = memberDisabledRows([wb, other], stored, 'k', 'personal', base);
    expect(r.rows).toEqual(['fx-other', 'fx-wb-tool']);
    expect(r.rowArchive.get('fx-wb-tool')).toBe(wb.sha256);
    expect(r.rowArchive.get('fx-other')).toBe(other.sha256);
    // Another kernel version without recorded rows: nothing.
    expect(memberDisabledRows([wb], stored, 'other', 'personal', base).rows).toEqual([]);
  });

  it('REQ-PLG-003 按行停用进入组合哈希并在核对中视为停用', () => {
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });
    const c = { kernelVersion: 'k', profile, capabilityPolicy: 'personal' as const, plugins: [{ sha256: wb.sha256, name: '@x/wb', version: '1.0.0' }], domainOnly: false, executableContent: true };
    // Empty disables leave the hash as before (no needless restart).
    expect(compositionHash({ ...c, memberDisabledRows: [] }).equals(compositionHash(c))).toBe(true);
    expect(compositionHash({ ...c, memberDisabledRows: ['fx-wb-tool'] }).equals(compositionHash(c))).toBe(false);
    expect(compositionHash({ ...c, memberDisabledRows: ['b', 'a'] }).equals(compositionHash({ ...c, memberDisabledRows: ['a', 'b'] }))).toBe(true);
    const rows = expectedRows([row('acp', '@deepseek-ai/dsh-base')], [wb], 'k', 'personal', ['fx-wb-tool']);
    expect(rows.find((r) => r.id === 'fx-wb-tool')!.enabled).toBe(false);
    expect(rows.find((r) => r.id === 'fx-wb-skills')!.enabled).toBe(true);
  });

  it('REQ-KER-011 停用可执行归档的行在下次启动时重建，重新开启不重建', () => {
    expect(needsRebuild(prev([]), next(['fx-wb-tool']))).toBe('executable-left');
    expect(needsRebuild(prev([], false), next(['fx-wb-tool']))).toBeUndefined();
    expect(needsRebuild(prev(['fx-wb-tool']), next(['fx-wb-tool']))).toBeUndefined();
    expect(needsRebuild(prev(['fx-wb-tool']), next([]))).toBeUndefined();
    expect(needsRebuild(prev([]), next(['fx-other']))).toBeUndefined();
    // A record from before spec 042 (no column value) counts as none disabled.
    expect(needsRebuild({ kernelVersion: 'k', plugins: prev([]).plugins }, next(['fx-wb-skills']))).toBe('executable-left');
  });
});
