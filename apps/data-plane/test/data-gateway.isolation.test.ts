// Spec 044 AC2 / AC5 / AC9 / AC11 / AC12 / AC13 (data plane, in process, stand-in runner): the data gateway's gates and
// decisions on a session's data mount. Every refusal is audited and never reaches the runner. Synthetic data only.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Ed25519TokenSigner } from '@guling/crypto';
import { dataBus, INSTALL, MOUNT, SANDBOX } from './data-bus.ts';

const text = (r: { text?: string }) => r.text ?? '';

describe('AC2 范围内所有人可用与角色', () => {
  it('REQ-DP-009 安装后范围内所有成员可调用已确认的工具，没有按成员的授权', async () => {
    for (const roles of [['doctor'], ['nurse'], ['member']]) {
      // The space's allowlist has no data tool for any role: the data tool enters the PDP input by role.
      const s = await dataBus({ ctx: { spaceRoles: roles, config: { toolAllowlist: { [roles[0]!]: [] }, defaultScope: 'space' } as never } });
      const r = await s.call('count_by_ward', { ward: 'W1' });
      expect(r.isError, `${roles[0]} ${text(r)}`).toBeFalsy();
      expect(s.runnerCalls).toHaveLength(1);
    }
  });

  it('REQ-DP-009 角色上限为 null 不限、空数组或空交集拒绝全部角色', async () => {
    const none = await dataBus({ mount: { ceilingRoles: [] } });
    expect(text(await none.call('count_by_ward'))).toBe('空间未对你的角色开放此工具');
    const disjoint = await dataBus({ mount: { ceilingRoles: ['doctor'], roles: ['nurse'] } });
    expect(text(await disjoint.call('count_by_ward'))).toBe('空间未对你的角色开放此工具');
    expect([...none.runnerCalls, ...disjoint.runnerCalls]).toEqual([]);
    expect(none.reasons()).toEqual(['role-not-allowed']);
    const all = await dataBus({ mount: { ceilingRoles: null, roles: null } });
    expect((await all.call('count_by_ward')).isError).toBeFalsy();
    const narrowed = await dataBus({ mount: { ceilingRoles: ['doctor', 'nurse'], roles: ['doctor'] } });
    expect((await narrowed.call('count_by_ward')).isError).toBeFalsy();
    expect((await narrowed.list()).map((t) => t.name)).toContain('count_by_ward');
    expect(await none.list()).toEqual([]);
  });
});

describe('AC5 工具确认与目录', () => {
  it('REQ-DP-009 签名变化的工具回到待确认且不可见', async () => {
    const s = await dataBus({ liveSignature: { count_by_ward: 'f'.repeat(64) } });
    expect((await s.list()).map((t) => t.name)).not.toContain('count_by_ward');
    expect(text(await s.call('count_by_ward'))).toBe('工具不存在或暂不可用');
    expect(s.runnerCalls).toEqual([]);
  });

  it('REQ-DP-009 声明以外或运行中未列出的工具不可见', async () => {
    const s = await dataBus({ live: ['list_ward_patients'] });
    expect((await s.list()).map((t) => t.name)).toEqual(['list_ward_patients']);
    expect(text(await s.call('count_by_ward'))).toBe('工具不存在或暂不可用');
    expect(text(await s.call('drop_table'))).toBe('工具不存在或暂不可用');
    // A pending (unconfirmed) tool: not in the catalog.
    const pending = await dataBus({ confirmed: { count_by_ward: {} } });
    expect((await pending.list()).map((t) => t.name)).toEqual(['count_by_ward']);
    expect(text(await pending.call('list_ward_patients'))).toBe('工具不存在或暂不可用');
    expect([...s.runnerCalls, ...pending.runnerCalls]).toEqual([]);
  });

  it('REQ-DP-009 claims 工具只在显式接受后用于本人范围', async () => {
    const own = { config: { toolAllowlist: { doctor: [] }, defaultScope: 'own' } as never };
    const refused = await dataBus({ ctx: own, confirmed: { my_notes: { scopeSupport: 'claims' } } });
    expect(text(await refused.call('my_notes'))).toBe('该工具只能在全空间数据范围下使用');
    const accepted = await dataBus({ ctx: own, confirmed: { my_notes: { scopeSupport: 'claims', claimsAccepted: true } }, claims: (c) => `signed:${String(c.aud)}` });
    expect((await accepted.call('my_notes')).isError).toBeFalsy();
    expect(accepted.runnerCalls[0]?.claims).toBe(`signed:${INSTALL}`);
  });

  it('REQ-DP-010 需要会话声明而没有签名器时以 scope-unsupported 拒绝，不调用运行器（安全审查 L2）', async () => {
    for (const ctx of [{ config: { toolAllowlist: { doctor: [] }, defaultScope: 'own' } as never }, {}]) {
      const s = await dataBus({ ctx, confirmed: { my_notes: { scopeSupport: 'claims', claimsAccepted: true } } });
      expect(text(await s.call('my_notes'))).toBe('该工具只能在全空间数据范围下使用');
      expect(s.runnerCalls).toEqual([]);
      expect(s.audits.find((a) => a.type === 'data.called')?.after).toMatchObject({ decision: 'deny', reason: 'scope-unsupported' });
    }
  });

  it('REQ-DP-010 目录代号变化即作废目录缓存', async () => {
    const s = await dataBus();
    await s.call('count_by_ward');
    await s.call('count_by_ward');
    const reads = s.catalogReads.length;
    s.mount!.generation = 2;
    await s.call('count_by_ward');
    expect(s.catalogReads.length).toBe(reads + 1);
    expect(s.catalogReads.at(-1)).toBe(2);
  });
});

describe('AC10 排空期间两个版本共用一个挂载 id（安全审查 M1）', () => {
  it('REQ-DP-010 目录缓存按（挂载 id、归档杂凑）区分，不把另一版本的目录用于本会话', async () => {
    const s = await dataBus();
    await s.call('count_by_ward');
    const reads = s.catalogReads.length;
    const oldSha = s.mount!.archiveSha256;
    // Same mount id (install, server), same generation, another version's archive (a session recorded during drain).
    s.mount!.archiveSha256 = 'e'.repeat(64);
    s.mount!.sandboxKey = 'sb-bbbbbbbbbbbbbbbbbbbb';
    expect((await s.call('count_by_ward')).isError).toBeFalsy();
    expect(s.catalogReads.length).toBe(reads + 1);
    expect(s.runnerCalls.at(-1)?.sandboxKey).toBe('sb-bbbbbbbbbbbbbbbbbbbb');
    // Back to the first version: its own cached catalog, no extra read.
    s.mount!.archiveSha256 = oldSha;
    s.mount!.sandboxKey = SANDBOX;
    await s.call('count_by_ward');
    expect(s.catalogReads.length).toBe(reads + 1);
    expect(s.runnerCalls.at(-1)?.sandboxKey).toBe(SANDBOX);
  });
});

describe('AC8 数据平面观察到的凭据回显（安全审查 L5）', () => {
  it('NFR-SEC-008 运行器以 credential-leak 拒绝时数据平面持久记录在挂载的运行时行上并审计', async () => {
    const s = await dataBus({ leak: true });
    expect((await s.call('count_by_ward')).isError).toBe(true);
    expect(s.leakReports).toEqual([MOUNT]);
    expect(s.audits.some((a) => a.type === 'data.credential-leak')).toBe(true);
    expect(s.reasons()).toContain('credential-leak');
  });
});

describe('AC9 / AC11 可用性与门控', () => {
  it('REQ-DP-009 监督进程判定不可用时数据挂载被拒', async () => {
    const s = await dataBus({ mount: { refusal: 'data-plugin-unavailable' } });
    expect(text(await s.call('count_by_ward'))).toBe('服务暂不可用');
    const retired = await dataBus({ mount: { refusal: 'data-version-retired' } });
    expect(text(await retired.call('count_by_ward'))).toBe('数据插件已更新，请新建会话后再使用该工具');
    expect([...s.runnerCalls, ...retired.runnerCalls]).toEqual([]);
    expect([...s.reasons(), ...retired.reasons()]).toEqual(['data-plugin-unavailable', 'data-version-retired']);
  });

  it('NFR-SEC-008 回合外调用数据网关被拒并审计', async () => {
    const s = await dataBus({ ctx: { turnActive: false } });
    expect(text(await s.call('count_by_ward'))).toBe('当前不在对话回合中，工具调用被拒绝');
    expect(s.runnerCalls).toEqual([]);
    expect(s.reasons()).toEqual(['outside-turn']);
  });

  it('REQ-DP-010 数据挂载只属于本会话，他会话与他实例的挂载 id 被拒', async () => {
    const s = await dataBus();
    expect(text(await s.call('count_by_ward', {}, 'abcdefghijklmnop'))).toBe('工具不存在或暂不可用');
    const other = await dataBus({ mount: { instanceId: 'pi-personal-9999' } });
    expect(text(await other.call('count_by_ward'))).toBe('工具不存在或暂不可用');
    expect([...s.reasons(), ...other.reasons()]).toEqual(['data-mount-not-found', 'data-mount-not-found']);
    expect([...s.runnerCalls, ...other.runnerCalls]).toEqual([]);
  });

  it('REQ-PLG-005 创作实例的数据挂载请求被拒', async () => {
    const s = await dataBus({ listener: 'authoring' });
    expect((await s.call('count_by_ward')).isError).toBe(true);
    expect(s.reasons()).toEqual(['data-not-in-authoring']);
    expect(s.runnerCalls).toEqual([]);
    expect(await s.list()).toEqual([]);
  });

  it('NFR-SEC-008 出域限制标志过期时数据工具以 egress-flag-stale 被拒', async () => {
    const s = await dataBus({ ctx: { domainOnly: false }, executable: { executable: async () => true } });
    expect(text(await s.call('list_ward_patients'))).toBe('插件或空间数据源已变化，请重启实例后再使用该工具');
    expect(s.reasons()).toEqual(['egress-flag-stale']);
    expect(s.runnerCalls).toEqual([]);
  });
});

describe('AC12 判定', () => {
  it('REQ-DP-010 L3 数据工具不调用运行器即拒绝', async () => {
    const s = await dataBus({ ctx: { purpose: 'research' }, confirmed: { export_cohort: {} } });
    expect(text(await s.call('export_cohort'))).toBe('该工具的数据级别超出个人实例的上限');
    expect(s.runnerCalls).toEqual([]);
    expect(s.reasons()).toEqual(['level-exceeds-personal-instance']);
  });

  it('REQ-DP-010 preset 非空时只允许其中列出的数据工具', async () => {
    const s = await dataBus({ ctx: { presetKind: 'published', presetTools: [`dp.${MOUNT}.count_by_ward`] } });
    expect((await s.call('count_by_ward')).isError).toBeFalsy();
    expect(text(await s.call('list_ward_patients'))).toBe('本 agent 未启用此工具');
    expect((await s.list()).map((t) => t.name)).toEqual(['count_by_ward']);
    const empty = await dataBus({ ctx: { presetKind: 'published', presetTools: null } });
    expect((await empty.call('my_notes')).isError).toBeFalsy();
  });

  it('REQ-DP-009 scopeSupport 为 none 的工具只在空间范围可用，紧急访问提升范围时可用', async () => {
    const own = await dataBus({ ctx: { config: { toolAllowlist: { doctor: [] }, defaultScope: 'own' } as never } });
    expect(text(await own.call('count_by_ward'))).toBe('该工具只能在全空间数据范围下使用');
    expect(own.reasons()).toEqual(['scope-unsupported']);
    const space = await dataBus({ ctx: { config: { toolAllowlist: { doctor: [] }, defaultScope: 'space' } as never } });
    expect((await space.call('count_by_ward')).isError).toBeFalsy();
  });

  it('REQ-DP-010 claims 工具的请求带签名的会话声明且可用分发的公钥验证', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const signer = Ed25519TokenSigner.fromPem('data-claims', pem, pub);
    const s = await dataBus({ ctx: { config: { toolAllowlist: { doctor: [] }, defaultScope: 'own' } as never }, confirmed: { my_notes: { scopeSupport: 'claims', claimsAccepted: true } }, claims: (c) => signer.sign({ ...c, sub: 'data-plane', typ: 'data-claims', aud: String(c.aud) }, 60) });
    await s.call('my_notes');
    const verifier = Ed25519TokenSigner.fromPem('data-claims', undefined, pub);
    const claims = verifier.verify(s.runnerCalls[0]!.claims!, { aud: INSTALL, typ: 'data-claims' }) as unknown as Record<string, unknown>;
    expect(claims).toMatchObject({ aud: INSTALL, typ: 'data-claims', scope: 'own', purpose: 'clinical' });
  });
});

describe('AC13 句柄与结果处理', () => {
  it('REQ-DP-004 数据插件的标识字段句柄化，参数中的原始标识被拒', async () => {
    const s = await dataBus({ result: () => ({ content: [{ type: 'text', text: 'P0001 copy' }], structuredContentText: '{"rows":[{"patient_id":"P0001","ward":"W1","note":"联系电话 13800138001"}]}', isError: false } as never) });
    const r = await s.call('list_ward_patients', { ward: 'W1' });
    expect(r.isError, text(r)).toBeFalsy();
    expect(text(r)).not.toContain('P0001');
    expect(text(r)).not.toContain('13800138001');
    expect(text(r)).toMatch(/patient/);
    const called = s.audits.filter((a) => a.type === 'data.called').at(-1)!.after as { handles: number; dropped: number; decision: string };
    expect(called.handles).toBe(1);
    expect(called.dropped).toBe(1);
    // A raw identifier where a handle is expected.
    expect(text(await s.call('get_observations', { patient: 'P0001' }))).toBe('句柄无效');
    expect(s.runnerCalls.map((c) => c.tool)).toEqual(['list_ward_patients']);
  });
});
