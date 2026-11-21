// Spec 018 AC8 (T009): forensic export — auditors only, ranges, limits, audit before release, no secrets anywhere.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openPackage, testSuite } from '@guling/crypto';
import { DomainError } from '@guling/core';
import { addEvent, newSession } from '../../../packages/db/test/archive-fixtures.ts';
import { archiveStack } from './archive-stack.ts';

const PASSWORD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
let s: Awaited<ReturnType<typeof archiveStack>>;
let auditor: { id: string; cookie: string };
beforeAll(async () => {
  s = await archiveStack('fx-api');
  auditor = await s.member('aud', ['auditor']);
  await s.archive();
  await s.archive();
});
afterAll(() => s?.close());

const exportAs = (cookie: string, body: Record<string, unknown>) => s.req('POST', '/api/admin/audit/forensic-packages', cookie, { caseRef: 'CASE-2026/001', password: PASSWORD, ...body });

describe('REQ-AUD-003 审计取证包导出（规格 018 AC8）', () => {
  it('only the tenant\'s auditor may export: tenant admin, platform admin and members get 403', async () => {
    const tenantAdmin = await s.member('tadmin', ['tenant_admin']);
    const doc = await s.member('doc');
    for (const c of [tenantAdmin.cookie, doc.cookie, s.admin]) expect((await exportAs(c, {})).statusCode).toBe(403);
  });

  it('the database refuses a member holding both tenant_admin and auditor', async () => {
    await expect(s.owner.withOwner((tx) => tx.query("update members set tenant_roles = '{tenant_admin,auditor}' where tenant_id = $1 and id = $2", [s.tenantId, auditor.id]))).rejects.toThrow(/members_admin_auditor_exclusive/);
  });

  it('exports, audits the package hash before release, and the package holds only audit records', async () => {
    const r = await exportAs(auditor.cookie, {});
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(String(r.headers['content-disposition'])).toMatch(new RegExp(`filename="guling-forensic-${s.code}-\\d{8}T\\d{6}Z\\.glpkg"`));
    // Spec 021: the digest follows the suite (sha256 + the legacy header under intl; sm3 under sm).
    const suite = testSuite();
    const sha = suite.hash.hex(r.rawPayload);
    expect(r.headers['x-guling-package-digest']).toBe(`${suite.hash.name}:${sha}`);
    expect(r.headers['x-guling-package-sha256']).toBe(suite.hash.name === 'sha256' ? sha : undefined);
    const audit = (await s.owner.withOwner((tx) => tx.query("select actor, payload from audit_events where tenant_id = $1 and type = 'audit.forensic-exported' order by audit_events.seq desc limit 1", [s.tenantId]))).rows[0]!;
    expect(audit.actor).toBe(auditor.id);
    const payload = JSON.parse(audit.payload as string) as { after: Record<string, unknown> };
    expect(payload.after).toMatchObject({ [suite.hash.name]: sha, caseRef: 'CASE-2026/001', includeUnsignedTail: true, fromCheckpoint: 0, toCheckpoint: 2 });
    expect(audit.payload).not.toContain(PASSWORD);
    const lines = openPackage(r.rawPayload, PASSWORD).toString('utf8').trim().split('\n').map((l) => JSON.parse(l) as { t: string });
    expect(new Set(lines.map((l) => l.t))).toEqual(new Set(['manifest', 'key', 'checkpoint', 'audit', 'end']));
    expect(lines[0]).toMatchObject({ t: 'manifest', scope: 'audit', toLatest: true, counts: { checkpoints: 2, keys: 1 } });
  });

  it('ranges: inverted or missing checkpoints 400; a sub-range without tail carries a boundary record', async () => {
    expect((await exportAs(auditor.cookie, { fromCheckpoint: 2, toCheckpoint: 1 })).statusCode).toBe(400);
    expect((await exportAs(auditor.cookie, { toCheckpoint: 99 })).statusCode).toBe(400);
    const r = await exportAs(auditor.cookie, { toCheckpoint: 1 });
    expect(r.statusCode).toBe(200);
    const types = openPackage(r.rawPayload, PASSWORD).toString('utf8').trim().split('\n').map((l) => (JSON.parse(l) as { t: string }).t);
    expect(types).toContain('boundary');
    expect(JSON.parse(openPackage(r.rawPayload, PASSWORD).toString('utf8').split('\n')[0]!)).toMatchObject({ includeUnsignedTail: false, toLatest: false, toCheckpoint: 1 });
  });

  it('the password is never echoed: a malformed one gets a fixed message; logs and audit never contain it', async () => {
    const bad = 'abcdefghijklmnopqrstuvwxyz';
    const r = await s.req('POST', '/api/admin/audit/forensic-packages', auditor.cookie, { caseRef: 'CASE-1', password: bad });
    expect(r.statusCode).toBe(400);
    expect(JSON.stringify(r.json())).not.toContain(bad);
    expect((await s.req('POST', '/api/admin/audit/forensic-packages', auditor.cookie, { caseRef: '张三 病历', password: PASSWORD })).statusCode).toBe(400);
    expect(s.logLines.join('')).not.toContain(PASSWORD);
    expect(s.logLines.join('')).not.toContain(bad);
  });

  it('an audit failure is 503 and no package leaves the server', async () => {
    s.failing.add('audit.forensic-exported');
    try {
      const r = await exportAs(auditor.cookie, {});
      expect(r.statusCode).toBe(503);
      expect(r.headers['x-guling-package-sha256']).toBeUndefined();
      expect(r.rawPayload.toString('utf8')).not.toContain('guling-forensic-package-v1');
    } finally {
      s.failing.delete('audit.forensic-exported');
    }
  });

  it('too large: 413 package-too-large', async () => {
    const small = await archiveStack('fx-small', { maxPlaintext: 512 });
    try {
      const aud = await small.member('aud', ['auditor']);
      const r = await small.req('POST', '/api/admin/audit/forensic-packages', aud.cookie, { caseRef: 'CASE-1', password: PASSWORD });
      expect(r.statusCode).toBe(413);
      expect(r.json().code).toBe('package-too-large');
    } finally {
      await small.close();
    }
  });

  it('one export per tenant at a time (429 export-in-progress); 10 per member per hour (429)', async () => {
    const p = (await s.deps.tenancy.principal(s.tenantId, auditor.id));
    const results = await Promise.allSettled([s.deps.archive.forensic.export(p, { caseRef: 'C-1', password: PASSWORD }), s.deps.archive.forensic.export(p, { caseRef: 'C-2', password: PASSWORD })]);
    expect(results.filter((x) => x.status === 'rejected').map((x) => ((x as PromiseRejectedResult).reason as DomainError).publicCode)).toEqual(['export-in-progress']);
    const other = await s.member('aud2', ['auditor']);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await exportAs(other.cookie, {})).statusCode);
    expect(statuses.slice(0, 10).every((x) => x === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('the snapshot is one REPEATABLE READ READ ONLY transaction', async () => {
    const modes = await s.db.withTenantSnapshot(s.tenantId, async (tx) => [(await tx.query('show transaction_isolation')).rows[0]!.transaction_isolation, (await tx.query('show transaction_read_only')).rows[0]!.transaction_read_only]);
    expect(modes).toEqual(['repeatable read', 'on']);
  });

  it('session events never enter the package', async () => {
    const f = { tenantId: s.tenantId, code: s.code, adminId: '', memberId: auditor.id, spaceId: (await s.req('POST', '/api/admin/spaces', s.admin, { name: '合成空间' })).json().id as string };
    const session = await newSession(f);
    await addEvent(f, session, '合成会话内容不应出现');
    const r = await exportAs((await s.member('aud3', ['auditor'])).cookie, {});
    expect(openPackage(r.rawPayload, PASSWORD).toString('utf8')).not.toContain('合成会话内容不应出现');
  });
});
