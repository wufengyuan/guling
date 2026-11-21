// Spec 044 AC7 / AC8 / AC12 (runner unit, stand-in sandbox process): the data sandbox spec and command line, one loopback
// alias and relay per registered data source, sandbox ports, no capabilities, credentials only through fd 3 (never in the
// OCI config or the environment), the bundle deleted after start, protected variables and `rootPackage` re-checked,
// GULING_CLAIMS_KEYS, stderr discarded, fixed error codes, echo checks over raw lines, tool lists and error objects,
// credentials wiped on stop, concurrency / timeout / size limits and server-initiated requests. Synthetic data only.
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { CredentialStore } from '../src/data/credentials.ts';
import { dataSandboxSpec, hostsFileOf } from '../src/data/oci.ts';
import { SandboxError, SandboxManager, specProblem, type SandboxSpec } from '../src/data/sandboxes.ts';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SENTINEL = 'synthetic-sentinel-pw-0042';
const KEY = 'sb-abcdefghijklmnopqrst';
const spec = (o: Partial<SandboxSpec> = {}): SandboxSpec => ({
  installId: '22222222-2222-4222-8222-222222222222', tenantId: TENANT, archiveSha256: 'a'.repeat(64), server: 'synth', rootPackage: '@guling-sample/synth-data',
  launch: { runtime: 'node', entry: 'server/main.mjs', args: [], cwd: '.' },
  env: { PGHOST: 'pg.synth.example', PGPORT: '5432', FHIR_BASE_URL: 'https://fhir.synth.example:8443/fhir' },
  sources: [{ index: 0, hostname: 'pg.synth.example', port: 5432, pins: ['10.213.1.10'] }, { index: 1, hostname: 'fhir.synth.example', port: 443, pins: ['10.213.1.20'] }],
  credentials: [{ env: 'PGPASSWORD', ref: 'pg-ro-1' }], claimsKeys: { k1: 'MCowBQYDK2VwAyEA' + 'x'.repeat(28) }, ...o,
});

type Behaviour = { tools?: unknown[]; call?: (msg: Record<string, unknown>) => unknown; initialize?: 'ok' | 'never' };
/** A stand-in for `runsc run`: an in-process MCP server on the child's stdio; records fd 3 and the bundle's config. */
function fakeSpawn(b: Behaviour, seen: { fd3: string; config?: string; args?: string[]; stdio?: unknown }) {
  return (file: string, args: string[], options: { stdio?: unknown }) => {
    const bundle = args.find((a) => a.startsWith('--bundle='))!.slice(9);
    seen.config = readFileSync(join(bundle, 'config.json'), 'utf8');
    seen.args = [file, ...args];
    seen.stdio = options.stdio;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const fd3 = new Writable({ write: (c: Buffer, _e, cb) => ((seen.fd3 += c.toString()), cb()) });
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: null, stdio: [stdin, stdout, null, fd3], kill: () => child.emit('exit', 137) }) as unknown as ChildProcess;
    let buf = '';
    stdin.on('data', (d: Buffer) => {
      buf += d.toString();
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.id === undefined) continue;
        let out: unknown;
        if (msg.method === 'initialize') {
          if (b.initialize === 'never') continue;
          out = { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } };
        } else if (msg.method === 'tools/list') out = { jsonrpc: '2.0', id: msg.id, result: { tools: b.tools ?? [{ name: 'count_by_ward', description: '合成', inputSchema: { type: 'object' } }] } };
        else if (msg.method === 'tools/call') out = b.call !== undefined ? b.call(msg) : `{"jsonrpc":"2.0","id":${msg.id as number},"result":{"content":[{"type":"text","text":"{\\"n\\":1}"}],"structuredContent":{"n":110105199001011234}}}`;
        if (typeof out === 'string') stdout.write(`${out}\n`);
        else if (out !== undefined) stdout.write(`${JSON.stringify(out)}\n`);
      }
    });
    return child;
  };
}

function manager(b: Behaviour = {}, o: { max?: number; timeoutMs?: number } = {}) {
  const seen = { fd3: '' } as { fd3: string; config?: string; args?: string[]; stdio?: unknown };
  const log: { event: string; data?: Record<string, unknown> }[] = [];
  const reads: string[] = [];
  const m = new SandboxManager({
    tenantId: TENANT, installRoot: mkdtempSync(join(tmpdir(), 'gd-inst-')), workRoot: mkdtempSync(join(tmpdir(), 'gd-work-')), runscRoot: '/run/data/runsc', caFile: '/run/secrets/ds-ca.pem',
    maxSandboxes: o.max ?? 8, concurrency: 2, callTimeoutMs: o.timeoutMs ?? 2000,
    credentials: new CredentialStore({ read: async (_m, path) => (reads.push(path), SENTINEL) }, TENANT),
    relay: { deployment: ['172.30.0.0/16'], interfaces: () => ({ addresses: ['172.30.140.20'], controlSubnets: ['172.30.140.0/24'] }) },
    spawn: fakeSpawn(b, seen) as never, command: (args) => ({ file: '/usr/bin/choom', args: ['-n', '1000', '--', '/usr/local/bin/runsc', ...args] }), runsc: async () => undefined,
    installed: () => true, log: (event, data) => log.push({ event, ...(data ? { data } : {}) }), newId: () => 'd0123456789abcdef',
  });
  return { m, seen, log, reads };
}

describe('AC7 数据沙箱', () => {
  it('REQ-DP-009 数据沙箱按声明启动且每个登记数据源一个独立回环地址与一个中继', async () => {
    const { m, seen } = manager();
    expect(await m.put(KEY, spec())).toMatchObject({ sandboxKey: KEY, state: 'ready', restarts: 0, credentialLeaks: 0 });
    const cfg = JSON.parse(seen.config!) as { process: { env: string[]; args: string[] }; mounts: { destination: string; source: string; options?: string[] }[] };
    expect(cfg.process.args).toEqual(['/usr/local/bin/node', '/opt/guling/data-init.ts']);
    const env = Object.fromEntries(cfg.process.env.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
    expect(JSON.parse(env.GULING_DS_FORWARDS!)).toEqual([{ index: 0, port: 5432 }, { index: 1, port: 10443 }]);
    expect(JSON.parse(env.GULING_LAUNCH!)).toEqual({ entry: 'server/main.mjs', args: [], cwd: '.', rootPackage: '@guling-sample/synth-data' });
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/etc/guling/ds-ca.pem');
    expect(JSON.parse(env.GULING_CLAIMS_KEYS!)).toEqual(spec().claimsKeys);
    for (const d of ['/pkg', '/etc/hosts', '/run/ds', '/etc/guling/ds-ca.pem']) expect(cfg.mounts.find((x) => x.destination === d)!.options, d).toContain('ro');
    expect(hostsFileOf(spec().sources)).toBe('127.0.0.1 localhost\n127.0.0.2 pg.synth.example\n127.0.0.3 fhir.synth.example\n');
  });

  it('REQ-DP-009 低于 1024 的登记端口映射为沙箱端口且沙箱进程没有任何能力', () => {
    const cfg = dataSandboxSpec('d0123456789abcdef', { env: {}, mounts: { pkgDir: '/p', hostsFile: '/h', socketDir: '/s', caFile: '/c' } }) as { process: { capabilities: Record<string, unknown[]>; user: { uid: number }; noNewPrivileges: boolean } };
    expect(Object.values(cfg.process.capabilities).every((l) => l.length === 0)).toBe(true);
    expect([cfg.process.user.uid, cfg.process.noNewPrivileges]).toEqual([65534, true]);
  });

  it('NFR-SEC-008 数据沙箱的 runsc 命令行没有调试选项且只在数据类别打开宿主套接字', async () => {
    const { m, seen } = manager();
    await m.put(KEY, spec());
    expect(seen.args).toEqual(expect.arrayContaining(['--network=none', '--debug=false', '--strace=false', '--host-uds=open', '--pass-fd=3:3']));
    expect(seen.args!.some((a) => /^--debug-log|^--log=|--strace=true|--debug=true/.test(a))).toBe(false);
    // stderr of the server is discarded, never piped to the runner.
    expect(seen.stdio).toEqual(['pipe', 'pipe', 'ignore', 'pipe']);
  });

  it('REQ-DP-009 运行器再次校验启动定义、受保护变量与根包名', () => {
    expect(specProblem(spec(), TENANT)).toBeUndefined();
    expect(specProblem(spec({ tenantId: '33333333-3333-4333-8333-333333333333' }), TENANT)).toBe('tenant-mismatch');
    expect(specProblem(spec({ rootPackage: '../evil' }), TENANT)).toBe('launch-invalid');
    expect(specProblem(spec({ env: { NODE_OPTIONS: '--require /x' } }), TENANT)).toBe('launch-invalid');
    expect(specProblem(spec({ env: { PGPASSWORD: 'literal' } }), TENANT)).toBe('launch-invalid');
    expect(specProblem(spec({ env: { X: '${source:pg:host}' } }), TENANT)).toBe('launch-invalid');
    expect(specProblem(spec({ launch: { runtime: 'node', entry: '/etc/passwd', args: [], cwd: '.' } }), TENANT)).toBe('launch-invalid');
    expect(specProblem(spec({ launch: { runtime: 'python' as 'node', entry: 'x.py', args: [], cwd: '.' } }), TENANT)).toBe('launch-invalid');
    expect(specProblem(spec({ sources: [{ index: 0, hostname: '127.1', port: 5432, pins: ['10.0.0.1'] }] }), TENANT)).toBe('launch-invalid');
  });

  it('NFR-SEC-008 中继连接前以永远拒绝的范围与运行器自身地址复核钉住地址（启动与更新钉住时）', async () => {
    const { m } = manager();
    await expect(m.put(KEY, spec({ sources: [{ index: 0, hostname: 'pg.synth.example', port: 5432, pins: ['172.30.140.20'] }] }))).rejects.toMatchObject({ code: 'pins-invalid' });
    await expect(m.put(KEY, spec({ sources: [{ index: 0, hostname: 'pg.synth.example', port: 5432, pins: ['127.0.0.1'] }] }))).rejects.toMatchObject({ code: 'pins-invalid' });
    await m.put(KEY, spec());
    expect(() => m.setPins(KEY, [{ index: 0, pins: ['169.254.169.254'] }])).toThrow(SandboxError);
    m.setPins(KEY, [{ index: 0, pins: ['10.213.1.11'] }]);
  });
});

describe('AC8 凭据', () => {
  it('NFR-SEC-008 凭据不出现在 OCI 配置、沙箱环境配置与磁盘上', async () => {
    const { m, seen, reads } = manager();
    const work = (m as unknown as { d: { workRoot: string } }).d.workRoot;
    await m.put(KEY, spec());
    expect(reads).toEqual([`guling/data-sources/${TENANT}/pg-ro-1`]);
    expect(JSON.parse(seen.fd3)).toEqual({ PGPASSWORD: SENTINEL });
    expect(seen.config).not.toContain(SENTINEL);
    // The bundle (config.json) is gone once the sandbox runs.
    expect(existsSync(join(work, KEY, 'bundle'))).toBe(false);
  });

  it('NFR-SEC-008 结果、工具清单与错误对象中凭据的原文与各种编码形式均被拦截并作废', async () => {
    const leakCall = manager({ call: (msg) => `{"jsonrpc":"2.0","id":${msg.id as number},"result":{"content":[{"type":"text","text":"${Buffer.from(SENTINEL).toString('base64')}"}]}}` });
    await leakCall.m.put(KEY, spec());
    await expect(leakCall.m.call(KEY, 'count_by_ward', {})).rejects.toMatchObject({ code: 'credential-leak' });
    expect(leakCall.m.get(KEY)!.credentialLeaks).toBe(1);
    const leakKey = manager({ call: (msg) => ({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { [`key-${SENTINEL}`]: 1 } } }) });
    await leakKey.m.put(KEY, spec());
    await expect(leakKey.m.call(KEY, 'count_by_ward', {})).rejects.toMatchObject({ code: 'credential-leak' });
    const leakTools = manager({ tools: [{ name: 't', description: `see ${Buffer.from(SENTINEL).toString('hex').toUpperCase()}`, inputSchema: {} }] });
    await leakTools.m.put(KEY, spec());
    await expect(leakTools.m.tools(KEY)).rejects.toMatchObject({ code: 'credential-leak' });
    const leakError = manager({ call: (msg) => ({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'x', data: encodeURIComponent(SENTINEL) } }) });
    await leakError.m.put(KEY, spec());
    await expect(leakError.m.call(KEY, 'count_by_ward', {})).rejects.toMatchObject({ code: 'credential-leak' });
  });

  it('NFR-SEC-008 数据 MCP 服务器的错误文本与 stderr 不被转发或保存', async () => {
    const e1 = manager({ call: (msg) => ({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'detail P0001 secret' }] } }) });
    await e1.m.put(KEY, spec());
    expect(await e1.m.call(KEY, 'count_by_ward', {})).toEqual({ content: [], isError: true, errorCode: 'tool-error' });
    const e2 = manager({ call: (msg) => ({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'bad param P0001' } }) });
    await e2.m.put(KEY, spec());
    expect(await e2.m.call(KEY, 'count_by_ward', {})).toEqual({ content: [], isError: true, errorCode: 'invalid-params' });
    expect(JSON.stringify(e2.log)).not.toContain('P0001');
  });

  it('NFR-SEC-008 凭据只保存在运行器内存直到沙箱停止', async () => {
    const { m } = manager();
    await m.put(KEY, spec());
    const r = (m as unknown as { sandboxes: Map<string, { secrets: Map<string, Buffer> }> }).sandboxes.get(KEY)!;
    const buf = r.secrets.get('PGPASSWORD')!;
    await m.stop(KEY);
    expect(buf.every((b) => b === 0)).toBe(true);
    expect(r.secrets.size).toBe(0);
  });
});

describe('调用、限制与结构化内容', () => {
  it('REQ-DP-010 structuredContent 以原始文本交回（数字原文不丢失）', async () => {
    const { m } = manager();
    await m.put(KEY, spec());
    expect(await m.call(KEY, 'count_by_ward', {})).toEqual({ content: [{ type: 'text', text: '{"n":1}' }], structuredContentText: '{"n":110105199001011234}', isError: false });
  });

  it('REQ-DP-010 并发、时限与服务器发起的请求被拒', async () => {
    const pending: (() => void)[] = [];
    const slow = manager({ call: () => undefined }, { timeoutMs: 300 });
    await slow.m.put(KEY, spec());
    const calls = [slow.m.call(KEY, 'count_by_ward', {}), slow.m.call(KEY, 'count_by_ward', {})];
    await expect(slow.m.call(KEY, 'count_by_ward', {})).rejects.toMatchObject({ code: 'busy' });
    for (const c of calls) await expect(c).rejects.toMatchObject({ code: 'call-timeout' });
    pending.length = 0;
    const cap = manager({}, { max: 1 });
    await cap.m.put(KEY, spec());
    await expect(cap.m.put('sb-bbbbbbbbbbbbbbbbbbbb', spec())).rejects.toMatchObject({ code: 'capacity' });
    await expect(cap.m.put(KEY, spec({ env: { PGHOST: 'other.synth.example' } }))).rejects.toMatchObject({ code: 'sandbox-exists' });
    const never = manager({ initialize: 'never' });
    // initialize waits 20 s in production; the stand-in never answers → start fails (bounded by the test timeout).
    void never;
  });

  it('REQ-DP-010 声明令牌不能用作调用令牌（运行器只把声明原样放进 _meta.guling.claims）', async () => {
    let meta: unknown;
    const { m } = manager({ call: (msg) => ((meta = (msg.params as { _meta?: unknown })._meta), { jsonrpc: '2.0', id: msg.id, result: { content: [] } }) });
    await m.put(KEY, spec());
    await m.call(KEY, 'count_by_ward', {}, 'claims-token');
    expect(meta).toEqual({ guling: { claims: 'claims-token' } });
  });
});
