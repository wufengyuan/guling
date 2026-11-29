// Spec 056 P1 (no database): migration 0056 (data tool role rules: tenant RLS, classified columns, guling_app only, the
// catalog bump, the two definer functions re-granted to guling_dataplane only) and migration 0065 (kb_search: column-level
// select for guling_dataplane, never the full text, no write). Behaviour: the isolation suite on the test server.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(join(import.meta.dirname, '..', 'migrations', f), 'utf8');

describe('规格 056 P1 迁移', () => {
  it('REQ-DP-003 0056：规则表强制 RLS、每列有级别注释、只授予 guling_app；目录代号触发器；函数只授予数据面', () => {
    const sql = read('0056_data_tool_role_rules.sql');
    expect(sql).toContain('alter table data_tool_role_rules enable row level security;');
    expect(sql).toContain('alter table data_tool_role_rules force row level security;');
    expect(sql).toContain('create policy tenant_isolation on data_tool_role_rules');
    const body = /create table data_tool_role_rules \(([\s\S]*?)\n\);/.exec(sql)![1]!;
    const cols = body.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !/^(primary|unique|foreign|check)\b/.test(l)).map((l) => /^(\w+)\s/.exec(l)![1]!);
    expect(cols).toEqual(['tenant_id', 'install_id', 'server', 'tool', 'roles', 'updated_by', 'updated_at']);
    for (const c of cols) expect(sql, c).toMatch(new RegExp(`comment on column data_tool_role_rules\\.${c} is 'L1 加密:否 [^']+'`));
    expect([...sql.matchAll(/^grant (.*) on data_tool_role_rules to (\w+);$/gm)].map((m) => m[2])).toEqual(['guling_app']);
    expect(sql).toContain('create trigger data_catalog_bump after insert or update or delete on data_tool_role_rules');
    for (const f of ['data_tool_catalog(text, text)', 'reveal_data_tool(uuid, text, text)']) {
      expect(sql).toContain(`revoke execute on function ${f} from public;`);
      expect(sql).toContain(`grant execute on function ${f} to guling_dataplane;`);
    }
    expect(sql).toMatch(/returns table \(tool text, declared jsonb, confirmed jsonb, observed jsonb, signature bytea, generation bigint, tool_roles text\[\]\)/);
  });

  it('REQ-KB-003 0065：数据面只得到检索所需列的只读授权，不含全文与写权限', () => {
    const sql = read('0065_kb_search_dataplane.sql');
    const grants = [...sql.matchAll(/^grant (.*) on (\w+) to (\w+);$/gm)];
    expect(grants.map((g) => g[3])).toEqual(['guling_dataplane', 'guling_dataplane', 'guling_dataplane']);
    for (const g of grants) expect(g[1]).toMatch(/^select \(/);
    expect(sql).not.toMatch(/^grant[^;]*\bcontent\b/m);
    expect(sql).not.toMatch(/^grant[^;]*\b(insert|update|delete)\b/m);
  });
});
