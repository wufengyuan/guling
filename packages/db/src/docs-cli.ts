#!/usr/bin/env node
// pnpm db:docs — generates the data dictionary with tbls (container) from the compose database and records
// the migrations hash so docs-gate can tell whether the dictionary is stale (ADR-0008).
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { migrationsHash } from './migrate.ts';

const root = resolve(import.meta.dirname, '../../..');
const out = resolve(root, 'docs/05-database/generated');
const env = Object.fromEntries(
  readFileSync(resolve(root, 'deploy/compose/.env'), 'utf8')
    .split('\n')
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
mkdirSync(out, { recursive: true });
writeFileSync(
  resolve(out, '.tbls.yml'),
  ['format:', '  adjust: true', 'exclude:', '  - schema_migrations', 'er:', '  format: svg', ''].join('\n'),
);
const dsn = `postgres://guling_owner:${encodeURIComponent(env.PG_OWNER_PASSWORD ?? '')}@postgres:5432/guling?sslmode=disable`;
const r = spawnSync(
  'docker',
  ['run', '--rm', '--network', 'guling_app', '--ip', '172.30.10.15', '-v', `${out}:/work`, '-w', '/work', '-e', `TBLS_DSN=${dsn}`, '-e', 'TBLS_DOC_PATH=/work', 'ghcr.io/k1low/tbls:v1.85.0', 'doc', '--config', '/work/.tbls.yml', '--rm-dist'],
  { stdio: ['ignore', 'inherit', 'inherit'] },
);
if (r.status !== 0) process.exit(r.status ?? 1);
writeFileSync(resolve(out, '.source-hash'), `${migrationsHash()}\n`);
console.log('数据字典已更新：docs/05-database/generated/');
