// Spec 044 AC1: intake problems of data plugins and the per-kernel-version decision against the recorded MCP definitions.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { McpServerDef } from '@guling/kernel-port';
import { dataIntakeProblems, decideDataIntake, parseDataDeclaration, type DataDeclaration } from '../src/data-plugins/index.ts';

/** Spec 050 AC9: the kernel scope comes from the kernel port (a stand-in for the dialect's `kernelScopePackage`). */
const kernelScope = (n: string) => n.startsWith('@deepseek-ai/');

const ROOT = '@guling-sample/synth-data';
const decl = parseDataDeclaration(JSON.parse(readFileSync(join(import.meta.dirname, '../../../e2e/fixtures/dsh-plugins/synth-data/guling-data.json'), 'utf8')), new Set(['server/main.mjs'])) as DataDeclaration;
const own: McpServerDef = { rowId: 'synth-mcp', bundle: ROOT, serverName: 'synth', transport: 'stdio' };
// Spec 046: the HTTP sample (official MCP template row).
const HTTP_ROOT = '@guling-sample/synth-data-http';
const httpDecl = parseDataDeclaration(JSON.parse(readFileSync(join(import.meta.dirname, '../../../e2e/fixtures/dsh-plugins/synth-data-http/guling-data.json'), 'utf8')), new Set(['server/main.mjs'])) as DataDeclaration;
const ownHttp: McpServerDef = { rowId: 'synthh-mcp', bundle: HTTP_ROOT, serverName: 'synthh', transport: 'http', url: 'http://127.0.0.1:3000/mcp' };

describe('AC1 入库判定', () => {
  it('REQ-DP-009 声明的行须存在于每个内核版本的参考定义中，同名或无法确定名称的其他 MCP 行即拒绝', () => {
    expect(decideDataIntake(decl, { '0.2.2-rc.1': [own], '0.2.2-rc.2': [own] }, ROOT)).toEqual({ admitted: ['0.2.2-rc.1', '0.2.2-rc.2'], problems: [] });
    const missing = decideDataIntake(decl, { '0.2.2-rc.1': [] }, ROOT);
    expect(missing.admitted).toEqual([]);
    expect(missing.problems).toEqual(['0.2.2-rc.1:row-mismatch:synth-mcp']);
    expect(decideDataIntake(decl, { v: [{ ...own, bundle: '@other/pkg' }] }, ROOT).admitted).toEqual([]);
    expect(decideDataIntake(decl, { v: [{ ...own, serverName: 'other' }] }, ROOT).admitted).toEqual([]);
    expect(decideDataIntake(decl, { v: [{ ...own, transport: 'unknown' }] }, ROOT).admitted).toEqual([]);
    const sameName = decideDataIntake(decl, { v: [own, { rowId: 'dup-synth-mcp', bundle: '@guling-fixture/dup-mcp-name', serverName: 'synth', transport: 'stdio' }] }, ROOT);
    expect(sameName).toEqual({ admitted: [], problems: ['v:name-conflict:dup-synth-mcp'] });
    const dynamic = decideDataIntake(decl, { v: [own, { rowId: 'dyn', bundle: ROOT, serverName: null, transport: 'stdio' }] }, ROOT);
    expect(dynamic.admitted).toEqual([]);
    // Per version: one version passes, another has a conflicting row.
    expect(decideDataIntake(decl, { a: [own], b: [own, { rowId: 'x', bundle: ROOT, serverName: 'synth', transport: 'http' }] }, ROOT).admitted).toEqual(['a']);
    // An unrelated other MCP row is fine.
    expect(decideDataIntake(decl, { v: [own, { rowId: 'other', bundle: '@x/y', serverName: 'other', transport: 'stdio' }] }, ROOT).admitted).toEqual(['v']);
  });

  it('REQ-DP-009 入库要求声明的传输与每个内核版本的行传输一致', () => {
    // Declared stdio, row http; declared http, row stdio; row unknown.
    expect(decideDataIntake(decl, { v: [{ ...own, transport: 'http', url: 'http://127.0.0.1:3000/mcp' }] }, ROOT)).toEqual({ admitted: [], problems: ['v:row-mismatch:synth-mcp'] });
    expect(decideDataIntake(httpDecl, { v: [{ ...ownHttp, transport: 'stdio' }] }, HTTP_ROOT)).toEqual({ admitted: [], problems: ['v:row-mismatch:synthh-mcp'] });
    expect(decideDataIntake(httpDecl, { v: [{ ...ownHttp, transport: 'unknown' }] }, HTTP_ROOT).admitted).toEqual([]);
    expect(decideDataIntake(httpDecl, { '0.2.2-rc.1': [ownHttp], '0.2.2-rc.2': [ownHttp] }, HTTP_ROOT)).toEqual({ admitted: ['0.2.2-rc.1', '0.2.2-rc.2'], problems: [] });
    // One version per transport judgement: a version whose row is not http is not admitted, the other is.
    expect(decideDataIntake(httpDecl, { a: [ownHttp], b: [{ ...ownHttp, transport: 'stdio' }] }, HTTP_ROOT)).toEqual({ admitted: ['a'], problems: ['b:row-mismatch:synthh-mcp'] });
    // The other rules are unchanged for HTTP: a same-named other row conflicts.
    expect(decideDataIntake(httpDecl, { v: [ownHttp, { rowId: 'x', bundle: '@x/y', serverName: 'synthh', transport: 'http', url: 'http://127.0.0.1:3000/mcp' }] }, HTTP_ROOT)).toEqual({ admitted: [], problems: ['v:name-conflict:x'] });
  });

  it('REQ-DP-009 HTTP 数据行的 URL 须恰为沙箱回环上声明的端口与路径', () => {
    for (const url of ['http://localhost:3000/mcp', 'http://127.0.0.1:3001/mcp', 'http://127.0.0.1:3000/mcp/', 'https://127.0.0.1:3000/mcp', 'http://127.0.0.1/mcp', 'http://127.1:3000/mcp', 'HTTP://127.0.0.1:3000/mcp', 'http://127.0.0.1:3000/MCP', 'http://127.0.0.1:3000/mcp?x', 'http://127.0.0.1:03000/mcp', ' http://127.0.0.1:3000/mcp', null, undefined]) {
      const def: McpServerDef = { ...ownHttp, url };
      if (url === undefined) delete def.url;
      expect(decideDataIntake(httpDecl, { v: [def] }, HTTP_ROOT), String(url)).toEqual({ admitted: [], problems: ['v:row-mismatch:synthh-mcp'] });
    }
    expect(decideDataIntake(httpDecl, { v: [ownHttp] }, HTTP_ROOT).admitted).toEqual(['v']);
    // A stdio row's URL is irrelevant (never compared).
    expect(decideDataIntake(decl, { v: [{ ...own, url: null }] }, ROOT).admitted).toEqual(['v']);
  });

  it('REQ-DP-009 方言没有 mcpServersOf 的内核版本不接受数据入库与挂载', () => {
    expect(decideDataIntake(decl, {}, ROOT)).toEqual({ admitted: [], problems: ['no-kernel-version'] });
  });

  it('REQ-DP-009 导入 @deepseek-ai 的数据插件被拒', () => {
    expect(dataIntakeProblems({ packages: [{ name: ROOT, hasInstallScript: false }], rootIndex: 0, hints: [{ kind: 'kernel-import' }], kernelScope })).toEqual(['data-kernel-import']);
    expect(dataIntakeProblems({ packages: [{ name: ROOT, hasInstallScript: false }, { name: '@deepseek-ai/dsh-x', hasInstallScript: false }], rootIndex: 0, hints: [], kernelScope })).toEqual(['data-kernel-import']);
    expect(dataIntakeProblems({ packages: [{ name: ROOT, hasInstallScript: false }], rootIndex: 0, hints: [{ kind: 'executable' }], kernelScope })).toEqual([]);
    // A DSH patch file naming the kernel's own row plugins ('@deepseek-ai/dsh-mcp-client') is a row declaration, not an
    // import: every DSH plugin has one (found on the stack with the synthetic sample).
    // Kernel review L4: exempt only in the ROOT package's own `dsh.bundle.patch` file(s) (the report's `bundlePatches`).
    const pkgs = [{ name: ROOT, hasInstallScript: false }, { name: 'dep', hasInstallScript: false }];
    const bundlePatches = [{ package: 0, path: 'cordis.patch.yml' }, { package: 1, path: 'dep.patch.yml' }];
    expect(dataIntakeProblems({ packages: pkgs, rootIndex: 0, bundlePatches, hints: [{ kind: 'kernel-import', package: 0, path: 'cordis.patch.yml' }], kernelScope })).toEqual([]);
    expect(dataIntakeProblems({ packages: pkgs, rootIndex: 0, hints: [{ kind: 'kernel-import', package: 0, path: 'cordis.patch.yml' }], kernelScope })).toEqual(['data-kernel-import']);
    expect(dataIntakeProblems({ packages: pkgs, rootIndex: 0, bundlePatches, hints: [{ kind: 'kernel-import', package: 0, path: 'other.yml' }], kernelScope })).toEqual(['data-kernel-import']);
    expect(dataIntakeProblems({ packages: pkgs, rootIndex: 0, bundlePatches, hints: [{ kind: 'kernel-import', package: 1, path: 'dep.patch.yml' }], kernelScope })).toEqual(['data-kernel-import']);
    expect(dataIntakeProblems({ packages: pkgs, rootIndex: 0, bundlePatches, hints: [{ kind: 'kernel-import', package: 0, path: 'server/main.mjs' }], kernelScope })).toEqual(['data-kernel-import']);
    expect(dataIntakeProblems({ packages: pkgs, rootIndex: 0, bundlePatches, hints: [{ kind: 'kernel-import', package: 0, path: 'lib/x.yaml' }], kernelScope })).toEqual(['data-kernel-import']);
    // Re-review: an author-controlled `dsh.bundle.patch` list naming a code file never exempts that file.
    const forged = [{ package: 0, path: 'cordis.patch.yml' }, { package: 0, path: 'server/lib.mjs' }];
    expect(dataIntakeProblems({ packages: pkgs, rootIndex: 0, bundlePatches: forged, hints: [{ kind: 'kernel-import', package: 0, path: 'server/lib.mjs' }], kernelScope })).toEqual(['data-kernel-import']);
  });

  it('REQ-DP-009 数据插件中有安装脚本的包即入库被拒', () => {
    expect(dataIntakeProblems({ packages: [{ name: ROOT, hasInstallScript: false }, { name: 'dep', hasInstallScript: true }], rootIndex: 0, hints: [], kernelScope })).toEqual(['data-build-unsupported']);
  });
});
