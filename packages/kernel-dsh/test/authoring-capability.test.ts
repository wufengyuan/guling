// Spec 043 AC3 / AC6 (T004): the authoring capability gate, the dialect's authoring section (row configuration, Creator
// skills, mandatory-disabled row patterns, plugin-manager input parser, registry variable, packing shape) and the adapter
// surface that exists only when the capability is true. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { authoringPrerequisitesMissing, KernelProfile, type KernelCapabilities } from '@guling/kernel-port';
import { DIALECTS, DshAdapter, dialectFor } from '../src/index.ts';

const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });
const rc1 = dialectFor('0.2.2-rc.1')!;
const rc2 = dialectFor('0.2.2-rc.2')!;
const adapter = (version: string) => new DshAdapter({ version, binPath: '/x', nodeCommand: 'node' });

describe('规格 043 AC3 创作组合的能力门', () => {
  it('REQ-PLG-005 能力门缺任一前提即不提供创作', () => {
    const full: KernelCapabilities = rc1.capabilities;
    expect(authoringPrerequisitesMissing(full)).toEqual([]);
    expect(authoringPrerequisitesMissing({ ...full, personalComposition: false })).toEqual(['personalComposition']);
    expect(authoringPrerequisitesMissing({ ...full, permissionForwarding: false })).toEqual(['permissionForwarding']);
    expect(authoringPrerequisitesMissing({ ...full, profilePreparation: 'none' })).toEqual(['profilePreparation']);
    expect(authoringPrerequisitesMissing({ ...full, externalProfileDir: 'none' })).toEqual(['externalProfileDir']);
    // Spec 047 (decision 2): rc.2 measured and passed the authoring contract cases through kernel:check, and dsh-doc works
    // without network or disabled rows (design "实测" E1) — both versions offer it, each with its own Creator skills.
    expect(rc1.capabilities.authoringComposition).toBe(true);
    expect(rc2.capabilities.authoringComposition).toBe(true);
    expect(rc2.authoring?.creatorSkills).toEqual(['dsh-doc']);
    expect(rc2.authoring?.creatorSkillsDir).toBe(rc1.authoring!.creatorSkillsDir);
    expect(rc2.authoring?.packShape).toEqual(rc1.authoring!.packShape);
    expect(rc2.authoring?.registryEnvNames).toEqual(rc1.authoring!.registryEnvNames);
    expect(rc2.authoring?.pluginManagerActions).toEqual(rc1.authoring!.pluginManagerActions);
    for (const version of ['0.2.2-rc.1', '0.2.2-rc.2']) {
      const a = adapter(version);
      expect(typeof a.permissionTools.parseInstallTarget, version).toBe('function');
      expect(typeof a.authoringEnv, version).toBe('function');
      expect(typeof a.profilePreparation!.mandatoryDisabledRow, version).toBe('function');
      expect(a.profilePreparation!.baseRows('authoring').length, version).toBeGreaterThan(0);
      // 2026-11-28: the tool schema DSL guide for the authoring agent (contract: authoring-guide.contract.test.ts).
      expect(a.authoringInstructions, version).toContain('`required: true`');
      expect(a.authoringInstructions, version).toContain('additionalProperties');
      expect(a.authoringInstructions, version).toContain('list_plugins');
      expect(a.authoringInstructions, version).toContain("name: 'sidebar.right.pane.tab', key:");
      // SidebarRightTabDefinition: `title` is a function and `guide` an array of entries (self-test 2026-11-29: an agent
      // passed strings, so the tab had no guide entry and no "开始" tile).
      expect(a.authoringInstructions, version).toContain("title: () =>");
      expect(a.authoringInstructions, version).toContain("guide: [{ id:");
      // Self-test 2026-11-29: the right-tab registration put into the Host index.js fails the whole plugin in DSH.
      expect(a.authoringInstructions, version).toContain("inject: ['slots', 'sidebarRightTabs']");
      expect(a.authoringInstructions, version).toContain('不要**写进 index.js');
    }
    // A dialect claiming the capability without the section (or the reverse) is refused at construction.
    expect(() => new DshAdapter({ version: '0.2.2-rc.2', binPath: '/x', probeDialect: rc2.id })).not.toThrow();
  });

  it('REQ-PLG-005 创作层开启插件管理行与 Creator skill 目录，联网与官方外联行保持禁用', () => {
    const a = new DshAdapter({ version: '0.2.2-rc.1', binPath: '/x', nodeCommand: 'node', creatorSkillsDir: '/opt/creator' });
    const plan = a.plan({ instanceId: 'authoring-1', profile, composition: { policy: 'authoring', memberDisabledRows: ['fx-wb-tool'] } });
    const layer = JSON.parse(plan.files.at(-1)!.content) as { id: string; disabled?: boolean; config?: Record<string, unknown> }[];
    expect(plan.files.at(-1)!.path).toBe('patches/01-authoring.json');
    expect(layer).toContainEqual({ id: 'tool-plugin-manager', disabled: false });
    expect(layer).toContainEqual({ id: 'skill-filesystem', disabled: false, config: { customSkillDirs: ['/opt/creator'] } });
    for (const id of ['tool-web', 'web-fetch-http', 'llm-deepseek', 'session-log-deepseek', 'plugin-package-inventory-deepseek']) expect(layer, id).toContainEqual({ id, disabled: true });
    expect(layer).toContainEqual({ id: 'fx-wb-tool', disabled: true });
    for (const id of rc1.personalRows) expect(layer.find((e) => e.id === id)?.disabled, id).toBe(false);
    // the image path by default
    const plan2 = adapter('0.2.2-rc.1').plan({ instanceId: 'authoring-2', profile, composition: { policy: 'authoring', memberDisabledRows: [] } });
    expect(plan2.files.at(-1)!.content).toContain(rc1.authoring!.creatorSkillsDir);
    expect(rc1.authoring!.creatorSkills).toEqual(['agent-experience', 'cordis-composition-reference', 'cordis-plugin-development', 'editing-cordis-compositions']);
    // member disables of base rows are refused like the personal layer
    expect(() => a.plan({ instanceId: 'authoring-3', profile, composition: { policy: 'authoring', memberDisabledRows: ['tool-bash'] } })).toThrow(expect.objectContaining({ detail: expect.stringContaining('base rows') }));
    // the personal state dirs (DSH_HOME, HOME, agents home) are kept
    expect(plan.stateDirs.toSorted()).toEqual([...rc1.personalStateDirs].toSorted());
  });

  it('REQ-PLG-005 内置工具名：创作策略含 plugin_manager，方言基础行含创作策略', () => {
    expect(rc1.tools.builtinNames.authoring).toContain('plugin_manager');
    expect(rc1.tools.builtinNames.personal).not.toContain('plugin_manager');
    const a = adapter('0.2.2-rc.1');
    expect(a.toolOrigin('plugin_manager', 'authoring')).toEqual({ kind: 'builtin' });
    expect(a.toolOrigin('plugin_manager', 'personal')).toEqual({ kind: 'other' });
    const rows = a.profilePreparation!.baseRows('authoring');
    const personal = a.profilePreparation!.baseRows('personal');
    const diff = rows.filter((r) => personal.find((p) => p.id === r.id)?.enabled !== r.enabled);
    expect(diff).toEqual([{ id: 'tool-plugin-manager', bundle: '@deepseek-ai/dsh-base', enabled: true }]);
  });
});

describe('规格 043 AC6 plugin_manager 的参数解析', () => {
  const parse = rc1.authoring!.parseInstallTarget;
  it('REQ-PLG-005 只有 install_bundle 的绝对路径为本地目录；相对路径以进程启动目录为基准；其余为中性原因', () => {
    expect(parse({ action: 'install_bundle', target: '/ws/plugins/echo' })).toEqual({ kind: 'local-dir', path: '/ws/plugins/echo', base: '/' });
    expect(parse({ action: 'install_bundle', target: './echo' })).toEqual({ kind: 'local-dir', path: './echo', base: 'process-cwd' });
    expect(parse({ action: 'install_bundle', target: '../echo' })).toEqual({ kind: 'local-dir', path: '../echo', base: 'process-cwd' });
    // kernel review L2: file: / link: specs and home- or dot-relative forms
    expect(parse({ action: 'install_bundle', target: 'file:/ws/echo' })).toEqual({ kind: 'local-dir', path: '/ws/echo', base: '/' });
    expect(parse({ action: 'install_bundle', target: 'link:/ws/echo' })).toEqual({ kind: 'local-dir', path: '/ws/echo', base: '/' });
    expect(parse({ action: 'install_bundle', target: 'file:./echo' })).toEqual({ kind: 'local-dir', path: './echo', base: 'process-cwd' });
    expect(parse({ action: 'install_bundle', target: 'link:echo' })).toEqual({ kind: 'local-dir', path: 'echo', base: 'process-cwd' });
    expect(parse({ action: 'install_bundle', target: '~/echo' })).toEqual({ kind: 'local-dir', path: '~/echo', base: 'process-cwd' });
    // pnpm alias form `<name>@file:<dir>` (2026-11-27: what the agent wrote for an absolute workspace directory)
    expect(parse({ action: 'install_bundle', target: '@local/bmi-calc@file:/ws/t/m/i/authoring/bmi-calc' })).toEqual({ kind: 'local-dir', path: '/ws/t/m/i/authoring/bmi-calc', base: '/' });
    expect(parse({ action: 'install_bundle', target: 'echo@link:/ws/echo' })).toEqual({ kind: 'local-dir', path: '/ws/echo', base: '/' });
    expect(parse({ action: 'install_bundle', target: 'echo@file:./echo' })).toEqual({ kind: 'local-dir', path: './echo', base: 'process-cwd' });
    expect(parse({ action: 'install_bundle', target: '.hidden/echo' })).toEqual({ kind: 'local-dir', path: '.hidden/echo', base: 'process-cwd' });
    for (const target of ['echo', '@guling-e2e/authored-echo@1.0.0', 'git+https://example.invalid/x.git', 'https://example.invalid/x.tgz', 'github:org/repo', 'echo@npm:other@1.0.0', 'Echo@file:/ws/echo', 'a@b@file:/ws/echo']) {
      expect(parse({ action: 'install_bundle', target }), target).toEqual({ kind: 'other', reason: 'not-local-dir' });
    }
    for (const action of ['set_plugin', 'set_bundle', 'remove_bundle', 'list_version_exemptions', 'set_version_exemption']) {
      expect(parse({ action, target: '/ws/x' }), action).toEqual({ kind: 'other', reason: 'not-local-dir' });
    }
    // Read-only listings of the instance's own profile (load phase and startup diagnostic): only action, offset, limit.
    for (const action of ['list_plugins', 'list_bundles']) {
      expect(parse({ action }), action).toEqual({ kind: 'read-only' });
      expect(parse({ action, offset: 0, limit: 25 }), action).toEqual({ kind: 'read-only' });
      expect(parse({ action, target: '/ws/x' }), action).toEqual({ kind: 'other', reason: 'unparseable' });
      expect(parse({ action, registry: 'https://example.invalid/' }), action).toEqual({ kind: 'other', reason: 'unparseable' });
    }
    for (const bad of [null, 'install_bundle', [], {}, { action: 7 }, { action: 'install_bundle' }, { action: 'install_bundle', target: '' }, { action: 'install_bundle', target: 'x'.repeat(5000) }]) {
      expect(parse(bad), JSON.stringify(bad)?.slice(0, 40)).toEqual({ kind: 'other', reason: 'unparseable' });
    }
    // the reasons are a closed, neutral enum: no input text ever comes back
    const reasons = new Set(['not-local-dir', 'unparseable']);
    for (const input of [{ action: 'install_bundle', target: '13800138000' }, { action: 'x13800138000' }]) {
      const r = parse(input);
      expect(r.kind === 'other' && reasons.has(r.reason)).toBe(true);
      expect(JSON.stringify(r)).not.toContain('13800138000');
    }
  });

  it('REQ-PLG-005 强制禁用类别与注册表指向只由方言给出', () => {
    const a = adapter('0.2.2-rc.1');
    const m = a.profilePreparation!.mandatoryDisabledRow!;
    for (const id of ['tool-web', 'web', 'web-fetch-http', 'web-search-deepseek', 'llm-deepseek-account', 'tool-cordis', 'plugin-market-x']) expect(m(id), id).toBe(true);
    for (const id of ['authored-echo-tool', 'fx-wb-tool', 'tool-bash']) expect(m(id), id).toBe(false);
    expect(a.authoringEnv!('http://127.0.0.1:18082/')).toEqual({ pnpm_config_registry: 'http://127.0.0.1:18082/' });
    expect(() => a.authoringEnv!('https://registry.npmjs.org/')).toThrow();
    expect(rc1.authoring!.registryEnvNames).toEqual(['pnpm_config_registry']);
    expect(rc1.authoring!.packShape).toEqual({ bundleKey: ['dsh', 'bundle'] });
  });

  it('REQ-PLG-005 每个声明创作能力的方言都有完整的创作段', () => {
    for (const d of DIALECTS) {
      if (!d.capabilities.authoringComposition) continue;
      expect(d.authoring, d.id).toBeDefined();
      expect(d.profilePreparation.baseRows.authoring, d.id).toBeDefined();
      expect(d.tools.builtinNames.authoring, d.id).toBeDefined();
    }
  });
});
