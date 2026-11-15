// DEK maintenance loop (spec 020 "维护任务"): at start (before reporting healthy) and every 10 minutes, for every tenant —
// disabled ones included, the backfill needs their current versions. One tenant failing never stops the others.
import type { TenantKeyring } from './keyring.ts';

export interface BackfillIdentityState {
  canLogin: boolean;
  hbaRule: boolean;
  windowUntil: Date | null;
}

export interface DekMaintenanceOptions {
  keyring: TenantKeyring;
  tenants: () => Promise<string[]>;
  log: (e: Record<string, unknown>) => void;
  /** Server only (M3): the one-off backfill identity must not exist outside its declared window. */
  backfillIdentity?: () => Promise<BackfillIdentityState>;
  now?: () => Date;
}

export async function runDekMaintenance(o: DekMaintenanceOptions): Promise<{ tenants: number; failed: number }> {
  let failed = 0;
  const ids = await o.tenants();
  for (const id of ids) {
    try {
      await o.keyring.maintain(id);
    } catch (error) {
      failed++;
      o.log({ level: 'alert', event: 'crypto.dek-create-failed', tenantId: id, purpose: o.keyring.purpose, code: (error as { publicCode?: string }).publicCode ?? 'error' });
    }
  }
  if (o.backfillIdentity) {
    try {
      const s = await o.backfillIdentity();
      const open = s.windowUntil !== null && s.windowUntil.getTime() > (o.now?.() ?? new Date()).getTime();
      if ((s.canLogin || s.hbaRule) && !open) o.log({ level: 'alert', event: 'crypto.backfill-identity-outside-window', canLogin: s.canLogin, hbaRule: s.hbaRule });
    } catch {
      o.log({ level: 'alert', event: 'crypto.backfill-identity-outside-window', canLogin: null, hbaRule: null, detail: 'state unreadable' });
    }
  }
  return { tenants: ids.length, failed };
}

/** Runs once now (awaited by the caller before it reports healthy), then every `intervalMs`; returns a stop function. */
export async function startDekMaintenance(o: DekMaintenanceOptions, intervalMs = 600_000): Promise<() => void> {
  await runDekMaintenance(o).catch((error: unknown) => o.log({ level: 'alert', event: 'crypto.dek-maintenance-failed', error: error instanceof Error ? error.name : 'unknown' }));
  const t = setInterval(() => void runDekMaintenance(o).catch(() => o.log({ level: 'alert', event: 'crypto.dek-maintenance-failed' })), intervalMs);
  t.unref();
  return () => clearInterval(t);
}
