// Spec 040 AC5: `dsh --dump-config` row list parser — real output sample (synthetic profile), opaque custom tags, alias
// bomb, unrecognised structure throws.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDumpConfig, parseRowShapes } from '../src/dump-config.ts';

/** The technical detail of the KernelError thrown by `f` (message is the Chinese user text). */
const why = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return String((e as { detail?: string }).detail);
  }
  return 'did not throw';
};

const sample = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');

describe('REQ-KER-011 dsh --dump-config 解析出完整行清单', () => {
  it('REQ-KER-011 真实输出样本：行 id、所属包与启用状态', () => {
    const rows = parseDumpConfig(sample('dump-personal-rc1.txt'));
    expect(rows.length).toBeGreaterThan(90);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(rows.find((r) => r.id === 'tool-bash')).toMatchObject({ bundle: '@deepseek-ai/dsh-base', enabled: true });
    expect(rows.find((r) => r.id === 'tool-plugin-manager')).toEqual({ id: 'tool-plugin-manager', bundle: '@deepseek-ai/dsh-base', enabled: false });
    expect(rows.find((r) => r.id === 'acp')).toMatchObject({ bundle: '@deepseek-ai/dsh-acp-app', enabled: true });
    // `disabled: !!js …` stays an opaque expression, never evaluated
    expect(rows.find((r) => r.id === 'plugin-manager')!.condition).toMatch(/^!!js /);
  });

  it('REQ-KER-011 插件行归属其组合包，自定义标签不透明', () => {
    const text = `# == @deepseek-ai/dsh-base\n- id: tools\n  name: '@deepseek-ai/dsh-tools'\n# == @guling-fixture/js-patch\n- id: js-row\n  name: '@guling-fixture/js-patch'\n  config:\n    evil: !!js process.exit(1)\n    other: !custom whatever\n  disabled: !!js "globalThis.x = 1"\n`;
    const rows = parseDumpConfig(text);
    expect(rows).toEqual([{ id: 'tools', bundle: '@deepseek-ai/dsh-base', enabled: true }, { id: 'js-row', bundle: '@guling-fixture/js-patch', enabled: true, condition: '!!js globalThis.x = 1' }]);
  });

  it('REQ-KER-011 别名炸弹、无归属、重复行、非列表与超大输出即抛错', () => {
    const levels = 'abcdefghi'.split('');
    const bomb = ['# == @x/b', '- id: x', '  config:', '    a: &a [l, l, l, l, l, l, l, l, l]', ...levels.slice(1).map((l, i) => `    ${l}: &${l} [${Array(9).fill(`*${levels[i]}`).join(', ')}]`)].join('\n');
    expect(why(() => parseDumpConfig(bomb))).toMatch(/alias/);
    expect(why(() => parseDumpConfig('- id: x\n  name: y\n'))).toMatch(/outside any bundle/);
    expect(why(() => parseDumpConfig('# == @x/b\n- id: x\n- id: x\n'))).toMatch(/duplicate/);
    expect(why(() => parseDumpConfig('# == @x/b\nfoo: bar\n'))).toMatch(/not a list/);
    expect(why(() => parseDumpConfig('# == @x/b\n- name: y\n'))).toMatch(/valid id/);
    expect(why(() => parseDumpConfig('# == @x/b\n- id: x\n  disabled: [1]\n'))).toMatch(/disabled/);
    expect(why(() => parseDumpConfig('# == NOT A BUNDLE!\n- id: x\n'))).toMatch(/bundle header/);
    expect(why(() => parseDumpConfig('# == @x/b\n- id: x\n  config: {a: 1\n'))).toMatch(/yaml/);
    expect(why(() => parseDumpConfig(`# == @x/b\n${'#'.repeat(1024 * 1024 + 1)}\n`))).toMatch(/too large/);
  });
});

describe('REQ-KER-011 行加载的包与形状（规格 050 AC1）', () => {
  it('REQ-KER-011 行加载的包：字面量、缺失与 !!js 为 null', () => {
    const text = [
      '# == @deepseek-ai/dsh-base',
      '- id: lit',
      "  name: '@deepseek-ai/dsh-plugin-manager/tools'",
      '- id: missing',
      '  config: {a: 1}',
      '- id: js',
      '  name: !!js "require(\'x\')"',
      '- id: str',
      "  name: !!str '@x/y'",
      '- id: num',
      '  name: 42',
      '',
    ].join('\n');
    const shapes = parseRowShapes(text);
    expect(shapes.map((r) => [r.id, r.pkg])).toEqual([['lit', '@deepseek-ai/dsh-plugin-manager/tools'], ['missing', null], ['js', null], ['str', null], ['num', null]]);
    expect(shapes[0]).toMatchObject({ bundle: '@deepseek-ai/dsh-base', keys: ['id', 'name'], configSha256: 'absent', nested: false });
    expect(shapes[1]!.keys).toEqual(['config', 'id']);
    // The row list itself is unchanged (KernelRow carries no package).
    expect(parseDumpConfig(text)[0]).toEqual({ id: 'lit', bundle: '@deepseek-ai/dsh-base', enabled: true });
    // Real sample: every row has a literal package.
    const real = parseRowShapes(sample('dump-personal-rc1.txt'));
    expect(real.length).toBe(parseDumpConfig(sample('dump-personal-rc1.txt')).length);
    expect(real.filter((r) => r.pkg === null)).toEqual([]);
    // Config digest: independent of key order and layout; a `!!js` text change or a tag change changes it.
    // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
    const one = (cfg: string) => parseRowShapes(`# == @x/b\n- id: r\n  name: x\n  config:\n${cfg}`)[0]!;
    expect(one('    a: 1\n    b: [2, {c: 3}]\n').configSha256).toBe(one('    b:\n      - 2\n      - c: 3\n    a: 1\n').configSha256);
    expect(one('    a: !!js f()\n').configSha256).not.toBe(one('    a: !!js g()\n').configSha256);
    expect(one('    a: "1"\n').configSha256).not.toBe(one('    a: 1\n').configSha256);
    expect(one('    a: !!js f()\n').configSha256).not.toBe(one('    a: "!!js f()"\n').configSha256);
    // Nested entries: a mapping with id / name below the config node (not the config node itself).
    expect(one('    id: p\n    name: P\n').nested).toBe(false);
    expect(one('    plugins:\n      - id: c\n        name: y\n').nested).toBe(true);
    expect(parseRowShapes('# == @x/b\n- id: g\n  name: x\n  group: true\n  config:\n    - name: y\n')[0]).toMatchObject({ nested: true, keys: ['config', 'group', 'id', 'name'] });
    // The entries themselves: id presence and the literal name (null when computed / not a string; absent without name).
    expect(one('    a:\n      name: p\n    b:\n      - id: c\n        name: !!js f()\n      - id: d\n      - name: 7\n').nestedEntries).toEqual([{ id: false, name: 'p' }, { id: true, name: null }, { id: true }, { id: false, name: null }]);
    expect(one('    a: 1\n').nestedEntries).toEqual([]);
  });
});
