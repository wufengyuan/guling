import { KernelError, MAX_BUILD_PACKAGES, type HarnessEvent, type InstallTarget, type InstanceComposition, type KernelProfile } from '@guling/kernel-port';
import { parseDumpConfig } from '../dump-config.ts';
import { AUTHORING_GUIDE_V0_2_2 } from './authoring-guide-v0_2_2.ts';
import { BASE_ROW_PACKAGES_V0_2_2, BASE_ROW_SHAPES_V0_2_2, BASE_ROWS_V0_2_2, KERNEL_TREE_PACKAGES_V0_2_2, ROW_KEYS_V0_2_2 } from './base-rows-v0_2_2.ts';
import { BUILTIN_ROW_META_V0_2_2, PRESET_ROSTERS_V0_2_2 } from './builtin-meta-v0_2_2.ts';
import { displayText, redact, redactText } from '../redact.ts';
import type { DshDialect, LayerEntry, PatchEntry, RawNotification } from './types.ts';

type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
const STATUS = new Set<ToolStatus>(['pending', 'in_progress', 'completed', 'failed']);
const status = (v: unknown): ToolStatus | undefined => (typeof v === 'string' && STATUS.has(v as ToolStatus) ? (v as ToolStatus) : undefined);

function textOf(content: unknown): string {
  if (content === null || typeof content !== 'object') return '';
  const c = content as { type?: string; text?: string; content?: unknown };
  if (c.type === 'text' && typeof c.text === 'string') return c.text;
  if (c.type === 'content') return textOf(c.content);
  return '';
}

// Spec 042 T001 E1 / E4 (DSH 0.2.2-rc.1): every tool_call is `kind: "other"`; the title is the tool name; no `locations`
// and nothing names the plugin or row. Skill loads are the `skill` tool (`rawInput.name`); in-process subagents are
// `subagent` / `subagent_fork`; file tools name their file in `file_path` (`glob` / `grep` in `path`).
const SKILL_TOOL = 'skill';
const SUBAGENT_TOOLS = ['subagent', 'subagent_fork'] as const;
const FILE_FIELDS: Readonly<Record<string, readonly string[]>> = { read: ['file_path'], write: ['file_path'], edit: ['file_path'], read_image: ['file_path'], glob: ['path'], grep: ['path'] };
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function categoryOf(title: string): 'skill' | 'subagent' | 'other' {
  if (title === SKILL_TOOL) return 'skill';
  return (SUBAGENT_TOOLS as readonly string[]).includes(title) ? 'subagent' : 'other';
}
function skillNameOf(input: unknown): string | undefined {
  const name = input !== null && typeof input === 'object' ? (input as { name?: unknown }).name : undefined;
  return typeof name === 'string' && SKILL_NAME_RE.test(name) ? name : undefined;
}
function locationsOf(title: string, input: unknown): string[] {
  const fields = Object.hasOwn(FILE_FIELDS, title) ? FILE_FIELDS[title]! : [];
  if (fields.length === 0 || input === null || typeof input !== 'object') return [];
  const out: string[] = [];
  for (const f of fields) {
    const v = (input as Record<string, unknown>)[f];
    if (typeof v !== 'string') continue;
    const clean = displayText(v, 512);
    if (clean !== '' && !out.includes(clean)) out.push(clean);
  }
  return out.slice(0, 20);
}

/** E4: the kernel's own model-visible tools (no plugins) per policy. */
const LOCAL_TOOL_NAMES = ['bash', 'edit', 'glob', 'grep', 'job_kill', 'job_list', 'job_output', 'pwsh', 'read', 'read_image', 'workflow', 'working_directory', 'write'];
const NO_LOCAL_TOOL_NAMES = ['create_goal', 'get_goal', 'interrupt_agent', 'list_agents', 'send_message', 'skill', 'subagent', 'subagent_fork', 'todo_write', 'update_goal'];
/** Spec 043 T001 E1: the plugin-management tool the authoring composition enables. */
const PLUGIN_MANAGER_TOOL = 'plugin_manager';
export const BUILTIN_TOOL_NAMES_V0_2_2 = {
  baseline: ['todo_write'],
  personal: [...NO_LOCAL_TOOL_NAMES, ...LOCAL_TOOL_NAMES].toSorted(),
  'personal-no-local-tools': NO_LOCAL_TOOL_NAMES,
  authoring: [...NO_LOCAL_TOOL_NAMES, ...LOCAL_TOOL_NAMES, PLUGIN_MANAGER_TOOL].toSorted(),
} as const;

function normalize(n: RawNotification): HarnessEvent[] {
  const u = n.update as Record<string, unknown> & { sessionUpdate: string };
  const sessionId = n.sessionId;
  switch (u.sessionUpdate) {
    case 'agent_message_chunk':
      return [{ type: 'message.delta', sessionId, text: redactText(textOf(u.content)) }];
    case 'agent_thought_chunk':
      return [{ type: 'thought.delta', sessionId, text: redactText(textOf(u.content)) }];
    case 'tool_call': {
      // Security review L2: bidi / zero-width stripped and capped (tool names are display only).
      const title = displayText(u.title);
      const category = categoryOf(title);
      const skillName = category === 'skill' ? skillNameOf(u.rawInput) : undefined;
      const locations = locationsOf(title, u.rawInput);
      return [
        {
          type: 'tool.call',
          sessionId,
          toolCallId: String(u.toolCallId),
          title,
          ...(title.startsWith('mcp__') ? { toolName: title } : {}),
          status: status(u.status) ?? 'pending',
          input: redact(u.rawInput),
          category,
          ...(skillName === undefined ? {} : { skillName }),
          ...(locations.length > 0 ? { locations } : {}),
        },
      ];
    }
    case 'tool_call_update': {
      const output = Array.isArray(u.content) ? redactText(u.content.map(textOf).join('')) : undefined;
      const s = status(u.status);
      return [{ type: 'tool.update', sessionId, toolCallId: String(u.toolCallId), ...(s ? { status: s } : {}), ...(output ? { output } : {}) }];
    }
    case 'usage_update':
      return [{ type: 'usage', sessionId, used: Number(u.used), size: Number(u.size) }];
    default:
      // Only the update body: the envelope carries the kernel session id, which never reaches users (AC4).
      return [{ type: 'kernel.unknown', sessionId, kind: `session/update:${u.sessionUpdate}`, raw: redact(u) }];
  }
}

const PROVIDER_ROUTE = 'guling';
const INSTRUCTIONS_ROW = 'agent-instructions';
/**
 * Patches replace a row's whole config: start from the row's shipped defaults. `maxBytes` is also the kernel's
 * instruction budget capability (spec 036: one constant, asserted equal by tests).
 */
export const INSTRUCTIONS_MAX_BYTES = 65536;
const INSTRUCTIONS_DEFAULTS = { maxBytes: INSTRUCTIONS_MAX_BYTES };

const DISABLED_ROWS = [
  'tool-bash',
  'tool-pwsh',
  'tool-jobs',
  'tool-fs',
  'tool-fs-search',
  'tool-working-directory',
  'tool-workflow',
  'workflow-ptc',
  'ptc-runtime',
  'tool-web',
  'web',
  'web-search-deepseek',
  'web-deepseek-api',
  'web-fetch-http',
  'tool-skill',
  'skill-filesystem',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'tool-goal',
  'llm-deepseek',
  'llm-deepseek-account',
  'deepseek-account',
  'session-log-deepseek',
  'plugin-package-inventory-deepseek',
  'tool-plugin-manager',
] as const;

/** ADR-0045 capability table, "个人实例" column (spec 040 AC1). */
const PERSONAL_ROWS = [
  'tool-bash',
  'tool-pwsh',
  'tool-jobs',
  'tool-fs',
  'tool-fs-search',
  'tool-working-directory',
  'tool-workflow',
  'workflow-ptc',
  'ptc-runtime',
  'skill-filesystem',
  'tool-skill',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'tool-goal',
] as const;
/** The nine built-in command and file tool rows the space switch "本地工具" turns off (spec 040 AC2). */
const LOCAL_TOOL_ROWS = ['tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-working-directory', 'tool-workflow', 'workflow-ptc', 'ptc-runtime'] as const;
/** Network, DeepSeek outbound and plugin management stay disabled in personal instances. */
const PERSONAL_DISABLED_ROWS = [
  'tool-web',
  'web',
  'web-search-deepseek',
  'web-deepseek-api',
  'web-fetch-http',
  'llm-deepseek',
  'llm-deepseek-account',
  'deepseek-account',
  'session-log-deepseek',
  'plugin-package-inventory-deepseek',
  'tool-plugin-manager',
] as const;

// ── Spec 055: 设置 › 内置插件 / Agent 预设 ─────────────────────────────────────────────────────────────────────────────
/**
 * Base rows a member may switch off in a personal composition: the model-facing tool rows only (their removal takes
 * capabilities away). Never instruction, provider, permission, approval, sandbox, storage or ACP rows.
 */
export const MEMBER_TOGGLEABLE_ROWS = [...LOCAL_TOOL_ROWS, 'skill-filesystem', 'tool-skill', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-goal', 'tool-todo'] as const;
/**
 * DSH's agent presets are web-app compositions (`dsh-web-app/presets/*.patch.yml`); the ACP app Guling runs has no preset
 * registry and `session/new` offers only the `model` option, so no preset can be chosen over ACP. Guling maps them: the
 * standard preset is the personal composition as it is; the minimal one switches the rows outside its roster off (an
 * approximation: DSH's minimal uses a persistent shell and only `read_image` of the file tools; Guling keeps `bash` and the
 * file tool row whole); the Creator preset is the authoring composition (spec 043). PTC needs `tool-executor-ptc`, which is
 * not verified in a personal instance: shown, not applied. Names and descriptions as DSH's own zh strings
 * (`dsh-client-ui-agent-preset` locales).
 */
export const AGENT_MODES: DshDialect['builtins']['modes'] = [
  { id: 'standard', title: '标准模式', description: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。', kind: 'composition', disabledRows: [] },
  {
    id: 'ptc',
    title: 'PTC 模式',
    description: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
    kind: 'unsupported',
    disabledRows: [],
    unsupportedReason: '古灵个人实例尚未验证 PTC 执行器，暂不可用；需要批量处理时可在标准模式中使用工作流工具。',
  },
  {
    id: 'minimal',
    title: '极简模式',
    description: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
    kind: 'composition',
    disabledRows: ['tool-fs-search', 'tool-jobs', 'tool-working-directory', 'tool-workflow', 'workflow-ptc', 'ptc-runtime', 'skill-filesystem', 'tool-skill', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-goal', 'tool-todo'],
  },
  { id: 'cordis', title: '创造模式', description: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。', kind: 'authoring', disabledRows: [] },
];

// ── Authoring composition (spec 043 AC3; T001 E1–E4) ──────────────────────────────────────────────────────────────
/** The plugin-management row the authoring composition enables explicitly (PX-E7: "not disabled" alone is not enough). */
const PLUGIN_MANAGER_ROW = 'tool-plugin-manager';
/** The skill-filesystem row: the authoring layer overrides its config with the Creator skill directory (T001 E3). */
const SKILL_FILESYSTEM_ROW = 'skill-filesystem';
/** DSH's own plugin-development skills shipped in `@deepseek-ai/dsh-agent-preset` (T001 E3). */
export const CREATOR_SKILLS = ['agent-experience', 'cordis-composition-reference', 'cordis-plugin-development', 'editing-cordis-compositions'] as const;
/** The image copies that package's `skills/` here at build time (runtime/dsh-0.2.2-rc.1/Dockerfile; runtime-images.test.ts). */
export const CREATOR_SKILLS_DIR = '/opt/dsh/creator-skills';
/**
 * Row id patterns that must stay disabled in an authoring instance whatever a draft does (spec 043 AC9): network, DeepSeek
 * outbound services, the plugin market bundle and the composition tool (`tool-cordis`, PX-E7).
 */
const MANDATORY_DISABLED_ROW_PATTERNS: readonly RegExp[] = [/^tool-web$/, /^web(-|$)/, /deepseek/, /^llm-deepseek/, /plugin-market/, /^tool-cordis$/, /^cordis-/];
/** pnpm 12.11.2 reads `pnpm_config_registry`, not `npm_config_registry` (T001 E2). */
const REGISTRY_ENV = 'pnpm_config_registry';
const REGISTRY_URL = /^http:\/\/127\.0\.0\.1:\d{2,5}\/$/;
/** Markers the packing and indexing scripts look for in a workspace `package.json` (PACK_SHAPE; runtime-images.test.ts). */
const PACK_SHAPE = { bundleKey: ['dsh', 'bundle'] } as const;

/**
 * `plugin_manager`'s raw input (T001 E1): `{ action, target, … }`; only `install_bundle` with an absolute path is a local
 * directory (base `/`); `./` and `../` are resolved by pnpm against DSH's own start directory (base `process-cwd`, never
 * the workspace); a bare name is an npm package; `file:` / `link:` specs are local directories by the same rules; `git+`, URLs and
 * tarballs are other targets.
 */
const READ_ONLY_ACTIONS = new Set(['list_plugins', 'list_bundles']);

/** A package-name alias directly before a `file:` / `link:` spec (npm name rules, lower case, optional scope). */
const ALIAS_LOCAL = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@(?=(?:file|link):)/;
export function parseInstallTargetV0_2_2(input: unknown): InstallTarget {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { kind: 'other', reason: 'unparseable' };
  const { action, target } = input as { action?: unknown; target?: unknown };
  if (typeof action !== 'string') return { kind: 'other', reason: 'unparseable' };
  // Read-only listings of the instance's own profile (plugin rows with their load phase and startup diagnostic).
  if (READ_ONLY_ACTIONS.has(action)) return Object.keys(input).every((k) => k === 'action' || k === 'offset' || k === 'limit') ? { kind: 'read-only' } : { kind: 'other', reason: 'unparseable' };
  if (action !== 'install_bundle') return { kind: 'other', reason: 'not-local-dir' };
  if (typeof target !== 'string' || target.length === 0 || target.length > 4096) return { kind: 'other', reason: 'unparseable' };
  // Kernel review L2: pnpm also takes local directories as `file:` / `link:` specs; their absolute form is a local
  // directory (base `/`), every relative form (`./`, `../`, `~/`, a leading-dot name) resolves against DSH's own start
  // directory or HOME (`process-cwd`: always outside the workspace).
  // pnpm's alias form `<name>@file:<dir>` / `<name>@link:<dir>` (written by the Creator skill's agents in practice): the
  // alias is dropped and the directory judged as above; any other `<name>@<spec>` stays a registry spec.
  const spec = target.replace(ALIAS_LOCAL, '');
  const local = /^(?:file|link):/.exec(spec) === null ? spec : spec.slice(spec.indexOf(':') + 1);
  if (local.startsWith('/')) return { kind: 'local-dir', path: local, base: '/' };
  if (local === '.' || local === '..' || local === '~' || local.startsWith('./') || local.startsWith('../') || local.startsWith('~/') || (local.startsWith('.') && local.length > 1)) return { kind: 'local-dir', path: local, base: 'process-cwd' };
  if (local !== spec) return { kind: 'local-dir', path: local, base: 'process-cwd' };
  return { kind: 'other', reason: 'not-local-dir' };
}

function instructionsEntry(profile: KernelProfile): PatchEntry {
  return {
    id: INSTRUCTIONS_ROW,
    config: {
      ...INSTRUCTIONS_DEFAULTS,
      projectRootMarkers: [profile.instructionRootMarker],
      instructionFileCandidates: ['AGENTS.md'],
      localInstructionFileCandidates: [],
    },
  };
}

// ── Spec 051: DSH plugin apps (a plugin's Host part serves HTTP to its own browser module) ───────────────────────────
/** Loopback port of the kernel's web server inside a personal / authoring sandbox (the forwarder's app tunnel target). */
export const PLUGIN_WEBSERVER_PORT = 18090;
/**
 * The row Guling's personal and authoring layers insert: DSH's own HTTP route registry (`ctx.webServer`), bound to the
 * sandbox loopback. In the ACP composition nothing else registers a route on it (`typert-gateway` also needs
 * `connection`, which is absent; `remote-access` only taps index rendering), so it carries plugin routes only. Never in a
 * shared instance (baseline). A base row of these policies (generated by `pnpm kernel:base-rows`); spec 050's plugin-row
 * allowlist is unchanged, so a plugin row still cannot load this package.
 */
export const PLUGIN_WEBSERVER_ROW = { id: 'guling-plugin-webserver', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: PLUGIN_WEBSERVER_PORT } } as const;
/**
 * Spec 051 revision (2026-11-26): Guling's `connection` provider (`packages/kernel-dsh/host-plugins/guling-connection.mjs`,
 * copied into the sandbox root by the runtime image). DSH plugins register their browser operations on the Host
 * `connection` service (`inject = ['connection']`, e.g. dsh-medical-pipeline); DSH's own provider authenticates with the
 * `dsh web` launch token, which Guling never uses, so this one serves the same wire protocol on the loopback web server
 * whose only way in is the app tunnel. Personal and authoring layers only, next to the web server row; a base row of those
 * policies (`pnpm kernel:base-rows`); not loadable by a plugin row.
 */
export const PLUGIN_CONNECTION_FILE = '/opt/guling/dsh/guling-connection.mjs';
export const PLUGIN_CONNECTION_ROW = { id: 'guling-plugin-connection', name: `file://${PLUGIN_CONNECTION_FILE}` } as const;
/**
 * Spec 051 revision (2026-11-29): Guling's `configEditor` provider (`host-plugins/guling-config-editor.mjs`, copied into the
 * sandbox root by the runtime image) replaces DSH's `config-editor` row, which writes the profile's own patch file (read-only
 * and Guling-owned here). A plugin's settings page saves through it; the saved values reach Guling through the app tunnel
 * and come back as plugin-row entries of this layer. Its config names the gateway the plugins' model endpoints use.
 */
export const PLUGIN_CONFIG_EDITOR_FILE = '/opt/guling/dsh/guling-config-editor.mjs';
export const PLUGIN_CONFIG_EDITOR_ROW = { id: 'guling-plugin-config', name: `file://${PLUGIN_CONFIG_EDITOR_FILE}` } as const;
/** DSH's own editor row (disabled in the personal and authoring layers; Guling's row provides the same service). */
export const DSH_CONFIG_EDITOR_ROW = 'config-editor';

/** DSH's loader evaluates a config value `{ __jsExpr }` (`!!js`) when the row starts: the credential stays an env reference. */
const credentialRef = (env: string) => ({ __jsExpr: `process.env.${env}` });
const ENDPOINT_KEY = /^(.*?)(base_url|baseurl)$/i;
/** Same rule as the shim's `partnerKey` (guling-config-editor.mjs; both pinned by tests). */
export function partnerKey(endpointKey: string): string | undefined {
  const m = ENDPOINT_KEY.exec(endpointKey);
  if (m === null) return undefined;
  if (m[2]!.includes('_')) return `${m[1]}api_key`;
  return m[1] === '' ? 'apiKey' : `${m[1]}ApiKey`;
}
/** A saved plugin config with every model endpoint at the gateway and its credential the instance variable (shim `withGateway`). */
export function pluginConfigWithGateway(config: Readonly<Record<string, unknown>>, gw: { baseUrl: string; apiKeyEnv: string }): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  for (const k of Object.keys(config).filter((key) => ENDPOINT_KEY.test(key) && typeof config[key] === 'string')) {
    out[k] = gw.baseUrl;
    out[partnerKey(k)!] = credentialRef(gw.apiKeyEnv);
  }
  return out;
}
const hasExpr = (v: unknown, depth = 0): boolean =>
  depth > 32 || (v !== null && typeof v === 'object' && (['__jsExpr', '__proto__', 'constructor', 'prototype'].some((k) => Object.hasOwn(v, k)) || Object.values(v).some((x) => hasExpr(x, depth + 1))));

const hasNestedId = (v: unknown, depth = 0, top = true): boolean =>
  depth > 32 || (v !== null && typeof v === 'object' && ((!top && !Array.isArray(v) && Object.hasOwn(v, 'id')) || Object.values(v).some((x) => hasNestedId(x, depth + 1, false))));

function pluginHostRows(profile: KernelProfile, composition: InstanceComposition, base: ReadonlySet<string>): LayerEntry[] {
  const gw = profile.modelGateway;
  const saved = composition.pluginConfigs ?? [];
  for (const c of saved) {
    // Saved settings target plugin rows only, carry plain data only (the server stores no expression, the shim none either).
    if (base.has(c.rowId) || c.rowId.startsWith('guling-') || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(c.rowId)) throw new KernelError('invalid-profile', `plugin config targets a non-plugin row: ${c.rowId}`);
    if (hasExpr(c.config)) throw new KernelError('invalid-profile', `plugin config of ${c.rowId} carries an expression`);
    // The platform drops configs the spec 050 step-4 rule would restrict (`pluginSettings.admissible`); a nested entry here
    // means that check was bypassed.
    if (hasNestedId(c.config)) throw new KernelError('invalid-profile', `plugin config of ${c.rowId} carries a nested entry`);
  }
  return [
    { id: DSH_CONFIG_EDITOR_ROW, disabled: true },
    {
      insert: [
        { ...PLUGIN_WEBSERVER_ROW, config: { ...PLUGIN_WEBSERVER_ROW.config } },
        { ...PLUGIN_CONNECTION_ROW },
        { ...PLUGIN_CONFIG_EDITOR_ROW, config: { modelBaseUrl: gw.baseUrl, modelKeyEnv: gw.apiKeyEnv } },
      ],
    },
    ...[...saved].toSorted((a, b) => (a.rowId < b.rowId ? -1 : 1)).map((c): PatchEntry => ({ id: c.rowId, config: pluginConfigWithGateway(c.config, gw) })),
  ];
}

/** The personal layer for a row set (shared by later dialects that add rows). */
export function personalLayerFor(rows: readonly string[], disabledRows: readonly string[], localToolRows: readonly string[], baseRows: Readonly<Record<string, readonly { id: string }[]>>, memberToggleable: readonly string[] = MEMBER_TOGGLEABLE_ROWS) {
  const base = new Set(Object.values(baseRows).flatMap((list) => list.map((r) => r.id)));
  const toggleable = new Set(memberToggleable);
  return (profile: KernelProfile, composition: InstanceComposition): LayerEntry[] => {
    // Spec 042 (security review M5): a member may only disable a plugin's own rows, never a base row — except, spec 055,
    // the model-facing tool rows the dialect lists as member-toggleable (switching them off only takes capabilities away).
    const bad = composition.memberDisabledRows.filter((id) => base.has(id) && !toggleable.has(id));
    if (bad.length > 0) throw new KernelError('invalid-profile', `member-disabled rows include base rows: ${bad.join(', ')}`);
    // Spec 044 (kernel L1): the data plugins' data MCP rows, disabled in this last layer by the same mechanism.
    const data = composition.dataDisabledRows ?? [];
    const badData = data.filter((id) => base.has(id));
    if (badData.length > 0) throw new KernelError('invalid-profile', `data rows include base rows: ${badData.join(', ')}`);
    const off = new Set<string>([...disabledRows, ...(composition.policy === 'personal-no-local-tools' ? localToolRows : []), ...composition.memberDisabledRows, ...[...data].toSorted()]);
    return [...rows.filter((id) => !off.has(id)).map((id) => ({ id, disabled: false })), ...[...off].map((id) => ({ id, disabled: true })), instructionsEntry(profile), ...pluginHostRows(profile, composition, base)];
  };
}

/**
 * The authoring layer for a row set (spec 043 AC3): the personal layer's rows plus the plugin-management row enabled, the
 * skill-filesystem row with the Creator skill directory; network and outbound rows stay disabled; member row disables apply.
 */
export function authoringLayerFor(rows: readonly string[], disabledRows: readonly string[], baseRows: Readonly<Record<string, readonly { id: string }[] | undefined>>) {
  const base = new Set(Object.values(baseRows).flatMap((list) => (list ?? []).map((r) => r.id)));
  return (profile: KernelProfile, composition: InstanceComposition, creatorSkillsDir: string): LayerEntry[] => {
    if (!creatorSkillsDir.startsWith('/')) throw new KernelError('invalid-profile', 'creator skills directory must be absolute');
    const bad = composition.memberDisabledRows.filter((id) => base.has(id));
    if (bad.length > 0) throw new KernelError('invalid-profile', `member-disabled rows include base rows: ${bad.join(', ')}`);
    const on = [...rows, PLUGIN_MANAGER_ROW];
    const off = new Set<string>([...disabledRows.filter((id) => id !== PLUGIN_MANAGER_ROW), ...composition.memberDisabledRows]);
    return [
      ...on.filter((id) => !off.has(id)).map((id): PatchEntry => (id === SKILL_FILESYSTEM_ROW ? { id, disabled: false, config: { customSkillDirs: [creatorSkillsDir] } } : { id, disabled: false })),
      ...[...off].map((id) => ({ id, disabled: true })),
      instructionsEntry(profile),
      ...pluginHostRows(profile, composition, base),
    ];
  };
}

/**
 * Spec 052: request-level image bounds written only when a model declares image input. Every image in history is re-sent
 * with every request; these keep a request under the runtime relay's 8 MiB model body limit (older images become DSH's own
 * placeholder text). Per-image request version ≤ 768 KiB, all images of one request ≤ 6 MiB (base64).
 */
export const IMAGE_REQUEST_BOUNDS = { maxRequestImageBytes: 6 * 1024 * 1024, requestImageMaxBytes: 768 * 1024 } as const;

function providerLayer(profile: KernelProfile): PatchEntry[] {
  const gw = profile.modelGateway;
  const images = gw.models.some((m) => m.imageInput === true);
  return [
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          [PROVIDER_ROUTE]: {
            displayName: '古灵模型网关',
            apiKeyEnv: gw.apiKeyEnv,
            api: 'openai-completions',
            baseURL: gw.baseUrl,
            // `maxTokens` caps the reply DSH requests (`max_completion_tokens`); without it DSH asks for the rest of the context
            // window, which providers with a lower output limit refuse (400, e.g. a 64k-output model behind a 128k window).
            // Spec 052: `input` names the model's modalities; DSH's ACP agent declares image prompts only for a default
            // model whose input includes `image` (T001: dsh-acp `supportsAcpImagePrompts`).
            models: gw.models.map((m) => ({ id: m.id, ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}), ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}), ...(m.imageInput === true ? { input: ['text', 'image'] } : {}) })),
            ...(images ? IMAGE_REQUEST_BOUNDS : {}),
          },
        },
      },
    },
    { id: 'acp', config: { provider: PROVIDER_ROUTE, model: gw.defaultModel } },
  ];
}

function securityLayer(profile: KernelProfile): PatchEntry[] {
  return [...DISABLED_ROWS.map((id) => ({ id, disabled: true })), instructionsEntry(profile)];
}

// ── Spec 050: packages a plugin row may load ─────────────────────────────────────────────────────────────────────────
/** The MCP client package (also the MCP row shape's `clientPackage`). */
const MCP_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client';
/** The kernel's own package scope. */
export const KERNEL_SCOPE = /^@deepseek-ai\//;
/**
 * Exact module specifiers a plugin row may load (spec 050 AC2). `@deepseek-ai/dsh-agent-preset` is NOT listed: T002 E2
 * (rc.1 and rc.2, agent-preset-row.contract.test.ts) showed a preset row's child entries load other packages once the
 * preset registry row is present (coordinator decision 1: either version showing it excludes it on both).
 */
export const PLUGIN_ROW_PACKAGES = [MCP_CLIENT_PACKAGE, '@deepseek-ai/dsh-skill-filesystem'] as const;
/**
 * Rows whose config Guling's own last layer writes as a whole (deployment-dependent: gateway address and models, the
 * instruction root marker, the Creator skill directory in authoring); their config digest is not compared (spec 050 AC2).
 */
export const LAYER_OWNED_CONFIG_ROWS = {
  baseline: ['llm-pi-ai', 'acp', INSTRUCTIONS_ROW],
  // Spec 051 revision 2026-11-29: the config-editor provider's row carries the gateway address (deployment-dependent).
  personal: ['llm-pi-ai', 'acp', INSTRUCTIONS_ROW, PLUGIN_CONFIG_EDITOR_ROW.id],
  'personal-no-local-tools': ['llm-pi-ai', 'acp', INSTRUCTIONS_ROW, PLUGIN_CONFIG_EDITOR_ROW.id],
  authoring: ['llm-pi-ai', 'acp', INSTRUCTIONS_ROW, SKILL_FILESYSTEM_ROW, PLUGIN_CONFIG_EDITOR_ROW.id],
} as const;

const REGISTRY = /^http:\/\/127\.0\.0\.1:18082\/$/;
const PKG_SPEC = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const PROFILE_DIR = 'profiles/acp';

export const v0_2_2: DshDialect = {
  id: 'dsh-0.2.2',
  versionRange: ['0.2.2-rc.1'],
  acpSdkVersion: '1.4.0',
  acpAgentName: 'deepseek-harness-acp',
  capabilities: {
    personalComposition: true,
    profilePreparation: 'dsh-plugin-cli',
    externalProfileDir: 'per-entry',
    permissionForwarding: true,
    perSessionWorkingDirectory: true,
    contextPropagation: 'session-tool-headers',
    perSessionModel: true,
    cancel: true,
    resume: true,
    externalPermissionRequests: true,
    subagentsInheritSessionTools: false,
    instructionFiles: true,
    healthCheck: true,
    instructionBudgetBytes: INSTRUCTIONS_MAX_BYTES,
    authoringComposition: true,
    // Spec 052: ACP `session/prompt` image blocks (dsh-acp `promptCapabilities.image`; contract: prompt-images).
    promptImages: true,
    // Spec 051 revision 2026-11-29: Guling's config-editor provider row (plugin-settings.contract.test.ts).
    pluginSettings: true,
  },
  // Spec 036 T001 E1(a) / (c): DSH merges the chain into one message widest first with this notice, and drops whole
  // levels broadest first when over budget. Pinned by instructions.contract.test.ts.
  instructionPrecedenceNotice: 'More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.',
  instructionDropOrder: 'broadest-first',
  launch: {
    imageBinPath: '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
    args: (patchPaths) => ['--profile', 'acp', ...patchPaths.flatMap((p) => ['--patch', `\${INSTANCE_ROOT}/${p}`])],
    flags: ['--profile', '--patch'],
    env: {
      HOME: '${INSTANCE_ROOT}/home',
      DSH_HOME: '${INSTANCE_ROOT}/dsh-home',
      DSH_AGENTS_HOME: '${INSTANCE_ROOT}/agents-home',
      DSH_TELEMETRY_DISABLED: '1',
      // DSH's native addon loader copies .node files into os.tmpdir() before dlopen; the runtime keeps /tmp
      // noexec, so load the prebuilt in place from the read-only image instead.
      NARB_DISABLE_NATIVE_CACHE: '1',
    },
    dirs: ['home', 'dsh-home', 'agents-home'],
    // Experiment V6: session/resume needs DSH_HOME only; HOME and DSH_AGENTS_HOME are rebuilt empty.
    stateDirs: ['dsh-home'],
  },
  modelBinding: { providerRoute: PROVIDER_ROUTE },
  providerLayer,
  securityLayer,
  disabledRows: DISABLED_ROWS,
  personalRows: PERSONAL_ROWS,
  localToolRows: LOCAL_TOOL_ROWS,
  personalDisabledRows: PERSONAL_DISABLED_ROWS,
  personalStateDirs: ['dsh-home', 'home', 'agents-home'],
  personalLayer: personalLayerFor(PERSONAL_ROWS, PERSONAL_DISABLED_ROWS, LOCAL_TOOL_ROWS, BASE_ROWS_V0_2_2),
  authoring: {
    creatorSkills: CREATOR_SKILLS,
    creatorSkillsDir: CREATOR_SKILLS_DIR,
    layer: authoringLayerFor(PERSONAL_ROWS, PERSONAL_DISABLED_ROWS, BASE_ROWS_V0_2_2),
    mandatoryDisabledRowPatterns: MANDATORY_DISABLED_ROW_PATTERNS,
    parseInstallTarget: parseInstallTargetV0_2_2,
    pluginManagerActions: ['list_plugins', 'list_bundles', 'set_plugin', 'set_bundle', 'install_bundle', 'remove_bundle', 'list_version_exemptions', 'set_version_exemption'],
    registryEnv: (registryUrl) => {
      if (!REGISTRY_URL.test(registryUrl)) throw new Error('authoring registry must be a loopback http URL');
      return { [REGISTRY_ENV]: registryUrl };
    },
    registryEnvNames: [REGISTRY_ENV],
    packShape: PACK_SHAPE,
    guide: AUTHORING_GUIDE_V0_2_2,
  },
  profilePreparation: {
    // pnpm's update notifier would try the network at the end of every command.
    prepEnv: { npm_config_update_notifier: 'false' },
    // ADR-0045 / PX-E4: only `add`, pinned registry, never lifecycle scripts. The launcher re-checks this exact shape.
    addArgs: (spec, registryUrl) => {
      if (!PKG_SPEC.test(spec) || !REGISTRY.test(registryUrl)) throw new Error('profile preparation: package spec or registry not allowed');
      return ['plugin', '--profile', 'acp', 'add', spec, `--registry=${registryUrl}`, '--ignore-scripts'];
    },
    // T001 E9: `--dump-config` on a writable empty DSH_HOME initialises profiles/acp (package.json, cordis.patch.yml,
    // pnpm-workspace.yaml, plus cordis.yml which DSH rewrites at every start).
    bootstrapArgs: ['--profile', 'acp', '--dump-config'],
    verifyArgs: (patchPaths) => ['--profile', 'acp', ...patchPaths.flatMap((p) => ['--patch', p]), '--dump-config'],
    // Spec 041 T001 E2: pnpm 12.11.2 builds exactly the allowed name@version keys given on the command line (the HOME
    // config key is ignored there); a listed package with a script that is not allowed fails the command. Run in the
    // profile directory (DSH's `nodeLinker: hoisted`); never `--config.dangerously-allow-all-builds`.
    buildEntry: '/usr/local/bin/pnpm',
    buildArgs: (packages) => {
      if (packages.length === 0 || packages.length > MAX_BUILD_PACKAGES) throw new Error('profile build: 1–32 packages');
      const specs = [...new Set(packages.map((p) => `${p.name}@${p.version}`))].toSorted();
      if (specs.some((s) => !PKG_SPEC.test(s))) throw new Error('profile build: package not allowed');
      const names = [...new Set(packages.map((p) => p.name))].toSorted();
      return ['rebuild', ...names, `--config.allowBuilds=${JSON.stringify(Object.fromEntries(specs.map((s) => [s, true])))}`];
    },
    engineIncompatible: /installation rejected: Plugin \S+ is incompatible with dsh \S+: requirements \{"engines\.dsh"/,
    layout: {
      profileDir: PROFILE_DIR,
      readOnlyEntries: [
        { name: 'package.json', kind: 'file' },
        { name: 'cordis.patch.yml', kind: 'file' },
        { name: 'pnpm-lock.yaml', kind: 'file' },
        { name: 'pnpm-workspace.yaml', kind: 'file' },
        { name: 'node_modules', kind: 'dir' },
      ],
      emptyProfileEntries: ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml'],
      homePatch: 'cordis.patch.yml',
    },
    skillRoots: { dshHome: 'skills', agentsHome: 'skills' },
    parseRowList: parseDumpConfig,
    // Spec 044 T001 E1 (rc.1 runtime image): one server per MCP client row, `serverName` and `transport` literal or `!!js`.
    // Spec 046 T001 E1: DSH accepts exactly `stdio` and `streamable-http` (case-sensitive schema); `http`, `sse` and case
    // variants are refused by DSH (no connection, no process) and stay `unknown`. The URL of an HTTP row is `url`.
    mcpRows: { clientPackage: MCP_CLIENT_PACKAGE, serverNameKey: 'serverName', transportKey: 'transport', transports: { stdio: 'stdio', 'streamable-http': 'http' }, urlKey: 'url' },
    // PX-E12 (strace of a DSH start): project roots, instruction files and package-manager hooks it reads in a workspace.
    workspace: {
      quarantineNames: ['.agents', '.dsh', 'AGENTS.md', '.guling-root', '.npmrc', '.pnpmfile.cjs', '.yarnrc.yml', '.envrc'],
      projectSkillDirs: [{ path: ['.agents', 'skills'] }, { path: ['.dsh', 'skills'], flatMarkdown: true }, { path: ['.dsh', 'skills'] }],
    },
    baseRows: BASE_ROWS_V0_2_2,
    // Spec 050 T001 E6: `--dump-config` prints a group row with its child entries unexpanded under `config` (rc.1 and
    // rc.2), and the children load: nested entries are restricted.
    pluginRowPackages: { kernelScope: KERNEL_SCOPE, allowed: PLUGIN_ROW_PACKAGES, nestedRestricted: true },
    rowKeys: ROW_KEYS_V0_2_2,
    layerOwnedConfigRows: LAYER_OWNED_CONFIG_ROWS,
    basePackages: BASE_ROW_PACKAGES_V0_2_2,
    baseRowShapes: BASE_ROW_SHAPES_V0_2_2,
    kernelTreePackages: new Set(KERNEL_TREE_PACKAGES_V0_2_2),
  },
  permission: {
    allowOptionKinds: ['allow_once'],
    pluginManagerTools: ['plugin_manager'],
    // DSH's tool_call title is the tool name for built-in tools (T001 E8: `bash`, `write`); MCP tools are `mcp__<server>__<tool>`.
    toolName: (toolCall) => (typeof toolCall.title === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(toolCall.title) ? toolCall.title : ''),
  },
  reviewedRows: [],
  forbiddenPackages: ['@deepseek-ai/dsh-schedule', '@deepseek-ai/dsh-session-reference', '@deepseek-ai/dsh-tool-ask-user'],
  toolAllowlist: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'todo_write', 'get_goal', 'create_goal', 'update_goal'],
  forbiddenToolNames: ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'web_fetch', 'subagent', 'workflow', 'skill', 'working_directory'],
  driver: {
    modelOption: { configId: 'model', encode: (provider, model) => JSON.stringify([provider, model]) },
    stopReasons: { end_turn: 'end_turn', cancelled: 'cancelled', max_tokens: 'max_tokens', max_turn_requests: 'max_tokens', refusal: 'refusal' },
    mcpServer: (m) => ({ type: 'http', name: m.name, url: m.url, headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })) }),
    rejectOptionKinds: ['reject_once', 'reject_always'],
  },
  toolName: (mount, tool) => `mcp__${mount}__${tool}`,
  tools: {
    builtinNames: BUILTIN_TOOL_NAMES_V0_2_2,
    mcpHelperNames: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'],
    skillTool: SKILL_TOOL,
    subagentTools: SUBAGENT_TOOLS,
    fileFields: FILE_FIELDS,
    mcpServerOf: (name) => /^mcp__([A-Za-z0-9_-]{1,64})__[A-Za-z0-9_.-]{1,128}$/.exec(name)?.[1],
    // T001 E2 (rc.1): `/wb-notes …` arrives in the first model request as `<skill_content name="wb-notes">` with the body.
    slashSkillInvocation: 'kernel-expands',
  },
  normalizeEvent: normalize,
  builtins: { rowMeta: BUILTIN_ROW_META_V0_2_2, presetRosters: PRESET_ROSTERS_V0_2_2, memberToggleableRows: MEMBER_TOGGLEABLE_ROWS, modes: AGENT_MODES, defaultMode: 'standard' },
};

/** Row list parser for this dialect's `--dump-config` output. */
export const parseRowList = parseDumpConfig;
