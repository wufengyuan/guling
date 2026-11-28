// Spec 056 package B (no database): migration 0057 classifies every column, enables and forces RLS with the tenant
// policy on every table and grants only guling_app; the repository runs every query in the caller's tenant context and
// names the tenant; it satisfies core's KnowledgeStore port. The RLS behaviour itself is covered by the isolation
// suite on the test server (pnpm test:isolation), not here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KnowledgeStore } from '../../core/src/knowledge/index.ts';
import { PgKnowledgeStore } from '../src/knowledge.ts';
import type { Database } from '../src/pool.ts';

const SQL = readFileSync(join(import.meta.dirname, '..', 'migrations', '0057_knowledge_base.sql'), 'utf8');
const TABLES = ['kb_documents', 'kb_versions', 'kb_chunks'];
const T = '11111111-1111-4111-8111-111111111111';

describe('REQ-KB-002 迁移 0057（规格 056 包 B）', () => {
  it('REQ-TEN-001 每张表带 tenant_id、启用并强制 RLS、租户隔离策略，只授予 guling_app', () => {
    for (const t of TABLES) {
      const body = new RegExp(`create table ${t} \\(([\\s\\S]*?)\\n\\);`).exec(SQL)?.[1] ?? '';
      expect(body, t).toMatch(/tenant_id uuid not null references tenants \(id\)/);
      expect(SQL).toContain(`alter table ${t} enable row level security;`);
      expect(SQL).toContain(`alter table ${t} force row level security;`);
      expect(SQL).toContain(`create policy tenant_isolation on ${t}`);
    }
    const grants = [...SQL.matchAll(/^grant .* to (\w+);$/gm)].map((m) => m[1]);
    expect(new Set(grants)).toEqual(new Set(['guling_app']));
    // Versions and chunks are append-only for the application.
    expect(SQL).not.toMatch(/grant [^;]*(update|delete)[^;]* on kb_(versions|chunks)/);
    expect(SQL).not.toMatch(/grant [^;]*delete[^;]* on kb_documents/);
  });

  it('REQ-OPS-004 每列都有级别注释；明文 L2 列写明原型期例外', () => {
    for (const t of TABLES) {
      const body = new RegExp(`create table ${t} \\(([\\s\\S]*?)\\n\\);`).exec(SQL)![1]!;
      const cols = body.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !/^(primary|unique|foreign|check|constraint)\b/.test(l)).map((l) => /^(\w+)\s/.exec(l)![1]!);
      for (const c of cols) expect(SQL, `${t}.${c}`).toMatch(new RegExp(`comment on column ${t}\\.${c} is 'L[0-3] 加密:(是|否) [^']+'`));
    }
    const l2 = [...SQL.matchAll(/comment on column (\w+\.\w+) is 'L2 加密:否 ([^']+)'/g)];
    expect(l2.map((m) => m[1]).toSorted()).toEqual(['kb_chunks.heading', 'kb_chunks.text', 'kb_versions.content']);
    for (const m of l2) expect(m[2]).toContain('原型期明文，只用合成数据，上线前改信封加密');
    expect(SQL).toMatch(/level text not null check \(level in \('L0', 'L1', 'L2'\)\)/);
  });
});

describe('REQ-KB-002 知识库仓储（规格 056 包 B）', () => {
  it('REQ-TEN-001 每个查询都在调用者租户的上下文中执行并以租户为第一个参数', async () => {
    const seen: { tenant: string; sql: string; values: unknown[] }[] = [];
    const db = {
      withTenant: async (tenant: string, fn: (tx: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) =>
        fn({ query: async (sql: string, values: unknown[] = []) => (seen.push({ tenant, sql, values }), { rows: [] }) }),
    } as unknown as Database;
    const store: KnowledgeStore = new PgKnowledgeStore(db);
    const S = '33333333-3333-4333-8333-333333333333';
    await store.spaceExists(T, S);
    await store.listDocuments(T, S);
    await store.document(T, S);
    await store.lockDocument(T, S);
    await store.versions(T, S);
    await store.version(T, S);
    await store.insertDocument(T, { id: S, spaceId: S, title: '合成', level: 'L1', createdBy: S });
    await store.insertVersion(T, { id: S, documentId: S, version: 1, format: 'text', content: '合成正文', contentSha256: '0'.repeat(64), bytes: 12, createdBy: S, chunks: [{ seq: 1, text: '合成正文', start: 0, end: 4 }] });
    await store.setCurrentVersion(T, S, 2);
    await store.retire(T, S, S);
    await store.chunks(T, S);
    await store.searchCandidates(T, S, ['%随访%'], 200);
    expect(seen.length).toBe(13);
    for (const q of seen) {
      expect(q.tenant).toBe(T);
      expect(q.values[0]).toBe(T);
      expect(q.sql).toMatch(/tenant_id = \$1|values \(\$1|select \$1/);
    }
    // Chunks go in one statement; a missing heading is NULL.
    const chunkInsert = seen.find((q) => q.sql.includes('insert into kb_chunks'))!;
    expect(chunkInsert.values.slice(2)).toEqual([[1], ['合成正文'], [0], [4], [null]]);
    expect(await store.searchCandidates(T, S, [], 10)).toEqual([]);
  });
});
