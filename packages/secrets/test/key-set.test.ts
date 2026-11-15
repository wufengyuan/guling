// Spec 019 AC6: the gateway's public key set is replaced as a whole every 60 s; unknown versions trigger at most one
// early refresh per minute; a failed refresh keeps the current set.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RefreshingKeySet } from '../src/index.ts';

const raw = () => (generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(12);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('REQ-MOD-001 公钥集合每 60 秒整体替换（规格 019 AC6）', () => {
  it('replaces the whole set on each interval (retired versions vanish, new ones appear)', async () => {
    let current = new Map([[1, raw()], [2, raw()]]);
    const set = new RefreshingKeySet(async () => current, { intervalMs: 50 });
    await set.start();
    expect(set.versions()).toEqual([1, 2]);
    current = new Map([[3, raw()]]);
    await sleep(120);
    expect(set.versions()).toEqual([3]);
    set.stop();
  });

  it('defaults to 60 s and at most one early refresh per minute for unknown versions', async () => {
    let t = 0;
    let fetches = 0;
    const set = new RefreshingKeySet(async () => (fetches++, new Map([[1, raw()]])), { now: () => t });
    await set.start();
    expect(fetches).toBe(1);
    expect(set.get(9)).toBeUndefined();
    expect(set.get(9)).toBeUndefined();
    await sleep(10);
    expect(fetches).toBe(2);
    t = 59_000;
    set.get(9);
    await sleep(10);
    expect(fetches).toBe(2);
    t = 60_000;
    set.get(9);
    await sleep(10);
    expect(fetches).toBe(3);
    set.stop();
  });

  it('refreshEarly after a get() that found the version unknown waits for that refresh instead of being rate-limited out', async () => {
    let current = new Map([[1, raw()]]);
    const set = new RefreshingKeySet(async () => current);
    await set.start();
    current = new Map([[1, raw()], [2, raw()]]);
    expect(set.get(2)).toBeUndefined();
    expect(await set.refreshEarly()).toBe(true);
    expect(set.versions()).toEqual([1, 2]);
    set.stop();
  });

  it('a failed refresh keeps the current set; the first load must succeed', async () => {
    let fail = false;
    const set = new RefreshingKeySet(async () => (fail ? Promise.reject(new Error('unreachable')) : new Map([[1, raw()]])));
    await set.start();
    fail = true;
    await set.refresh();
    expect(set.versions()).toEqual([1]);
    set.stop();
    await expect(new RefreshingKeySet(async () => Promise.reject(new Error('x'))).start()).rejects.toThrow();
  });
});
