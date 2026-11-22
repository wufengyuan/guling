// Spec 027 AC17 (security review M2): the evaluation flag comes from auth_tool_context (migration 0037); NULL or a missing
// column leaves it undefined, and the tool bus then refuses statistical connectors. Fake database (unit).
import { describe, expect, it } from 'vitest';
import { statisticalAllowed } from '@guling/core';
import { PgToolContextSource } from '../src/index.ts';

const row = (over: Record<string, unknown> = {}) => ({
  tenant_id: 't', member_id: 'm', space_id: 's', session_id: 'x', instance_id: 'i', parent_session_id: null, purpose: 'clinical', space_roles: ['member'], config: {},
  regular_member: true, grant_id: null, break_glass_id: null, break_glass_minutes: null, break_glass_elapsed_s: null, preset_kind: null, preset_tools: null,
  instance_trial: false, preset_author: false, plugin_drafts: null, instance_class: 'space', host_id: null, domain_only: false, turn_active: false,
  executable_since_rebuild: false, session_kind: 'standard', kernel_version: null, composition_hash: null, turn_started_at: null, ...over,
});
const source = (r: Record<string, unknown>) => {
  const sql: string[] = [];
  const db = { platformQuery: async (text: string) => (sql.push(text), { rows: [r] }) };
  return { src: new PgToolContextSource(db as never), sql };
};

describe('REQ-DP-007 auth_tool_context 未返回评测标记时统计型连接器拒绝', () => {
  it('reads instance_evaluation; false → allowed for a production space; NULL or absent → undefined → refused', async () => {
    const yes = source(row({ instance_evaluation: false }));
    const ctx = (await yes.src.lookup('h'))!;
    expect(yes.sql[0]).toContain('instance_evaluation');
    expect(ctx.evaluation).toBe(false);
    expect(statisticalAllowed({ instanceClass: ctx.instanceClass, trial: false, evaluation: ctx.evaluation })).toBe(true);
    for (const r of [row({ instance_evaluation: null }), row()]) {
      const c = (await source(r).src.lookup('h'))!;
      expect(c.evaluation).toBeUndefined();
      expect(statisticalAllowed({ instanceClass: c.instanceClass, trial: false, evaluation: c.evaluation })).toBe(false);
    }
    expect((await source(row({ instance_evaluation: true })).src.lookup('h'))!.evaluation).toBe(true);
  });
});
