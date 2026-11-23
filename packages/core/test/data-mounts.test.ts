// Spec 044 AC10 (design 2.4): mount ids and sandbox keys, the data mounts of a composition per kernel version, name
// conflicts, the rows to disable and the mount URL.
import { describe, expect, it } from 'vitest';
import { KernelProfile, type McpServerDef } from '@guling/kernel-port';
import { compositionHash } from '../src/personal-instances.ts';
import { compositionArchivesOf, resumeDataMountsOf, runningDataMountsOf } from '../src/sessions.ts';
import type { PluginArchiveRef } from '../src/dsh-plugins/effective-set.ts';
import { dataDisabledRowsOf, dataMountsOf, executorDataMountsOf, MOUNT_ID, mountIdOf, mountPathOf, mountUrlOf, SANDBOX_KEY, sandboxKeyOf, type CompositionArchive, type DataDeclaration } from '../src/data-plugins/index.ts';

const V = '0.2.2-rc.1';
const decl = (server: string, row: string): DataDeclaration => ({ format: 1, servers: [{ row, serverName: server, transport: 'stdio', launch: { runtime: 'node', entry: 'server/main.mjs', args: [], cwd: '.' }, env: {}, sources: [], credentials: [], tools: [] }] });
const def = (rowId: string, bundle: string, serverName: string | null): McpServerDef => ({ rowId, bundle, serverName, transport: 'stdio' });
function data(installId: string, server = 'synth', o: Partial<CompositionArchive> = {}): CompositionArchive {
  const root = `@guling-sample/${installId}`;
  return { installId, kind: 'data', rootName: root, versionSource: 'platform', versionId: `v-${installId}`, archiveSha256: 'a'.repeat(64), mcpServers: { [V]: [def(`${installId}-mcp`, root, server)] }, declaration: decl(server, `${installId}-mcp`), admittedKernels: [V], ...o };
}
const dsh = (installId: string, defs: McpServerDef[]): CompositionArchive => ({ installId, kind: 'dsh', rootName: `@x/${installId}`, versionSource: 'tenant', versionId: 'v', archiveSha256: 'b'.repeat(64), mcpServers: { [V]: defs } });

const running = (kernelVersion: string, plugins: PluginArchiveRef[]) => ({ kernelVersion, plugins, dataDisabledRows: dataDisabledRowsOf(compositionArchivesOf(plugins)) });

describe('AC10 挂载与键', () => {
  it('REQ-DP-009 挂载 id 与沙箱键是确定性的且格式固定', () => {
    expect(mountIdOf('i1', 'synth')).toMatch(MOUNT_ID);
    expect(mountIdOf('i1', 'synth')).toBe(mountIdOf('i1', 'synth'));
    expect(mountIdOf('i1', 'synth')).not.toBe(mountIdOf('i2', 'synth'));
    expect(sandboxKeyOf('i1', 'a'.repeat(64), 'synth')).toMatch(SANDBOX_KEY);
    expect(sandboxKeyOf('i1', 'a'.repeat(64), 'synth')).not.toBe(sandboxKeyOf('i1', 'b'.repeat(64), 'synth'));
    expect(mountUrlOf('https://data-plane:8094/mcp/', 'pi-abc', 'abcdefghijklmnop')).toBe('https://data-plane:8094/mcp/i/pi-abc/d/abcdefghijklmnop');
    expect(mountPathOf('pi-abc', 'abcdefghijklmnop')).toBe('/mcp/i/pi-abc/d/abcdefghijklmnop');
  });

  it('REQ-DP-009 会话挂载只来自实例当前组合中的数据插件且内核版本有记录', () => {
    const r = dataMountsOf([data('i1'), dsh('d1', [def('other', '@x/d1', 'other')])], V);
    expect(r.mounts.map((m) => [m.installId, m.server, m.mountId])).toEqual([['i1', 'synth', mountIdOf('i1', 'synth')]]);
    expect(r.conflicts).toEqual([]);
  });

  it('REQ-DP-009 内核版本没有 MCP 定义记录时不挂载', () => {
    expect(dataMountsOf([data('i1', 'synth', { mcpServers: {} })], V)).toEqual({ mounts: [], conflicts: [{ installId: 'i1', reason: 'kernel-unsupported', servers: ['synth'] }] });
    expect(dataMountsOf([data('i1', 'synth', { admittedKernels: ['0.2.2-rc.2'] })], V).mounts).toEqual([]);
  });

  it('REQ-DP-009 组合中另有同名或名称不确定的 MCP 行时数据插件不挂载', () => {
    expect(dataMountsOf([data('i1'), dsh('d1', [def('dup-synth-mcp', '@x/d1', 'synth')])], V).conflicts).toEqual([{ installId: 'i1', reason: 'name-conflict', servers: ['synth'] }]);
    expect(dataMountsOf([data('i1'), dsh('d1', [def('dyn', '@x/d1', null)])], V).mounts).toEqual([]);
    // Two data plugins with the same server name: neither is mounted.
    const two = dataMountsOf([data('i1'), data('i2')], V);
    expect([two.mounts, two.conflicts.map((c) => c.installId)]).toEqual([[], ['i1', 'i2']]);
    expect(dataMountsOf([data('i1', 'guling')], V).conflicts[0]!.reason).toBe('name-conflict');
    // A second row in the data plugin itself with the same name conflicts too.
    const self = data('i1', 'synth', { mcpServers: { [V]: [def('i1-mcp', '@guling-sample/i1', 'synth'), def('i1-other', '@guling-sample/i1', 'synth')] } });
    expect(dataMountsOf([self], V).mounts).toEqual([]);
  });

  it('REQ-DP-009 组合中的非数据归档没有该内核版本的 MCP 定义记录时视为名称不确定，不挂载', () => {
    // Pre-044 archives were reset to `{}` (migration 0028): their MCP rows are unknown for every kernel version.
    expect(dataMountsOf([data('i1'), dsh('d1', [])], V).mounts).toHaveLength(1);
    const legacy: CompositionArchive = { ...dsh('d2', []), mcpServers: {} };
    expect(dataMountsOf([data('i1'), legacy], V)).toEqual({ mounts: [], conflicts: [{ installId: 'i1', reason: 'name-conflict', servers: ['synth'] }] });
    const otherKernel: CompositionArchive = { ...dsh('d3', []), mcpServers: { '0.2.2-rc.2': [] } };
    expect(dataMountsOf([data('i1'), otherKernel], V).mounts).toEqual([]);
  });

  it('REQ-DP-009 数据行被停用（含不挂载的数据插件）', () => {
    expect(dataDisabledRowsOf([data('i2'), data('i1', 'other', { mcpServers: {} }), dsh('d1', [])])).toEqual(['i1-mcp', 'i2-mcp']);
  });

  describe('待生效组合：新会话与恢复只按实例正在运行的组合计算挂载（内核审查 M1 / L1）', () => {
    const W = '0.2.2-rc.2';
    const ref = (installId: string, kind: 'dsh' | 'data', mcp: Record<string, McpServerDef[]>, server?: string, sha = 'a'.repeat(64)): PluginArchiveRef => ({
      sha256: sha, label: installId, root: { name: `@x/${installId}`, version: '1.0.0' }, executableStatic: kind === 'data', hasSkills: false, skills: [], packages: [], referenceRows: {},
      origin: { source: 'tenant', entryId: `e-${installId}`, versionId: `v-${installId}`, scope: 'tenant', installId }, mcpServers: mcp, kind,
      ...(kind === 'data' ? { dataDeclaration: decl(server!, `${installId}-mcp`), dataAdmittedKernels: [V, W] } : {}),
    });
    const p1 = ref('p1', 'data', { [V]: [def('p1-mcp', '@x/p1', 'synth')], [W]: [def('p1-mcp', '@x/p1', 'synth')] }, 'synth');
    const p2 = ref('p2', 'data', { [V]: [def('p2-mcp', '@x/p2', 'other')], [W]: [def('p2-mcp', '@x/p2', 'other')] }, 'other');
    const dup = ref('d1', 'dsh', { [V]: [def('dup-synth', '@x/d1', 'synth')], [W]: [] });

    it('REQ-DP-009 待生效组合删去了同名 DSH 行，但该行仍在运行：不挂载', () => {
      const requested = running(V, [p1]);
      expect(runningDataMountsOf(requested).mounts).toHaveLength(1);
      expect(runningDataMountsOf(running(V, [p1, dup])).mounts).toEqual([]);
    });

    it('REQ-DP-009 不在正在运行这一代中的数据插件不挂载', () => {
      expect(runningDataMountsOf(running(V, [p1])).mounts.map((m) => m.installId)).toEqual(['p1']);
      expect(runningDataMountsOf(undefined).mounts).toEqual([]);
    });

    it('REQ-DP-009 正在运行的内核版本与请求的不同：读该内核版本的 mcp_servers', () => {
      // `dup` has a same-named row only for V; the instance runs W.
      expect(runningDataMountsOf(running(W, [p1, dup])).mounts.map((m) => m.server)).toEqual(['synth']);
      expect(runningDataMountsOf(running(V, [p1, dup])).mounts).toEqual([]);
    });

    it('REQ-DP-009 恢复时记录的挂载与正在运行的组合求交：只减不增', () => {
      const all = runningDataMountsOf(running(V, [p1, p2])).mounts;
      expect(all).toHaveLength(2);
      // The running generation no longer holds p2: dropped. A mount never recorded is never added.
      expect(resumeDataMountsOf(all, running(V, [p1, p2, ref('p3', 'data', { [V]: [def('p3-mcp', '@x/p3', 'third')] }, 'third')])).map((m) => m.installId)).toEqual(['p1', 'p2']);
      expect(resumeDataMountsOf(all, running(V, [p1])).map((m) => m.installId)).toEqual(['p1']);
      // A different archive under the same mount id (another version) is dropped too.
      expect(resumeDataMountsOf(all, running(V, [ref('p1', 'data', p1.mcpServers!, 'synth', 'c'.repeat(64))]))).toEqual([]);
      expect(resumeDataMountsOf(all, undefined)).toEqual([]);
    });
  });

  it('REQ-DP-009 数据行计入组合杂凑（空时不改变既有杂凑）', () => {
    const c = { kernelVersion: 'v', profile: KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } }), capabilityPolicy: 'personal' as const, plugins: [], domainOnly: false, executableContent: true };
    expect(compositionHash({ ...c, dataDisabledRows: [] }).equals(compositionHash(c))).toBe(true);
    expect(compositionHash({ ...c, dataDisabledRows: ['synth-mcp'] }).equals(compositionHash(c))).toBe(false);
    expect(compositionHash({ ...c, dataDisabledRows: ['b', 'a'] }).equals(compositionHash({ ...c, dataDisabledRows: ['a', 'b'] }))).toBe(true);
  });

});

describe('NFR-SEC-009 数据沙箱按层分开（规格 024 AC28）', () => {
  it('NFR-SEC-009 执行者层与个人层的数据沙箱键不同', () => {
    const personal = sandboxKeyOf('i1', 'a'.repeat(64), 'synth');
    // The personal tier keeps the key it always had (no rebuild of running sandboxes).
    expect(sandboxKeyOf('i1', 'a'.repeat(64), 'synth', 'personal')).toBe(personal);
    const executor = sandboxKeyOf('i1', 'a'.repeat(64), 'synth', 'executor');
    expect(executor).toMatch(SANDBOX_KEY);
    expect(executor).not.toBe(personal);
  });

  it('REQ-DP-009 执行者的数据挂载 = 父会话挂载 ∩ 委派工具（未给出工具即父会话的全部挂载）', () => {
    const a = { mountId: mountIdOf('i1', 'synth'), installId: 'i1', versionSource: 'tenant' as const, versionId: 'v', archiveSha256: 'a'.repeat(64), server: 'synth', row: '' };
    const b = { ...a, mountId: mountIdOf('i2', 'lab'), installId: 'i2', server: 'lab' };
    expect(executorDataMountsOf([a, b], null)).toEqual([a, b]);
    expect(executorDataMountsOf([a, b], [`dp.${a.mountId}.count_by_ward`, 'synth_patient_search'])).toEqual([a]);
    expect(executorDataMountsOf([a, b], ['synth_patient_search'])).toEqual([]);
    // A malformed internal name or another mount's id never selects a mount.
    expect(executorDataMountsOf([a], [`dp.${a.mountId}.`, `dp.${b.mountId}.x`, `dp.${a.mountId.toUpperCase()}.x`])).toEqual([]);
  });
});
