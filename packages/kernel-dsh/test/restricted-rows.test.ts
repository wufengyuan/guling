// Spec 050 AC3: which rows of a resolved configuration a plugin composition may not have. A synthetic rule over a
// synthetic dump (dump-restricted.txt) covers every step of design §4; the real rc.1 / rc.2 samples check that the
// generated base shapes leave a plugin-free personal composition without restricted rows.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { packageOf, parseRowShapes, restrictedRows, type BaseRowShape, type RowPackageRule } from '../src/dump-config.ts';
import { DshAdapter } from '../src/index.ts';

const sample = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');

const PRISTINE = [
  '# == @deepseek-ai/dsh-base',
  '- id: tools',
  "  name: '@deepseek-ai/dsh-tools'",
  '- id: tool-plugin-manager',
  "  name: '@deepseek-ai/dsh-plugin-manager/tools'",
  '- id: tool-subagent',
  "  name: '@deepseek-ai/dsh-tool-subagent'",
  '  config:',
  '    toolName: subagent',
  '    provider: spawn',
  '- id: tool-todo',
  "  name: '@deepseek-ai/dsh-tool-todo'",
  '  config:',
  '    allowParallelInProgress: true',
  '- id: acp',
  "  name: '@deepseek-ai/dsh-acp'",
  '  inject:',
  '    - agent',
  '  config:',
  '    provider: guling',
  '    model: deployment-model',
  '- id: tool-inject',
  "  name: '@deepseek-ai/dsh-tool-inject'",
  '  inject:',
  '    - tools',
  '',
].join('\n');

const baseShapes: Record<string, BaseRowShape> = Object.fromEntries(parseRowShapes(PRISTINE).map((r) => [r.id, { keys: r.keys.filter((k) => k !== 'disabled'), configSha256: r.configSha256, otherSha256: r.otherSha256 }]));
const rule: RowPackageRule = {
  kernelScope: /^@deepseek-ai\//,
  allowed: ['@deepseek-ai/dsh-mcp-client', '@deepseek-ai/dsh-skill-filesystem'],
  nestedRestricted: true,
  rowKeys: ['config', 'disabled', 'id', 'inject', 'name'],
  layerOwnedConfigRows: { personal: ['acp'] },
  basePackages: Object.fromEntries(parseRowShapes(PRISTINE).map((r) => [r.id, r.pkg!])),
  baseRowShapes: { personal: baseShapes },
  kernelTreePackages: new Set(['yaml', 'zod', '@deepseek-ai/dsh-tools']),
};
const OWN = new Set(['@guling-e2e/own']);
const restricted = (own: ReadonlySet<string> = OWN, r: RowPackageRule = rule) => restrictedRows(sample('dump-restricted.txt'), r, 'personal', own);

describe('REQ-KER-011 插件行可加载的包（规格 050 AC3）', () => {
  it('REQ-KER-011 受限行：基础行按包豁免、允许清单逐字匹配、本组合的包可加载；路径、冒名的内核包与 null 受限', () => {
    const out = restricted();
    // Not restricted: pristine base rows (disabled may differ), a layer-owned row with another config, the composition's
    // own package and its subpath, an exactly allowed specifier, a config whose root (not a nested entry) has id / name.
    for (const id of ['tools', 'tool-plugin-manager', 'acp', 'own-main', 'own-sub', 'own-root-config', 'mcp']) expect(out, id).not.toContain(id);
    // Restricted: a rewritten base row config, a base row with another key set, `.` / `..` / dot segments, a subpath of an
    // allowed package, kernel packages (enabled or not, an impostor of a base package), null names (absent, `!!js`,
    // `!!str`), absolute paths, file URLs and `node:` specifiers, an unknown row key, nested entries.
    for (const id of ['tool-subagent', 'tool-todo', 'own-dotdot', 'own-dot', 'own-dotx', 'own-dotend', 'mcp-sub', 'bash', 'bash-off', 'web', 'mcp-manager', 'impostor', 'no-name', 'js-name', 'str-tag', 'abs', 'file-url', 'node-fs', 'group-key', 'nested']) expect(out, id).toContain(id);
    expect(out).toEqual([...out].toSorted());
  });

  it('REQ-KER-011 自有代码行的配置中带 name 键的普通字段不算分组子项；带 id、内核 / 路径 / 内置 / 计算的 name 或非自有包的行仍受限（规格 050 修订 2026-11-28）', () => {
    const out = restricted();
    // Shaped like a third-party plugin's field policy (`identifierPolicy: { name: pseudonym }`): own code, plain names.
    expect(out).not.toContain('own-config-name');
    for (const id of ['own-config-name-kernel', 'own-config-name-tree', 'own-config-name-path', 'own-config-name-builtin', 'own-config-name-js', 'own-config-name-num', 'own-config-id', 'allowed-config-name', 'other-config-name', 'nested']) expect(out, id).toContain(id);
    // Not own (not fetched / not loadable): restricted again.
    expect(restricted(new Set())).toContain('own-config-name');
    // Without an install-tree list every name is foreign (fail closed).
    const { kernelTreePackages: _drop, ...noTree } = rule;
    expect(restricted(OWN, noTree)).toContain('own-config-name');
  });

  it('REQ-KER-011 本组合声明但未安装或不含代码的包，以及内核安装树中的包名受限', () => {
    // `ownPackages` holds only fetched, statically loadable packages: a declared package missing from it is restricted.
    expect(restricted(new Set())).toEqual(expect.arrayContaining(['own-main', 'own-sub', 'own-root-config']));
    expect(restricted()).toContain('undeclared');
    // A name in the kernel's install tree is restricted even when the composition claims it.
    expect(restricted(new Set([...OWN, 'yaml']))).toContain('tree');
    // Without an install-tree list every row outside the kernel scope is restricted (fail closed).
    const { kernelTreePackages: _drop, ...noTree } = rule;
    expect(restricted(OWN, noTree)).toEqual(expect.arrayContaining(['own-main', 'own-sub']));
    expect(restricted(OWN, noTree)).not.toContain('mcp');
  });

  it('REQ-KER-011 跨归档修补他包行的 name 在核对时受限', () => {
    // T001 E1: DSH itself skips a patch that changes a row's name ("name mismatch"); should a resolved row still carry a
    // kernel package after another archive's patch, it is restricted wherever it sits.
    expect(restricted()).toContain('cross-patched');
    expect(parseRowShapes(sample('dump-restricted.txt')).find((r) => r.id === 'cross-patched')).toMatchObject({ bundle: '@guling-e2e/own', pkg: '@deepseek-ai/dsh-tool-bash' });
  });

  it('REQ-KER-011 Node 内置模块名的行受限', () => {
    const out = restricted(new Set([...OWN, 'fs', 'child_process']));
    expect(out).toContain('builtin-fs');
    expect(out).toContain('builtin-cp');
  });

  it('REQ-KER-011 基础行的其他行级值（如 inject）被改写即受限；整体写入配置的行也只豁免配置（安全审查 L1）', () => {
    // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this case
    const text = (acpInject: string, toolInject: string) => [
      '# == @deepseek-ai/dsh-base',
      '- id: acp',
      "  name: '@deepseek-ai/dsh-acp'",
      `  inject: [${acpInject}]`,
      '  config: {provider: other, model: other}',
      '- id: tool-inject',
      "  name: '@deepseek-ai/dsh-tool-inject'",
      `  inject: [${toolInject}]`,
      '  disabled: true',
      '',
    ].join('\n');
    expect(restrictedRows(text('agent', 'tools'), rule, 'personal', OWN)).toEqual([]);
    expect(restrictedRows(text('agent', 'tools, extra'), rule, 'personal', OWN)).toEqual(['tool-inject']);
    expect(restrictedRows(text('other', 'tools'), rule, 'personal', OWN)).toEqual(['acp']);
  });

  it('REQ-KER-011 基础段之外与基础 id 相同的包不被豁免；没有该策略的基础形状即抛错', () => {
    expect(packageOf('@a/b/c/d')).toBe('@a/b');
    expect(packageOf('a/b')).toBe('a');
    expect(() => restrictedRows(sample('dump-restricted.txt'), rule, 'authoring', OWN)).toThrow();
  });

  it('REQ-KER-011 第三方插件形状：自有行配置含字段名策略 { name: pseudonym } 时（真实样本）不受限', () => {
    // Synthetic plugin shaped like a published third-party DSH plugin's `cordis.patch.yml` insert (as `--dump-config` prints it).
    const plugin = ['# == synthetic-anonymizer', '- id: synthetic-anonymizer', "  name: 'synthetic-anonymizer'", '  config:', "    baseURL: 'http://127.0.0.1:11434/v1'", '    maxRounds: 3', '    identifierPolicy:', '      name: pseudonym', '      phone: pseudonym', '    quasiPolicy:', '      date: shift', '    allowValues: []', ''].join('\n');
    for (const [version, file] of [['0.2.2-rc.1', 'dump-personal-rc1.txt'], ['0.2.2-rc.2', 'dump-personal-rc2.txt']] as const) {
      const prep = new DshAdapter({ version }).profilePreparation!;
      const text = `${sample(file).trimEnd()}\n${plugin}`;
      expect(prep.restrictedPluginRows!(text, 'personal', new Set(['synthetic-anonymizer'])), version).toEqual([]);
      // Not fetched as an own package: restricted (fail closed).
      expect(prep.restrictedPluginRows!(text, 'personal', new Set()), version).toEqual(['synthetic-anonymizer']);
      // The same field naming a kernel package stays restricted.
      expect(prep.restrictedPluginRows!(text.replace('name: pseudonym', "name: '@deepseek-ai/dsh-tool-bash'"), 'personal', new Set(['synthetic-anonymizer'])), version).toEqual(['synthetic-anonymizer']);
    }
  });

  it('REQ-KER-011 「修改此插件」派生草稿：补丁行仍加载原包名时受限（kernel-package-row 复现），改为草稿自己的包名后不受限', () => {
    // Shaped like a published DSH plugin's `cordis.patch.yml` insert, after the fork renamed the package to `-mod-<hex>`.
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- local to this test
    const plugin = (pkg: string) => ['# == synthetic-pipeline-mod-9f01ae', '- id: synthetic-pipeline', `  name: ${pkg}`, '  config:', '    stageDelayMs: 600', ''].join('\n');
    const own = new Set(['synthetic-pipeline-mod-9f01ae']);
    for (const [version, file] of [['0.2.2-rc.1', 'dump-personal-rc1.txt'], ['0.2.2-rc.2', 'dump-personal-rc2.txt']] as const) {
      const prep = new DshAdapter({ version }).profilePreparation!;
      const text = (pkg: string) => `${sample(file).trimEnd()}\n${plugin(pkg)}`;
      expect(prep.restrictedPluginRows!(text('synthetic-pipeline'), 'personal', own), version).toEqual(['synthetic-pipeline']);
      expect(prep.restrictedPluginRows!(text('synthetic-pipeline-mod-9f01ae'), 'personal', own), version).toEqual([]);
    }
  });

  it('REQ-KER-011 不含插件的个人组合（真实样本）没有受限行', () => {
    for (const [version, file] of [['0.2.2-rc.1', 'dump-personal-rc1.txt'], ['0.2.2-rc.2', 'dump-personal-rc2.txt']] as const) {
      const prep = new DshAdapter({ version }).profilePreparation!;
      expect(prep.restrictedPluginRows!(sample(file), 'personal', new Set()), version).toEqual([]);
    }
  });
});
