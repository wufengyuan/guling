// Spec 040 design 3.1 / ADR-0047 (security review M5): the static, conservative classifier of plugin archive content.
import { describe, expect, it } from 'vitest';
import { classifyPackage, classifyPatch } from '../src/index.ts';

const OWN = '@guling-fixture/x';
const idiom = `!!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('${OWN}/package.json')), 'skills')`;
const pkg = (manifest: Record<string, unknown>, files: [string, string][] = []) => classifyPackage({ name: OWN, manifest: { name: OWN, version: '1.0.0', ...manifest }, files: files.map(([path, d]) => ({ path, data: Buffer.from(d) })) });

describe('REQ-KER-011 插件内容的静态分类（规格 040，安全审查 M5）', () => {
  it('REQ-KER-011 只有本包路径惯用法的 !!js 不算可执行，其余写法一律可执行', () => {
    expect(classifyPatch(`- insert:\n    - id: s\n      config:\n        customSkillDirs:\n          - ${idiom}\n`, OWN)).toEqual([]);
    expect(classifyPatch("- id: x\n  config:\n    v: !!js \"1 + 1\"\n", OWN)).toEqual(['patch-js']);
    // `!!%6As` is `!!js` spelled with a percent escape.
    expect(classifyPatch("- id: x\n  config:\n    v: !!%6As \"1 + 1\"\n", OWN)).toContain('patch-js');
    // A %TAG directive can alias any handle to the js tag.
    expect(classifyPatch("%TAG !e! tag:yaml.org,2002:\n---\n- id: x\n  config:\n    v: !e!js \"1\"\n", OWN)).toContain('patch-directive');
    expect(classifyPatch('- id: x\n  config:\n    v: !<tag:example.com,2026:x> y\n', OWN)).toContain('patch-custom-tag');
    expect(classifyPatch('- id: [unclosed\n', OWN)).toContain('patch-unparseable');
  });

  it('REQ-KER-011 stdio MCP 的判定读取解析后的 transport 值（含转义写法）', () => {
    expect(classifyPatch('- insert:\n    - id: m\n      config:\n        transport: stdio\n', OWN)).toEqual(['stdio-mcp']);
    expect(classifyPatch('- insert:\n    - id: m\n      config:\n        transport: "std\\x69o"\n', OWN)).toEqual(['stdio-mcp']);
    expect(classifyPatch('- insert:\n    - id: m\n      config:\n        transport: http\n', OWN)).toEqual([]);
    expect(classifyPatch('- insert:\n    - id: m\n      config:\n        transport: [stdio]\n', OWN)).toEqual(['mcp-transport-unknown']);
  });

  it('REQ-KER-011 入口字段与无扩展名文件算可执行，只有自引用的 exports 例外', () => {
    const base = { dsh: { bundle: { patch: './p.yml' } } };
    const files: [string, string][] = [['p.yml', '[]\n'], ['skills/a/SKILL.md', '---\nname: a\ndescription: d\n---\n']];
    expect(pkg({ ...base, exports: { './package.json': './package.json' } }, files).executable).toBe(false);
    // `main` pointing at a text file still makes the package loadable as code.
    expect(pkg({ ...base, main: './notes.txt' }, [...files, ['notes.txt', 'x']]).reasons).toContain('entry-main');
    for (const f of ['module', 'browser', 'imports'] as const) expect(pkg({ ...base, [f]: './x.json' }, files).reasons, f).toContain(`entry-${f}`);
    expect(pkg({ ...base, exports: { '.': './x.json', './package.json': './package.json' } }, files).reasons).toContain('entry-exports');
    expect(pkg(base, [...files, ['tool', '#!/bin/sh\n']]).reasons).toContain('extensionless-file');
  });

  it('REQ-KER-011 脚本文件、shebang、commands 下的非 markdown 与没有 transport 的 command / args 都算可执行（复审 N3）', () => {
    const base = { dsh: { bundle: { patch: './p.yml' } } };
    const files: [string, string][] = [['p.yml', '[]\n'], ['skills/a/SKILL.md', '---\nname: a\ndescription: d\n---\n']];
    for (const f of ['tools/run.sh', 'x.py', 'a.ps1', 'b.rb', 'c.bat']) expect(pkg(base, [...files, [f, 'echo']]).reasons, f).toContain('script-file');
    expect(pkg(base, [...files, ['notes.md', '#!/usr/bin/env node\n']]).reasons).toContain('shebang');
    expect(pkg(base, [...files, ['commands/run.json', '{}']]).reasons).toContain('command-non-markdown');
    expect(pkg(base, [...files, ['commands/run.md', '# run']]).executable).toBe(false);
    expect(classifyPatch('- insert:\n    - id: m\n      config:\n        command: node\n', OWN)).toEqual(['stdio-mcp']);
    expect(classifyPatch('- insert:\n    - id: m\n      config:\n        args: [a]\n', OWN)).toEqual(['stdio-mcp']);
    expect(classifyPatch('- insert:\n    - id: m\n      config:\n        transport: http\n        url: http://x\n', OWN)).toEqual([]);
  });
});
