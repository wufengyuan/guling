// Spec 056 P1: a data tool's role whitelist (data_tool_role_rules, served by data_tool_catalog) narrows the space's effective
// roles in the PEP — tools/list hides and tools/call refuses (audited `role-not-allowed`) unless one caller role is in both
// the space's effective roles and the tool's rule; a malformed rule refuses every role. In process (stand-ins from
// data-bus.ts). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { dataBus } from './data-bus.ts';

const names = (tools: { name: string }[]) => tools.map((t) => t.name).toSorted();

describe('REQ-DP-003 数据插件逐工具角色白名单（规格 056 P1）', () => {
  it('REQ-DP-003 没有规则时维持原行为（只按空间生效角色）', async () => {
    const s = await dataBus();
    expect(names(await s.list())).toContain('count_by_ward');
    expect((await s.call('count_by_ward')).isError).toBeFalsy();
  });

  it('REQ-DP-003 规则不含调用者角色：工具不列出，调用被拒并审计 role-not-allowed，运行器未被调用', async () => {
    const s = await dataBus({ toolRoles: { count_by_ward: ['nurse'] } });
    const listed = names(await s.list());
    expect(listed).not.toContain('count_by_ward');
    expect(listed).toContain('list_ward_patients');
    const r = await s.call('count_by_ward');
    expect(r.isError).toBe(true);
    expect(s.reasons()).toEqual(['role-not-allowed']);
    expect(s.runnerCalls).toEqual([]);
  });

  it('REQ-DP-003 规则含调用者角色：可列出、可调用', async () => {
    const s = await dataBus({ toolRoles: { count_by_ward: ['doctor', 'nurse'] } });
    expect(names(await s.list())).toContain('count_by_ward');
    expect((await s.call('count_by_ward')).isError).toBeFalsy();
    expect(s.runnerCalls.map((c) => c.tool)).toEqual(['count_by_ward']);
  });

  it('REQ-DP-003 空数组即对全部角色拒绝', async () => {
    const s = await dataBus({ toolRoles: { count_by_ward: [] } });
    expect(names(await s.list())).not.toContain('count_by_ward');
    expect((await s.call('count_by_ward')).isError).toBe(true);
  });

  it('REQ-DP-003 规则只能收窄：与空间上限求交，规则中的角色不在空间生效角色内即拒绝', async () => {
    // The space allows nurse only; the tool rule allows doctor (the caller's role): the intersection is empty.
    const s = await dataBus({ mount: { ceilingRoles: ['nurse'] }, ctx: { spaceRoles: ['doctor', 'nurse'] }, toolRoles: { count_by_ward: ['doctor'] } });
    expect(names(await s.list())).not.toContain('count_by_ward');
    expect((await s.call('count_by_ward')).isError).toBe(true);
    expect(s.reasons()).toEqual(['role-not-allowed']);
  });

  it('REQ-DP-003 空间允许 doctor 与 nurse、工具只允许 doctor：nurse 被拒，doctor 可用', async () => {
    const nurse = await dataBus({ mount: { ceilingRoles: ['doctor', 'nurse'] }, ctx: { spaceRoles: ['nurse'] }, toolRoles: { count_by_ward: ['doctor'] } });
    expect((await nurse.call('count_by_ward')).isError).toBe(true);
    const doctor = await dataBus({ mount: { ceilingRoles: ['doctor', 'nurse'] }, ctx: { spaceRoles: ['doctor'] }, toolRoles: { count_by_ward: ['doctor'] } });
    expect((await doctor.call('count_by_ward')).isError).toBeFalsy();
  });

  it('REQ-DP-003 规则格式不对（非数组、非法角色名）即拒绝（拿不准就拒绝）', async () => {
    for (const bad of [undefined, 'doctor', [1], ['Doctor!'], { doctor: true }]) {
      const s = await dataBus({ toolRoles: { count_by_ward: bad } });
      expect(names(await s.list()), JSON.stringify(bad)).not.toContain('count_by_ward');
      expect((await s.call('count_by_ward')).isError, JSON.stringify(bad)).toBe(true);
    }
  });
});
