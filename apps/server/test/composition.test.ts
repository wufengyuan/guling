// Spec 038 design 8: the nonprod runtime host's wiring in the server's composition root.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelProfile, type LaunchPlan } from '@guling/kernel-port';
import type { SupervisorClient } from '@guling/core';
import { dshRegistry, remoteLauncher, type RuntimeConfig } from '../src/composition.ts';

// The support matrix's production version, through the composition root (tests may not import kernel-dsh).
const VERSION = dshRegistry({ hosts: {} } as unknown as RuntimeConfig).productionVersion();
const supervisor: SupervisorClient = { verify: () => Promise.reject(new Error('not used')) };
const runtime = {
  hosts: { [VERSION]: 'http://runtime-dsh:7070' },
  nonprod: { hosts: { [VERSION]: 'http://runtime-dsh-np:7070' }, hostSecret: 'n'.repeat(16), modelGatewayUrl: 'http://172.30.21.40:8090/v1', toolBusUrl: 'http://172.30.21.30:8091/mcp', supervisor },
} as unknown as RuntimeConfig;
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://172.30.20.40:8090/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'guling-default', contextWindow: 131072 }], defaultModel: 'guling-default' } });

const text = (p: LaunchPlan) => JSON.stringify(p);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('REQ-KER-005 非生产宿主的启动计划（规格 038 设计第 8 节）', () => {
  it('REQ-KER-005 非生产启动计划只有模型网关地址不同', () => {
    const registry = dshRegistry(runtime);
    const production = registry.resolve(VERSION)!;
    const nonprod = registry.resolve(VERSION, 'nonprod')!;
    expect(production.host).toBe('http://runtime-dsh:7070');
    expect(nonprod.host).toBe('http://runtime-dsh-np:7070');
    expect(production.modelGatewayUrl).toBeUndefined();
    expect(nonprod.modelGatewayUrl).toBe('http://172.30.21.40:8090/v1');
    // The same adapter: same launch policy, patches and capabilities.
    expect(nonprod.adapter).toBe(production.adapter);
    // The pool's nonprod profile: the production profile with the kernel-np gateway address (RuntimePool.start).
    const npProfile = { ...profile, modelGateway: { ...profile.modelGateway, baseUrl: nonprod.modelGatewayUrl! } };
    const a = production.adapter.plan({ instanceId: 'g-plan-1', profile }) as LaunchPlan;
    const b = nonprod.adapter.plan({ instanceId: 'g-plan-1', profile: npProfile }) as LaunchPlan;
    expect(text(b)).not.toBe(text(a));
    expect(text(b).split('172.30.21.40:8090').join('172.30.20.40:8090')).toBe(text(a));
    expect(text(a)).not.toContain('172.30.21.');
    // Both classes are listed; no fallback between them.
    expect(registry.hosts()).toEqual([
      { host: 'http://runtime-dsh:7070', hostClass: 'production' },
      { host: 'http://runtime-dsh-np:7070', hostClass: 'nonprod' },
    ]);
    const bare = dshRegistry({ ...runtime, nonprod: undefined } as RuntimeConfig);
    expect(bare.resolve(VERSION, 'nonprod')).toBeUndefined();
    expect(bare.hosts()).toEqual([{ host: 'http://runtime-dsh:7070', hostClass: 'production' }]);
  });

  it('NFR-SEC-001 each host class gets its own secret; only nonprod hosts are recycled', async () => {
    const seen: { url: string; auth: string | null; method: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      seen.push({ url, auth: new Headers(init.headers).get('authorization'), method: init.method ?? 'GET' });
      return new Response(null, { status: url.endsWith('/host/recycle') ? 202 : 204 });
    });
    const launcher = remoteLauncher('p'.repeat(16), { hosts: ['http://runtime-dsh-np:7070'], secret: 'n'.repeat(16) });
    await launcher.remove('http://runtime-dsh:7070', 'g-1');
    await launcher.remove('http://runtime-dsh-np:7070', 'g-2');
    await launcher.recycle!('http://runtime-dsh-np:7070');
    await expect(launcher.recycle!('http://runtime-dsh:7070')).rejects.toThrow();
    expect(seen).toEqual([
      { url: 'http://runtime-dsh:7070/instances/g-1', auth: `Bearer ${'p'.repeat(16)}`, method: 'DELETE' },
      { url: 'http://runtime-dsh-np:7070/instances/g-2', auth: `Bearer ${'n'.repeat(16)}`, method: 'DELETE' },
      { url: 'http://runtime-dsh-np:7070/host/recycle', auth: `Bearer ${'n'.repeat(16)}`, method: 'POST' },
    ]);
  });
});
