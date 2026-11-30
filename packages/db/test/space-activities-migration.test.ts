// Spec 057 P0-3 (no database): migration 0073 — activity tables under tenant RLS, every column classified, guling_app
// only, message bodies only as ciphertext (L3), insert-only messages, and the membership backstops. Behaviour:
// space-activities.isolation.test.ts on a database.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACTIVITY_MESSAGE_BODY, ENCRYPTED_COLUMNS } from '@guling/core';

const sql = readFileSync(join(import.meta.dirname, '..', 'migrations', '0073_space_activities.sql'), 'utf8');
const columnsOf = (table: string) => {
  const body = new RegExp(`create table ${table} \\(([\\s\\S]*?)\\n\\);`).exec(sql)![1]!;
  return body.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('--') && !/^(primary|unique|foreign|check)\b/.test(l)).map((l) => /^(\w+)\s/.exec(l)![1]!);
};

describe('规格 057 P0-3 迁移 0073', () => {
  const tables = ['space_activities', 'activity_members', 'activity_messages', 'activity_summary_sessions', 'activity_favorites'];

  it('REQ-TEN-001 五张表都强制 RLS、按租户隔离、只授予 guling_app，每列标注级别与是否加密', () => {
    for (const t of tables) {
      expect(sql, t).toContain(`alter table ${t} enable row level security;`);
      expect(sql, t).toContain(`alter table ${t} force row level security;`);
      expect(sql, t).toContain(`create policy tenant_isolation on ${t}`);
      for (const c of columnsOf(t)) expect(sql, `${t}.${c}`).toMatch(new RegExp(`comment on column ${t}\\.${c} is 'L[0-3] 加密:(是|否) [^']+'`));
      const grants = [...sql.matchAll(new RegExp(`^grant (.*) on ${t} to (\\w+);$`, 'gm'))].map((m) => `${m[1]} → ${m[2]}`);
      // The data plane only checks whether a session is a summary session (two columns, read only).
      expect(grants.filter((g) => !g.endsWith('→ guling_app')), t).toEqual(t === 'activity_summary_sessions' ? ['select (tenant_id, session_id) → guling_dataplane'] : []);
      expect(columnsOf(t)).toContain('tenant_id');
    }
  });

  it('REQ-TEN-001 消息正文只有密文列（L3 加密:是），没有明文列；消息只增不改不删', () => {
    expect(columnsOf('activity_messages')).not.toContain('body');
    expect(sql).toMatch(/comment on column activity_messages\.body_enc is 'L3 加密:是/);
    expect(sql).toContain('grant select, insert on activity_messages to guling_app;');
    expect(sql).not.toMatch(/grant [^;]*(update|delete)[^;]* on activity_messages/);
    // The registry entry matches the ciphertext bound (50 + plaintext limit) and is not in the backfill list.
    expect(sql).toContain(`check (octet_length(body_enc) between 34 and ${ACTIVITY_MESSAGE_BODY.ciphertextMax})`);
    expect(ACTIVITY_MESSAGE_BODY).toMatchObject({ table: 'activity_messages', column: 'body', scope: 'tenant', rowKey: 'id', encoding: 'text' });
    expect(ENCRYPTED_COLUMNS.some((c) => c.table === 'activity_messages')).toBe(false);
  });

  it('REQ-TEN-001 汇总会话：只增（工具一律拒绝的依据），只存提示词中的随机标记而不存提示词', () => {
    expect(columnsOf('activity_summary_sessions')).toEqual(['tenant_id', 'session_id', 'activity_id', 'requested_by', 'prompt_nonce', 'created_at']);
    expect(sql).toContain("check (prompt_nonce ~ '^n_[A-Za-z0-9_-]{12}$')");
    expect(sql).toContain('grant select, insert on activity_summary_sessions to guling_app;');
  });

  it('REQ-TEN-001 兜底：活动成员须是空间成员；作者须是未结束活动的成员；一份汇总只发回一次', () => {
    expect(sql).toContain('create trigger activity_members_space_guard before insert on activity_members');
    expect(sql).toContain('create trigger activity_messages_author_guard before insert on activity_messages');
    expect(sql).toMatch(/a\.status = 'open' and am\.member_id = new\.author_id/);
    expect(sql).toContain("create unique index activity_messages_summary_once on activity_messages (tenant_id, activity_id, source_session_id) where kind = 'summary';");
    expect(sql).toContain("check ((kind = 'text') = (source_session_id is null and source_seq is null))");
    // Only these columns of an activity change after insert; members only their join time.
    expect(sql).toContain('grant update (status, closed_at, summary_session_id, updated_at) on space_activities to guling_app;');
    expect(sql).toContain('grant update (joined_at) on activity_members to guling_app;');
  });
});
