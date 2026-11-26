// DSH 0.2.2-rc.2 (L1 over dsh-0.2.2). kernel:check 0.2.2-rc.2 found two new rows: `agent-team` (Team-mode
// shared task board domain) and `tool-agent-team` (its four task-board tools, model-visible when a root
// session enables Team mode). Teams are built on in-kernel subagents, which space instances disable
// (ADR-0012), so both rows are disabled in the security layer; the personal capability set enables them
// (ADR-0045, spec 040 AC1). Spec 047 (rc.2 parity) measured the rest on the rc.2 install (design "实测"): the
// built-in tool names, the MCP row shape and the authoring composition with rc.2's own Creator skill.
import type { DshDialect } from './types.ts';
import { BASE_ROW_PACKAGES_V0_2_2_RC2, BASE_ROW_SHAPES_V0_2_2_RC2, BASE_ROWS_V0_2_2_RC2, KERNEL_TREE_PACKAGES_V0_2_2_RC2, ROW_KEYS_V0_2_2_RC2 } from './base-rows-v0_2_2_rc2.ts';
import { BUILTIN_ROW_META_V0_2_2_RC2, PRESET_ROSTERS_V0_2_2_RC2 } from './builtin-meta-v0_2_2_rc2.ts';
import { authoringLayerFor, KERNEL_SCOPE, LAYER_OWNED_CONFIG_ROWS, personalLayerFor, v0_2_2 } from './v0_2_2.ts';

const NEW_DISABLED_ROWS = ['agent-team', 'tool-agent-team'] as const;
const PERSONAL_ROWS = [...v0_2_2.personalRows, ...NEW_DISABLED_ROWS];

// Spec 047 T002 E5 (rc.2, no plugins): `tool-subagent-control` offers `wait_agent` and, by default, no longer
// `interrupt_agent`. Team mode cannot be enabled over ACP (session/new offers only the `model` option, no mode or
// command; the Web UI menu and the row's `defaultEnabled` are the only switches), so the four task-board tools of
// `tool-agent-team` never appear in a Guling instance and are NOT listed: `toolOrigin` reports them as `other`
// (kernel-surface #24, display only — no permission, egress or audit decision depends on it).
const LOCAL_TOOL_NAMES = ['bash', 'edit', 'glob', 'grep', 'job_kill', 'job_list', 'job_output', 'pwsh', 'read', 'read_image', 'workflow', 'working_directory', 'write'];
const NO_LOCAL_TOOL_NAMES = ['create_goal', 'get_goal', 'list_agents', 'send_message', 'skill', 'subagent', 'subagent_fork', 'todo_write', 'update_goal', 'wait_agent'];
const PLUGIN_MANAGER_TOOL = 'plugin_manager';
export const BUILTIN_TOOL_NAMES_V0_2_2_RC2 = {
  baseline: ['todo_write'],
  personal: [...NO_LOCAL_TOOL_NAMES, ...LOCAL_TOOL_NAMES].toSorted(),
  'personal-no-local-tools': NO_LOCAL_TOOL_NAMES,
  authoring: [...NO_LOCAL_TOOL_NAMES, ...LOCAL_TOOL_NAMES, PLUGIN_MANAGER_TOOL].toSorted(),
} as const;

/** Spec 047 T002 E1: rc.2's `@deepseek-ai/dsh-agent-preset` ships one skill, which covers plugin and bundle development. */
export const CREATOR_SKILLS_V0_2_2_RC2 = ['dsh-doc'] as const;

const authoring = v0_2_2.authoring!;

export const v0_2_2_rc2: DshDialect = {
  ...v0_2_2,
  id: 'dsh-0.2.2-rc.2',
  versionRange: ['0.2.2-rc.2'],
  disabledRows: [...v0_2_2.disabledRows, ...NEW_DISABLED_ROWS],
  securityLayer: (profile) => [...v0_2_2.securityLayer(profile), ...NEW_DISABLED_ROWS.map((id) => ({ id, disabled: true }))],
  personalRows: PERSONAL_ROWS,
  personalLayer: personalLayerFor(PERSONAL_ROWS, v0_2_2.personalDisabledRows, v0_2_2.localToolRows, BASE_ROWS_V0_2_2_RC2),
  // Spec 047 T002 E6: rc.2 writes the MCP client rows exactly as rc.1 (package, `serverName`, `transport`, `url`) and
  // connects the same spellings (`stdio`, `streamable-http`). Rows spelled bare `http`, `sse` or a case variant still
  // appear in `--dump-config` but DSH never connects them; Guling maps them to `unknown`.
  profilePreparation: {
    ...v0_2_2.profilePreparation,
    baseRows: BASE_ROWS_V0_2_2_RC2,
    mcpRows: v0_2_2.profilePreparation.mcpRows,
    // Spec 050: written out, not inherited. T001 E1 / E3–E6 and T002 E2 measured rc.2 equal to rc.1 (no recorded difference);
    // `@deepseek-ai/dsh-mcp-manager` (new in rc.2) is restricted like every package not listed.
    pluginRowPackages: { kernelScope: KERNEL_SCOPE, allowed: ['@deepseek-ai/dsh-mcp-client', '@deepseek-ai/dsh-skill-filesystem'], nestedRestricted: true },
    rowKeys: ROW_KEYS_V0_2_2_RC2,
    layerOwnedConfigRows: LAYER_OWNED_CONFIG_ROWS,
    basePackages: BASE_ROW_PACKAGES_V0_2_2_RC2,
    baseRowShapes: BASE_ROW_SHAPES_V0_2_2_RC2,
    kernelTreePackages: new Set(KERNEL_TREE_PACKAGES_V0_2_2_RC2),
  },
  // Spec 047 (decision 2): the authoring composition with rc.2's own Creator skill; the plugin_manager actions and input,
  // the registry variable, the draft row attribution and the packing shape measured equal to rc.1 (T002 E2–E4, E7(4)).
  capabilities: { ...v0_2_2.capabilities, authoringComposition: true },
  authoring: {
    ...authoring,
    creatorSkills: CREATOR_SKILLS_V0_2_2_RC2,
    layer: authoringLayerFor(PERSONAL_ROWS, v0_2_2.personalDisabledRows, BASE_ROWS_V0_2_2_RC2),
  },
  tools: { ...v0_2_2.tools, builtinNames: BUILTIN_TOOL_NAMES_V0_2_2_RC2 },
  // Spec 055: rc.2's own titles and rosters; the member-toggleable rows and the mode mapping are rc.1's (Team-mode rows are
  // not offered: ACP cannot enable Team mode).
  builtins: { ...v0_2_2.builtins, rowMeta: BUILTIN_ROW_META_V0_2_2_RC2, presetRosters: PRESET_ROSTERS_V0_2_2_RC2 },
};
