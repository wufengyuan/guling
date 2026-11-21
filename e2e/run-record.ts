// Spec 045 AC16 (design 5.3, security M3): end-to-end runs grant `platform_admin` to synthetic accounts; every grant is
// recorded first (`.tmp/e2e-runs/<run>.json`, ignored by git), interrupted runs are swept at the next start, and the run
// clears its own grants at the end — a failing cleanup fails the run. Only synthetic accounts are ever touched: members
// of tenants recorded by a run or of synthetic e2e tenants (`e2e-` + 8 hex), and member ids a run recorded.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Database } from '@guling/db';

export const RUNS_DIR = resolve(import.meta.dirname, '..', '.tmp', 'e2e-runs');
/** Tenant codes of the browser suite's synthetic tenants (global-setup). */
export const E2E_TENANT = /^e2e-[0-9a-f]{8}$/;
/** Spec 045 (security review L2): the only tenant codes a run record may name (browser `e2e-`, market `mk-`). */
export const RUN_TENANT = /^(e2e|mk)-[0-9a-f]{8}$/;
const RUN_ID = /^(browser|market)-\d{10,16}-[0-9a-f]{6}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface RunRecord {
  runId: string;
  suite: 'browser' | 'market';
  startedAt: string;
  /** Tenants created by the run (codes are written before the tenant exists, so a crash in between is still covered). */
  tenantCodes: string[];
  /** Members the run granted (or will grant) `platform_admin`. */
  memberIds: string[];
  /** Disable the run's tenants at the end (browser suite: one fresh tenant per run). */
  disableTenants: boolean;
}

const fileOf = (runId: string) => join(RUNS_DIR, `${runId}.json`);

export function openRun(suite: RunRecord['suite'], disableTenants: boolean): RunRecord {
  mkdirSync(RUNS_DIR, { recursive: true });
  const r: RunRecord = { runId: `${suite}-${Date.now()}-${randomBytes(3).toString('hex')}`, suite, startedAt: new Date().toISOString(), tenantCodes: [], memberIds: [], disableTenants };
  writeRun(r);
  return r;
}

export function writeRun(r: RunRecord): void {
  writeFileSync(fileOf(r.runId), JSON.stringify(r, null, 2), { mode: 0o600 });
}

/** Records before granting: call this, then create the tenant or set the flag. */
export function remember(r: RunRecord, o: { tenantCode?: string; memberId?: string }): void {
  if (o.tenantCode !== undefined && !r.tenantCodes.includes(o.tenantCode)) r.tenantCodes.push(o.tenantCode);
  if (o.memberId !== undefined && !r.memberIds.includes(o.memberId)) r.memberIds.push(o.memberId);
  writeRun(r);
}

/**
 * Spec 045 (security review L2): a run record is used only in its exact shape — run id, suite, ISO start time, tenant codes
 * matching `RUN_TENANT`, member ids that are UUIDs, a boolean — and nothing else (unknown keys refused). Anything else is
 * refused (thrown), never partially applied.
 */
const bad = (why: string): never => {
  throw new Error(`端到端运行记录不合规（${why}），拒绝处理；请人工核对 ${RUNS_DIR}`);
};
export function validRunRecord(v: unknown): RunRecord {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return bad('not an object');
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).toSorted();
  if (JSON.stringify(keys) !== JSON.stringify(['disableTenants', 'memberIds', 'runId', 'startedAt', 'suite', 'tenantCodes'])) bad('keys');
  if (typeof o.runId !== 'string' || !RUN_ID.test(o.runId)) bad('runId');
  if (o.suite !== 'browser' && o.suite !== 'market') bad('suite');
  if (!(o.runId as string).startsWith(`${o.suite as string}-`)) bad('runId suite');
  if (typeof o.startedAt !== 'string' || Number.isNaN(Date.parse(o.startedAt))) bad('startedAt');
  if (!Array.isArray(o.tenantCodes) || o.tenantCodes.length > 16 || !o.tenantCodes.every((c) => typeof c === 'string' && RUN_TENANT.test(c))) bad('tenantCodes');
  if (!Array.isArray(o.memberIds) || o.memberIds.length > 64 || !o.memberIds.every((m) => typeof m === 'string' && UUID_RE.test(m))) bad('memberIds');
  if (typeof o.disableTenants !== 'boolean') bad('disableTenants');
  return o as unknown as RunRecord;
}

/** Revokes the run's platform admins (recorded members and every member of its tenants); optionally disables its tenants. */
export async function clearRun(owner: Database, record: RunRecord): Promise<{ revoked: number; disabled: number }> {
  const r = validRunRecord(record);
  return owner.withOwner(async (tx) => {
    const revoked = await tx.query(
      `update members set platform_admin = false where platform_admin and (id = any($1::uuid[]) or tenant_id in (select id from tenants where code = any($2::text[])))`,
      [r.memberIds, r.tenantCodes]);
    const disabled = r.disableTenants ? await tx.query("update tenants set status = 'disabled' where code = any($1::text[]) and status <> 'disabled'", [r.tenantCodes]) : { rowCount: 0 };
    return { revoked: revoked.rowCount ?? 0, disabled: disabled.rowCount ?? 0 };
  });
}

export function closeRunFile(r: RunRecord): void {
  rmSync(fileOf(r.runId), { force: true });
}

/**
 * Start-of-run sweep: every recorded run of the suite that is not the current one (an interrupted run) is cleared; for the
 * browser suite, platform admins left in any synthetic e2e tenant (by code) are revoked and those tenants disabled.
 */
export async function sweepStale(owner: Database, current: RunRecord): Promise<{ runs: number; revoked: number }> {
  let runs = 0;
  let revoked = 0;
  for (const f of readdirSync(RUNS_DIR)) {
    if (!f.endsWith('.json') || f === `${current.runId}.json`) continue;
    const r = validRunRecord(JSON.parse(readFileSync(join(RUNS_DIR, f), 'utf8')));
    if (r.suite !== current.suite) continue;
    revoked += (await clearRun(owner, r)).revoked;
    closeRunFile(r);
    runs++;
  }
  if (current.suite === 'browser') {
    revoked += await owner.withOwner(async (tx) => {
      const n = (await tx.query("update members set platform_admin = false where platform_admin and tenant_id in (select id from tenants where code ~ '^e2e-[0-9a-f]{8}$' and not (code = any($1::text[])))", [current.tenantCodes])).rowCount ?? 0;
      await tx.query("update tenants set status = 'disabled' where code ~ '^e2e-[0-9a-f]{8}$' and status <> 'disabled' and not (code = any($1::text[]))", [current.tenantCodes]);
      return n;
    });
  }
  return { runs, revoked };
}

/** The current browser run (global-setup writes it; global-teardown clears it). */
export function currentBrowserRun(): RunRecord | undefined {
  const file = join(RUNS_DIR, 'browser-current');
  try {
    const runId = readFileSync(file, 'utf8').trim();
    if (!RUN_ID.test(runId)) return undefined;
    return validRunRecord(JSON.parse(readFileSync(fileOf(runId), 'utf8')));
  } catch {
    return undefined;
  }
}
export function setCurrentBrowserRun(r: RunRecord | undefined): void {
  const file = join(RUNS_DIR, 'browser-current');
  if (r === undefined) rmSync(file, { force: true });
  else writeFileSync(file, r.runId, { mode: 0o600 });
}
