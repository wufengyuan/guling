// Spec 020 AC1 (NFR-SEC-001): ciphertext is bound to tenant / table / column / row key — pasted elsewhere it fails to
// open (crypto-integrity), never falls back to anything; the ciphertext length constraints hold for new rows.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, PgApprovalStore, PgSessionStore } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { closeShared, seedTenant, sharedCrypto, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
let A: Seed;
let B: Seed;
const asOwner = (sql: string, params: unknown[] = []) => owner.withOwner((tx) => tx.query(sql, params));

beforeAll(async () => {
  await migrate(owner);
  [A, B] = [await seedTenant(owner, 'enva'), await seedTenant(owner, 'envb')];
});
afterAll(async () => {
  await closeShared();
  await owner.close();
});

async function session(s: Seed, title: string): Promise<string> {
  const { app, app_cc } = sharedCrypto();
  const sessions = new PgSessionStore(app, app_cc);
  const id = randomUUID();
  await sessions.insert({ id, tenantId: s.tenantId, spaceId: s.spaceId, memberId: s.memberId, instanceId: s.instanceId, purpose: 'clinical', preset: null });
  await sessions.setTitle(s.tenantId, id, title);
  return id;
}

describe('NFR-SEC-001 密文绑定租户 / 表 / 列 / 行（规格 020 AC1）', () => {
  it('the stored value is ciphertext; read back through the repository it is the original', async () => {
    const { app, app_cc } = sharedCrypto();
    const id = await session(A, '合成标题甲');
    const enc = (await asOwner('select title_enc from sessions where id = $1', [id])).rows[0]!.title_enc as Buffer;
    expect(enc.subarray(0, 2)).toEqual(Buffer.from([1, 1]));
    expect(enc.toString('utf8')).not.toContain('合成标题甲');
    expect((await new PgSessionStore(app, app_cc).get(A.tenantId, id))!.title).toBe('合成标题甲');
  });

  it('another row, another column, another table, another tenant, or any changed byte: crypto-integrity', async () => {
    const { app, app_cc } = sharedCrypto();
    const sessions = new PgSessionStore(app, app_cc);
    const approvals = new PgApprovalStore(app, app_cc);
    const s1 = await session(A, '合成标题一');
    const s2 = await session(A, '合成标题二');
    const sB = await session(B, '合成标题乙');
    // An approval whose id equals the session id: only the table differs in the binding.
    await approvals.insert({ id: s2, tenantId: A.tenantId, sessionId: s2, spaceId: A.spaceId, memberId: A.memberId, kind: 'question', title: '合成待办', question: '合成问题？', options: ['是', '否'], expiresAt: new Date(Date.now() + 3_600_000) }, 10);
    const integrity = { publicCode: 'crypto-integrity' };
    const titleOf = async (id: string) => (await asOwner('select title_enc from sessions where id = $1', [id])).rows[0]!.title_enc as Buffer;
    // Row: s1's title pasted into s2.
    await asOwner('update sessions set title_enc = $2 where id = $1', [s2, await titleOf(s1)]);
    await expect(sessions.get(A.tenantId, s2)).rejects.toMatchObject(integrity);
    // Table: the approval's title (same session, same row key) pasted into the session title.
    const apTitle = (await asOwner('select title_enc, question_enc from approvals where id = $1', [s2])).rows[0]!;
    await asOwner('update sessions set title_enc = $2 where id = $1', [s2, apTitle.title_enc]);
    await expect(sessions.get(A.tenantId, s2)).rejects.toMatchObject(integrity);
    // Column: the question pasted into the title of the same approval.
    await asOwner('update approvals set title_enc = $2 where id = $1', [s2, apTitle.question_enc]);
    await expect(approvals.get(A.tenantId, s2)).rejects.toMatchObject(integrity);
    // Tenant: B's ciphertext in A (A cannot even unwrap B's DEK version under its own series → integrity or unavailable).
    await asOwner('update sessions set title_enc = $2 where id = $1', [s1, await titleOf(sB)]);
    await expect(sessions.get(A.tenantId, s1)).rejects.toMatchObject({ publicCode: expect.stringMatching(/^crypto-(integrity|unavailable)$/) });
    // Header, nonce, ciphertext or tag byte changed.
    const s3 = await session(A, '合成标题三');
    const good = await titleOf(s3);
    for (const i of [0, 1, 5, 6, 20, good.length - 1]) {
      const bad = Buffer.from(good);
      bad[i]! ^= 0x01;
      await asOwner('update sessions set title_enc = $2 where id = $1', [s3, bad]);
      await expect(sessions.get(A.tenantId, s3), `byte ${i}`).rejects.toMatchObject({ publicCode: expect.stringMatching(/^crypto-(integrity|unavailable)$/) });
    }
    // A listing fails as a whole (no partial result, no placeholder).
    await expect(sessions.listByMember(A.tenantId, A.memberId)).rejects.toMatchObject({ publicCode: expect.stringMatching(/^crypto-/) });
  });

  it('length constraints: shorter than the 34-byte overhead or above 50 + the plaintext limit is refused', async () => {
    const id = await session(A, '合成标题四');
    await expect(asOwner('update sessions set title_enc = $2 where id = $1', [id, Buffer.alloc(33, 1)])).rejects.toMatchObject({ code: '23514' });
    await expect(asOwner('update sessions set title_enc = $2 where id = $1', [id, Buffer.alloc(851, 1)])).rejects.toMatchObject({ code: '23514' });
  });
});
