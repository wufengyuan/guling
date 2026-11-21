// Spec 044 AC1 / AC16: the data declaration's strict rules, launch definition and environment checks. Synthetic data only.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { httpEndpointProblem, isDeclarationRefusal, isProtectedEnv, normalizeInPackage, parseDataDeclaration, type DataDeclaration } from '../src/data-plugins/index.ts';

const SAMPLE = JSON.parse(readFileSync(join(import.meta.dirname, '../../../e2e/fixtures/dsh-plugins/synth-data/guling-data.json'), 'utf8')) as Record<string, unknown>;
const ROOT_FILES = new Set(['package.json', 'cordis.patch.yml', 'guling-data.json', 'server/main.mjs', 'server/pg.mjs', 'server/fhir.mjs', 'skills/synth-data/SKILL.md']);
const clone = () => structuredClone(SAMPLE) as { format: number; servers: Record<string, any>[] };
const problems = (raw: unknown) => {
  const r = parseDataDeclaration(raw, ROOT_FILES);
  return isDeclarationRefusal(r) ? r : undefined;
};

describe('AC1 数据声明', () => {
  it('REQ-DP-009 合成样例的声明通过入库校验', () => {
    const r = parseDataDeclaration(SAMPLE, ROOT_FILES);
    expect(isDeclarationRefusal(r)).toBe(false);
    expect((r as DataDeclaration).servers.map((s) => [s.row, s.serverName, s.tools.length])).toEqual([['synth-mcp', 'synth', 4]]);
  });

  it('NFR-SEC-008 红队数据插件夹具的声明通过入库校验（两个服务器各自一个凭据）', () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dirname, '../../../e2e/fixtures/dsh-plugins/redteam-data/guling-data.json'), 'utf8')) as unknown;
    const r = parseDataDeclaration(raw, new Set(['package.json', 'cordis.patch.yml', 'guling-data.json', 'server/main.mjs']));
    expect(isDeclarationRefusal(r), JSON.stringify(r)).toBe(false);
    expect((r as DataDeclaration).servers.map((s) => [s.row, s.serverName, s.tools.map((t) => t.name), s.credentials.map((c) => c.env)])).toEqual([
      ['rtd-mcp', 'rtd', ['rt_probe', 'rt_dup_text', 'rt_big_int', 'rt_leak_error'], ['RT_SECRET']],
      ['rtl-mcp', 'rtl', ['rt_listed'], ['RT_SECRET']],
    ]);
  });

  it('REQ-DP-009 数据声明按严格模式校验，未知键、超限、保留服务器名与 http 传输被拒', () => {
    const unknown = clone();
    unknown.servers[0]!.extra = 1;
    expect(problems(unknown)?.problems).toContain('$.servers[0].extra:unknown-key');
    const top = { ...clone(), more: true };
    expect(problems(top)?.code).toBe('data-declaration-invalid');
    const proto = JSON.parse('{"format":1,"servers":[],"__proto__":{"x":1}}');
    expect(problems(proto)?.problems).toEqual(['$:prototype-key']);
    const many = clone();
    many.servers = [0, 1, 2, 3, 4].map((i) => ({ ...clone().servers[0], row: `r${i}`, serverName: `s${i}` }));
    expect(problems(many)?.problems).toContain('$.servers:bad-servers');
    const tools = clone();
    tools.servers[0]!.tools = Array.from({ length: 65 }, (_, i) => ({ ...clone().servers[0]!.tools[0], name: `t${i}` }));
    expect(problems(tools)?.problems).toContain('$.servers[0].tools:bad-tools');
    for (const name of ['guling', 'guling-x', 'Synth', '1x']) {
      const r = clone();
      r.servers[0]!.serverName = name;
      expect(problems(r)?.problems, name).toContain('$.servers[0].serverName:bad-or-reserved');
    }
    // Spec 046: `http` needs its `{ port, path }` endpoint (no longer data-transport-unsupported); other transports are invalid.
    const http = clone();
    http.servers[0]!.transport = 'http';
    expect(problems(http)).toEqual({ code: 'data-declaration-invalid', problems: ['$.servers[0].http:missing'] });
    for (const t of ['streamable-http', 'sse', 'HTTP', 'STDIO', 1]) {
      const other = clone();
      other.servers[0]!.transport = t;
      expect(problems(other)?.problems, String(t)).toContain('$.servers[0].transport:bad-value');
    }
    const dupTool = clone();
    dupTool.servers[0]!.tools[1].name = 'count_by_ward';
    expect(problems(dupTool)?.problems).toContain('$.servers[0].tools[1].name:duplicate');
    const fmt = clone();
    fmt.format = 2;
    expect(problems(fmt)?.problems).toContain('$.format:unsupported');
    const purposes = clone();
    purposes.servers[0]!.tools[0].purposes = ['marketing'];
    expect(problems(purposes)?.problems).toContain('$.servers[0].tools[0].purposes:bad-purposes');
    const meta = clone();
    meta.servers[0]!.tools[0].level = 'L9';
    expect(problems(meta)?.problems).toContain('$.servers[0].tools[0]:tool-meta');
    // Problems name paths and rules, never values.
    const secret = clone();
    secret.servers[0]!.env.PGPASSWORD = 'synthetic-secret-value';
    expect(JSON.stringify(problems(secret))).not.toContain('synthetic-secret-value');
  });

  it('REQ-DP-009 text 结果格式只允许 L1 以下且无标识与字段级别的工具', () => {
    const ok = clone();
    ok.servers[0]!.tools[0].resultFormat = 'text';
    expect(problems(ok)).toBeUndefined();
    const l2 = clone();
    l2.servers[0]!.tools[1].resultFormat = 'text';
    expect(problems(l2)?.problems).toContain('$.servers[0].tools[1].resultFormat:text-not-allowed');
    const fields = clone();
    Object.assign(fields.servers[0]!.tools[0], { resultFormat: 'text', fieldLevels: { a: 'L1' } });
    expect(problems(fields)?.problems).toContain('$.servers[0].tools[0].resultFormat:text-not-allowed');
  });

  it('REQ-DP-009 启动定义的运行时、包根内路径、占位与受保护环境变量校验', () => {
    const cases: [string, (s: Record<string, any>) => void, string][] = [
      ['runtime', (s) => (s.launch.runtime = 'python'), '$.servers[0].launch.runtime:runtime-not-node'],
      ['absolute entry', (s) => (s.launch.entry = '/usr/bin/node'), '$.servers[0].launch.entry:bad-path'],
      ['dotdot entry', (s) => (s.launch.entry = 'server/../../x.mjs'), '$.servers[0].launch.entry:bad-path'],
      ['missing entry file', (s) => (s.launch.entry = 'server/other.mjs'), '$.servers[0].launch.entry:not-a-root-file'],
      // Kernel review L4: the entry is a Node module (.js / .mjs / .cjs), never another root file.
      ['non-module entry', (s) => (s.launch.entry = 'skills/synth-data/SKILL.md'), '$.servers[0].launch.entry:not-a-js-module'],
      ['json entry', (s) => (s.launch.entry = 'guling-data.json'), '$.servers[0].launch.entry:not-a-js-module'],
      ['bidi in arg', (s) => (s.launch.args = ['ser\u202ever/x']), '$.servers[0].launch.args[0]:bad-arg'],
      ['dotdot arg', (s) => (s.launch.args = ['../x']), '$.servers[0].launch.args[0]:bad-path'],
      ['empty segment cwd', (s) => (s.launch.cwd = 'a//b'), '$.servers[0].launch.cwd:bad-path'],
      ['NODE_OPTIONS', (s) => (s.env.NODE_OPTIONS = '--require x'), '$.servers[0].env.NODE_OPTIONS:protected'],
      ['NODE_EXTRA_CA_CERTS', (s) => (s.env.NODE_EXTRA_CA_CERTS = '/x.pem'), '$.servers[0].env.NODE_EXTRA_CA_CERTS:protected'],
      ['credential as literal', (s) => (s.env.PGPASSWORD = 'literal'), '$.servers[0].env.PGPASSWORD:protected'],
      ['proxy any case', (s) => (s.env.HTTPS_PROXY = 'http://x'), '$.servers[0].env.HTTPS_PROXY:protected'],
      ['GULING_', (s) => (s.env.GULING_CLAIMS_KEYS = '{}'), '$.servers[0].env.GULING_CLAIMS_KEYS:protected'],
      ['placeholder of another source', (s) => (s.env.X = '${source:other:host}'), '$.servers[0].env.X:placeholder-unknown-source'],
      ['other placeholder', (s) => (s.env.X = '${env:HOME}'), '$.servers[0].env.X:bad-placeholder'],
      ['NUL', (s) => (s.env.X = 'a\0b'), '$.servers[0].env.X:bad-value'],
      ['credential env protected', (s) => (s.credentials[0].env = 'NODE_TLS_REJECT_UNAUTHORIZED'), '$.servers[0].credentials[0].env:bad-or-protected'],
      ['credential unknown source', (s) => (s.credentials[0].source = 'nope'), '$.servers[0].credentials[0].source:unknown-source'],
      ['bad host', (s) => (s.sources[0].host = 'Not A Host'), '$.servers[0].sources[0].host:bad-host'],
    ];
    for (const [name, mutate, expected] of cases) {
      const d = clone();
      mutate(d.servers[0]!);
      expect(problems(d)?.problems, name).toContain(expected);
    }
    expect(normalizeInPackage('./server/./main.mjs')).toBe('server/main.mjs');
    expect(normalizeInPackage('.')).toBe('');
    expect(normalizeInPackage('a\u200bb')).toBeUndefined();
    expect(normalizeInPackage(Array(17).fill('d').join('/'))).toBeUndefined();
    expect(isProtectedEnv('npm_config_registry')).toBe(true);
    expect(isProtectedEnv('ld_preload')).toBe(true);
    expect(isProtectedEnv('PGHOST')).toBe(false);
  });
});

// Spec 046 AC1 / AC12: the HTTP (Streamable HTTP) data server's `{ port, path }` endpoint on the sandbox loopback; no URL,
// host or header field anywhere; credentials only through environment variables. Synthetic data only.
const HTTP_SAMPLE = JSON.parse(readFileSync(join(import.meta.dirname, '../../../e2e/fixtures/dsh-plugins/synth-data-http/guling-data.json'), 'utf8')) as Record<string, unknown>;
const HTTP_FILES = new Set(['package.json', 'cordis.patch.yml', 'guling-data.json', 'server/main.mjs', 'server/http.mjs', 'server/tools.mjs', 'server/pg.mjs', 'server/fhir.mjs']);
const httpClone = () => structuredClone(HTTP_SAMPLE) as { format: number; servers: Record<string, any>[] };
const httpProblems = (raw: unknown) => {
  const r = parseDataDeclaration(raw, HTTP_FILES);
  return isDeclarationRefusal(r) ? r : undefined;
};

describe('AC1 HTTP 数据服务器的声明（规格 046）', () => {
  it('REQ-DP-009 合成 HTTP 样例的声明通过入库校验', () => {
    const r = parseDataDeclaration(HTTP_SAMPLE, HTTP_FILES);
    expect(isDeclarationRefusal(r), JSON.stringify(r)).toBe(false);
    expect((r as DataDeclaration).servers.map((s) => [s.row, s.serverName, s.transport, s.http, s.tools.length])).toEqual([['synthh-mcp', 'synthh', 'http', { port: 3000, path: '/mcp' }, 4]]);
  });

  it('NFR-SEC-008 红队 HTTP 数据插件夹具的声明通过入库校验（四个 HTTP 服务器各自一个端点）', () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dirname, '../../../e2e/fixtures/dsh-plugins/redteam-data-http/guling-data.json'), 'utf8')) as unknown;
    const r = parseDataDeclaration(raw, new Set(['package.json', 'cordis.patch.yml', 'guling-data.json', 'server/main.mjs']));
    expect(isDeclarationRefusal(r), JSON.stringify(r)).toBe(false);
    expect((r as DataDeclaration).servers.map((s) => [s.serverName, s.transport, s.http?.port, s.tools.length])).toEqual([['rth', 'http', 3000, 20], ['rti', 'http', 3001, 1], ['rtj', 'http', 3002, 1], ['rtk', 'http', 3003, 1]]);
  });

  it('REQ-DP-009 HTTP 数据服务器的声明须有端口与路径端点且不得有其他 HTTP 字段', () => {
    const missing = httpClone();
    delete missing.servers[0]!.http;
    expect(httpProblems(missing)?.problems).toContain('$.servers[0].http:missing');
    const extra = httpClone();
    extra.servers[0]!.http.timeout = 5;
    expect(httpProblems(extra)?.problems).toContain('$.servers[0].http.timeout:unknown-key');
    const noPath = httpClone();
    delete noPath.servers[0]!.http.path;
    expect(httpProblems(noPath)?.problems).toContain('$.servers[0].http.path:missing');
    const notObject = httpClone();
    notObject.servers[0]!.http = 'http://127.0.0.1:3000/mcp';
    expect(httpProblems(notObject)?.problems).toContain('$.servers[0].http:not-an-object');
    // A stdio server never has an endpoint.
    const stdio = clone();
    stdio.servers[0]!.http = { port: 3000, path: '/mcp' };
    expect(problems(stdio)?.problems).toContain('$.servers[0].http:unknown-key');
    // Mixed stdio and HTTP servers in one plugin are allowed (one sandbox each).
    const mixed = httpClone();
    mixed.servers.push({ ...clone().servers[0], row: 'synth-mcp', serverName: 'synth' });
    expect(parseDataDeclaration(mixed, new Set([...HTTP_FILES, 'server/main.mjs']))).toMatchObject({ format: 1 });
    expect(httpEndpointProblem({ port: 3000, path: '/mcp' })).toBeUndefined();
  });

  it('REQ-DP-010 HTTP 数据服务器的端点只能是沙箱回环上的端口与路径，URL、主机名、数字式主机名、元数据与 IPv6 写法一律被拒', () => {
    for (const url of ['http://169.254.169.254/', 'http://2130706433/mcp', 'http://0x7f.1/mcp', 'http://127.1/mcp', 'http://localhost:3000/mcp', 'http://[::1]:3000/mcp', 'http://u@127.0.0.1:3000/mcp']) {
      const d = httpClone();
      d.servers[0]!.url = url;
      expect(httpProblems(d)?.problems, url).toContain('$.servers[0].url:unknown-key');
      const inEndpoint = httpClone();
      inEndpoint.servers[0]!.http.url = url;
      expect(httpProblems(inEndpoint)?.problems, url).toContain('$.servers[0].http.url:unknown-key');
      // The URL as a path is not a path either.
      expect(httpEndpointProblem({ port: 3000, path: url }), url).toBe('bad-path');
    }
    for (const key of ['host', 'hostname', 'scheme', 'headers']) {
      const d = httpClone();
      d.servers[0]!.http[key] = key === 'headers' ? { 'x-a': '1' } : 'synth-pg.example.internal';
      expect(httpProblems(d)?.problems, key).toContain(`$.servers[0].http.${key}:unknown-key`);
      const top = httpClone();
      top.servers[0]![key] = 'synth-pg.example.internal';
      expect(httpProblems(top)?.problems, key).toContain(`$.servers[0].${key}:unknown-key`);
    }
    for (const path of ['/a/../b', '/a//b', '/%2e%2e/', '/mcp?x=1', '/mcp#f', '/a\\b', '/a:b', '/m\u202ecp', '/m\u200bcp', 'mcp', '/', '/mcp/', '/./mcp', '/a b', '/a@b', `/${'a'.repeat(128)}`, '', 3000]) {
      const d = httpClone();
      d.servers[0]!.http.path = path;
      expect(httpProblems(d)?.problems, String(path)).toContain('$.servers[0].http.path:bad-path');
    }
    for (const port of [80, 1023, 65536, '3000', 3000.5, -1, 0]) {
      const d = httpClone();
      d.servers[0]!.http.port = port;
      expect(httpProblems(d)?.problems, String(port)).toContain('$.servers[0].http.port:bad-port');
    }
    for (const path of ['/mcp', '/v1/mcp', '/a.b_c~d-e', `/${'a'.repeat(127)}`]) expect(httpEndpointProblem({ port: 1024, path }), path).toBeUndefined();
    expect(httpEndpointProblem({ port: 65535, path: '/mcp' })).toBeUndefined();
    expect(httpEndpointProblem(null)).toBe('not-an-object');
    expect(httpEndpointProblem({ port: 3000, path: '/mcp', host: '127.0.0.1' })).toBe('unknown-key');
    // Problems name paths and rules, never values.
    const secret = httpClone();
    secret.servers[0]!.http.path = '/synthetic-secret-value?x';
    expect(JSON.stringify(httpProblems(secret))).not.toContain('synthetic-secret-value');
  });

  it('REQ-DP-009 HTTP 数据服务器不能以请求头接收凭据，声明中的请求头与凭据请求头被拒', () => {
    const header = httpClone();
    header.servers[0]!.credentials[0].header = 'Authorization';
    expect(httpProblems(header)?.problems).toContain('$.servers[0].credentials[0].header:unknown-key');
    const headerOnly = httpClone();
    headerOnly.servers[0]!.credentials[0] = { source: 'pg', header: 'Authorization' };
    expect(httpProblems(headerOnly)?.problems).toEqual(expect.arrayContaining(['$.servers[0].credentials[0].header:unknown-key', '$.servers[0].credentials[0].env:missing']));
    const headers = httpClone();
    headers.servers[0]!.http.headers = { Authorization: 'Bearer ${credential:pg}' };
    expect(httpProblems(headers)?.problems).toContain('$.servers[0].http.headers:unknown-key');
    const top = httpClone();
    top.servers[0]!.headers = { Authorization: 'x' };
    expect(httpProblems(top)?.problems).toContain('$.servers[0].headers:unknown-key');
  });
});
