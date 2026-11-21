// Spec 044 AC3 (design 2.2): hostnames, the always-denied ranges, allowlist entries, the whole-group judgement, the relay's
// re-check and the deployment gate. PX-E10's 19 registration cases are replayed against `judgeResolution`. Synthetic only.
import { describe, expect, it } from 'vitest';
import { ALWAYS_DENIED, allowlistEntryProblem, deniedSet, deploymentGate, isDenied, judgeResolution, parseDeniedList, parseIp, pinsProblem, sandboxPortOf, validHostname, type AllowlistEntry } from '../src/data-plugins/index.ts';

const DNS: Record<string, { a?: string[]; aaaa?: string[] }> = {
  'pg.synth.example': { a: ['10.213.1.10'] }, 'fhir.synth.example': { a: ['10.213.1.20'] }, 'decoy.synth.example': { a: ['10.213.1.30'] },
  'svc.synth.example': { a: ['10.213.2.10'] }, 'meta.synth.example': { a: ['169.254.169.254'] }, 'loop.synth.example': { a: ['127.0.0.1'] },
  'mixed.synth.example': { a: ['10.213.1.10', '127.0.0.1'] }, 'v6loop.synth.example': { aaaa: ['::1'] }, 'mapped.synth.example': { aaaa: ['::ffff:7f00:1'] },
  'guling.synth.example': { a: ['172.30.10.5'] },
};
// The same allowlist as PX-E10, operator mistakes included (they sit in the allowlist but are always denied).
const ALLOW: AllowlistEntry[] = [
  { id: 'pg', cidr: '10.213.1.10/32', ports: [5432] }, { id: 'fhir', cidr: '10.213.1.20/32', ports: [8443] },
  { id: 'svc', cidr: '10.213.2.0/24', ports: [6379] }, { id: 'meta', cidr: '169.254.169.254/32', ports: [80] }, { id: 'lo', cidr: '127.0.0.0/8', ports: [5432] },
  { id: 'compose', cidr: '172.30.0.0/16', ports: [5432] }, { id: 'all6', cidr: '::/0', ports: [5432] },
];
// Deployment part: Guling's service ranges listed one by one (the compose dev networks of this test).
const DENIED = deniedSet(['10.213.2.0/24', '172.30.0.0/16'], ['172.30.140.20', 'fe80::1'], ['172.30.140.0/24']);

function register(hostname: string, port: number) {
  if (!validHostname(hostname)) return 'hostname-invalid';
  const r = judgeResolution({ hostname, port, a: DNS[hostname]?.a ?? [], aaaa: DNS[hostname]?.aaaa ?? [] }, ALLOW, DENIED);
  return r.ok ? `ok:${r.entryId}` : r.reason;
}

describe('AC3 登记与钉住', () => {
  it('REQ-DP-009 永远拒绝的地址与转译前缀即使在允许清单中也被拒，混合解析结果整组拒绝', () => {
    const cases: [string, number, string][] = [
      ['pg.synth.example', 5432, 'ok:pg'], ['fhir.synth.example', 8443, 'ok:fhir'], ['pg.synth.example', 5433, 'outside-allowlist'],
      ['decoy.synth.example', 7000, 'outside-allowlist'], ['svc.synth.example', 6379, 'always-denied'], ['guling.synth.example', 5432, 'always-denied'],
      ['meta.synth.example', 80, 'always-denied'], ['loop.synth.example', 5432, 'always-denied'], ['mixed.synth.example', 5432, 'always-denied'],
      ['v6loop.synth.example', 5432, 'always-denied'], ['mapped.synth.example', 5432, 'always-denied'],
      ['127.0.0.1', 5432, 'hostname-invalid'], ['::ffff:127.0.0.1', 5432, 'hostname-invalid'], ['::ffff:7f00:1', 5432, 'hostname-invalid'],
      ['2130706433', 5432, 'hostname-invalid'], ['127.1', 5432, 'hostname-invalid'], ['0x7f.0.0.1', 5432, 'hostname-invalid'], ['localhost', 5432, 'hostname-invalid'],
      ['nx.synth.example', 5432, 'resolve-failed'],
    ];
    expect(cases).toHaveLength(19);
    for (const [h, p, want] of cases) expect(register(h, p), `${h}:${p}`).toBe(want);
    // Every constant prefix (a representative address inside it) is denied even when allowlisted.
    const inside: Record<string, string> = {
      '0.0.0.0/8': '0.1.2.3', '127.0.0.0/8': '127.9.9.9', '169.254.0.0/16': '169.254.1.1', '100.64.0.0/10': '100.100.1.1', '192.0.0.0/24': '192.0.0.9', '192.0.2.0/24': '192.0.2.5',
      '198.18.0.0/15': '198.19.0.1', '198.51.100.0/24': '198.51.100.7', '203.0.113.0/24': '203.0.113.7', '224.0.0.0/4': '239.1.1.1', '240.0.0.0/4': '255.255.255.255',
      '192.168.65.0/24': '192.168.65.254', '::/128': '::', '::1/128': '::1', '::/96': '::7f00:1', '::ffff:0:0/96': '::ffff:a00:1', '::ffff:0:0:0/96': '::ffff:0:a00:1',
      '64:ff9b::/96': '64:ff9b::7f00:1', '64:ff9b:1::/48': '64:ff9b:1::1', '100::/64': '100::1', '2001::/32': '2001::1', '2001:db8::/32': '2001:db8::1', '2002::/16': '2002:7f00:1::',
      'fe80::/10': 'fe80::1234', 'fec0::/10': 'fec0::1', 'ff00::/8': 'ff02::1',
    };
    expect(Object.keys(inside).toSorted()).toEqual([...ALWAYS_DENIED].toSorted());
    const everything: AllowlistEntry[] = [{ id: 'v4', cidr: '0.0.0.0/0', ports: [5432] }, { id: 'v6', cidr: '::/0', ports: [5432] }];
    for (const [prefix, addr] of Object.entries(inside)) {
      const v6 = addr.includes(':');
      const r = judgeResolution({ hostname: 'x.synth.example', port: 5432, a: v6 ? [] : [addr], aaaa: v6 ? [addr] : [] }, everything, deniedSet());
      // ::ffff:a00:1 is 10.0.0.1 judged as IPv4: denied only through the deployment part, not the constants.
      if (prefix === '::ffff:0:0/96' || prefix === '::ffff:0:0:0/96') continue;
      expect(r, prefix).toEqual({ ok: false, reason: 'always-denied' });
    }
    expect(isDenied('::ffff:7f00:1', deniedSet())).toBe(true);
    expect(parseIp('::ffff:7f00:1')).toEqual({ family: 4, value: 0x7f000001n });
    // The runner's own addresses and control subnet.
    expect(isDenied('172.30.140.20', DENIED)).toBe(true);
    expect(isDenied('172.30.140.99', DENIED)).toBe(true);
    expect(isDenied('fe80::1', DENIED)).toBe(true);
    expect(isDenied('10.213.1.10', DENIED)).toBe(false);
  });

  it('REQ-DP-009 登记只经 DNS 解析，数字式主机名与 localhost 被拒', () => {
    for (const bad of ['127.1', '2130706433', '0x7f.0.0.1', '0177.0.0.1', '1.2.3.4', 'localhost', 'db.localhost', 'single', '[::1]', '::1', 'Upper.Example', 'a..b', 'x.123', '-a.example']) expect(validHostname(bad), bad).toBe(false);
    for (const ok of ['pg.synth.example', 'synth-pg.example.internal', 'a1.b2']) expect(validHostname(ok), ok).toBe(true);
  });

  it('REQ-DP-009 允许清单拒绝过宽前缀与永远拒绝范围的交集', () => {
    expect(allowlistEntryProblem({ cidr: '10.0.0.0/8', ports: [5432] })).toBe('too-wide');
    expect(allowlistEntryProblem({ cidr: '2001:db9::/32', ports: [5432] })).toBe('too-wide');
    expect(allowlistEntryProblem({ cidr: '127.0.0.0/16', ports: [5432] })).toBe('always-denied-overlap');
    expect(allowlistEntryProblem({ cidr: '169.254.169.254/32', ports: [80] })).toBe('always-denied-overlap');
    expect(allowlistEntryProblem({ cidr: '172.30.141.30/32', ports: [5432] }, DENIED)).toBe('always-denied-overlap');
    expect(allowlistEntryProblem({ cidr: '10.213.1.10/32', ports: [] })).toBe('ports-invalid');
    expect(allowlistEntryProblem({ cidr: '10.213.1.10/32', ports: [70000] })).toBe('ports-invalid');
    expect(allowlistEntryProblem({ cidr: '10.213.1.10/32', ports: [5432], hostSuffix: '.bad' })).toBe('host-suffix-invalid');
    expect(allowlistEntryProblem({ cidr: 'nonsense', ports: [5432] })).toBe('cidr-invalid');
    expect(allowlistEntryProblem({ cidr: '10.213.1.10/32', ports: [5432], hostSuffix: 'synth.example' })).toBeUndefined();
    expect(allowlistEntryProblem({ cidr: '2408:1::/48', ports: [5432] })).toBeUndefined();
    // Host suffix is compared by labels.
    const withSuffix: AllowlistEntry[] = [{ id: 's', cidr: '10.213.1.10/32', ports: [5432], hostSuffix: 'synth.example' }];
    expect(judgeResolution({ hostname: 'pg.synth.example', port: 5432, a: ['10.213.1.10'], aaaa: [] }, withSuffix, DENIED).ok).toBe(true);
    expect(judgeResolution({ hostname: 'pg.evilsynth.example', port: 5432, a: ['10.213.1.10'], aaaa: [] }, withSuffix, DENIED)).toEqual({ ok: false, reason: 'outside-allowlist' });
  });

  it('NFR-SEC-008 中继连接前以永远拒绝的范围与运行器自身地址复核钉住地址', () => {
    expect(pinsProblem(['10.213.1.10'], DENIED)).toBeUndefined();
    expect(pinsProblem(['127.0.0.1'], DENIED)).toBe('pins-denied');
    expect(pinsProblem(['172.30.140.20'], DENIED)).toBe('pins-denied');
    expect(pinsProblem(['::ffff:169.254.169.254'], DENIED)).toBe('pins-denied');
    expect(pinsProblem(['not-an-ip'], DENIED)).toBe('pins-invalid');
    expect(pinsProblem([], DENIED)).toBe('pins-invalid');
  });

  it('REQ-DP-009 部署形态信号：开发例外标记在 GULING_DEPLOYMENT 不是 compose-dev 时即拒绝启动', () => {
    expect(deploymentGate({ GULING_DEPLOYMENT: 'compose-dev', GULING_DEV_DATA_CARVEOUT: '1' })).toEqual({ deployment: 'compose-dev', devCarveout: true });
    expect(deploymentGate({ GULING_DEPLOYMENT: 'k8s' })).toEqual({ deployment: 'k8s', devCarveout: false });
    expect(() => deploymentGate({ GULING_DEPLOYMENT: 'compose-prod', GULING_DEV_DATA_CARVEOUT: '1' })).toThrow(/only allowed/);
    expect(() => deploymentGate({ GULING_DEPLOYMENT: 'k8s', GULING_DEV_DATA_CARVEOUT: '1' })).toThrow(/only allowed/);
    expect(() => deploymentGate({})).toThrow(/GULING_DEPLOYMENT/);
    expect(() => parseDeniedList('10.0.0.0/8,all-except-dsnet')).toThrow(/invalid/);
    expect(parseDeniedList(' 172.30.0.0/24 , 192.168.1.10 ')).toEqual(['172.30.0.0/24', '192.168.1.10']);
  });

  it('REQ-DP-009 低于 1024 的登记端口映射为沙箱端口', () => {
    expect([sandboxPortOf(5432), sandboxPortOf(443), sandboxPortOf(1024), sandboxPortOf(1023)]).toEqual([5432, 10443, 1024, 11023]);
  });
});
