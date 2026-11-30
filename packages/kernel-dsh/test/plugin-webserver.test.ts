// Spec 051: the personal and authoring layers insert DSH's web server row (plugin Host routes, sandbox loopback only);
// shared instances never get it; it is a base row of those policies, and spec 050's plugin-row allowlist is unchanged.
import { describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { compilePatches, DIALECTS } from '../src/index.ts';
import { parseDumpConfig } from '../src/dump-config.ts';

const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'orch' }], defaultModel: 'orch' } });
type Entry = { id?: string; insert?: { id: string; name: string; config?: Record<string, unknown> }[] };
const inserts = (content: string) => (JSON.parse(content) as Entry[]).flatMap((e) => e.insert ?? []);

describe.each(DIALECTS.map((d) => [d.id, d] as const))('%s 插件应用的 Web 服务行', (_id, dialect) => {
  it('REQ-PLG-001 个人与创作层插入只绑回环的 dsh-host-webserver 行；共享实例不插入', () => {
    for (const policy of ['personal', 'personal-no-local-tools', ...(dialect.authoring ? (['authoring'] as const) : [])] as const) {
      const files = compilePatches(dialect, profile, { policy, memberDisabledRows: [] });
      expect(inserts(files.at(-1)!.content)).toEqual([
        { id: 'guling-plugin-webserver', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 18090 } },
        // spec 051 revision: Guling's connection provider, loaded from the sandbox root by absolute file URL
        { id: 'guling-plugin-connection', name: 'file:///opt/guling/dsh/guling-connection.mjs' },
        // spec 051 revision 2026-11-29: Guling's configEditor provider, told the gateway the plugins' model endpoints use
        { id: 'guling-plugin-config', name: 'file:///opt/guling/dsh/guling-config-editor.mjs', config: { modelBaseUrl: 'http://gw/v1', modelKeyEnv: 'K' } },
      ]);
    }
    for (const f of compilePatches(dialect, profile)) expect(inserts(f.content)).toEqual([]);
    for (const f of compilePatches(dialect, profile, { policy: 'baseline', memberDisabledRows: [] })) expect(inserts(f.content)).toEqual([]);
  });

  it('REQ-KER-011 该行是个人与创作策略的基础行（不受限），不在共享策略中；插件行允许清单不含 Web 服务包', () => {
    const prep = dialect.profilePreparation;
    for (const policy of ['personal', 'personal-no-local-tools', ...(dialect.authoring ? (['authoring'] as const) : [])] as const) {
      expect(prep.baseRows[policy]?.find((r) => r.id === 'guling-plugin-webserver')).toEqual({ id: 'guling-plugin-webserver', bundle: 'guling-layer', enabled: true });
      expect(prep.baseRows[policy]?.find((r) => r.id === 'guling-plugin-connection')).toEqual({ id: 'guling-plugin-connection', bundle: 'guling-layer', enabled: true });
    }
    expect(prep.baseRows.baseline.some((r) => r.id === 'guling-plugin-connection')).toBe(false);
    expect(prep.basePackages!['guling-plugin-connection']).toBe('file:///opt/guling/dsh/guling-connection.mjs');
    expect(prep.pluginRowPackages!.allowed).not.toContain('file:///opt/guling/dsh/guling-connection.mjs');
    expect(prep.baseRows.baseline.some((r) => r.id === 'guling-plugin-webserver')).toBe(false);
    expect(prep.basePackages!['guling-plugin-webserver']).toBe('@deepseek-ai/dsh-host-webserver');
    expect(prep.pluginRowPackages!.allowed).not.toContain('@deepseek-ai/dsh-host-webserver');
  });
});

describe('dump-config 古灵层段标题', () => {
  it('REQ-KER-011 古灵最后一层的补丁文件路径归为固定标签；其他路径仍拒绝', () => {
    const row = "- id: guling-plugin-webserver\n  name: '@deepseek-ai/dsh-host-webserver'\n";
    expect(parseDumpConfig(`# == /inst/profile/patches/01-personal.json\n${row}`)).toEqual([{ id: 'guling-plugin-webserver', bundle: 'guling-layer', enabled: true }]);
    expect(parseDumpConfig(`# == /tmp/x/patches/02-authoring.json\n${row}`)[0]!.bundle).toBe('guling-layer');
    expect(parseDumpConfig(`# == /inst/profile/patches-01-personal.json\n${row}`)[0]!.bundle).toBe('guling-layer');
    expect(() => parseDumpConfig(`# == /tmp/x/evil.json\n${row}`)).toThrow();
    expect(() => parseDumpConfig(`# == /tmp/x/patches/01-security.json\n${row}`)).toThrow();
  });
});
