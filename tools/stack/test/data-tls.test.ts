// Spec 044 (found on the full stack, T014): the data TLS material of the local compose. The CA copies the containers
// mount as compose file secrets must stay world-readable (the data sandboxes run as uid 65534 and trust the data source
// CA through NODE_EXTRA_CA_CERTS) and must not be replaced on every `stack:up` (a replaced file was seen by a recreated
// runner with the CA's 0600 mode, so every TLS data source failed with UNABLE_TO_VERIFY_LEAF_SIGNATURE).
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dataTlsDirOf, ensureDataTls } from '../src/data-stack.ts';
import { restrictGenerated } from '../src/env.ts';

describe('规格 044 开发数据 TLS 材料', () => {
  it('REQ-DP-009 CA 副本对容器用户可读，重复 stack:up 不替换未变化的文件', () => {
    const compose = mkdtempSync(join(tmpdir(), 'guling-data-tls-'));
    const tenant = '11111111-1111-4111-8111-111111111111';
    ensureDataTls(compose, { DATA_RUNNER_T1_TENANT: tenant });
    const dir = dataTlsDirOf(compose);
    const before = Object.fromEntries(['ca.crt', 'ds-ca.crt'].map((f) => [f, statSync(join(dir, f))]));
    for (const s of Object.values(before)) expect(s.mode & 0o777).toBe(0o644);
    ensureDataTls(compose, { DATA_RUNNER_T1_TENANT: tenant });
    for (const [f, s] of Object.entries(before)) {
      const now = statSync(join(dir, f));
      expect(now.mode & 0o777, f).toBe(0o644);
      expect(now.ino, f).toBe(s.ino);
      expect(now.mtimeMs, f).toBe(s.mtimeMs);
    }
    // The end of `stack:up` restricts `.generated/` to 0600: the data TLS directory keeps its own rule (root cause of
    // the full-stack failure — the sandboxes could no longer read the data source CA after `restrictGenerated`).
    restrictGenerated(join(compose, '.generated'));
    for (const f of ['ca.crt', 'ds-ca.crt', 'synth-pg.crt']) expect(statSync(join(dir, f)).mode & 0o777, f).toBe(0o644);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    // Security review L9: only certificates are 0644; every private key (and anything else) is 0600, before and after
    // `restrictGenerated` (the runner stages its own 0644 copy of the data source CA for the sandboxes).
    for (const f of readdirSync(dir).filter((x) => !x.endsWith('.crt'))) expect(statSync(join(dir, f)).mode & 0o777, f).toBe(0o600);
    ensureDataTls(compose, { DATA_RUNNER_T1_TENANT: '22222222-2222-4222-8222-222222222222', DATA_RUNNER_T2_TENANT: '33333333-3333-4333-8333-333333333333' });
    // Prototype P0-2: one certificate per development runner, each naming its own pinned tenant.
    expect(readdirSync(dir).filter((x) => /^data-runner-t[12]\.crt$/.test(x)).toSorted()).toEqual(['data-runner-t1.crt', 'data-runner-t2.crt']);
    expect(readFileSync(join(dir, 'data-runner-t2.sans'), 'utf8')).toBe('data-runner-t2,tenant-33333333-3333-4333-8333-333333333333.data-runner');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.key'))) expect(statSync(join(dir, f)).mode & 0o777, f).toBe(0o600);
  });
});
