// Spec 019 AC1 / AC4 / AC8: the OpenBao bootstrap's building blocks. Values travel only on stdin (never in an argument),
// static roles always rotate on creation, seeds never overwrite, the SeaweedFS security file is rendered from OpenBao.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Bao, BaoError, legacyAuditSeed, platformSeeds, renderSeaweedSecurity, staticRoleRequest, type ExecResult, type Runner } from '../src/openbao.ts';

interface Call {
  service: string;
  args: string[];
  input: string;
}
function fakeRunner(answer: (args: string[], input: string) => ExecResult = () => ({ code: 0, stdout: '{}', stderr: '' })): { r: Runner; calls: Call[] } {
  const calls: Call[] = [];
  const r: Runner = {
    exec: (service, args, opts = {}) => {
      calls.push({ service, args, input: opts.input ?? '' });
      return answer(args, opts.input ?? '');
    },
    compose: () => 0,
    docker: () => ({ code: 0, stdout: '', stderr: '' }),
    running: () => true,
    project: () => 'guling',
  };
  return { r, calls };
}

describe('REQ-OPS-004 引导：秘密值只经标准输入（规格 019 AC1、AC4、AC11）', () => {
  it('kv fields are written one by one with field=-; the value and the token are on stdin only', () => {
    const { r, calls } = fakeRunner();
    const token = `s.${randomBytes(12).toString('hex')}`;
    const value = `-----BEGIN PRIVATE KEY-----\n${randomBytes(32).toString('base64')}\n-----END PRIVATE KEY-----`;
    new Bao(r, token).kvPutFields('platform', 'server/service-token', { privateKeyPem: value, other: 'second-synthetic' });
    expect(calls.map((c) => c.args.slice(4))).toEqual([
      ['kv', 'put', '-mount=platform', 'server/service-token', 'privateKeyPem=-'],
      ['kv', 'patch', '-mount=platform', 'server/service-token', 'other=-'],
    ]);
    for (const c of calls) {
      expect(c.input.startsWith(`${token}\n`)).toBe(true);
      expect(c.args.join(' ')).not.toContain(token);
      expect(c.args.join(' ')).not.toContain(value);
    }
    expect(calls[0]!.input).toBe(`${token}\n${value}`);
  });

  it('JSON writes go through `bao write <path> -` with the body on stdin', () => {
    const { r, calls } = fakeRunner();
    new Bao(r, 'root-synthetic').write('database/config/guling', { password: 'p'.repeat(32) });
    expect(calls[0]!.args.slice(-2)).toEqual(['database/config/guling', '-']);
    expect(calls[0]!.args.join(' ')).not.toContain('p'.repeat(32));
    expect(calls[0]!.input).toContain('p'.repeat(32));
  });

  it('the in-container shell keeps the token in a tmpfs file only bao reads, then deletes it', () => {
    const { r, calls } = fakeRunner();
    new Bao(r, 't').run(['status']);
    const script = calls[0]!.args[2]!;
    expect(calls[0]!.args.slice(0, 2)).toEqual(['sh', '-c']);
    expect(script).toContain('umask 077');
    expect(script).toContain('mktemp -d /tmp/');
    expect(script).toContain('rm -rf "$d"');
    expect(script).not.toMatch(/BAO_TOKEN|VAULT_TOKEN/);
  });

  it('errors surface the API error text, never a request body', () => {
    const { r } = fakeRunner(() => ({ code: 2, stdout: '', stderr: 'Error writing data: Code: 403. Errors:\n* permission denied' }));
    expect(() => new Bao(r, 't').write('x/y', { secret: 'do-not-show' })).toThrow(/permission denied/);
    expect(() => new Bao(r, 't').write('x/y', { secret: 'do-not-show' })).not.toThrow(/do-not-show/);
  });
});

describe('REQ-OPS-004 静态角色创建即轮换（规格 019 AC8）', () => {
  it('builds the request without skip_import_rotation and refuses it if asked', () => {
    expect(staticRoleRequest('guling_app', '720h')).toEqual({ db_name: 'guling', username: 'guling_app', rotation_period: '720h' });
    expect(() => staticRoleRequest('guling_app', '720h', { skip_import_rotation: true })).toThrow(BaoError);
    expect(() => staticRoleRequest('guling_app', '720h', { skip_import_rotation: false })).toThrow(/refused/);
  });
});

describe('REQ-OPS-004 播种清单（规格 019 AC4）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stack-seed-'));
  for (const f of ['server_signing_key', 'server_public_key', 'data_plane_signing_key', 'data_plane_public_key']) writeFileSync(join(dir, f), `${f}-synthetic\n`);
  const env = { RUNTIME_HOST_SECRET: 'r'.repeat(24), OIDC_STATE_KEY: 'a'.repeat(64), OIDC_SUBJECT_KEY: 'b'.repeat(64), OIDC_DEMO_CLIENT_SECRET: 'c'.repeat(64), HANDLE_MASTER_KEY: 'd'.repeat(64), ARCHIVE_S3_SECRET_KEY: 'e'.repeat(24), DEMO_TENANT_CODE: 'demo-hospital' };

  it('covers every platform path of the design, the demo model key, and marks absent legacy audit keys as none', () => {
    const seeds = platformSeeds({ env, secretsDir: dir, demoTenantId: '11111111-1111-4111-8111-111111111111' });
    expect(seeds.map((s) => `${s.mount}:${s.path}`)).toEqual([
      'platform:server/service-token',
      'platform:server/peer-keys',
      'platform:server/runtime-host',
      'platform:server/runtime-host-np',
      'platform:server/runtime-host-exec',
      ...['runtime-dsh-p1', 'runtime-dsh-p2', 'runtime-dsh-prt', 'runtime-dsh-pi'].map((id) => `platform:server/runtime-host-p/${id}`),
      'platform:server/runtime-host-pn/runtime-dsh-pn1',
      'platform:server/market-path-hmac',
      ...['plugin-runner-t1', 'plugin-runner-t2', 'plugin-runner-p1', 'plugin-runner-p2'].map((id) => `platform:server/plugin-runner/${id}`),
      ...['plugin-runner-t1', 'plugin-runner-t2', 'plugin-runner-p1', 'plugin-runner-p2', 'runtime-dsh-np', 'runtime-dsh-exec', 'runtime-dsh-p1', 'runtime-dsh-p2', 'runtime-dsh-prt', 'runtime-dsh-pn1', 'data-runner-t1', 'data-runner-t2'].map((id) => `platform:server/plugin-supervisor/${id}`),
      ...['plugin-runner-t1', 'plugin-runner-t2', 'plugin-runner-p1', 'plugin-runner-p2'].map((id) => `platform:data-plane/plugin-supervisor/${id}`),
      'platform:server/data-runner/data-runner-t1',
      'platform:server/data-runner/data-runner-t2',
      'platform:server/oidc-keys',
      'platform:server/oidc/demo-hospital',
      'platform:data-plane/service-token',
      'platform:data-plane/peer-keys',
      'platform:data-plane/handles',
      'platform:model-gateway/peer-public-keys',
      'platform:model-gateway/canary-seed',
      'platform:archiver/s3',
      'platform:archiver/peer-public-keys',
      'platform:archiver/legacy-audit-keys',
      'platform:seaweedfs/jwt',
      'kv:guling/11111111-1111-4111-8111-111111111111/models/vendor-demo',
    ]);
    expect(seeds.find((s) => s.path === 'archiver/legacy-audit-keys')!.fields()).toMatchObject({ publicKeysPem: 'none', fingerprints: 'none', cutoverAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(seeds.find((s) => s.path === 'data-plane/handles')!.fields()).toEqual({ masterKey: 'd'.repeat(64) });
    expect(seeds.at(-1)!.fields().apiKey).toMatch(/^synthetic-[0-9a-f]{32}$/);
  });

  it('a missing custody value stops the bootstrap', () => {
    const seeds = platformSeeds({ env: { ...env, HANDLE_MASTER_KEY: '' }, secretsDir: dir, demoTenantId: undefined });
    expect(() => seeds.find((s) => s.path === 'data-plane/handles')!.fields()).toThrow(/HANDLE_MASTER_KEY/);
    expect(seeds.some((s) => s.mount === 'kv')).toBe(false);
  });

  it('existing paths are never overwritten: seeding reads kv get first (bootstrap code path)', () => {
    const src = readFileSync(join(import.meta.dirname, '../src/openbao.ts'), 'utf8');
    expect(src).toMatch(/if \(bao\.kvExists\(s\.mount, s\.path\)\) \{[^]*?continue;\n    \}/);
  });
});

describe('REQ-AUD-003 SeaweedFS security.toml（规格 019 AC12）', () => {
  it('renders mTLS for master / volume / filer / s3 with allowed_commonNames, the client cert, and both JWT keys', () => {
    const toml = renderSeaweedSecurity('c2lnbmluZw==', 'ZmlsZXI=');
    for (const c of ['master', 'volume', 'filer', 's3']) expect(toml).toContain(`[grpc.${c}]\ncert = "/etc/seaweedfs/tls/cert.pem"\nkey = "/etc/seaweedfs/tls/key.pem"\nallowed_commonNames = "seaweedfs.internal"`);
    expect(toml).toContain('[grpc.client]');
    expect(toml).toContain('[jwt.signing]\nkey = "c2lnbmluZw=="\nexpires_after_seconds = 10');
    expect(toml).toContain('[jwt.filer_signing]\nkey = "ZmlsZXI="');
    expect(() => renderSeaweedSecurity('a"b', 'x')).toThrow();
  });
});

describe('NFR-SEC-005 历史审计公钥在切换时钉住（安全审查 L1）', () => {
  it('pins the SHA-256 fingerprints of the legacy keys and the cutover time', async () => {
    const { generateKeyPairSync, createHash } = await import('node:crypto');
    const { publicKey } = generateKeyPairSync('ed25519');
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const at = new Date('2026-11-15T00:00:00.000Z');
    expect(legacyAuditSeed(pem, at)).toEqual({ publicKeysPem: pem.trim(), fingerprints: createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex'), cutoverAt: at.toISOString() });
    expect(legacyAuditSeed(undefined, at)).toEqual({ publicKeysPem: 'none', fingerprints: 'none', cutoverAt: at.toISOString() });
  });

  it('the ops policy can read but never write, delete or destroy the pinned entry', () => {
    const ops = readFileSync(join(import.meta.dirname, '../../../deploy/compose/openbao/policies/guling-ops.hcl'), 'utf8');
    expect(ops).toContain('path "platform/data/archiver/legacy-audit-keys" { capabilities = ["read"] }');
    expect(ops).toContain('path "platform/destroy/archiver/legacy-audit-keys" { capabilities = ["deny"] }');
  });

  it('REQ-DP-009 the ops policy writes and lists data source credentials (secrets:data-source) but never reads them back', () => {
    const ops = readFileSync(join(import.meta.dirname, '../../../deploy/compose/openbao/policies/guling-ops.hcl'), 'utf8');
    expect(ops).toContain('path "kv/data/guling/data-sources/+/+" { capabilities = ["create", "update"] }');
    expect(ops).toContain('path "kv/metadata/guling/data-sources/+" { capabilities = ["list"] }');
    expect(ops).not.toMatch(/data-sources[^\n]*"read"/);
  });

  it('REQ-DP-009 原型期 P0-2：server 只写数据源凭据（新建 / 更新版本、列引用名），从不读取值（两套策略）', () => {
    for (const set of ['', 'sm/']) {
      const server = readFileSync(join(import.meta.dirname, `../../../deploy/compose/openbao/policies/${set}guling-server.hcl`), 'utf8');
      expect(server).toContain('path "kv/data/guling/data-sources/+/+" { capabilities = ["create", "update"] }');
      expect(server).toContain('path "kv/metadata/guling/data-sources/+" { capabilities = ["list"] }');
      const dataLines = server.split('\n').filter((l) => l.startsWith('path "kv/data/guling/data-sources'));
      expect(dataLines.every((l) => !/"(read|delete|list|sudo)"/.test(l))).toBe(true);
      expect(server).not.toMatch(/path "kv\/(destroy|delete)\/guling\/data-sources/);
    }
  });
});

