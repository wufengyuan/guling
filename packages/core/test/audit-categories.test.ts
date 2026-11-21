// Spec 045 T004 (AC14, design 2.6): the fixed audit category table and its coverage over every audit type literal in the
// code (TypeScript `type: '…'` and SQL literals in migrations).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AUDIT_CATEGORIES, AUDIT_CATEGORY_RULES, auditCategoryRule, categoryOf } from '../src/index.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
/** Type families that must be categorised. */
const FAMILY = /^(?:market|plugin|authoring|data|data-source|data-binding|data-tool|data-plugin|data-allowlist|data-runner|instance|workspace)\./;
const AUDITISH = /^[a-z][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*$/;
/** `data.` types that are deliberately in no category (column re-encryption, spec 020). */
const DATA_NOT_CATEGORISED = new Set(['data.reencrypted']);
/** Audit types built from templates or concatenation, with all their values (none in these families today). */
const TEMPLATE_ALLOWLIST: Record<string, readonly string[]> = {};

/** A family-prefixed template literal with an interpolation anywhere (not a log event name). */
const HELPER_TEMPLATE = /(?<!\bevent:\s{0,4})(?<!\blog\(\s{0,2})`((?:market|plugin|authoring|data|data-source|data-binding|data-tool|data-plugin|data-allowlist|data-runner|instance|workspace|tenant)\.[a-z0-9.-]*)\$\{/g;
/** A family-prefixed string literal concatenated with something (not a log event name). */
const HELPER_CONCAT = /(?<!\bevent:\s{0,4})(?<!\blog\(\s{0,2})'((?:market|plugin|authoring|data|data-source|data-binding|data-tool|data-plugin|data-allowlist|data-runner|instance|workspace|tenant)\.[a-z0-9.-]*)'\s*\+/g;

const helperTemplates = (src: string) => [...src.matchAll(HELPER_TEMPLATE)].map((m) => m[1]);
const helperConcats = (src: string) => [...src.matchAll(HELPER_CONCAT)].map((m) => m[1]);

function files(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'generated') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p, ext));
    else if (ext.test(name)) out.push(p);
  }
  return out;
}

function scan(): { literals: Map<string, string>; templates: string[] } {
  const literals = new Map<string, string>();
  const templates: string[] = [];
  const tsDirs = [join(ROOT, 'packages/core/src'), join(ROOT, 'packages/db/src'), ...readdirSync(join(ROOT, 'apps')).map((a) => join(ROOT, 'apps', a, 'src'))];
  for (const dir of tsDirs) {
    let list: string[];
    try {
      list = files(dir, /\.tsx?$/);
    } catch {
      continue;
    }
    for (const f of list) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/\btype:\s*'([^'\n]+)'/g)) if (AUDITISH.test(m[1]!)) literals.set(m[1]!, relative(ROOT, f));
      // Types passed to helpers (e.g. `this.audited(p, 'market.install-created', …)`): every quoted literal of a family.
      // Log event names (`event: '…'`, `log('…', …)`) are not audit types.
      for (const m of src.matchAll(/(?<!\bevent:\s{0,4})(?<!\blog\(\s{0,2})'([a-z][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*)'/g)) if (FAMILY.test(m[1]!)) literals.set(m[1]!, relative(ROOT, f));
      for (const m of src.matchAll(/\btype:\s*`([^`$\n]*)\$\{/g)) {
        const prefix = m[1]!;
        if ((prefix === '' || FAMILY.test(prefix) || prefix === 'tenant.') && TEMPLATE_ALLOWLIST[`${relative(ROOT, f)}:${prefix}`] === undefined) templates.push(`${relative(ROOT, f)}: \`${prefix}\${…}\``);
      }
      for (const m of src.matchAll(/\btype:\s*'([^'\n]*)'\s*\+/g)) {
        if ((m[1] === '' || FAMILY.test(m[1]!)) && TEMPLATE_ALLOWLIST[`${relative(ROOT, f)}:${m[1]}`] === undefined) templates.push(`${relative(ROOT, f)}: '${m[1]}' +`);
      }
      // Security review (Info): helper-call forms — a family-prefixed template or concatenation anywhere (e.g.
      // `this.audited(p, \`market.${kind}\`, …)`, `record('data.' + k)`), log event names excepted.
      for (const m of src.matchAll(HELPER_TEMPLATE)) {
        const key = `${relative(ROOT, f)}:${m[1]}`;
        if (TEMPLATE_ALLOWLIST[key] === undefined) templates.push(`${relative(ROOT, f)}: helper \`${m[1]}\${…}\``);
      }
      for (const m of src.matchAll(HELPER_CONCAT)) {
        const key = `${relative(ROOT, f)}:${m[1]}`;
        if (TEMPLATE_ALLOWLIST[key] === undefined) templates.push(`${relative(ROOT, f)}: helper '${m[1]}' +`);
      }
    }
  }
  for (const f of files(join(ROOT, 'packages/db/migrations'), /\.sql$/)) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/'([a-z][a-z0-9-]*\.[a-z0-9][a-z0-9.-]*)'/g)) if (FAMILY.test(m[1]!) || m[1] === 'tenant.personal-settings-changed') literals.set(m[1]!, relative(ROOT, f));
  }
  return { literals, templates };
}

describe('AC14 审计类别表（规格 045 设计 2.6）', () => {
  it('REQ-AUD-002 四个类别的前缀、完整类型与排除', () => {
    expect([...AUDIT_CATEGORIES]).toEqual(['plugin', 'market', 'data-plugin', 'instance']);
    expect(categoryOf('market.install-updated')).toBe('plugin');
    expect(categoryOf('market.row-disabled')).toBe('plugin');
    expect(categoryOf('plugin.published')).toBe('plugin');
    expect(categoryOf('authoring.trial-added')).toBe('plugin');
    expect(categoryOf('market.version-decided')).toBe('market');
    expect(categoryOf('market.platform-opened')).toBe('market');
    expect(categoryOf('data-source.registered')).toBe('data-plugin');
    expect(categoryOf('data-allowlist.changed')).toBe('data-plugin');
    expect(categoryOf('data.called')).toBe('data-plugin');
    expect(categoryOf('data.calling')).toBe('data-plugin');
    expect(categoryOf('data.credential-leak')).toBe('data-plugin');
    expect(categoryOf('data.reencrypted')).toBeUndefined();
    expect(categoryOf('data.called-x')).toBeUndefined();
    expect(categoryOf('instance.stopped')).toBe('instance');
    expect(categoryOf('workspace.reset')).toBe('instance');
    // Exact match, not a prefix.
    expect(categoryOf('tenant.personal-settings-changed')).toBe('instance');
    expect(categoryOf('tenant.personal-settings-changed-x')).toBeUndefined();
    expect(categoryOf('tenant.created')).toBeUndefined();
    expect(categoryOf('space.config')).toBeUndefined();
    // `_` is not a wildcard anywhere (the SQL side uses starts_with).
    expect(categoryOf('market_install-x')).toBeUndefined();
  });

  it('REQ-AUD-002 未知类别抛错', () => {
    expect(() => auditCategoryRule('plugins')).toThrow(/审计类别无效/);
    expect(() => auditCategoryRule('')).toThrow();
    expect(auditCategoryRule('instance')).toBe(AUDIT_CATEGORY_RULES.instance);
  });

  it('REQ-CH-009 审计类别前缀表覆盖代码中全部插件、市场、数据插件与实例审计类型', () => {
    const { literals, templates } = scan();
    expect(templates, '由模板字符串或拼接构造的审计类型').toEqual([]);
    expect(literals.size).toBeGreaterThan(50);
    const missing: string[] = [];
    for (const [type, file] of literals) {
      if (!(FAMILY.test(type) || type === 'tenant.personal-settings-changed')) continue;
      if (type.startsWith('data.') && !type.startsWith('data-')) {
        if (DATA_NOT_CATEGORISED.has(type)) {
          expect(categoryOf(type), type).toBeUndefined();
          continue;
        }
        // A new `data.` type fails until its category is decided.
        if (!AUDIT_CATEGORY_RULES['data-plugin'].exact.includes(type)) missing.push(`${type} (${file}): 新的 data. 类型须决定类别`);
        continue;
      }
      if (categoryOf(type) === undefined) missing.push(`${type} (${file})`);
    }
    expect(missing).toEqual([]);
    // Every `market.` type is in exactly one of plugin / market.
    for (const type of literals.keys()) if (type.startsWith('market.')) expect(['plugin', 'market'], type).toContain(categoryOf(type));
    // Known types from specs 039–044 are present (the scanner sees them).
    for (const t of ['market.install-updated', 'market.version-decided', 'authoring.trial-added', 'data-tool.confirmed', 'data.called', 'instance.stopped', 'workspace.reset', 'tenant.personal-settings-changed']) expect(literals.has(t), t).toBe(true);
  });

  it('REQ-CH-009 扫描器识别模板与拼接构造的审计类型', () => {
    const re = /\btype:\s*`([^`$\n]*)\$\{/g;
    expect([...'x({ type: `market.${kind}` })'.matchAll(re)].map((m) => m[1])).toEqual(['market.']);
    expect(FAMILY.test('market.')).toBe(true);
    expect([...("record({ type: 'data.' + k })").matchAll(/\btype:\s*'([^'\n]*)'\s*\+/g)].map((m) => m[1])).toEqual(['data.']);
  });

  it('REQ-CH-009 扫描器识别辅助函数调用形式的模板与拼接审计类型（规格 045 安全审查 Info）', () => {
    expect(helperTemplates('await this.audited(p, `market.install-${kind}`, after)')).toEqual(['market.install-']);
    expect(helperTemplates('protect({ ...base }, `authoring.${k}`)')).toEqual(['authoring.']);
    expect(helperTemplates('this.audit.record(rec(`instance.${what}`))')).toEqual(['instance.']);
    expect(helperConcats("audited(p, 'data.' + k)")).toEqual(['data.']);
    expect(helperConcats("audited(p, 'tenant.' + k)")).toEqual(['tenant.']);
    // log event names are not audit types; other prefixes are ignored
    expect(helperTemplates('log({ level: "warn", event: `market.${x}` })')).toEqual([]);
    expect(helperTemplates('const url = `api.${x}`')).toEqual([]);
  });
});
