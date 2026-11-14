import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensureEnv, parseEnv } from '../src/env.ts';

describe('REQ-OPS-001 本地部署密钥生成', () => {
  it('generates missing secrets with private file mode and keeps existing values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'PG_OWNER_PASSWORD=keep-me\nPG_PORT=25432\n');
    let n = 0;
    const env = ensureEnv(envPath, () => `gen-${++n}`);
    expect(env.PG_OWNER_PASSWORD).toBe('keep-me');
    expect(env.PG_PORT).toBe('25432');
    expect(env.PG_APP_PASSWORD).toMatch(/^gen-/);
    expect(parseEnv(readFileSync(envPath, 'utf8')).PG_APP_PASSWORD).toBe(env.PG_APP_PASSWORD);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
  });

  it('is idempotent once all keys exist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const envPath = join(dir, '.env');
    const first = ensureEnv(envPath);
    const second = ensureEnv(envPath, () => 'should-not-be-used');
    expect(second).toEqual(first);
  });

  it('REQ-DP-004 generates the entity-handle master key once as 64 hex characters and never overwrites it (spec 012)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const envPath = join(dir, '.env');
    const first = ensureEnv(envPath);
    expect(first.HANDLE_MASTER_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(ensureEnv(envPath).HANDLE_MASTER_KEY).toBe(first.HANDLE_MASTER_KEY);
  });
});
