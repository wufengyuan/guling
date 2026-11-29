// Spec 056 P1 (migration 0065): the data plane's read for the built-in kb_search, as guling_dataplane — only the space's
// active documents, only their current version, only the levels asked for, never another tenant's rows (RLS) and never
// the full text column. Synthetic data only.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, PgKbAgentSearch, PgKnowledgeStore } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const dataPlane = new Database(localDbConfig('guling_dataplane'));
const store = new PgKnowledgeStore(app);
const search = new PgKbAgentSearch(dataPlane);
let A: Seed;
let B: Seed;
let otherSpace: string;

async function document(s: Seed, spaceId: string, level: 'L0' | 'L1' | 'L2', versions: string[]): Promise<string> {
  const id = randomUUID();
  await store.insertDocument(s.tenantId, { id, spaceId, title: `合成文档-${level}`, level, createdBy: s.memberId });
  for (const [i, text] of versions.entries()) {
    await store.insertVersion(s.tenantId, { id: randomUUID(), documentId: id, version: i + 1, format: 'text', content: text, contentSha256: 'a'.repeat(63) + String(i), bytes: Buffer.byteLength(text), createdBy: s.memberId, chunks: [{ seq: 1, text, start: 0, end: text.length }] });
    await store.setCurrentVersion(s.tenantId, id, i + 1);
  }
  return id;
}

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'kbs-a');
  B = await seedTenant(owner, 'kbs-b');
  otherSpace = (await owner.withOwner((tx) => tx.query<{ id: string }>('insert into spaces (tenant_id, name) values ($1, $2) returning id', [A.tenantId, `合成空间-${randomUUID().slice(0, 6)}`]))).rows[0]!.id;
  await document(A, A.spaceId, 'L0', ['随访专线第一版旧说法', '随访专线第二版现行说法']);
  await document(A, A.spaceId, 'L2', ['随访专线病区内部号码']);
  const retired = await document(A, A.spaceId, 'L0', ['随访专线已停用文档']);
  await store.retire(A.tenantId, retired, A.memberId);
  await document(A, otherSpace, 'L0', ['随访专线他空间文档']);
  await document(B, B.spaceId, 'L0', ['随访专线他租户文档']);
});
afterAll(async () => {
  await Promise.all([owner.close(), app.close(), dataPlane.close()]);
});

describe('REQ-KB-003 kb_search 的数据面读取（迁移 0065）', () => {
  it('REQ-KB-003 只返回本空间、启用中文档的当前版本，且只在给定级别内', async () => {
    const all = await search.candidates(A.tenantId, A.spaceId, ['%随访专线%'], ['L0', 'L1', 'L2'], 50);
    expect(all.map((h) => h.text).toSorted()).toEqual(['随访专线病区内部号码', '随访专线第二版现行说法']);
    expect(all.find((h) => h.text.includes('第二版'))!.version).toBe(2);
    const l1 = await search.candidates(A.tenantId, A.spaceId, ['%随访专线%'], ['L0', 'L1'], 50);
    expect(l1.map((h) => h.text)).toEqual(['随访专线第二版现行说法']);
    expect(await search.candidates(A.tenantId, A.spaceId, ['%随访专线%'], ['L3', 'bogus'], 50)).toEqual([]);
  });

  it('REQ-TEN-002 他租户、他空间的文档读不到（RLS 与空间条件）', async () => {
    expect((await search.candidates(B.tenantId, A.spaceId, ['%随访专线%'], ['L0', 'L1', 'L2'], 50))).toEqual([]);
    expect((await search.candidates(A.tenantId, otherSpace, ['%随访专线%'], ['L0'], 50)).map((h) => h.text)).toEqual(['随访专线他空间文档']);
    expect((await dataPlane.withPlatform((tx) => tx.query('select 1 from kb_chunks'))).rows).toEqual([]);
  });

  it('NFR-SEC-001 数据面只有列级只读：读不到全文列，不能写知识库', async () => {
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('select content from kb_versions limit 1'))).rejects.toThrow(/permission denied/);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('select created_by from kb_documents limit 1'))).rejects.toThrow(/permission denied/);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query("update kb_documents set status = 'retired'"))).rejects.toThrow(/permission denied/);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('delete from kb_chunks'))).rejects.toThrow(/permission denied/);
  });
});
