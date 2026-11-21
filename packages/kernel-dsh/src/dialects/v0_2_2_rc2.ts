// DSH 0.2.2-rc.2 (L1 over dsh-0.2.2). kernel:check 0.2.2-rc.2 found two new rows: `agent-team` (Team-mode
// shared task board domain) and `tool-agent-team` (its four task-board tools, model-visible when a root
// session enables Team mode). Teams are built on in-kernel subagents, which space instances disable
// (ADR-0012), so both rows are disabled in the security layer; the personal capability set enables them
// (ADR-0045, spec 040 AC1). Everything else is unchanged.
import type { DshDialect } from './types.ts';
import { BASE_ROWS_V0_2_2_RC2 } from './base-rows-v0_2_2_rc2.ts';
import { personalLayerFor, v0_2_2 } from './v0_2_2.ts';

const NEW_DISABLED_ROWS = ['agent-team', 'tool-agent-team'] as const;
const PERSONAL_ROWS = [...v0_2_2.personalRows, ...NEW_DISABLED_ROWS];

export const v0_2_2_rc2: DshDialect = {
  ...v0_2_2,
  id: 'dsh-0.2.2-rc.2',
  versionRange: ['0.2.2-rc.2'],
  disabledRows: [...v0_2_2.disabledRows, ...NEW_DISABLED_ROWS],
  securityLayer: (profile) => [...v0_2_2.securityLayer(profile), ...NEW_DISABLED_ROWS.map((id) => ({ id, disabled: true }))],
  personalRows: PERSONAL_ROWS,
  personalLayer: personalLayerFor(PERSONAL_ROWS, v0_2_2.personalDisabledRows, v0_2_2.localToolRows, BASE_ROWS_V0_2_2_RC2),
  // Spec 042 T001 E4 not measured on rc.2 (no local install or image): the rc.1 tool names, re-checked by kernel:check.
  // Kernel review L1: the four Team-mode task-board tools of `tool-agent-team` (personal set only, model-visible once a
  // root session enables Team mode) are NOT in `tools.builtinNames` — their names were never measured. Until they are,
  // `toolOrigin` reports them as `other`, so the display-only source falls to the candidate rule (an executable archive
  // may be named as a candidate, always labelled "由实例报告"); no permission, egress or audit decision depends on it. Recorded in kernel-surface #24; adding the names is
  // part of measuring rc.2 (`pnpm kernel:check 0.2.2-rc.2` with the tool-events contract).
  // Spec 044 (kernel review L5): no `mcpRows` until `mcp-servers.contract.test.ts` passes on rc.2 (`pnpm kernel:check
  // 0.2.2-rc.2`); without it no `mcpServersOf`, so rc.2 records no MCP definitions and admits / mounts no data plugin.
  profilePreparation: { ...v0_2_2.profilePreparation, baseRows: BASE_ROWS_V0_2_2_RC2, mcpRows: undefined },
  // Spec 043 (coordinator decision 6): no authoring composition until `pnpm kernel:check 0.2.2-rc.2` passes the authoring
  // contract tests (row list, Creator skills, plugin_manager actions, draft row attribution, registry variable); then this
  // dialect gets its own measured `authoring` section and the capability.
  capabilities: { ...v0_2_2.capabilities, authoringComposition: false },
  authoring: undefined,
  tools: { ...v0_2_2.tools, builtinNames: { baseline: v0_2_2.tools.builtinNames.baseline, personal: v0_2_2.tools.builtinNames.personal, 'personal-no-local-tools': v0_2_2.tools.builtinNames['personal-no-local-tools'] } },
};
