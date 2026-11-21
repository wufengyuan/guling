// Spec 042 AC10 (server isolation, real PostgreSQL): a skill's SKILL.md for the workbench's right panel — plugin bodies
// from the reviewed archive of the instance's current generation, workspace bodies through `read-skill` (audited,
// limited), personal skills never read. Synthetic data only.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PersonalHostError } from '@guling/core';
import { archiveOf, marketStack, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('wbskills');
  await s.vulndb();
}, 120_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
async function publish(name = `@mk/s-${uniq()}`): Promise<{ entryId: string; versionId: string; sha: string; name: string }> {
  const entryId = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name, title: '合成 skill 插件', description: '' })).json().entryId as string;
  const r = await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(name)));
  expect(r.statusCode, r.body).toBe(201);
  await s.intakeAll();
  const meta = r.json() as { versionId: string; sha256: string };
  expect((await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 })).statusCode).toBe(204);
  return { entryId, versionId: meta.versionId, sha: meta.sha256, name };
}
async function session(who: string, purpose = 'clinical'): Promise<string> {
  const r = await s.req('POST', '/api/sessions', s.cookies[who]!, { spaceId: s.spaceId, purpose });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
}
const content = (who: string, sessionId: string, q: string) => s.req('GET', `/api/sessions/${sessionId}/skill-content?${q}`, s.cookies[who]!);
const audits = async (type: string) => (await s.owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1 and type = $2 order by seq', [s.tenantId, type]))).rows.map((r) => JSON.parse(r.payload).after);

describe('skill 内容（AC10）', () => {
  it('REQ-PLG-007 skill 内容只对会话本人可见，个人 skill 不读取正文', async () => {
    const p = await publish();
    const other = await publish();
    expect((await s.req('POST', '/api/market/installs', s.cookies.a!, { scope: 'member', source: 'tenant', entryId: p.entryId, versionId: p.versionId })).statusCode).toBe(201);
    const id = await session('a');
    // The reviewed body of the instance's current generation; no-store.
    const ok = await content('a', id, `source=plugin&name=s1&plugin=${encodeURIComponent(p.name)}`);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.json()).toEqual({ source: 'plugin', name: 's1', plugin: p.name, content: '正文', truncated: false, origin: 'archive' });
    // Others (same space, administrators) see nothing.
    for (const who of ['b', 'ta1', 'owner']) expect((await content(who, id, `source=plugin&name=s1&plugin=${encodeURIComponent(p.name)}`)).statusCode, who).toBe(404);
    // A plugin not in the generation, an unknown skill, a personal skill, malformed names.
    expect((await content('a', id, `source=plugin&name=s1&plugin=${encodeURIComponent(other.name)}`)).json().code).toBe('skill-not-found');
    expect((await content('a', id, `source=plugin&name=nope&plugin=${encodeURIComponent(p.name)}`)).json().code).toBe('skill-not-found');
    const personal = await content('a', id, 'source=personal&name=mine');
    expect(personal.statusCode).toBe(409);
    expect(personal.json().code).toBe('skill-content-unavailable');
    expect((await content('a', id, 'source=workspace&name=..%2Fx')).statusCode).toBe(400);
    expect((await content('a', id, 'source=plugin&name=s1')).statusCode).toBe(400);
    // A security-revoked version's body is not returned any more (and was cleared).
    await s.req('POST', `/api/admin/market/versions/${p.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成安全撤回', security: true });
    // Security review L1: asked from member a's own session, the one whose generation held the version.
    const revoked = await content('a', id, `source=plugin&name=s1&plugin=${encodeURIComponent(p.name)}`);
    expect(revoked.statusCode, revoked.body).toBe(404);
    expect(revoked.body).not.toContain('正文');
    const after = await s.owner.withOwner((tx) => tx.query<{ b: unknown }>('select skill_bodies as b from market_versions where id = $1', [p.versionId]));
    expect(after.rows[0]!.b).toBeNull();
  });

  it('REQ-PLG-007 离开空间的本人也看不到 skill 内容', async () => {
    const id = await session('owner', 'research');
    expect((await content('owner', id, 'source=personal&name=x')).statusCode).toBe(409);
    // Leaving the space: the membership row is removed with the owner connection and restored below.
    const row = (await s.owner.withOwner((tx) => tx.query('DELETE FROM space_members WHERE space_id = $1 AND member_id = $2 RETURNING *', [s.spaceId, s.members.owner]))).rows[0] as Record<string, unknown>;
    try {
      expect((await content('owner', id, 'source=personal&name=x')).statusCode).toBe(404);
    } finally {
      const cols = Object.keys(row);
      await s.owner.withOwner((tx) => tx.query(`INSERT INTO space_members (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, cols.map((c) => row[c])));
    }
  });

  it('REQ-PLG-007 工作区 skill 经 read-skill 读取、写审计，审计失败或宿主忙即拒绝', async () => {
    const id = await session('b', 'qc_audit');
    s.prep.readSkill = (_i, _cwd, name) => (name === 'ws-skill' ? { found: true, content: '# 工作区说明', truncated: false } : { found: false });
    const ok = await content('b', id, 'source=workspace&name=ws-skill');
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ source: 'workspace', content: '# 工作区说明', origin: 'workspace' });
    expect(s.prep.ops.some((o) => o.includes(' read-skill /data/ws/') && o.endsWith(' ws-skill'))).toBe(true);
    const a = (await audits('workspace.skill-read')).at(-1);
    expect(a).toMatchObject({ memberId: s.members.b, sessionId: id, bytes: Buffer.byteLength('# 工作区说明'), result: 'ok' });
    expect(JSON.stringify(a)).not.toContain('ws-skill');
    // Spec 021 T024 (A5): the name only as a tenant HMAC (`nameMac` + key version), never a keyless SHA-256.
    expect(a).toMatchObject({ nameMac: expect.stringMatching(/^[0-9a-f]{64}$/), macVersion: expect.any(Number) });
    expect(a).not.toHaveProperty('nameSha256');
    expect(JSON.stringify(a)).not.toContain(createHash('sha256').update('ws-skill').digest('hex'));
    expect((await content('b', id, 'source=workspace&name=missing')).statusCode).toBe(404);
    // Audit unavailable: refused (503), nothing returned.
    s.failAudit.add('workspace.skill-read');
    try {
      expect((await content('b', id, 'source=workspace&name=other-a')).statusCode).toBe(503);
    } finally {
      s.failAudit.delete('workspace.skill-read');
    }
    // Spec 021 T024: NFR-CMP-001 HMAC 不可用即拒绝且不回退 — the tenant HMAC unavailable: 503, the sandbox is not asked,
    // nothing is audited (no keyless digest).
    s.hmacDown.value = true;
    const audited = (await audits('workspace.skill-read')).length;
    const asked = s.prep.ops.length;
    try {
      const r = await content('b', id, 'source=workspace&name=other-h');
      expect(r.statusCode).toBe(503);
      expect(r.json().code).toBe('audit-unavailable');
    } finally {
      s.hmacDown.value = false;
    }
    expect(await audits('workspace.skill-read')).toHaveLength(audited);
    expect(s.prep.ops.length).toBe(asked);
    // Host busy → 429; a malformed host answer → 503.
    s.prep.readSkill = () => {
      throw new PersonalHostError('conflict', 'busy', 'workspace-ops-busy');
    };
    expect((await content('b', id, 'source=workspace&name=other-b')).json().code).toBe('rate-limited');
    s.prep.readSkill = () => ({ found: true, content: 'x', truncated: false, extra: 1 });
    expect((await content('b', id, 'source=workspace&name=other-c')).json().code).toBe('workspace-unavailable');
    s.prep.readSkill = undefined;
  });

  it('REQ-PLG-007 工作区 skill 内容按成员限速', async () => {
    const id = await session('owner', 'clinical');
    s.prep.readSkill = () => ({ found: false });
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await content('owner', id, `source=workspace&name=w${i}`)).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 404)).toBe(true);
    expect(codes.slice(10)).toEqual([429, 429]);
    s.prep.readSkill = undefined;
  });
});
