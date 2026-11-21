// Every path is anchored at the repository root: `pnpm --filter @guling/e2e exec` runs in e2e/, and
// Playwright resolves relative paths against the config file's directory (spec 008 design).
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from '../../tools/stack/src/env.ts';

export const ROOT = resolve(import.meta.dirname, '../..');
export const OUTPUT_DIR = resolve(ROOT, '.data/e2e/results');
export const FIXTURE_FILE = resolve(ROOT, '.data/e2e-fixture.json');
export const BOOTSTRAP_SCRIPT = resolve(ROOT, 'apps/server/src/bootstrap.ts');

/** Only EDGE_PORT is read from the compose env file; no secret is touched here. */
export function edgePort(): string {
  const file = resolve(ROOT, 'deploy/compose/.env');
  const env = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  return process.env.EDGE_PORT ?? env.EDGE_PORT ?? '18080';
}

export const baseURL = () => `http://127.0.0.1:${edgePort()}`;

export interface Account {
  login: string;
  password: string;
  displayName: string;
}

export interface Fixture {
  tenantCode: string;
  spaceName: string;
  admin: Account;
  doctor: Account;
  auditor: Account;
  /** Spec 042: the second tenant admin (market reviewer) and the bootstrap admin (platform admin: vulnerability database record). */
  admin2: Account & { id: string };
  root: Account;
  /** Spec 042: the member of the workbench suite (plugins installed for this member only). */
  wbuser: Account;
  /** Spec 045: the space owner of the run's space, a second platform admin (granted through the owner connection, cleared by global-teardown), the space id and root's member id. */
  owner?: Account & { id: string };
  padmin2?: Account & { id: string };
  spaceId?: string;
  rootId?: string;
  admin2Id?: string;
  adminId?: string;
}

export function readFixture(): Fixture {
  return JSON.parse(readFileSync(FIXTURE_FILE, 'utf8')) as Fixture;
}
