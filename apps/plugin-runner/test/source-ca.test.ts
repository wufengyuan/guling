// Spec 044 (security review L9): the data runner stages its own world-readable copy of the data source CA bundle under
// its data directory (the data sandboxes run as uid 65534 and bind-mount that copy read-only); the compose secret itself
// stays 0600. Synthetic PEM text only.
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stageSourceCa } from '../src/data/source-ca.ts';

const PEM = '-----BEGIN CERTIFICATE-----\nU1lOVEhFVElD\n-----END CERTIFICATE-----\n';

describe('数据源 CA 副本（安全审查 L9）', () => {
  it('REQ-DP-009 运行器把 0600 的 CA 复制为数据目录下 0644 的副本，沙箱只挂载副本', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guling-ds-ca-'));
    const src = join(dir, 'secret-ds-ca.pem');
    writeFileSync(src, PEM, { mode: 0o600 });
    chmodSync(src, 0o600);
    const out = stageSourceCa(src, dir);
    expect(out).toBe(join(dir, 'ds-ca.pem'));
    expect(statSync(out).mode & 0o777).toBe(0o644);
    expect(readFileSync(out, 'utf8')).toBe(PEM);
    expect(statSync(src).mode & 0o777).toBe(0o600);
    // Re-staging replaces the copy (same mode).
    expect(stageSourceCa(src, dir)).toBe(out);
    expect(statSync(out).mode & 0o777).toBe(0o644);
  });

  it('REQ-DP-009 不是证书或含私钥的文件不被复制', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guling-ds-ca-'));
    const bad = join(dir, 'bad.pem');
    writeFileSync(bad, `${PEM}-----BEGIN PRIVATE KEY-----\nU1lOVEhFVElD\n-----END PRIVATE KEY-----\n`);
    expect(() => stageSourceCa(bad, dir)).toThrow(/CA/);
    writeFileSync(bad, 'not a pem');
    expect(() => stageSourceCa(bad, dir)).toThrow(/CA/);
  });
});
