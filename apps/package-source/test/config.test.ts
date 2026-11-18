// Spec 040 AC20: the fixture store is enabled only with PLUGIN_FIXTURES_ENABLED=1 outside production; configuration
// errors refuse to start; listeners bind only personal network addresses.
import { describe, expect, it } from 'vitest';
import { ConfigError, packageSourceConfig } from '../src/config.ts';

const files: Record<string, string> = {
  '/m.json': JSON.stringify({ v: 1, hosts: [{ id: 'runtime-dsh-p1', network: 'kernel-p1' }, { id: 'runtime-dsh-p2', network: 'kernel-p2' }] }),
  '/ca': 'CA', '/cert': 'CERT', '/key': 'KEY', '/fixtures.json': '{}', '/vk': 'pw\n', '/db': 'postgres://guling_pkgsrc:pw@postgres:5432/guling\n',
};
const read = (p: string) => {
  if (!(p in files)) throw new Error(`no ${p}`);
  return files[p]!;
};
const base = {
  PACKAGE_SOURCE_STORE: 'fixtures', PLUGIN_FIXTURES_ENABLED: '1', PERSONAL_ALLOW_DEV_FORM: '1', NODE_ENV: 'development', PACKAGE_SOURCE_HOSTS: '172.30.22.50,172.30.23.50', PERSONAL_HOSTS_MANIFEST: '/m.json', PERSONAL_HOSTS: 'runtime-dsh-p1,runtime-dsh-p2',
  VALKEY_URL: 'redis://valkey:6379', VALKEY_PKGSTAMP_PASSWORD_FILE: '/vk', DATABASE_URL_PKGSRC_FILE: '/db', PERSONAL_TLS_CA_FILE: '/ca', PERSONAL_TLS_CERT_FILE: '/cert', PERSONAL_TLS_KEY_FILE: '/key',
  PACKAGE_SOURCE_FIXTURE_DIR: '/fx', PLUGIN_FIXTURE_MANIFEST: '/fixtures.json',
};

describe('REQ-KER-011 包源配置（规格 040 AC20）', () => {
  it('REQ-KER-011 未显式开启或生产配置下夹具来源拒绝启用', () => {
    expect(packageSourceConfig(base, read)).toMatchObject({ port: 8095, profile: 'default', valkey: { user: 'pkgstamp', password: 'pw' } });
    expect(() => packageSourceConfig({ ...base, PLUGIN_FIXTURES_ENABLED: undefined }, read)).toThrow(ConfigError);
    expect(() => packageSourceConfig({ ...base, PLUGIN_FIXTURES_ENABLED: 'true' }, read)).toThrow(/PLUGIN_FIXTURES_ENABLED/);
    expect(() => packageSourceConfig({ ...base, NODE_ENV: 'production' }, read)).toThrow(/production/);
    // Security review M2: also only in the explicitly enabled development form.
    expect(() => packageSourceConfig({ ...base, PERSONAL_ALLOW_DEV_FORM: undefined }, read)).toThrow(/PERSONAL_ALLOW_DEV_FORM/);
    expect(() => packageSourceConfig({ ...base, PACKAGE_SOURCE_STORE: 'database' }, read)).toThrow(/db, db\+fixtures or fixtures/);
  });

  it('REQ-KER-011 清单无法读取或缺配置即启动失败', () => {
    for (const k of ['PACKAGE_SOURCE_FIXTURE_DIR', 'PLUGIN_FIXTURE_MANIFEST', 'PERSONAL_TLS_CA_FILE', 'VALKEY_URL', 'PERSONAL_HOSTS']) expect(() => packageSourceConfig({ ...base, [k]: undefined }, read), k).toThrow();
    expect(() => packageSourceConfig({ ...base, PLUGIN_FIXTURE_MANIFEST: '/missing' }, read)).toThrow();
    expect(() => packageSourceConfig({ ...base, PERSONAL_HOSTS: 'runtime-dsh-p1' }, read)).toThrow(/manifest/);
    expect(() => packageSourceConfig({ ...base, DATABASE_URL_PKGSRC_FILE: undefined, DATABASE_URL_PKGSRC: 'postgres://guling_app@postgres/guling' }, read)).toThrow(/guling_pkgsrc/);
    expect(() => packageSourceConfig({ ...base, PERSONAL_PREPARE_TIMEOUT_MS: '1000' }, read)).toThrow(/30000/);
  });

  it('REQ-EGR-005 只绑定 kernel-p* 地址', () => {
    for (const bad of ['0.0.0.0', '127.0.0.1', '172.30.10.50', '172.30.20.50', '::', 'package-source']) expect(() => packageSourceConfig({ ...base, PACKAGE_SOURCE_HOSTS: bad }, read), bad).toThrow(/personal network/);
    expect(packageSourceConfig({ ...base, PACKAGE_SOURCE_HOSTS: '172.30.24.50' }, read).bind).toEqual(['172.30.24.50']);
  });
});

describe('REQ-EGR-005 存储类别（规格 041 AC17）', () => {
  const prod = { ...base, PACKAGE_SOURCE_STORE: undefined, PLUGIN_FIXTURES_ENABLED: undefined, PERSONAL_ALLOW_DEV_FORM: undefined, NODE_ENV: 'production', PACKAGE_SOURCE_FIXTURE_DIR: undefined, PLUGIN_FIXTURE_MANIFEST: undefined };
  it('REQ-EGR-005 缺省与生产只用数据库存储，夹具只在开发形态与数据库组合', () => {
    expect(packageSourceConfig(prod, read)).toMatchObject({ store: 'db', fixtureDir: '', cacheMiB: 256 });
    expect(packageSourceConfig({ ...prod, PACKAGE_SOURCE_STORE: 'db' }, read).store).toBe('db');
    for (const kind of ['db+fixtures', 'fixtures']) expect(() => packageSourceConfig({ ...prod, PACKAGE_SOURCE_STORE: kind }, read), kind).toThrow(ConfigError);
    expect(packageSourceConfig({ ...base, PACKAGE_SOURCE_STORE: 'db+fixtures' }, read)).toMatchObject({ store: 'db+fixtures', fixtureDir: '/fx' });
    expect(() => packageSourceConfig({ ...prod, PACKAGE_SOURCE_CACHE_MB: '4096' }, read)).toThrow(/16–2048/);
  });
});
