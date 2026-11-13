// DSH 0.2.2-rc.2 (L1 over dsh-0.2.2). kernel:check 0.2.2-rc.2 found two new rows: `agent-team` (Team-mode
// shared task board domain) and `tool-agent-team` (its four task-board tools, model-visible when a root
// session enables Team mode). Teams are built on in-kernel subagents, which space instances disable
// (ADR-0012), so both rows are disabled here. Everything else is unchanged.
import type { DshDialect } from './types.ts';
import { v0_2_2 } from './v0_2_2.ts';

const NEW_DISABLED_ROWS = ['agent-team', 'tool-agent-team'] as const;

export const v0_2_2_rc2: DshDialect = {
  ...v0_2_2,
  id: 'dsh-0.2.2-rc.2',
  versionRange: ['0.2.2-rc.2'],
  disabledRows: [...v0_2_2.disabledRows, ...NEW_DISABLED_ROWS],
  securityLayer: (profile) => [...v0_2_2.securityLayer(profile), ...NEW_DISABLED_ROWS.map((id) => ({ id, disabled: true }))],
};
