import { testSuite } from '@guling/crypto';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PLUGIN_BUILTIN_ALLOWLIST,
  PLUGIN_NAME,
  PLUGIN_PACKAGE_ALLOWLIST,
  bundleAdvisories,
  bundleHash,
  isAllowedPluginImport,
  manifestHash,
  pluginArgsProblem,
  pluginBundleProblems,
  pluginManifestProblem,
  pluginResultProblem,
  pluginToolProblem,
  toolIntakeProblem,
  type PluginBundle,
} from '../../src/index.ts';

const MAIN = `import { defineConnector } from '@guling/mcp-kit/plugin';\nimport { tools } from './tools.ts';\nexport default defineConnector({ name: 'p-demo', tools });\n`;
const TOOLS = `import { z } from 'zod';\nexport const tools = [];\n`;
const bundle = (files: Record<string, string> = { 'src/main.ts': MAIN, 'src/tools.ts': TOOLS }, extra: Record<string, unknown> = {}): PluginBundle =>
  ({ format: 1, name: 'p-demo', files, ...extra }) as PluginBundle;
const rules = (b: unknown) => pluginBundleProblems(b).map((p) => p.code);
const withMain = (body: string) => bundle({ 'src/main.ts': `${MAIN}${body}`, 'src/tools.ts': TOOLS });
const imports = (body: string) => pluginBundleProblems(withMain(body)).filter((p) => p.code === 'import').length;

const tool = (meta: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  name: 'bmi_category',
  title: 'BMI 分级',
  description: '合成示例',
  inputSchema: { type: 'object', properties: { heightCm: { type: 'number' } } },
  _meta: { guling: { kind: 'read', level: 'L0', ...meta } },
  ...extra,
});

describe('plugin rules (spec 038 AC2)', () => {
  it('a well-formed bundle has no problems', () => {
    expect(pluginBundleProblems(bundle())).toEqual([]);
    expect(pluginBundleProblems(bundle(), 'p-demo')).toEqual([]);
    expect(rules({ ...bundle(), name: 'p-other' })).toEqual([]);
    expect(pluginBundleProblems({ ...bundle(), name: 'p-other' }, 'p-demo').map((p) => p.code)).toEqual(['name-mismatch']);
  });

  it('REQ-DP-003 插件工具只读且不超过 L2', () => {
    expect(pluginToolProblem(tool({}))).toBeUndefined();
    expect(pluginToolProblem(tool({ level: 'L2' }))).toBeUndefined();
    expect(pluginToolProblem(tool({ kind: 'write' }))).toBe('tool-not-read-only');
    expect(pluginToolProblem(tool({ level: 'L3' }))).toBe('level-too-high');
    expect(pluginToolProblem({ name: 'x' })).toBe('missing _meta.guling');
    expect(pluginManifestProblem(Array.from({ length: 16 }, () => tool({})))).toBeUndefined();
    expect(pluginManifestProblem(Array.from({ length: 17 }, () => tool({})))).toBe('too-many-tools');
    // The connector-wide intake still applies: a plugin tool is also a connector tool.
    expect(toolIntakeProblem('p-demo', tool({}), {})).toBeUndefined();
    expect(toolIntakeProblem('p-demo', tool({}, { name: 'Bad-Name' }), {})).toBe('bad tool name');
  });

  it('REQ-DP-003 插件不得声明标识与句柄参数', () => {
    expect(pluginToolProblem(tool({ level: 'L2', identifiers: { 'items[].mrn': 'patient' } }))).toBe('identifiers-declared');
    expect(pluginToolProblem(tool({ handleParams: { patient: 'patient' } }))).toBe('handle-params-declared');
    expect(pluginToolProblem(tool({ identifiers: {} }))).toBe('identifiers-declared');
    // Without handleParams an identifying-looking parameter cannot pass the shared intake (spec 017 AC4).
    const named = tool({}, { inputSchema: { type: 'object', properties: { patientName: { type: 'string' } } } });
    expect(toolIntakeProblem('p-demo', named, {})).toMatch(/^undeclared identifying parameter patientName/);
  });

  it('REQ-DP-008 源码包只允许 .ts 且限制行长', () => {
    expect(rules(bundle({ 'src/main.ts': MAIN, 'src/tools.ts': TOOLS, 'src/data.json': '{}' }))).toContain('path');
    expect(rules(bundle({ 'src/main.ts': MAIN, 'src/tools.ts': TOOLS, 'src/x.js': '' }))).toContain('path');
    expect(rules(bundle({ 'src/main.ts': MAIN, 'src/tools.ts': TOOLS, 'lib/x.ts': '' }))).toContain('path');
    expect(rules(bundle({ 'src/main.ts': MAIN, 'src/tools.ts': TOOLS, 'src/../x.ts': '' }))).toContain('path');
    expect(rules(bundle({ 'src/main.ts': MAIN, 'src/tools.ts': TOOLS, 'src/A.ts': '' }))).toContain('path');
    expect(rules(bundle({ 'src/tools.ts': TOOLS }))).toContain('entry');
    expect(rules(bundle({ 'src/main.ts': 'export const x = 1;\n' }))).toContain('entry');
    expect(rules(bundle({}))).toContain('file-count');
    const many = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`src/f${i}.ts`, '']));
    expect(rules(bundle({ ...many, 'src/main.ts': MAIN, 'src/tools.ts': TOOLS }))).toContain('file-count');
    expect(rules(bundle({ 'src/main.ts': MAIN, 'src/tools.ts': TOOLS, 'src/big.ts': `// ${'x'.repeat(900)}\n`.repeat(300) }))).toContain('file-size');
    const parts = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`src/p${i}.ts`, `// ${'y'.repeat(900)}\n`.repeat(250)]));
    expect(rules(bundle({ ...parts, 'src/main.ts': MAIN, 'src/tools.ts': TOOLS }))).toContain('total-size');
    expect(rules(withMain(`// ${'z'.repeat(1000)}\n`))).toContain('line-length');
    expect(rules(withMain(`// ${'z'.repeat(990)}\n`))).not.toContain('line-length');
    expect(rules(withMain('const a = "\uD800";\n'))).toContain('utf8');
    expect(rules(withMain('const a = "\u0000";\n'))).toContain('utf8');
    expect(rules({ format: 2, name: 'p-demo', files: { 'src/main.ts': MAIN } })).toContain('format');
    expect(rules({ format: 1, name: 'demo', files: { 'src/main.ts': MAIN } })).toContain('name');
    expect(rules({ format: 1, name: 'p-demo', files: [] })).toContain('format');
    expect(rules({ format: 1, name: 'p-demo', files: { 'src/main.ts': 1 } })).toContain('format');
    expect(rules(null)).toEqual(['format']);
    expect(PLUGIN_NAME.test('p-bmi')).toBe(true);
    expect(PLUGIN_NAME.test(`p-${'a'.repeat(29)}`)).toBe(true);
    for (const bad of ['bmi', 'p-', 'p-b', 'p-Bmi', 'p-1bmi', `p-${'a'.repeat(30)}`]) expect(PLUGIN_NAME.test(bad)).toBe(false);
  });

  it('NFR-SEC-001 双向与零宽字符被拒绝', () => {
    for (const ch of ['\u202A', '\u202E', '\u2066', '\u2069', '\u200E', '\u200F', '\u061C']) expect(rules(withMain(`const s = 'a${ch}b';\n`))).toContain('bidi-char');
    for (const ch of ['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF', '\u00AD']) expect(rules(withMain(`const s = 'a${ch}b';\n`))).toContain('invisible-char');
    const found = pluginBundleProblems(withMain('// ok\nconst s = \'\u202E\';\n')).find((p) => p.code === 'bidi-char');
    expect(found).toMatchObject({ file: 'src/main.ts', line: 5 });
    expect(rules(withMain('const s = \'中文与 emoji 🙂\';\n'))).toEqual([]);
  });

  it('REQ-DP-008 数据块与动态代码列为提示项', () => {
    expect(bundleAdvisories(bundle())).toEqual([]);
    const advisory = (body: string) => bundleAdvisories(withMain(body)).map((a) => a.code);
    expect(advisory("const m = await import('./tools.ts');\n")).toEqual(['dynamic-import']);
    expect(advisory('eval("1");\n')).toEqual(['eval']);
    expect(advisory('const f = Function("return 1");\nconst g = new Function("x", "return x");\n')).toEqual(['function-constructor', 'function-constructor']);
    expect(advisory('const e = process.env;\n')).toEqual(['process']);
    expect(advisory('const g = globalThis;\n')).toEqual(['global-this']);
    expect(advisory(`const b = '${'QUJD'.repeat(130)}';\n`)).toEqual(['base64-blob']);
    expect(advisory(`const s = \`${'数据'.repeat(600)}\`;\n`)).toEqual(['data-block']);
    expect(advisory(`const a = [\n${'  1234567890,\n'.repeat(200)}];\n`)).toEqual(['data-block']);
    // Comments, strings and member names are not code.
    expect(advisory('// eval(x) and process.env\n/* globalThis */\nconst s = "eval(1)";\nconst o = { eval: 1 };\nconst v = o.eval;\n')).toEqual([]);
    expect(bundleAdvisories(withMain('const e = process.env;\n'))[0]).toMatchObject({ file: 'src/main.ts', line: 4 });
    // Advisories never reject.
    expect(pluginBundleProblems(withMain('eval("1");\n'))).toEqual([]);
  });

  it('NFR-SEC-001 源码包导入只允许相对路径、@guling/mcp-kit/plugin、zod 与内置模块允许清单', () => {
    for (const spec of ['@guling/mcp-kit/plugin', 'zod', 'zod/v4', 'zod/v4/core', 'node:crypto', 'crypto', 'node:util/types', 'timers/promises', 'node:path/posix', 'assert/strict', 'string_decoder']) {
      expect(isAllowedPluginImport(spec), spec).toBe(true);
    }
    for (const spec of ['@guling/mcp-kit', '@guling/mcp-kit/testing', '@guling/core', 'zod/../x', 'node:fs', 'fs', 'fs/promises', 'node:os', 'os', 'child_process', 'node:http', 'net', 'vm', 'worker_threads', 'module', 'node:module', 'wasi', 'node:sqlite', 'node:test', 'path/win32', 'util/../fs', 'data:text/javascript,1', 'https://x.example/a.js', 'file:///etc/passwd', '/plugin/x.ts', 'lodash']) {
      expect(isAllowedPluginImport(spec), spec).toBe(false);
    }
    expect(imports("import { readFileSync } from 'node:fs';\n")).toBe(1);
    expect(imports('import{x}from"os";\n')).toBe(1);
    expect(imports("import 'node:http';\n")).toBe(1);
    expect(imports("export * from 'node:child_process';\n")).toBe(1);
    expect(imports("export { a } from 'vm';\n")).toBe(1);
    expect(imports("import type { X } from '@guling/core';\n")).toBe(1);
    expect(imports("import x from\n  // comment\n  'node:net';\n")).toBe(1);
    expect(imports("const m = await import('node:worker_threads');\n")).toBe(1);
    expect(imports("import { createHash } from 'node:crypto';\nimport { inspect } from 'util';\nimport { setTimeout as wait } from 'node:timers/promises';\n")).toBe(0);
    expect(imports("export const s = \"import x from 'fs'\";\n// import 'fs'\nconst u = import.meta.url;\n")).toBe(0);
    // Relative imports must name a .ts file of the bundle, inside src/.
    expect(imports("import { a } from './missing.ts';\n")).toBe(1);
    expect(imports("import { a } from './tools';\n")).toBe(1);
    expect(imports("import { a } from '../package.json';\n")).toBe(1);
    expect(imports("import { tools as t } from './tools.ts';\n")).toBe(0);
    // The two lists the sandbox hooks also hold (apps/plugin-runner/sandbox/hooks.ts compares against these).
    expect([...PLUGIN_BUILTIN_ALLOWLIST]).toEqual(['buffer', 'crypto', 'util', 'util/types', 'url', 'events', 'string_decoder', 'timers', 'timers/promises', 'path', 'path/posix', 'assert', 'assert/strict']);
    expect([...PLUGIN_PACKAGE_ALLOWLIST]).toEqual(['@guling/mcp-kit/plugin', 'zod']);
  });

  it('REQ-KER-005 源码包不能携带入口、技能或挂载字段', () => {
    for (const field of ['entry', 'skills', 'mounts', 'mcpServers', 'plugins', 'scripts']) {
      expect(rules(bundle(undefined, { [field]: field === 'entry' ? 'main.js' : [] }))).toContain('bundle-field');
    }
    expect(rules(bundle({ 'src/main.ts': MAIN, 'src/tools.ts': TOOLS, 'SKILL.md': '# x' }))).toContain('path');
  });

  it('bundleHash is SHA-256 over sorted path \\0 content \\0', () => {
    const b = bundle({ 'src/tools.ts': TOOLS, 'src/main.ts': MAIN });
    const expected = createHash('sha256').update(`src/main.ts\0${MAIN}\0src/tools.ts\0${TOOLS}\0`, 'utf8').digest('hex');
    expect(bundleHash(b, testSuite().hash)).toBe(expected);
    expect(bundleHash(bundle({ 'src/main.ts': MAIN, 'src/tools.ts': TOOLS }), testSuite().hash)).toBe(expected);
    expect(bundleHash(bundle({ 'src/main.ts': MAIN, 'src/tools.ts': `${TOOLS} ` }), testSuite().hash)).not.toBe(expected);
  });

  it('manifestHash covers the normalised manifest only', () => {
    const a = tool({});
    const noisy = { ...a, extra: 'ignored', _meta: { guling: a._meta.guling, other: 1 } };
    expect(manifestHash([a], testSuite().hash)).toBe(manifestHash([noisy], testSuite().hash));
    expect(manifestHash([a], testSuite().hash)).not.toBe(manifestHash([tool({ level: 'L1' })], testSuite().hash));
    expect(manifestHash([a, tool({}, { name: 'b' })], testSuite().hash)).toBe(manifestHash([tool({}, { name: 'b' }), a], testSuite().hash));
    expect(manifestHash([a], testSuite().hash)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('NFR-PRIV-002 pluginArgsProblem: size and handle-shaped values anywhere', () => {
    expect(pluginArgsProblem({ heightCm: 170, weightKg: 65 })).toBeUndefined();
    expect(pluginArgsProblem({ q: 'h_abcdefghijklmnopqrst' })).toBe('plugin-args-handle');
    expect(pluginArgsProblem({ nested: [{ deep: { v: '患者 h_abcdefghijklmnopqrs2 的' } }] })).toBe('plugin-args-handle');
    expect(pluginArgsProblem({ ['h_abcdefghijklmnopqrst']: 1 })).toBe('plugin-args-handle');
    expect(pluginArgsProblem({ q: 'h_short' })).toBeUndefined();
    expect(pluginArgsProblem({ q: 'x'.repeat(16 * 1024) })).toBe('plugin-args-too-large');
    expect(pluginArgsProblem({ q: 'x'.repeat(16 * 1024 - 10) })).toBeUndefined();
  });

  it('NFR-PRIV-002 pluginResultProblem: identifier rules and the raw token, rule names only', () => {
    const token = 'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJkYXRhLXBsYW5lIn0.c2lnbmF0dXJlLXNpZ25hdHVyZS1zaWduYXR1cmU';
    expect(pluginResultProblem({ bmi: 22.5, category: '正常' }, token)).toBeUndefined();
    expect(pluginResultProblem({ phone: '13812345678' }, token)).toBe('手机号');
    expect(pluginResultProblem({ list: [{ id: '11010519491231002X' }] }, token)).toBe('身份证号');
    expect(pluginResultProblem({ n: 13812345678 }, token)).toBe('手机号');
    expect(pluginResultProblem('病历号: AB12345', token)).toBe('病历号');
    expect(pluginResultProblem({ echo: `token ${token}` }, token)).toBe('token');
    expect(pluginResultProblem({ echo: token.split('.')[2] }, token)).toBe('token');
  });
});
