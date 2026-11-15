// Spec 018 AC9 end to end (NFR-SEC-005): export → the standalone verifier. Owner tampering with covered audit rows is
// located; a truncated checkpoint table is only caught together with the archive copy (--archive-dir).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveStack } from './archive-stack.ts';

const PASSWORD = 'QRSTUVWXYZ234567ABCDEFGHIJ';
const VERIFY = resolve(import.meta.dirname, '../../../tools/forensics/src/verify.ts');
let s: Awaited<ReturnType<typeof archiveStack>>;
let auditor: string;
const work = mkdtempSync(join(tmpdir(), 'guling-roundtrip-'));
writeFileSync(join(work, 'password'), PASSWORD);

beforeAll(async () => {
  s = await archiveStack('fx-rt');
  auditor = (await s.member('aud', ['auditor'])).cookie;
  await s.archive();
  await s.member('doc1');
  await s.archive();
});
afterAll(() => s?.close());

async function verify(body: Record<string, unknown>, opts: { archiveDir?: boolean } = {}) {
  const r = await s.req('POST', '/api/admin/audit/forensic-packages', auditor, { caseRef: 'RT-1', password: PASSWORD, ...body });
  expect(r.statusCode).toBe(200);
  const file = join(work, `p-${Date.now()}.glpkg`);
  writeFileSync(file, r.rawPayload);
  const args = [VERIFY, file, '--password-file', join(work, 'password'), '--trust', s.auditKeys.keyring.fingerprints()[0]!.fingerprint, '--json'];
  if (opts.archiveDir === true) {
    const dir = join(work, `archive-${Date.now()}`);
    mkdirSync(dir);
    for (const [key, versions] of s.s3.objects) {
      if (!key.startsWith(`audit/v1/${s.tenantId}/`)) continue;
      for (const v of versions) writeFileSync(join(dir, key.split('/').at(-1)!.replace(/\.ndjson$/, `.${v.versionId}.ndjson`)), v.bytes);
    }
    args.push('--archive-dir', dir);
  }
  const p = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { code: p.status, report: JSON.parse(p.stdout) as Record<string, unknown> };
}

const tamper = (table: string, trigger: string, sql: string, params: unknown[]) =>
  s.owner.withOwner(async (tx) => {
    await tx.query(`alter table ${table} disable trigger ${trigger}`);
    await tx.query(sql, params);
    await tx.query(`alter table ${table} enable trigger ${trigger}`);
  });

describe('NFR-SEC-005 / REQ-AUD-003 取证包往返（规格 018 AC9）', () => {
  it('an untouched package verifies: 0 without new rows, 4 with the unsigned tail, 0 for a signed range with boundary evidence', async () => {
    expect((await verify({})).code).toBe(0);
    await s.member('doc2'); // rows after the last checkpoint: the unsigned tail
    expect((await verify({})).code).toBe(4);
    expect((await verify({ toCheckpoint: 2 })).code).toBe(0);
    expect((await verify({ toCheckpoint: 2 }, { archiveDir: true })).code).toBe(0);
  });

  it('a truncated checkpoint table passes on its own and fails with the archive copy', async () => {
    await tamper('audit_checkpoints', 'audit_checkpoints_no_update', 'delete from audit_checkpoints where tenant_id = $1 and seq = 2', [s.tenantId]).catch(async () => {
      // Leaves and receipts reference it: remove those first (owner, guards off).
      await tamper('audit_checkpoint_leaves', 'audit_checkpoint_leaves_no_update', 'delete from audit_checkpoint_leaves where tenant_id = $1 and checkpoint_seq = 2', [s.tenantId]);
      await tamper('audit_archive_receipts', 'audit_archive_receipts_no_update', 'delete from audit_archive_receipts where tenant_id = $1 and checkpoint_seq = 2', [s.tenantId]);
      await tamper('audit_checkpoints', 'audit_checkpoints_no_update', 'delete from audit_checkpoints where tenant_id = $1 and seq = 2', [s.tenantId]);
    });
    expect([0, 4]).toContain((await verify({})).code);
    expect((await verify({}, { archiveDir: true })).code).toBe(1);
  });

  it('a rewritten covered audit row is located (type and seq)', async () => {
    await tamper('audit_events', 'audit_events_no_update', "update audit_events set target = 'forged' where tenant_id = $1 and seq = 2", [s.tenantId]);
    const r = await verify({ toCheckpoint: 1 });
    expect(r.code).toBe(1);
    expect(JSON.stringify(r.report.firstFailure)).toMatch(/"seq":2/);
  });

  it('a deleted covered audit row is found', async () => {
    await tamper('audit_events', 'audit_events_no_update', 'delete from audit_events where tenant_id = $1 and seq = 1', [s.tenantId]);
    expect((await verify({ toCheckpoint: 1 })).code).toBe(1);
  });
});
