// Spec 027 AC2: data sources and tenant bindings.
import { describe, expect, it } from 'vitest';
import { parseBindings } from '../src/bindings.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const syn = (name: string, ds: string) => ({ name, synthetic: true, host: '172.30.70.10', port: 5432, database: `lake_${ds}`, schema: `svc_${ds}`, tls: null, roles: { L1: `lake_${ds}_r1`, L2: `lake_${ds}_r2`, L3: `lake_${ds}_r3` } });
const real = { name: 'hosp-lake', synthetic: false, host: 'lake.example.internal', port: 5432, database: 'lake', schema: 'svc_cardio', tls: { caFile: '/etc/lake/ca.pem', servername: 'lake.example.internal' }, roles: { L1: 'cardio_r1', L2: 'cardio_r2' } };
const parse = (sources: unknown[], tenants: unknown[], allow = true) => parseBindings(JSON.stringify(sources), JSON.stringify(tenants), allow);

describe('REQ-TEN-006 非合成数据源只能使用 none 范围模式', () => {
  it('non-synthetic: none only, one tenant only', () => {
    expect(parse([real], [{ tenant: A, source: 'hosp-lake' }], false).bindingFor(A)).toMatchObject({ rowScope: 'none', source: { name: 'hosp-lake' } });
    expect(() => parse([real], [{ tenant: A, source: 'hosp-lake', rowScope: 'space-only' }], false)).toThrow(/only for synthetic/);
    expect(() => parse([real], [{ tenant: A, source: 'hosp-lake', rowScope: 'synthetic-team' }], false)).toThrow(/only for synthetic/);
    expect(() => parse([real], [{ tenant: A, source: 'hosp-lake' }, { tenant: B, source: 'hosp-lake' }], false)).toThrow(/one tenant/);
  });

  it('synthetic: space-only and synthetic-team allowed; exact binding before the wildcard; unbound is undefined', () => {
    const b = parse([syn('synthetic-demo1', 'demo1'), syn('synthetic-demo2', 'demo2')], [{ tenant: '*', source: 'synthetic-demo1', rowScope: 'synthetic-team' }, { tenant: B, source: 'synthetic-demo2', rowScope: 'space-only' }]);
    expect(b.bindingFor(A)).toMatchObject({ source: { name: 'synthetic-demo1' }, rowScope: 'synthetic-team' });
    expect(b.bindingFor(B)).toMatchObject({ source: { name: 'synthetic-demo2' }, rowScope: 'space-only' });
    expect(parse([syn('synthetic-demo1', 'demo1')], [{ tenant: B, source: 'synthetic-demo1' }]).bindingFor(A)).toBeUndefined();
  });

  it('roles are never shared between sources; bad shapes refuse', () => {
    const shared = { ...syn('synthetic-demo2', 'demo2'), database: 'lake_demo1', roles: syn('x', 'demo1').roles };
    expect(() => parse([syn('synthetic-demo1', 'demo1'), shared], [])).toThrow(/shared/);
    expect(() => parse([{ ...real, schema: 'public' }], [], false)).toThrow(/schema/);
    expect(() => parse([{ ...real, extra: 1 }], [], false)).toThrow(/unknown key/);
    expect(() => parse([real], [{ tenant: 'acme', source: 'hosp-lake' }], false)).toThrow(/uuid/);
  });
});

describe('NFR-SEC-003 未允许时合成数据源与通配绑定拒绝启动', () => {
  it('synthetic sources and the wildcard need LAKE_ALLOW_SYNTHETIC=1; the wildcard binds synthetic sources only', () => {
    expect(() => parse([syn('synthetic-demo1', 'demo1')], [], false)).toThrow(/LAKE_ALLOW_SYNTHETIC/);
    expect(() => parse([real], [{ tenant: '*', source: 'hosp-lake' }], false)).toThrow(/wildcard/);
    expect(() => parse([real], [{ tenant: '*', source: 'hosp-lake' }], true)).toThrow(/wildcard/);
    expect(() => parse([syn('synthetic-demo1', 'demo1')], [{ tenant: '*', source: 'synthetic-demo1' }, { tenant: '*', source: 'synthetic-demo1' }])).toThrow(/once/);
  });
});
