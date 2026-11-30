// Spec 057 P0 (no database): migrations 0069–0071 — the org unit table under tenant RLS with classified columns and
// guling_app only, the members' new columns, space kinds and hierarchy rules, the tenant switch through a definer function,
// and the team-space guards (config check, no data plugin mounts). Behaviour: hospital-org.isolation.test.ts on a database.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(join(import.meta.dirname, '..', 'migrations', f), 'utf8');

describe('规格 057 P0 迁移', () => {
  it('REQ-TEN-001 0069：org_units 强制 RLS、每列有级别注释、只授予 guling_app、防环触发器；成员加组织单元与职称', () => {
    const sql = read('0069_org_units.sql');
    expect(sql).toContain('alter table org_units enable row level security;');
    expect(sql).toContain('alter table org_units force row level security;');
    expect(sql).toContain('create policy tenant_isolation on org_units');
    const body = /create table org_units \(([\s\S]*?)\n\);/.exec(sql)![1]!;
    const cols = body.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('--') && !/^(primary|unique|foreign|check)\b/.test(l)).map((l) => /^(\w+)\s/.exec(l)![1]!);
    expect(cols).toEqual(['id', 'tenant_id', 'parent_id', 'kind', 'name', 'code', 'sort_order', 'created_at']);
    for (const c of cols) expect(sql, c).toMatch(new RegExp(`comment on column org_units\\.${c} is 'L1 加密:否 [^']+'`));
    expect([...sql.matchAll(/^grant (.*) on org_units to (\w+);$/gm)].map((m) => m[2])).toEqual(['guling_app', 'guling_app']);
    expect(sql).toContain('create trigger org_units_acyclic before insert or update of parent_id on org_units');
    expect(sql).toMatch(/comment on column members\.org_unit_id is 'L1 加密:否/);
    expect(sql).toMatch(/comment on column members\.title is 'L2 加密:否/);
    expect(sql).toContain('grant update (org_unit_id, title) on members to guling_app;');
    expect(sql).toContain('foreign key (tenant_id, org_unit_id) references org_units (tenant_id, id)');
  });

  it('REQ-TEN-001 0070：空间类型与层级规则、团队类型不可互转；租户开关只经 definer 函数修改', () => {
    const sql = read('0070_space_hierarchy.sql');
    expect(sql).toContain("check (kind in ('general', 'institution', 'department', 'team'))");
    for (const c of ['kind', 'parent_space_id', 'org_unit_id', 'created_by']) expect(sql, c).toMatch(new RegExp(`comment on column spaces\\.${c} is 'L1 加密:否 [^']+'`));
    expect(sql).toContain("create unique index spaces_department_unit on spaces (tenant_id, org_unit_id) where kind = 'department';");
    expect(sql).toContain("(new.kind = 'team' or old.kind = 'team')");
    expect(sql).toContain('create trigger spaces_hierarchy_rules before insert or update of kind, parent_space_id, created_by on spaces');
    expect(sql).toMatch(/comment on column tenants\.team_spaces_allowed is 'L1 加密:否/);
    expect(sql).toContain('alter table tenants add column team_spaces_allowed boolean not null default false;');
    expect(sql).not.toMatch(/grant update[^;]*team_spaces_allowed/);
    expect(sql).toContain('revoke execute on function set_tenant_team_spaces(boolean) from public;');
    expect(sql).toContain('grant execute on function set_tenant_team_spaces(boolean) to guling_app;');
    expect(sql).toMatch(/create function set_tenant_team_spaces[\s\S]*security definer set search_path = pg_catalog, public, pg_temp/);
  });

  it('REQ-TEN-001 0071：团队空间的配置检查约束；团队空间的会话不写入数据插件挂载（找不到会话或空间也不写）', () => {
    const sql = read('0071_team_space_guards.sql');
    expect(sql).toContain("coalesce(config ->> 'defaultScope', 'own') = 'own'");
    expect(sql).toContain("coalesce(config -> 'breakGlassMaxMinutes', '0'::jsonb) = '0'::jsonb");
    expect(sql).toContain("coalesce(config -> 'grantRequestsAllowed', 'false'::jsonb) = 'false'::jsonb");
    expect(sql).toContain("coalesce(config -> 'toolAllowlist', '{}'::jsonb) = '{}'::jsonb");
    expect(sql).toContain("coalesce(config -> 'authoringToolAllowlist', '[]'::jsonb) = '[]'::jsonb");
    expect(sql).toContain('create trigger session_data_mounts_team_guard before insert on session_data_mounts');
    // Fail closed: the row is written only when a non-team space is positively found.
    expect(sql).toMatch(/if not exists \([\s\S]*s\.kind <> 'team'[\s\S]*\) then\s+return null;/);
    expect(sql).not.toMatch(/^\s*(alter table \w+ add column|create table)/m);
  });
});
