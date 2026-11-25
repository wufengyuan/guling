// Spec 022 AC1 / AC3 (REQ-MOD-001 / REQ-MOD-002): model backends by name, one file for server and gateway.
import { describe, expect, it } from 'vitest';
import { parseDomainOnlyEgressOverride, parseModelBackends, parseSupervisorConfig, parseDefaultLocal, serverModelBackends } from '../src/index.ts';

const ok = {
  sim: { kind: 'sim', url: 'http://sim-model:18900/v1', egress: false, auth: 'none' },
  'cloud-keyed': { kind: 'openai-compatible', url: 'https://api.example.test/v1', egress: true, auth: 'tenant' },
  'hosp-infer': { kind: 'openai-compatible', url: 'https://infer.hosp.internal/v1', egress: false, auth: 'platform', caFile: '/run/ca.pem' },
};
const dev = { production: false, allowSim: false };

describe('REQ-MOD-001 后端配置（规格 022 AC1）', () => {
  it('REQ-MOD-001 后端配置：名称、种类、egress 必填、auth', () => {
    const m = parseModelBackends(ok, dev);
    expect([...m.keys()]).toEqual(['sim', 'cloud-keyed', 'hosp-infer']);
    expect(m.get('cloud-keyed')).toMatchObject({ kind: 'openai-compatible', egress: true, auth: 'tenant' });
    const bad: unknown[] = [
      null,
      [],
      { Bad: ok.sim },
      { a: ok.sim }, // name too short
      { ['x'.repeat(33)]: ok.sim },
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`b${String(i).padStart(2, '0')}`, ok.sim])),
      { sim: { ...ok.sim, kind: 'deepseek' } },
      { sim: { ...ok.sim, egress: undefined } },
      { sim: { ...ok.sim, egress: 'false' } },
      { sim: { ...ok.sim, auth: undefined } },
      { sim: { ...ok.sim, auth: 'apikey' } },
      { sim: { ...ok.sim, egress: true } }, // sim must be in-domain
      { ol: { kind: 'ollama', url: 'http://h:11434/v1', egress: true, auth: 'none' } },
      { sim: { ...ok.sim, url: 'ftp://x/v1' } },
      { sim: { ...ok.sim, url: 'http://u:p@x/v1' } },
      { sim: { ...ok.sim, url: 'http://x/v1?a=1' } },
      { sim: { ...ok.sim, url: 'http://x/v1#f' } },
      { sim: { ...ok.sim, extra: 1 } },
    ];
    for (const b of bad) expect(() => parseModelBackends(b, dev), JSON.stringify(b)?.slice(0, 80)).toThrow();
  });

  it('REQ-MOD-001 后端配置：生产 https、sim 生产拒绝', () => {
    expect(() => parseModelBackends({ sim: ok.sim }, { production: true, allowSim: false })).toThrow(/sim/);
    expect(parseModelBackends({ sim: ok.sim }, { production: true, allowSim: true, deployment: 'compose-dev' }).size).toBe(1);
    expect(() => parseModelBackends({ cloud: { ...ok['cloud-keyed'], url: 'http://api.example.test/v1' } }, { production: true, allowSim: false })).toThrow();
    expect(() => parseModelBackends({ hosp: { ...ok['hosp-infer'], url: 'http://infer.hosp.internal/v1' } }, { production: true, allowSim: false })).toThrow(/https/);
    // In-domain, no key: http is allowed in production (an in-domain endpoint without credentials).
    expect(parseModelBackends({ ol: { kind: 'ollama', url: 'http://10.0.0.5:11434/v1', egress: false, auth: 'none' } }, { production: true, allowSim: false }).size).toBe(1);
  });

  it('REQ-MOD-001 后端配置：默认与监督后端须域内', () => {
    const m = parseModelBackends(ok, dev);
    expect(parseDefaultLocal({ backend: 'sim', model: 'guling-default' }, m)).toEqual({ backend: 'sim', model: 'guling-default' });
    expect(() => parseDefaultLocal({ backend: 'cloud-keyed', model: 'x' }, m)).toThrow(/egress/);
    expect(() => parseDefaultLocal({ backend: 'nope', model: 'x' }, m)).toThrow();
    expect(parseSupervisorConfig({ backend: 'hosp-infer', model: 'qwen2.5:7b' }, m, { production: false })).toEqual({ backend: 'hosp-infer', model: 'qwen2.5:7b', concurrency: 1, callTimeoutMs: 4000 });
    expect(() => parseSupervisorConfig({ backend: 'cloud-keyed', model: 'x' }, m, { production: false })).toThrow(/egress/);
    expect(() => parseSupervisorConfig(undefined, m, { production: false })).toThrow();
    expect(() => parseSupervisorConfig({ backend: 'sim', model: 'x', extra: 1 }, m, { production: false })).toThrow();
    expect(() => parseSupervisorConfig({ backend: 'sim', model: 'x', concurrency: 0 }, m, { production: false })).toThrow();
    expect(() => parseSupervisorConfig({ backend: 'sim', model: 'sim-supervisor' }, m, { production: true })).toThrow(/sim/);
    // The local compose stack (GULING_ALLOW_SIM_MODEL=1) only.
    expect(parseSupervisorConfig({ backend: 'sim', model: 'sim-supervisor' }, m, { production: true, deployment: 'compose-dev' }).backend).toBe('sim');
    expect(parseModelBackends({ cloud: { ...ok['cloud-keyed'], url: 'http://172.30.10.50:18900/v1' } }, { production: true, allowSim: true, deployment: 'compose-dev' }).size).toBe(1);
    // Production: the supervisor backend is https with its own CA file (spec 031 tightening of design 1).
    const { caFile: _ca, ...hospNoCa } = ok['hosp-infer'];
    const noCa = parseModelBackends({ hosp: hospNoCa }, dev);
    expect(() => parseSupervisorConfig({ backend: 'hosp', model: 'x' }, noCa, { production: true })).toThrow(/caFile/);
  });
});

describe('REQ-MOD-001 部署形态（规格 022 安全审查 M1 / L6）', () => {
  const sim = { sim: { kind: 'sim', url: 'http://sim:18900/v1', egress: false, auth: 'none' } };
  const plainCloud = { cloud: { kind: 'openai-compatible', url: 'http://172.30.10.50:18900/v1', egress: true, auth: 'none' } };
  const keyedHttp = { hosp: { kind: 'openai-compatible', url: 'http://10.0.0.5/v1', egress: false, auth: 'tenant' } };

  it('REQ-MOD-001 sim 监督与明文出域后端只在 compose-dev 形态', () => {
    for (const nodeEnv of [false, true]) {
      // Plain http on an egress or keyed backend: refused in every NODE_ENV outside compose-dev.
      expect(() => parseModelBackends(plainCloud, { production: nodeEnv, allowSim: false })).toThrow(/https/);
      expect(() => parseModelBackends(keyedHttp, { production: nodeEnv, allowSim: false })).toThrow(/https/);
      expect(parseModelBackends(plainCloud, { production: nodeEnv, allowSim: nodeEnv, deployment: 'compose-dev' }).size).toBe(1);
      const m = parseModelBackends(sim, { production: nodeEnv, allowSim: nodeEnv, deployment: 'compose-dev' });
      expect(() => parseSupervisorConfig({ backend: 'sim', model: 'sim-supervisor' }, m, { production: nodeEnv })).toThrow(/sim/);
      expect(parseSupervisorConfig({ backend: 'sim', model: 'sim-supervisor' }, m, { production: nodeEnv, deployment: 'compose-dev' }).backend).toBe('sim');
    }
  });

  it('REQ-MOD-001 生产环境设置 GULING_ALLOW_SIM_MODEL 拒绝启动', () => {
    expect(() => parseModelBackends(sim, { production: true, allowSim: true })).toThrow(/GULING_ALLOW_SIM_MODEL/);
    expect(() => serverModelBackends({ NODE_ENV: 'production', GULING_ALLOW_SIM_MODEL: '1', MODEL_BACKENDS_FILE: '/x.json' }, () => JSON.stringify(sim))).toThrow(/GULING_ALLOW_SIM_MODEL/);
    expect(serverModelBackends({ NODE_ENV: 'production', GULING_ALLOW_SIM_MODEL: '1', GULING_DEPLOYMENT: 'compose-dev', MODEL_BACKENDS_FILE: '/x.json' }, () => JSON.stringify(sim))!.size).toBe(1);
  });

  it('REQ-MOD-002 server 缺少后端配置拒绝启动', () => {
    expect(() => serverModelBackends({ NODE_ENV: 'production' }, () => '')).toThrow(/MODEL_BACKENDS_FILE/);
    expect(() => serverModelBackends({ NODE_ENV: 'production', GULING_DEPLOYMENT: 'compose-dev' }, () => '')).toThrow(/MODEL_BACKENDS_FILE/);
    // Development and tests without a file keep the spec 013 kind rule.
    expect(serverModelBackends({ NODE_ENV: 'test' }, () => '')).toBeUndefined();
  });
});

describe('原型期开发开关 GULING_DEV_DOMAIN_ONLY_EGRESS', () => {
  const devEnv = { GULING_DEPLOYMENT: 'compose-dev', GULING_DEV_BUILD: '1' };
  it('缺省关闭；只有 compose-dev 且开发构建时 1 才生效；其他形态或取值拒绝启动', () => {
    expect(parseDomainOnlyEgressOverride({})).toBe(false);
    expect(parseDomainOnlyEgressOverride({ ...devEnv })).toBe(false);
    expect(parseDomainOnlyEgressOverride({ ...devEnv, GULING_DEV_DOMAIN_ONLY_EGRESS: '' })).toBe(false);
    expect(parseDomainOnlyEgressOverride({ ...devEnv, GULING_DEV_DOMAIN_ONLY_EGRESS: '0' })).toBe(false);
    expect(parseDomainOnlyEgressOverride({ GULING_DEPLOYMENT: 'production', GULING_DEV_DOMAIN_ONLY_EGRESS: '0' })).toBe(false);
    expect(parseDomainOnlyEgressOverride({ ...devEnv, GULING_DEV_DOMAIN_ONLY_EGRESS: '1' })).toBe(true);
    for (const env of [
      { GULING_DEV_DOMAIN_ONLY_EGRESS: '1' },
      { GULING_DEPLOYMENT: 'production', GULING_DEV_BUILD: '1', GULING_DEV_DOMAIN_ONLY_EGRESS: '1' },
      { GULING_DEPLOYMENT: 'compose-dev', GULING_DEV_DOMAIN_ONLY_EGRESS: '1' },
      { GULING_DEPLOYMENT: 'Compose-Dev', GULING_DEV_BUILD: '1', GULING_DEV_DOMAIN_ONLY_EGRESS: '1' },
      { ...devEnv, GULING_DEV_DOMAIN_ONLY_EGRESS: 'true' },
      { ...devEnv, GULING_DEV_DOMAIN_ONLY_EGRESS: ' 1' },
    ]) expect(() => parseDomainOnlyEgressOverride(env)).toThrow(/GULING_DEV_DOMAIN_ONLY_EGRESS/);
  });
});
