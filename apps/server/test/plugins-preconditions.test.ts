// Spec 038 AC14: plugins are enabled only when the runners' runsc self-check passes, their supervisors answer, the
// production form's host preconditions hold, and (until T001b) never on the production class.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RunnerPool, type AssignmentStore, type RunnerControl, type RunnerState, type SupervisorClient } from '@guling/core';
import { validateConfig } from '../src/config.ts';

const ed = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
const keys = { runtimeHostSecret: 'x'.repeat(16), serverSigningKey: ed().priv, dataPlanePublicKey: ed().pub, auditPublicKeys: ed().pub };
const bus = { TOOL_BUS_URL: 'http://172.30.20.30:8091/mcp', DATA_PLANE_INTERNAL_URL: 'http://172.30.10.30:8092' };
const runners = [
  { id: 'plugin-runner-t1', class: 'trial', control: 'http://172.30.110.10:7171', mcp: 'http://172.30.110.10:8080/mcp' },
  { id: 'plugin-runner-p1', class: 'production', control: 'http://172.30.112.10:7171', mcp: 'http://172.30.112.10:8080/mcp' },
];
const sups = [
  { runnerId: 'plugin-runner-t1', url: 'http://172.30.120.10:9444' },
  { runnerId: 'plugin-runner-p1', url: 'http://172.30.122.10:9444' },
];
const pluginEnv = { PLUGINS_ENABLED: '1', PLUGIN_RUNNERS: JSON.stringify(runners), PLUGIN_SUPERVISORS: JSON.stringify(sups), PLUGIN_SUPERVISOR_GID: '10002' };
const pluginKeys = {
  pluginRunnerKeys: { 'plugin-runner-t1': 'r'.repeat(32), 'plugin-runner-p1': 's'.repeat(32) },
  pluginSupervisorKeys: { 'plugin-runner-t1': 'u'.repeat(32), 'plugin-runner-p1': 'v'.repeat(32) },
};

const emptyAssignments: AssignmentStore = {
  claim: async () => undefined,
  list: async () => [],
  get: async () => undefined,
  update: async () => undefined,
  delete: async () => undefined,
  sweepTenants: async () => [],
  publishedPlugins: async () => [],
  sessionsUsing: async () => 0,
};

function pool(o: { keyCheck?: 'strict' | 'shape'; userns?: string; rootLimits?: 'strict' | 'supervised'; devHost?: boolean; sandbox?: RunnerState['sandbox']; supervisorDown?: boolean; production?: { hostVerified: boolean }; productionClass?: 'enabled' | 'disabled'; stateClass?: 'trial' | 'production' } = {}) {
  const control: RunnerControl = {
    state: async (id) => ({ runnerId: id, class: o.stateClass ?? (id.includes('-p') ? 'production' : 'trial'), bootNonce: 'n', sandbox: o.sandbox ?? 'gvisor', rootLimits: o.rootLimits ?? 'strict', keyCheck: o.keyCheck ?? 'strict', userns: o.userns ?? 'host', tenantId: null, loaded: null }),
    load: async () => undefined,
    recycle: async () => undefined,
  };
  const sup: SupervisorClient = {
    verify: async () => {
      if (o.supervisorDown) throw new Error('down');
      return { clean: true, processCount: 2, residualCgroups: 0, callsDirEmpty: true, runscStateEmpty: true, limitsMatch: true, runnerInstance: '1', observedAt: new Date().toISOString() };
    },
  };
  return new RunnerPool({
    runners: [{ id: 'plugin-runner-t1', class: 'trial' }, { id: 'plugin-runner-p1', class: 'production' }],
    supervisors: new Map([['plugin-runner-t1', sup], ['plugin-runner-p1', sup]]),
    control,
    catalog: { refresh: async () => ({ collected: true, manifest: [], manifestHash: null, problems: [] }), evict: async () => undefined },
    assignments: emptyAssignments,
    productionClass: o.productionClass ?? 'disabled',
    ...(o.production ? { production: o.production } : {}),
    allowSupervisedRootLimits: o.devHost === true,
    bundleOf: async () => undefined,
  });
}

describe('plugin enabling preconditions (spec 038 AC14)', () => {
  it('NFR-SEC-001 runsc 自检失败即停用插件', async () => {
    expect(await pool().availability('trial')).toEqual({ ok: true });
    expect(await pool({ sandbox: 'unavailable' }).availability('trial')).toEqual({ ok: false, reason: 'no-usable-runner' });
    expect(await pool({ sandbox: 'pending' }).availability('trial')).toMatchObject({ ok: false });
    // Security review M2: supervisor-only root limits are used only in the accepted development form.
    expect(await pool({ rootLimits: 'supervised' }).availability('trial')).toEqual({ ok: false, reason: 'no-usable-runner' });
    expect(await pool({ rootLimits: 'supervised', devHost: true }).availability('trial')).toEqual({ ok: true });
    // Independent review M2: shape-only key checks only in the dev form; the dev form never on a userns-remapped host.
    expect(await pool({ keyCheck: 'shape' }).availability('trial')).toEqual({ ok: false, reason: 'no-usable-runner' });
    expect(await pool({ keyCheck: 'shape', devHost: true }).availability('trial')).toEqual({ ok: true });
    expect(await pool({ keyCheck: 'shape', devHost: true, userns: 'remapped' }).availability('trial')).toEqual({ ok: false, reason: 'no-usable-runner' });
    expect(await pool({ userns: 'remapped' }).availability('trial')).toEqual({ ok: true });
    // A runner reporting the other class is not used either (R94).
    expect(await pool({ stateClass: 'production' }).availability('trial')).toMatchObject({ ok: false });
    // A trial attempt then answers 503 plugins-unavailable.
    await expect(pool({ sandbox: 'unavailable' }).ensureTrial({ tenantId: 't', authorId: 'a', pluginId: 'p', draftId: 'd', bundleHash: 'a'.repeat(64) })).rejects.toMatchObject({ status: 503, publicCode: 'plugins-unavailable' });
  });

  it('NFR-SEC-001 生产形态无用户命名空间、Yama ptrace_scope 不为 1 或文件缺失即停用全部插件（含试跑）', async () => {
    // The install check result reaches the server as PLUGIN_HOST_PRECONDITIONS=verified; anything else disables all.
    // Spec 041: production also needs explicit identifier formats and the path HMAC key (from OpenBao).
    const prod = { NODE_ENV: 'production', COOKIE_SECURE: 'false', GULING_ALLOW_INSECURE_COOKIE: '1', GULING_ALLOW_SIM_MODEL: '1', IDENTIFIER_FORMATS: 'none', ...bus, ...pluginEnv };
    for (const value of [undefined, '', 'userns-missing', 'yama-2', 'yama-missing']) {
      const r = validateConfig({ ...prod, ...(value === undefined ? {} : { PLUGIN_HOST_PRECONDITIONS: value }) }, { ...keys, ...pluginKeys, marketPathHmacKey: 'k'.repeat(40) });
      expect(r).toMatchObject({ ok: true, config: { plugins: { production: { hostVerified: false } } } });
      expect(await pool({ production: { hostVerified: false } }).availability('trial')).toEqual({ ok: false, reason: 'host-preconditions' });
    }
    expect(validateConfig({ ...prod, PLUGIN_HOST_PRECONDITIONS: 'verified' }, { ...keys, ...pluginKeys, marketPathHmacKey: 'k'.repeat(40) })).toMatchObject({ ok: true, config: { plugins: { production: { hostVerified: true } } } });
    // The development form (R102) is an explicit, alerted concession, never with the production class.
    expect(validateConfig({ ...prod, GULING_ALLOW_DEV_PLUGIN_HOST: '1' }, { ...keys, ...pluginKeys, marketPathHmacKey: 'k'.repeat(40) })).toMatchObject({ ok: true, config: { plugins: { devHost: true, production: { hostVerified: true } } } });
    expect(validateConfig({ ...prod, GULING_ALLOW_DEV_PLUGIN_HOST: '1', PLUGIN_PRODUCTION_CLASS: 'enabled' }, { ...keys, ...pluginKeys, marketPathHmacKey: 'k'.repeat(40) })).toMatchObject({ ok: false });
  });

  it('NFR-SEC-001 没有 NODE_ENV 也不跳过宿主前提检查', async () => {
    const r = validateConfig({ ...bus, ...pluginEnv }, { ...keys, ...pluginKeys, marketPathHmacKey: 'k'.repeat(40) });
    expect(r).toMatchObject({ ok: true, config: { plugins: { production: { hostVerified: false } } } });
    const hostVerified = (r as { config: { plugins: { production: { hostVerified: boolean } } } }).config.plugins.production.hostVerified;
    expect(await pool({ production: { hostVerified } }).availability('trial')).toEqual({ ok: false, reason: 'host-preconditions' });
  });

  it('NFR-SEC-001 PLUGIN_PRODUCTION_CLASS 缺省 disabled 时不分配生产类别运行容器', async () => {
    expect(validateConfig({ ...bus, ...pluginEnv }, { ...keys, ...pluginKeys, marketPathHmacKey: 'k'.repeat(40) })).toMatchObject({ ok: true, config: { plugins: { productionClass: 'disabled' } } });
    expect(validateConfig({ ...bus, ...pluginEnv, PLUGIN_PRODUCTION_CLASS: 'maybe' }, { ...keys, ...pluginKeys, marketPathHmacKey: 'k'.repeat(40) })).toMatchObject({ ok: false });
    expect(await pool().availability('production')).toEqual({ ok: false, reason: 'production-class-disabled' });
    expect(await pool({ productionClass: 'enabled' }).availability('production')).toEqual({ ok: true });
  });

  it('NFR-SEC-001 监督进程不可用即不使用该运行容器', async () => {
    expect(await pool({ supervisorDown: true }).availability('trial')).toEqual({ ok: false, reason: 'no-usable-runner' });
    // A runner without a supervisor is a configuration error (startup) and a constructor error (pool).
    expect(validateConfig({ ...bus, ...pluginEnv, PLUGIN_SUPERVISORS: JSON.stringify([sups[0]]) }, { ...keys, ...pluginKeys, marketPathHmacKey: 'k'.repeat(40) })).toMatchObject({ ok: false, error: expect.stringContaining('supervisor') });
    expect(() => new RunnerPool({ runners: [{ id: 'x', class: 'trial' }], supervisors: new Map(), control: {} as never, catalog: {} as never, assignments: emptyAssignments, productionClass: 'disabled', bundleOf: async () => undefined })).toThrow(/supervisor/);
  });
});
