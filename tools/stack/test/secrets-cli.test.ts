// Spec 019 AC6 / AC14 / AC15: the operations commands' logic against a fake `bao` (the real one is exercised by the
// isolation and smoke runs): retire refuses while old instances run, approle rotation revokes by accessor, model-key
// delete destroys every version, snapshots report their hash.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Bao, pathsOf, type ExecResult, type Runner } from '../src/openbao.ts';
import { dataSourcePath, lakeSourcePath, lakeSourceVersion, putLakeSource, deleteModelKey, listDataSourceRefs, modelKeyPath, putDataSource, putModelKey, retire, rotateAppRole, rotateDb, snapshot } from '../src/secrets-cli.ts';

interface Call {
  args: string[];
  input: string;
}
function fake(handler: (args: string[], input: string) => ExecResult | undefined = () => undefined) {
  const calls: Call[] = [];
  const r: Runner = {
    exec: (_s, args, opts = {}) => {
      const a = args[0] === 'sh' && args[1] === '-c' && args[3] === 'sh' ? args.slice(4) : args;
      const input = (opts.input ?? '').split('\n').slice(1).join('\n');
      calls.push({ args: a, input });
      return handler(a, input) ?? { code: 0, stdout: '{}', stderr: '' };
    },
    compose: () => 0,
    docker: () => ({ code: 0, stdout: '', stderr: '' }),
    running: () => true,
    project: () => 'guling',
  };
  return { bao: new Bao(r, 'ops-synthetic'), r, calls };
}
const ok = (data: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify({ data }), stderr: '' });
const latest = (v: number) => (args: string[]) => (args[0] === 'read' ? ok({ latest_version: v }) : undefined);

describe('REQ-MOD-001 retire 在有旧版本运行中实例时拒绝（规格 019 AC6）', () => {
  it('refuses while a running instance uses a version below N (null = pre-4.3a counts as 0)', () => {
    const { bao, calls } = fake(latest(3));
    expect(() => retire(bao, 'guling-model-token', 3, [3, 2])).toThrow(/1 running instance/);
    expect(() => retire(bao, 'guling-model-token', 2, [0])).toThrow(/running instance/);
    expect(calls.some((c) => c.args.includes('transit/keys/guling-model-token/config'))).toBe(false);
  });
  it('otherwise sets both minimum versions to N', () => {
    const { bao, calls } = fake(latest(3));
    retire(bao, 'guling-model-token', 3, [3, 3]);
    const w = calls.find((c) => c.args.includes('transit/keys/guling-model-token/config'))!;
    expect(JSON.parse(w.input)).toEqual({ min_decryption_version: 3, min_encryption_version: 3 });
  });
  it('the audit key only stops signing with old versions (old checkpoints stay verifiable)', () => {
    const { bao, calls } = fake(latest(2));
    retire(bao, 'guling-audit-checkpoint', 2, []);
    expect(JSON.parse(calls.find((c) => c.args.includes('transit/keys/guling-audit-checkpoint/config'))!.input)).toEqual({ min_encryption_version: 2 });
  });
  it('refuses N below 2 or above the latest version', () => {
    const { bao } = fake(latest(2));
    expect(() => retire(bao, 'guling-model-token', 1, [])).toThrow();
    expect(() => retire(bao, 'guling-model-token', 3, [])).toThrow(/above the latest/);
  });
});

describe('REQ-OPS-004 轮换命令（规格 019 AC14）', () => {
  it('rotate db-<role> forces the static role rotation; unknown roles are refused', () => {
    const { bao, calls } = fake();
    rotateDb(bao, 'guling-gateway');
    expect(calls[0]!.args).toEqual(['write', '-f', 'database/rotate-role/guling-gateway']);
    expect(() => rotateDb(bao, 'guling-owner')).toThrow(/unknown database role/);
  });

  it('rotate approle-<service>: new secret_id written, old destroyed by accessor, the role\'s tokens revoked by accessor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-approle-'));
    const p = { ...pathsOf(dir), secrets: dir };
    writeFileSync(join(dir, 'data_plane_approle_secret_id'), 'old-secret-id');
    const { bao, calls } = fake((args, input) => {
      if (args.includes('auth/approle/role/guling-data-plane/secret-id') && args.includes('-f')) return ok({ secret_id: 'new-secret-id' });
      if (args.includes('auth/approle/role/guling-data-plane/secret-id/lookup')) return ok({ secret_id_accessor: 'sid-acc-old' });
      if (args[0] === 'list') return ok({ keys: ['acc-dp', 'acc-server', 'acc-root'] });
      if (args.includes('auth/token/lookup-accessor')) {
        const acc = (JSON.parse(input) as { accessor: string }).accessor;
        return ok({ meta: acc === 'acc-dp' ? { role_name: 'guling-data-plane' } : acc === 'acc-server' ? { role_name: 'guling-server' } : null });
      }
      return undefined;
    });
    const { revoked } = rotateAppRole(bao, p, 'data_plane');
    expect(readFileSync(join(dir, 'data_plane_approle_secret_id'), 'utf8')).toBe('new-secret-id');
    expect(JSON.parse(calls.find((c) => c.args.includes('auth/approle/role/guling-data-plane/secret-id-accessor/destroy'))!.input)).toEqual({ secret_id_accessor: 'sid-acc-old' });
    expect(revoked).toBe(1);
    expect(calls.filter((c) => c.args.includes('auth/token/revoke-accessor')).map((c) => JSON.parse(c.input))).toEqual([{ accessor: 'acc-dp' }]);
    for (const c of calls) expect(c.args.join(' ')).not.toMatch(/old-secret-id|new-secret-id/);
  });

  it('model-key put passes the value on stdin only; delete removes the metadata (every version destroyed)', () => {
    const { bao, calls } = fake();
    const path = modelKeyPath('11111111-1111-4111-8111-111111111111', 'vendor-a');
    putModelKey(bao, path, 'synthetic-provider-key\n');
    expect(calls[0]!.args).toEqual(['kv', 'put', '-mount=kv', 'guling/11111111-1111-4111-8111-111111111111/models/vendor-a', 'apiKey=-']);
    expect(calls[0]!.input).toBe('synthetic-provider-key');
    deleteModelKey(bao, path);
    expect(calls[1]!.args).toEqual(['kv', 'metadata', 'delete', '-mount=kv', path]);
    expect(() => putModelKey(bao, path, '\n')).toThrow();
    expect(() => modelKeyPath('x', 'vendor-a')).toThrow();
    expect(() => modelKeyPath('11111111-1111-4111-8111-111111111111', '../x')).toThrow();
  });
});

describe('REQ-DP-009 数据源凭据命令（规格 044 AC4）', () => {
  it('REQ-DP-009 secrets:data-source put 只从标准输入读取、长度至少 16 且不回显；list 只列引用', () => {
    const { bao, calls } = fake((args) => (args[0] === 'kv' && args[1] === 'list' ? { code: 0, stdout: JSON.stringify(['synth-pg-ro', 'synth-fhir-ro']), stderr: '' } : undefined));
    const path = dataSourcePath('11111111-1111-4111-8111-111111111111', 'synth-pg-ro');
    expect(path).toBe('guling/data-sources/11111111-1111-4111-8111-111111111111/synth-pg-ro');
    putDataSource(bao, path, 'synthetic-credential-value-0001\n');
    expect(calls[0]!.args).toEqual(['kv', 'put', '-mount=kv', path, 'value=-']);
    expect(calls[0]!.input).toBe('synthetic-credential-value-0001');
    expect(calls[0]!.args.join(' ')).not.toContain('synthetic-credential');
    expect(() => putDataSource(bao, path, 'short\n')).toThrow();
    expect(() => dataSourcePath('11111111-1111-4111-8111-111111111111', '../x')).toThrow();
    expect(() => dataSourcePath('x', 'synth-pg-ro')).toThrow();
    expect(listDataSourceRefs(bao, '11111111-1111-4111-8111-111111111111')).toEqual(['synth-fhir-ro', 'synth-pg-ro']);
  });
});

describe('REQ-OPS-004 数据湖口令命令（规格 027 AC3）', () => {
  it('REQ-OPS-004 secrets:lake-source put 只从标准输入读取 JSON（L1、L2、可选 L3，各至少 16 字符）且不回显；show-version 只给版本', () => {
    const { bao, calls } = fake((args) => (args[0] === 'kv' && args[1] === 'metadata' ? { code: 0, stdout: JSON.stringify({ data: { current_version: 3 } }), stderr: '' } : undefined));
    const path = lakeSourcePath('synthetic-demo1');
    expect(path).toBe('connector-lake/sources/synthetic-demo1');
    putLakeSource(bao, path, JSON.stringify({ L1: 'synthetic-lake-role-pass-1', L2: 'synthetic-lake-role-pass-2' }));
    expect(calls[0]!.args).toEqual(['kv', 'put', '-mount=platform', path, '-']);
    expect(calls[0]!.args.join(' ')).not.toContain('synthetic-lake');
    expect(JSON.parse(calls[0]!.input!)).toEqual({ L1: 'synthetic-lake-role-pass-1', L2: 'synthetic-lake-role-pass-2' });
    expect(() => putLakeSource(bao, path, JSON.stringify({ L1: 'short', L2: 'synthetic-lake-role-pass-2' }))).toThrow();
    expect(() => putLakeSource(bao, path, JSON.stringify({ L2: 'synthetic-lake-role-pass-2' }))).toThrow();
    expect(() => putLakeSource(bao, path, JSON.stringify({ L1: 'synthetic-lake-role-pass-1', L2: 'synthetic-lake-role-pass-2', admin: 'synthetic-lake-role-pass-3' }))).toThrow();
    expect(() => putLakeSource(bao, path, 'not json')).toThrow();
    expect(() => lakeSourcePath('../x')).toThrow();
    expect(lakeSourceVersion(bao, path)).toBe(3);
  });
});

describe('REQ-OPS-004 快照（规格 019 AC15）', () => {
  it('writes the raft snapshot (0600) and reports its SHA-256', () => {
    const bytes = Buffer.from('synthetic raft snapshot bytes');
    const { r, bao, calls } = fake((args) => (args[0] === 'sh' ? { code: 0, stdout: bytes.toString('base64'), stderr: '' } : undefined));
    const out = mkdtempSync(join(tmpdir(), 'stack-snap-'));
    const s = snapshot(r, bao, out);
    expect(calls[0]!.args.slice(0, 4)).toEqual(['operator', 'raft', 'snapshot', 'save']);
    expect(readFileSync(s.file)).toEqual(bytes);
    expect(s.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(s.bytes).toBe(bytes.length);
  });
});
