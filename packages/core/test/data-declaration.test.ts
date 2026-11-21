// Spec 044 AC1 / AC16: the data declaration's strict rules, launch definition and environment checks. Synthetic data only.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isDeclarationRefusal, isProtectedEnv, normalizeInPackage, parseDataDeclaration, type DataDeclaration } from '../src/data-plugins/index.ts';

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
    const http = clone();
    http.servers[0]!.transport = 'http';
    expect(problems(http)?.code).toBe('data-transport-unsupported');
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
