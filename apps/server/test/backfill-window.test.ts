// Spec 020 M3 (REQ-OPS-004): the server's maintenance alerts when the one-time backfill identity can log in (or its pg_hba
// line exists) outside a declared, unexpired window; an unreadable state alerts too (fail closed).
import { describe, expect, it } from 'vitest';
import { runDekMaintenance, TenantKeyring } from '@guling/core';
import { MemoryDekStore, MemoryDekWrapper } from '../../../packages/core/test/envelope-fakes.ts';

const keyring = new TenantKeyring({ purpose: 'columns', store: new MemoryDekStore(), wrapper: new MemoryDekWrapper('columns'), canCreate: true, checkTenantStatus: true });
const now = new Date('2026-12-01T00:00:00Z');
async function alerts(state: () => Promise<{ canLogin: boolean; hbaRule: boolean; windowUntil: Date | null }>) {
  const logs: Record<string, unknown>[] = [];
  await runDekMaintenance({ keyring, tenants: async () => [], log: (e) => logs.push(e), backfillIdentity: state, now: () => now });
  return logs.filter((l) => l.event === 'crypto.backfill-identity-outside-window');
}

describe('REQ-OPS-004 窗口外的回填身份（规格 020 M3）', () => {
  it('a login-capable guling_backfill without a window, or after it expired, alerts; inside the window nothing', async () => {
    expect(await alerts(async () => ({ canLogin: true, hbaRule: false, windowUntil: null }))).toHaveLength(1);
    expect(await alerts(async () => ({ canLogin: false, hbaRule: true, windowUntil: new Date(now.getTime() - 1000) }))).toHaveLength(1);
    expect(await alerts(async () => ({ canLogin: true, hbaRule: true, windowUntil: new Date(now.getTime() + 3_600_000) }))).toEqual([]);
    expect(await alerts(async () => ({ canLogin: false, hbaRule: false, windowUntil: null }))).toEqual([]);
  });

  it('an unreadable state alerts (fail closed)', async () => {
    expect(await alerts(() => Promise.reject(new Error('permission denied')))).toEqual([expect.objectContaining({ level: 'alert', detail: 'state unreadable' })]);
  });
});
