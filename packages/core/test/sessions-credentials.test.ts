import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@guling/crypto';
import { CredentialService, SESSION_IDLE_MS, WebSessionService } from '../src/index.ts';
import { MemoryCredentialStore, MemoryWebSessionStore, fixedClock } from './fakes.ts';

const ctx = { tenantId: 't1', memberId: 'm1', spaceId: 's1', sessionId: 'sess-1', instanceId: 'inst-1', parentSessionId: null };

describe('REQ-TEN-003 Web 会话', () => {
  it('issues a fresh token per login and stores only its hash', async () => {
    const store = new MemoryWebSessionStore();
    const svc = new WebSessionService(store, fixedClock('2026-11-13T00:00:00Z'));
    const a = await svc.issue('t1', 'm1');
    const b = await svc.issue('t1', 'm1');
    expect(a.token).not.toBe(b.token);
    expect([...store.rows.keys()]).toEqual([sha256Hex(a.token), sha256Hex(b.token)]);
    expect((await svc.authenticate(a.token))?.memberId).toBe('m1');
  });

  it('expires idle sessions and fails closed on storage errors or malformed tokens', async () => {
    const store = new MemoryWebSessionStore();
    const clock = fixedClock('2026-11-13T00:00:00Z');
    const svc = new WebSessionService(store, clock);
    const { token } = await svc.issue('t1', 'm1');
    expect(await svc.authenticate('gws_short')).toBeUndefined();
    store.failLookup = true;
    expect(await svc.authenticate(token)).toBeUndefined();
    store.failLookup = false;
    clock.advance(SESSION_IDLE_MS + 1);
    expect(await svc.authenticate(token)).toBeUndefined();
    expect(store.rows.get(sha256Hex(token))!.revoked).toBe(true);
  });

  it('background checks (touch: false) do not keep an unattended session alive', async () => {
    const store = new MemoryWebSessionStore();
    const clock = fixedClock('2026-11-13T00:00:00Z');
    const svc = new WebSessionService(store, clock);
    const { token } = await svc.issue('t1', 'm1');
    for (let i = 0; i < 7; i++) {
      clock.advance(15 * 60_000);
      expect(await svc.authenticate(token, { touch: false })).toBeDefined();
    }
    clock.advance(30 * 60_000);
    expect(await svc.authenticate(token, { touch: false })).toBeUndefined(); // 2 h 15 min without user activity
  });
});

describe('NFR-SEC-002 内核会话凭据', () => {
  it('stores only the hash and verifies the bound context', async () => {
    const store = new MemoryCredentialStore();
    const svc = new CredentialService(store);
    const credential = await svc.issue(ctx);
    expect(credential).toMatch(/^gls_/);
    expect(store.rows.has(credential)).toBe(false);
    expect(await svc.verify(credential, 'inst-1')).toEqual({ ok: true, context: ctx });
  });

  it('rejects malformed, unknown, other-instance and revoked credentials, and storage errors (NFR-SEC-003)', async () => {
    const store = new MemoryCredentialStore();
    const svc = new CredentialService(store);
    const credential = await svc.issue(ctx);
    expect(await svc.verify(undefined, 'inst-1')).toEqual({ ok: false, reason: 'malformed' });
    expect(await svc.verify('gls_' + 'A'.repeat(43), 'inst-1')).toEqual({ ok: false, reason: 'unknown' });
    expect(await svc.verify(credential, 'inst-2')).toEqual({ ok: false, reason: 'instance-mismatch' });
    store.failNext = true;
    expect(await svc.verify(credential, 'inst-1')).toEqual({ ok: false, reason: 'error' });
    store.failNext = false;
    await svc.revokeSession('t1', 'sess-1');
    expect(await svc.verify(credential, 'inst-1')).toEqual({ ok: false, reason: 'unknown' });
  });

  it('rotation invalidates the old credential', async () => {
    const svc = new CredentialService(new MemoryCredentialStore());
    const old = await svc.issue(ctx);
    const fresh = await svc.rotate(old, ctx);
    expect((await svc.verify(old, 'inst-1')).ok).toBe(false);
    expect((await svc.verify(fresh, 'inst-1')).ok).toBe(true);
  });

  it('refuses to rotate a credential that belongs to another session', async () => {
    const svc = new CredentialService(new MemoryCredentialStore());
    const other = await svc.issue({ ...ctx, sessionId: 'sess-2' });
    await expect(svc.rotate(other, ctx)).rejects.toThrow(/refused/);
    expect((await svc.verify(other, 'inst-1')).ok).toBe(true);
  });
});
