// Spec 045 T004 (AC10, design 2.1): the console's install list — authorisation before lookup, the visibility predicate,
// strict cursors, state order, canManage and the visible latest version.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  InstallsAdmin, consoleCanManage, decodeInstallCursor, encodeInstallCursor, installFilterHash, installState, installVisibility, latestVisible,
  type AdminInstallQuery, type AdminInstallRecord, type AdminInstallsRepository, type CatalogVersion, type Principal,
} from '../src/index.ts';

const T = randomUUID();
const S1 = randomUUID();
const S2 = randomUUID();
const principal = (o: Partial<Principal> = {}): Principal => ({ tenantId: T, memberId: randomUUID(), platformAdmin: false, tenantRoles: [], spaceRoles: new Map(), ...o });
const admin = principal({ tenantRoles: ['tenant_admin'] });
const owner = principal({ spaceRoles: new Map([[S1, ['space_owner', 'member']], [S2, ['member']]]) });
const member = principal({ spaceRoles: new Map([[S1, ['member']]]) });

const cv = (o: Partial<CatalogVersion> & { versionId: string; version: string }): CatalogVersion => ({
  source: 'tenant', entryId: 'e1', packageName: 'pkg-a', title: '合成插件', description: '', categories: [], labels: [], authorLabel: null, state: 'published',
  sha256: o.versionId.padEnd(64, '0').slice(0, 64), installSuspended: false, kernelVersions: ['k1'], executable: false, hasSkills: false, skills: [], contentKinds: [], packages: [],
  referenceRows: {}, readme: null, icon: null, reviewerId: null, decidedAt: null, publishedAt: null, blocked: false, hints: [], kind: 'dsh', ...o,
});
const rec = (o: Partial<AdminInstallRecord>): AdminInstallRecord => ({
  id: randomUUID(), kind: 'install', scope: 'tenant', spaceId: null, spaceName: null, memberId: null, memberName: null, source: 'tenant', entryId: 'e1', packageName: 'pkg-a',
  versionId: 'a1', sha256: 'a1'.padEnd(64, '0'), createdBy: randomUUID(), createdByName: '管理员（合成）', createdAt: new Date(0), updatedBy: null, updatedByName: null, updatedAt: null,
  tenantTitle: '合成插件', tenantKind: 'dsh', tenantVersion: '1.0.0', ...o,
});

function repo(rows: AdminInstallRecord[], o: { inUse?: Map<string, number>; fail?: 'list' | 'inUse' } = {}) {
  const calls: AdminInstallQuery[] = [];
  const owned: (readonly string[] | null)[] = [];
  const r: AdminInstallsRepository = {
    listForAdmin: async (_t, q) => {
      calls.push(q);
      if (o.fail === 'list') throw new Error('db down');
      return rows.slice(0, q.limit);
    },
    instancesInUse: async (_t, _ids, own) => {
      owned.push(own);
      if (o.fail === 'inUse') throw new Error('db down');
      return o.inUse ?? new Map();
    },
  };
  return { r, calls, owned };
}
const json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const market = (catalog: CatalogVersion[], revoked: string[] = []) => ({ catalog: async () => catalog, revokedShas: async () => new Set(revoked) });

describe('AC10 授权先于查找', () => {
  it('REQ-PLG-003 空间负责人越权的筛选在查找之前即 403', async () => {
    const { r, calls } = repo([]);
    const svc = new InstallsAdmin({ repo: r, market: market([]) });
    await expect(svc.list(owner, { scope: 'member' })).rejects.toMatchObject({ status: 403, publicCode: 'market-forbidden' });
    await expect(svc.list(owner, { spaceId: S2 })).rejects.toMatchObject({ status: 403 });
    await expect(svc.list(owner, { spaceId: randomUUID() })).rejects.toMatchObject({ status: 403 });
    await expect(svc.list(member, {})).rejects.toMatchObject({ status: 403 });
    await expect(svc.list(principal({ platformAdmin: true }), {})).rejects.toMatchObject({ status: 403 });
    expect(calls).toEqual([]);
  });

  it('REQ-PLG-003 空间负责人只认正式成员关系（与 authz ownsSpace 同一语义，规格 045 安全审查 L3）', () => {
    // space_owner listed in the roles but the space is not a regular membership: not owned
    const viaGrant = principal({ spaceRoles: new Map([[S1, ['space_owner', 'member']]]), memberships: new Set([S2]) });
    expect(() => installVisibility(viaGrant, {})).toThrow(expect.objectContaining({ status: 403 }) as never);
    const regular = principal({ spaceRoles: new Map([[S1, ['space_owner', 'member']]]), memberships: new Set([S1]) });
    expect(installVisibility(regular, {})).toEqual({ all: false, spaces: [S1] });
  });

  it('REQ-PLG-003 空间负责人的查询谓词从不含个人范围且与游标无关', async () => {
    expect(installVisibility(admin, {})).toEqual({ all: true });
    expect(installVisibility(owner, {})).toEqual({ all: false, spaces: [S1] });
    const { r, calls, owned } = repo([rec({ scope: 'space', spaceId: S1, spaceName: '甲' })]);
    const svc = new InstallsAdmin({ repo: r, market: market([]) });
    await svc.list(owner, {});
    // An admin's cursor (same filter) does not widen the owner's predicate.
    const fh = installFilterHash({ list: 'installs' });
    await svc.list(owner, { cursor: encodeInstallCursor('installs', fh, ['member', '', 'pkg-a', randomUUID()]) });
    expect(calls.map((c) => c.visibility)).toEqual([{ all: false, spaces: [S1] }, { all: false, spaces: [S1] }]);
    expect(owned).toEqual([[S1], [S1]]);
  });

  it('REQ-PLG-003 仓储越出可见范围的行被拒绝（不显示）', async () => {
    const { r } = repo([rec({ scope: 'member', memberId: randomUUID() })]);
    await expect(new InstallsAdmin({ repo: r, market: market([]) }).list(owner, {})).rejects.toMatchObject({ status: 503, publicCode: 'plugin-set-unavailable' });
  });
});

describe('AC10 游标严格解析', () => {
  it('REQ-PLG-003 安装列表的游标严格解析且不能扩大可见范围', () => {
    const fh = installFilterHash({ list: 'installs' });
    const id = randomUUID();
    const good = encodeInstallCursor('installs', fh, ['space', S1, 'pkg-a', id]);
    expect(decodeInstallCursor(good, 'installs', fh)).toEqual(['space', S1, 'pkg-a', id]);
    const bad = [
      '', '!!!!', good.slice(0, -3), `${good}A`, 'a'.repeat(641),
      json({ v: 2, list: 'installs', f: fh, k: ['space', S1, 'pkg-a', id] }),
      json({ v: 1, list: 'disables', f: fh, k: ['space', S1, 'pkg-a', id] }),
      json({ v: 1, list: 'installs', f: '0'.repeat(16), k: ['space', S1, 'pkg-a', id] }),
      json({ v: 1, list: 'installs', f: fh, k: ['space', S1, 'pkg-a'] }),
      json({ v: 1, list: 'installs', f: fh, k: ['owner', S1, 'pkg-a', id] }),
      json({ v: 1, list: 'installs', f: fh, k: ['space', 'x', 'pkg-a', id] }),
      json({ v: 1, list: 'installs', f: fh, k: ['space', '', 'pkg-a', id] }),
      json({ v: 1, list: 'installs', f: fh, k: ['tenant', S1, 'pkg-a', id] }),
      json({ v: 1, list: 'installs', f: fh, k: ['space', S1, 'Bad Name', id] }),
      json({ v: 1, list: 'installs', f: fh, k: ['space', S1, 'pkg-a', id], extra: 1 }),
      json({ list: 'installs', v: 1, f: fh, k: ['space', S1, 'pkg-a', id] }),
      json([1, 2]),
      Buffer.from('not json').toString('base64url'),
    ];
    for (const b of bad) expect(() => decodeInstallCursor(b, 'installs', fh), b).toThrow(/游标无效/);
    // The filter belongs to the cursor: a cursor for another package filter is refused.
    expect(() => decodeInstallCursor(good, 'installs', installFilterHash({ list: 'installs', packageName: 'pkg-b' }))).toThrow();
    // Disables only have space keys.
    const fd = installFilterHash({ list: 'disables' });
    expect(() => decodeInstallCursor(encodeInstallCursor('disables', fd, ['tenant', '', 'pkg-a', id]), 'disables', fd)).toThrow();
  });

  it('REQ-PLG-003 列表每页至多 100 条并给出下一页游标', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => rec({ kind: 'disable', scope: 'space', spaceId: S1, spaceName: '甲', source: null, entryId: null, versionId: null, sha256: null, packageName: `pkg-${String(i).padStart(3, '0')}` }));
    const { r, calls } = repo(rows);
    const out = await new InstallsAdmin({ repo: r, market: market([]) }).list(admin, { list: 'disables' });
    expect(out.disables).toHaveLength(100);
    expect(out.installs).toEqual([]);
    expect(calls[0]!.limit).toBe(101);
    expect(decodeInstallCursor(out.nextCursor!, 'disables', installFilterHash({ list: 'disables' }))).toEqual(['space', S1, 'pkg-099', rows[99]!.id]);
  });
});

describe('AC10 状态、canManage 与可更新版本', () => {
  it('REQ-PLG-003 状态取第一个成立者', () => {
    const v = cv({ versionId: 'a1', version: '1.0.0' });
    const r = { source: 'tenant' as const, sha256: v.sha256 };
    expect(installState(r, v, new Set())).toBe('active');
    expect(installState(r, { ...v, installSuspended: true }, new Set())).toBe('suspended');
    expect(installState(r, { ...v, state: 'withdrawn', installSuspended: true }, new Set())).toBe('withdrawn');
    expect(installState({ source: 'platform', sha256: v.sha256 }, undefined, new Set())).toBe('not-opened');
    expect(installState(r, { ...v, blocked: true, state: 'withdrawn' }, new Set())).toBe('blocked');
    expect(installState(r, { ...v, blocked: true }, new Set([v.sha256]))).toBe('revoked');
    expect(installState(r, { ...v, state: 'revoked' }, new Set())).toBe('revoked');
  });

  it('REQ-PLG-003 canManage 与工作台一致且个人范围恒为 false', () => {
    expect(consoleCanManage(admin, 'tenant', null)).toBe(true);
    expect(consoleCanManage(admin, 'space', S1)).toBe(true);
    expect(consoleCanManage(admin, 'member', null)).toBe(false);
    expect(consoleCanManage(owner, 'tenant', null)).toBe(false);
    expect(consoleCanManage(owner, 'space', S1)).toBe(true);
    expect(consoleCanManage(owner, 'space', S2)).toBe(false);
    // Spec 048: the platform role never implies the tenant admin role.
    expect(consoleCanManage(principal({ platformAdmin: true }), 'tenant', null)).toBe(false);
    expect(consoleCanManage(principal({ platformAdmin: true }), 'space', S1)).toBe(false);
  });

  it('REQ-PLG-003 可更新版本只取可见集合，未开放或阻断时为 null', () => {
    const v1 = cv({ versionId: 'a1', version: '1.0.0' });
    const v2 = cv({ versionId: 'a2', version: '1.1.0' });
    const v3 = cv({ versionId: 'a3', version: '1.2.0', installSuspended: true });
    const v4 = cv({ versionId: 'a4', version: '2.0.0', state: 'withdrawn' });
    const v5 = cv({ versionId: 'a5', version: '3.0.0' });
    expect(latestVisible([v1, v2, v3, v4, v5], v1, new Set([v5.sha256]))?.versionId).toBe('a2');
    expect(latestVisible([v1], v1, new Set())).toBeUndefined();
    expect(latestVisible([v1, v2], undefined, new Set())).toBeUndefined();
    expect(latestVisible([v1, v2], { ...v1, blocked: true }, new Set())).toBeUndefined();
  });

  it('REQ-PLG-003 列表行：成员只对租户管理员给出，平台条目关闭开放时标题为 null', async () => {
    const v1 = cv({ versionId: 'a1', version: '1.0.0' });
    const v2 = cv({ versionId: 'a2', version: '1.1.0' });
    const mid = randomUUID();
    const tenantRow = rec({ versionId: 'a1', sha256: v1.sha256 });
    const memberRow = rec({ scope: 'member', memberId: mid, memberName: '医生（合成）', versionId: 'a1', sha256: v1.sha256 });
    const platformRow = rec({ source: 'platform', versionId: 'p1', sha256: 'f'.repeat(64), tenantTitle: null, tenantKind: null, tenantVersion: null, packageName: 'pkg-p' });
    const { r } = repo([tenantRow, memberRow, platformRow], { inUse: new Map([[tenantRow.id, 2]]) });
    const out = await new InstallsAdmin({ repo: r, market: market([v1, v2]) }).list(admin, {});
    expect(out.installs.map((i) => [i.state, i.title, i.latestVersionId, i.instancesInUse, i.canManage])).toEqual([
      ['active', '合成插件', 'a2', 2, true], ['active', '合成插件', 'a2', 0, false], ['not-opened', null, null, 0, true],
    ]);
    expect(out.installs[1]!.member).toEqual({ id: mid, displayName: '医生（合成）' });
    expect(out.nextCursor).toBeNull();
  });

  it('REQ-PLG-003 读取失败即 503 不返回部分结果', async () => {
    for (const fail of ['list', 'inUse'] as const) {
      const { r } = repo([rec({})], { fail });
      await expect(new InstallsAdmin({ repo: r, market: market([]) }).list(admin, {})).rejects.toMatchObject({ status: 503, publicCode: 'plugin-set-unavailable' });
    }
    const { r } = repo([rec({})]);
    await expect(new InstallsAdmin({ repo: r, market: { catalog: async () => { throw new Error('x'); }, revokedShas: async () => new Set<string>() } }).list(admin, {})).rejects.toMatchObject({ status: 503 });
  });
});
