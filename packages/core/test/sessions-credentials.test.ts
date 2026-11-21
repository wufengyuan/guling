import { describe, expect, it } from 'vitest';
import { INTL, sha256Hex, SM, sm3Hex, testSuite } from '@guling/crypto';
import { CredentialService, SESSION_IDLE_MS, WebSessionService } from '../src/index.ts';
import { MemoryCredentialStore, MemoryWebSessionStore, fixedClock } from './fakes.ts';

const ctx = { tenantId: 't1', memberId: 'm1', spaceId: 's1', sessionId: 'sess-1', instanceId: 'inst-1', parentSessionId: null };

describe('REQ-TEN-003 Web 会话', () => {
  it('issues a fresh token per login and stores only its hash', async () => {
    const store = new MemoryWebSessionStore();
    const svc = new WebSessionService(store, fixedClock('2026-11-13T00:00:00Z'), testSuite());
    const a = await svc.issue('t1', 'm1');
    const b = await svc.issue('t1', 'm1');
    expect(a.token).not.toBe(b.token);
    expect([...store.rows.keys()]).toEqual([sha256Hex(a.token), sha256Hex(b.token)]);
    expect((await svc.authenticate(a.token))?.memberId).toBe('m1');
  });

  it('expires idle sessions and fails closed on storage errors or malformed tokens', async () => {
    const store = new MemoryWebSessionStore();
    const clock = fixedClock('2026-11-13T00:00:00Z');
    const svc = new WebSessionService(store, clock, testSuite());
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
    const svc = new WebSessionService(store, clock, testSuite());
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
    const svc = new CredentialService(store, testSuite());
    const credential = await svc.issue(ctx);
    expect(credential).toMatch(/^gls_/);
    expect(store.rows.has(credential)).toBe(false);
    expect(await svc.verify(credential, 'inst-1')).toEqual({ ok: true, context: ctx });
  });

  it('rejects malformed, unknown, other-instance and revoked credentials, and storage errors (NFR-SEC-003)', async () => {
    const store = new MemoryCredentialStore();
    const svc = new CredentialService(store, testSuite());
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
    const svc = new CredentialService(new MemoryCredentialStore(), testSuite());
    const old = await svc.issue(ctx);
    const fresh = await svc.rotate(old, ctx);
    expect((await svc.verify(old, 'inst-1')).ok).toBe(false);
    expect((await svc.verify(fresh, 'inst-1')).ok).toBe(true);
  });

  it('refuses to rotate a credential that belongs to another session', async () => {
    const svc = new CredentialService(new MemoryCredentialStore(), testSuite());
    const other = await svc.issue({ ...ctx, sessionId: 'sess-2' });
    await expect(svc.rotate(other, ctx)).rejects.toThrow(/refused/);
    expect((await svc.verify(other, 'inst-1')).ok).toBe(true);
  });
});

describe('NFR-SEC-002 gws2_ / gls2_ 前缀 SM3 存储、旧前缀在过渡窗口内外（规格 021 AC11）', () => {
  it('sm issues gws2_ stored as SM3; a gws_ row stays usable until the database expires it; intl refuses gws2_', async () => {
    const store = new MemoryWebSessionStore();
    const clock = fixedClock('2026-11-13T00:00:00Z');
    const intl = new WebSessionService(store, clock, INTL);
    const old = await intl.issue('t1', 'm1');
    const sm = new WebSessionService(store, clock, SM);
    const fresh = await sm.issue('t1', 'm1');
    expect(fresh.token).toMatch(/^gws2_[A-Za-z0-9_-]{43}$/);
    expect(store.rows.has(sm3Hex(fresh.token))).toBe(true);
    expect(store.rows.has(sha256Hex(fresh.token))).toBe(false);
    expect((await sm.authenticate(fresh.token))?.memberId).toBe('m1');
    // Inside the window: the switch shortened the old row's expiry; it still authenticates by its SHA-256 hash.
    expect((await sm.authenticate(old.token))?.memberId).toBe('m1');
    // Outside it the database returns nothing for the expired row: refused.
    store.rows.delete(sha256Hex(old.token));
    expect(await sm.authenticate(old.token)).toBeUndefined();
    expect(await intl.authenticate(fresh.token)).toBeUndefined();
  });

  it('sm issues gls2_ stored as SM3; gls_ accepted only while its row exists; intl refuses gls2_; hash by prefix', async () => {
    const store = new MemoryCredentialStore();
    const old = await new CredentialService(store, INTL).issue(ctx);
    const sm = new CredentialService(store, SM);
    const fresh = await sm.issue({ ...ctx, sessionId: 'sess-2' });
    expect(fresh).toMatch(/^gls2_/);
    expect(sm.hashOf(fresh)).toBe(sm3Hex(fresh));
    expect(sm.hashOf(old)).toBe(sha256Hex(old));
    expect(await sm.verify(fresh, 'inst-1')).toMatchObject({ ok: true });
    expect(await sm.verify(old, 'inst-1')).toMatchObject({ ok: true });
    await sm.revokeSession('t1', 'sess-1');
    expect(await sm.verify(old, 'inst-1')).toEqual({ ok: false, reason: 'unknown' });
    expect(await new CredentialService(store, INTL).verify(fresh, 'inst-1')).toEqual({ ok: false, reason: 'malformed' });
    expect(new CredentialService(store, INTL).hashOf(fresh)).toBeUndefined();
  });
});
