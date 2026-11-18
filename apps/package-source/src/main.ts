#!/usr/bin/env node
// Package source entry point (spec 040 design 5.1). Composition root: configuration, the fixture archive store (checked
// against the repository manifest), the database view authorisation, the host registry, the Valkey nonce store (own ACL
// user) and one listener per personal network address. Every configuration or store error refuses to start.
import { Database, PgHostRegistry, PgPkgViewAuth } from '@guling/db';
import { CachedHostRegistry, ValkeyNonceStore } from '@guling/relay-stamp';
import { packageSourceConfig, type PackageSourceConfig } from './config.ts';
import { listenPackageSource, type Listening } from './server.ts';
import { FixtureArchiveStore } from './store.ts';

const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...e }));
let cfg: PackageSourceConfig;
let store: FixtureArchiveStore;
try {
  cfg = packageSourceConfig(process.env);
  store = new FixtureArchiveStore(cfg.fixtureDir, cfg.fixtureManifest, cfg.profile);
} catch (error) {
  console.error(String((error as Error).message));
  process.exit(1);
}
const db = new Database({ appUrl: cfg.databaseUrl, maxConnections: 4 });
try {
  await db.platformQuery('select 1', []);
} catch (error) {
  log({ level: 'fatal', event: 'package-source.database-unavailable', code: (error as { code?: string }).code });
  process.exit(1);
}
const registry = new CachedHostRegistry(new PgHostRegistry(db));
const nonces = new ValkeyNonceStore({ ...cfg.valkey, keyPrefix: 'pkgstamp' });
const auth = new PgPkgViewAuth(db);
const listeners: Listening[] = [];
for (const host of cfg.bind) listeners.push(await listenPackageSource({ host, port: cfg.port, tls: cfg.tls, hosts: cfg.hosts, registry, nonces, auth, store, prepareTimeoutMs: cfg.prepareTimeoutMs, log }));
log({ event: 'package-source.ready', urls: listeners.map((l) => l.url), archives: store.size(), profile: cfg.profile });
const shutdown = () => void Promise.all(listeners.map((l) => l.close())).then(() => db.close()).then(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
