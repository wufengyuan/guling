// Package source configuration (spec 040 design "配置", AC20; spec 041 AC17). PACKAGE_SOURCE_STORE: `db` (default, the
// only production value), `db+fixtures` (development compose) or `fixtures` (9.2 unit tests); the two with fixtures only
// when PLUGIN_FIXTURES_ENABLED=1, PERSONAL_ALLOW_DEV_FORM=1 and NODE_ENV is not production. Anything missing or
// inconsistent refuses to start.
import { readFileSync } from 'node:fs';
import { assertManifestMatches, hostClassIn, parseManifest } from '@guling/relay-stamp';

export interface PackageSourceConfig {
  bind: string[];
  port: number;
  hosts: Set<string>;
  tls: { ca: string; cert: string; key: string };
  valkey: { host: string; port: number; user: 'pkgstamp'; password: string };
  databaseUrl: string;
  store: 'db' | 'db+fixtures' | 'fixtures';
  /** Only with a fixture store. */
  fixtureDir: string;
  fixtureManifest: string;
  profile: 'default' | 'isolation';
  cacheMiB: number;
  prepareTimeoutMs: number;
  /** Spec 043 AC2 / AC5: authoring listeners (kernel-pn1, 172.30.26.0/24) and their only clients (manifest class personal-nonprod). */
  authorBind: string[];
  authorHosts: Set<string>;
  authorRpm: number;
}

export class ConfigError extends Error {}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function packageSourceConfig(env: NodeJS.ProcessEnv, read: (path: string) => string = (p) => readFileSync(p, 'utf8')): PackageSourceConfig {
  const need = (name: string): string => {
    const v = env[name];
    if (v === undefined || v === '') throw new ConfigError(`${name} is required`);
    return v;
  };
  const store = env.PACKAGE_SOURCE_STORE ?? 'db';
  if (store !== 'db' && store !== 'db+fixtures' && store !== 'fixtures') throw new ConfigError('PACKAGE_SOURCE_STORE must be db, db+fixtures or fixtures');
  const fixtures = store !== 'db';
  if (fixtures) {
    if (env.PLUGIN_FIXTURES_ENABLED !== '1') throw new ConfigError('the fixture store needs PLUGIN_FIXTURES_ENABLED=1 (development only)');
    if (env.NODE_ENV === 'production') throw new ConfigError('the fixture store is refused when NODE_ENV=production');
    // Security review M2: like the server, only in the explicitly enabled development form.
    if (env.PERSONAL_ALLOW_DEV_FORM !== '1') throw new ConfigError('the fixture store needs PERSONAL_ALLOW_DEV_FORM=1 (development form only)');
  }
  const cacheMiB = Number(env.PACKAGE_SOURCE_CACHE_MB ?? 256);
  if (!Number.isInteger(cacheMiB) || cacheMiB < 16 || cacheMiB > 2048) throw new ConfigError('PACKAGE_SOURCE_CACHE_MB must be 16–2048');
  const bind = need('PACKAGE_SOURCE_HOSTS').split(',').map((s) => s.trim()).filter(Boolean);
  // Only the fixed personal network addresses: never a wildcard, loopback or any address outside 172.30.22–24.0/24 (kernel-p*).
  for (const a of bind) {
    const m = IPV4.exec(a);
    if (!m || m[1] !== '172' || m[2] !== '30' || !['22', '23', '24'].includes(m[3]!) || Number(m[4]) < 1 || Number(m[4]) > 254) throw new ConfigError(`PACKAGE_SOURCE_HOSTS: ${a} is not a personal network address`);
  }
  if (bind.length === 0) throw new ConfigError('PACKAGE_SOURCE_HOSTS is required');
  const port = Number(env.PACKAGE_SOURCE_PORT ?? 8095);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new ConfigError('PACKAGE_SOURCE_PORT invalid');
  const manifest = parseManifest(read(need('PERSONAL_HOSTS_MANIFEST')));
  const allHosts = need('PERSONAL_HOSTS').split(',').map((s) => s.trim()).filter(Boolean);
  assertManifestMatches(manifest, allHosts, 'PERSONAL_HOSTS');
  // Spec 043 AC2: each listener class accepts only its own host class (personal ↔ kernel-p*, personal-nonprod ↔ kernel-pn1).
  const hosts = allHosts.filter((h) => hostClassIn(manifest, h) === 'personal');
  const authorHosts = allHosts.filter((h) => hostClassIn(manifest, h) === 'personal-nonprod');
  const authorBind = (env.PACKAGE_SOURCE_AUTHOR_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const a of authorBind) {
    const m = IPV4.exec(a);
    if (!m || m[1] !== '172' || m[2] !== '30' || m[3] !== '26' || Number(m[4]) < 1 || Number(m[4]) > 254) throw new ConfigError(`PACKAGE_SOURCE_AUTHOR_HOSTS: ${a} is not a non-production personal network address`);
  }
  if (authorBind.length > 0 && authorHosts.length === 0) throw new ConfigError('PACKAGE_SOURCE_AUTHOR_HOSTS needs a personal-nonprod host in the manifest');
  const authorRpm = Number(env.PACKAGE_SOURCE_AUTHOR_RPM ?? 600);
  if (!Number.isInteger(authorRpm) || authorRpm < 60 || authorRpm > 6000) throw new ConfigError('PACKAGE_SOURCE_AUTHOR_RPM must be 60–6000');
  const url = new URL(need('VALKEY_URL'));
  if (url.protocol !== 'redis:' || url.hostname === '') throw new ConfigError('VALKEY_URL must be redis://<host>:<port>');
  const password = env.VALKEY_PKGSTAMP_PASSWORD_FILE ? read(env.VALKEY_PKGSTAMP_PASSWORD_FILE).trim() : need('VALKEY_PKGSTAMP_PASSWORD');
  const databaseUrl = env.DATABASE_URL_PKGSRC_FILE ? read(env.DATABASE_URL_PKGSRC_FILE).trim() : need('DATABASE_URL_PKGSRC');
  if (!/^postgres:\/\/guling_pkgsrc(:[^@]+)?@[^:/]+(:\d+)?\/guling$/.test(databaseUrl)) throw new ConfigError('DATABASE_URL_PKGSRC must connect as guling_pkgsrc');
  const timeout = Number(env.PERSONAL_PREPARE_TIMEOUT_MS ?? 120_000);
  if (!Number.isInteger(timeout) || timeout < 30_000 || timeout > 600_000) throw new ConfigError('PERSONAL_PREPARE_TIMEOUT_MS must be 30000–600000');
  const profile = env.PACKAGE_SOURCE_PROFILE ?? 'default';
  if (profile !== 'default' && profile !== 'isolation') throw new ConfigError('PACKAGE_SOURCE_PROFILE must be default or isolation');
  return {
    bind,
    port,
    hosts: new Set(hosts),
    tls: { ca: read(need('PERSONAL_TLS_CA_FILE')), cert: read(need('PERSONAL_TLS_CERT_FILE')), key: read(need('PERSONAL_TLS_KEY_FILE')) },
    valkey: { host: url.hostname, port: Number(url.port || 6379), user: 'pkgstamp', password },
    databaseUrl,
    store,
    fixtureDir: fixtures ? need('PACKAGE_SOURCE_FIXTURE_DIR') : '',
    fixtureManifest: fixtures ? read(need('PLUGIN_FIXTURE_MANIFEST')) : '',
    profile,
    cacheMiB,
    prepareTimeoutMs: timeout,
    authorBind,
    authorHosts: new Set(authorHosts),
    authorRpm,
  };
}
