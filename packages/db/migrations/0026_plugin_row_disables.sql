-- 0026：DSH 式工作台（规格 042）。成员按行停用插件的记录（成员级、跨空间，ADR-0045 2026-11-19 注记）；准备记录中本代生效的
-- 行停用（重建判定）；入库记录的 SKILL.md 正文（单独列，只经定义者函数 market_skill_body 读取，撤回即清空）。
-- 删除权与下线（规格 032，步骤 5.3 暂停）：plugin_row_disables 随成员删除级联删除；恢复时 member_erase 删除该成员的全部行停用，
-- 下线登记表加入 plugin_row_disables（delete）。skill_bodies 随版本行由 0025 注记中的下线流程删除。

-- ── 成员的行停用 ───────────────────────────────────────────────────
create table plugin_row_disables (
  id uuid primary key,
  tenant_id uuid not null,
  member_id uuid not null,
  package_name text not null check (package_name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' and length(package_name) <= 214),
  row_id text not null check (row_id ~ '^[A-Za-z0-9][A-Za-z0-9._@/:-]{0,127}$'),
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, member_id, package_name, row_id),
  foreign key (tenant_id, member_id) references members (tenant_id, id) on delete cascade
);
comment on column plugin_row_disables.id is 'L1 加密:否 行停用记录标识';
comment on column plugin_row_disables.tenant_id is 'L1 加密:否 所属租户';
comment on column plugin_row_disables.member_id is 'L1 加密:否 停用该行的成员（只对本人生效，跨空间）';
comment on column plugin_row_disables.package_name is 'L1 加密:否 插件根包名';
comment on column plugin_row_disables.row_id is 'L1 加密:否 被停用的插件行 id（参考准备记录的插件行，不是基础组合包的行）';
comment on column plugin_row_disables.created_at is 'L1 加密:否 停用时间';
alter table plugin_row_disables enable row level security;
alter table plugin_row_disables force row level security;
create policy tenant_isolation on plugin_row_disables
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create index plugin_row_disables_member on plugin_row_disables (tenant_id, member_id);
grant select, insert, delete on plugin_row_disables to guling_app;

-- ── 准备记录：本代生效的行停用（规格 042 AC6 的重建判定）────────────
alter table profile_preparations add column member_disabled_rows text[] not null default '{}'
  check (cardinality(member_disabled_rows) <= 200);
comment on column profile_preparations.member_disabled_rows is 'L1 加密:否 本代启动时生效的成员行停用（行 id，≤ 200；规格 042）';

-- ── SKILL.md 正文（规格 042 设计 3.5）──────────────────────────────
alter table market_versions add column skill_bodies jsonb check (skill_bodies is null or jsonb_typeof(skill_bodies) = 'object');
alter table platform_plugin_versions add column skill_bodies jsonb check (skill_bodies is null or jsonb_typeof(skill_bodies) = 'object');
comment on column market_versions.skill_bodies is 'L1 加密:否 入库记录的 SKILL.md 正文 { skill 名: 正文 }（经敏感数据检测，命中即不记录；每版本合计 ≤ 1 MiB；不进入任何投影，只经 market_skill_body 读取；撤回清单写入时清空）';
comment on column platform_plugin_versions.skill_bodies is 'L1 加密:否 入库记录的 SKILL.md 正文 { skill 名: 正文 }（经敏感数据检测，命中即不记录；每版本合计 ≤ 1 MiB；不进入任何投影，只经 market_skill_body 读取；撤回清单写入时清空）';

-- guling_app 可读 market_versions 的除 skill_bodies 外的全部列（原为整表 select）；可写入 skill_bodies（租户入库结果）。
revoke select on market_versions from guling_app;
do $$
declare
  cols text;
begin
  select string_agg(pg_catalog.quote_ident(a.attname), ', ' order by a.attnum) into cols
    from pg_catalog.pg_attribute a
   where a.attrelid = 'public.market_versions'::regclass and a.attnum > 0 and not a.attisdropped and a.attname <> 'skill_bodies';
  execute pg_catalog.format('grant select (%s) on public.market_versions to guling_app', cols);
end
$$;
grant update (skill_bodies) on market_versions to guling_app;

-- 不可变规则：已发布（及之后）的版本只允许把 skill_bodies 清空。函数体同 0025，增加 skill_bodies 的规则。
create or replace function market_version_state_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  ok boolean;
begin
  if tg_op = 'DELETE' then
    raise exception 'market versions cannot be deleted' using errcode = 'P0001';
  end if;
  if new.id <> old.id or new.archive_sha256 <> old.archive_sha256 or new.archive_bytes <> old.archive_bytes or new.entry_id <> old.entry_id
     or new.submitted_by <> old.submitted_by or new.created_at <> old.created_at then
    raise exception 'market version identity is immutable' using errcode = 'P0001';
  end if;
  if new.state <> old.state then
    ok := case old.state
      when 'checking' then new.state in ('pending-review', 'needs-decision', 'rejected')
      when 'needs-decision' then new.state = 'checking'
      when 'rejected' then new.state = 'checking'
        and old.reject_code in ('vulndb-unavailable', 'intake-timeout', 'intake-crash', 'reference-failed', 'intake-unavailable')
      when 'pending-review' then new.state in ('published', 'returned')
      when 'published' then new.state in ('withdrawn', 'revoked')
      when 'withdrawn' then new.state = 'revoked'
      else false
    end;
    if not ok then
      raise exception 'state-conflict' using errcode = 'P0001', detail = old.state || ' -> ' || new.state;
    end if;
    if new.state = 'pending-review' and new.reviewer_id is null then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
    -- The decision is the assigned reviewer's (spec 041 AC12): the database refuses any other decider.
    if new.state in ('published', 'returned') and (new.decided_by is null or new.decided_by is distinct from old.reviewer_id) then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
  end if;
  if old.state in ('published', 'withdrawn', 'revoked')
     and (new.version, new.packages, new.files, new.intake, new.kernel_versions, new.reference_rows, new.mcp_servers, new.readme, new.icon,
          new.icon_type, new.skills, new.executable_static, new.has_skills, new.categories_detected, new.sbom_sha256, new.vulndb_import_id,
          new.reviewer_id, new.decided_by, new.decided_at, new.published_at, new.decision_comment)
       is distinct from
         (old.version, old.packages, old.files, old.intake, old.kernel_versions, old.reference_rows, old.mcp_servers, old.readme, old.icon,
          old.icon_type, old.skills, old.executable_static, old.has_skills, old.categories_detected, old.sbom_sha256, old.vulndb_import_id,
          old.reviewer_id, old.decided_by, old.decided_at, old.published_at, old.decision_comment) then
    raise exception 'published market versions are immutable' using errcode = 'P0001';
  end if;
  -- Spec 042: the recorded skill bodies of a published (or later) version may only be cleared.
  if old.state in ('published', 'withdrawn', 'revoked') and new.skill_bodies is distinct from old.skill_bodies and new.skill_bodies is not null then
    raise exception 'published market versions are immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function market_version_state_guard() from public;

-- 平台入库结果写入 skill_bodies（函数体同 0025，增加一列）。
create or replace function platform_intake_finish(p_version uuid, p_state text, p_reject_code text, p_result jsonb) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update public.platform_plugin_versions set
    state = p_state, reject_code = p_reject_code,
    version = coalesce(p_result->>'version', version),
    intake = coalesce(p_result->'intake', intake), files = coalesce(p_result->'files', files), packages = coalesce(p_result->'packages', packages),
    sbom_sha256 = coalesce(pg_catalog.decode(p_result->>'sbomSha256', 'hex'), sbom_sha256),
    vulndb_import_id = coalesce((p_result->>'vulndbImportId')::uuid, vulndb_import_id),
    executable_static = coalesce((p_result->>'executable')::boolean, executable_static),
    has_skills = coalesce((p_result->>'hasSkills')::boolean, has_skills), skills = coalesce(p_result->'skills', skills),
    skill_bodies = coalesce(p_result->'skillBodies', skill_bodies),
    categories_detected = coalesce(array(select jsonb_array_elements_text(p_result->'contentKinds')), categories_detected),
    reference_rows = coalesce(p_result->'referenceRows', reference_rows), mcp_servers = coalesce(p_result->'mcpServers', mcp_servers),
    kernel_versions = coalesce(array(select jsonb_array_elements_text(p_result->'kernelVersions')), kernel_versions),
    readme = coalesce(p_result->>'readme', readme), icon = coalesce(pg_catalog.decode(p_result->>'iconBase64', 'base64'), icon),
    icon_type = coalesce(p_result->>'iconType', icon_type)
  where id = p_version and state = 'checking';
  return found;
end
$$;

-- 撤回清单写入即清空对应版本的正文（安全撤回不保留可读的插件文本）。
create function market_clear_skill_bodies() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_table_name = 'revoked_archives' then
    update public.market_versions set skill_bodies = null where archive_sha256 = new.archive_sha256 and skill_bodies is not null;
    update public.platform_plugin_versions set skill_bodies = null where archive_sha256 = new.archive_sha256 and skill_bodies is not null;
  else
    update public.market_versions set skill_bodies = null where tenant_id = new.tenant_id and archive_sha256 = new.archive_sha256 and skill_bodies is not null;
  end if;
  return new;
end
$$;
revoke execute on function market_clear_skill_bodies() from public;
create trigger market_clear_skill_bodies after insert on revoked_archives for each row execute function market_clear_skill_bodies();
create trigger market_clear_skill_bodies after insert on tenant_revoked_archives for each row execute function market_clear_skill_bodies();

-- 正文的唯一读取路径：租户取自会话上下文；只返回本租户可见、published / withdrawn、不在任何撤回清单中的版本的正文。
create function market_skill_body(p_sha bytea, p_name text) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(
    -- Security review L3: like the platform branch (market_platform_version_open needs an active entry) and the
    -- effective set (the catalog lists active entries only), a retired entry's versions return no body.
    (select v.skill_bodies->>p_name from public.market_versions v
       join public.market_entries e on e.tenant_id = v.tenant_id and e.id = v.entry_id and e.status = 'active'
      where v.tenant_id = public.market_app_tenant() and v.archive_sha256 = p_sha and v.state in ('published', 'withdrawn')
        and not public.market_sha_revoked(public.market_app_tenant(), p_sha)
      limit 1),
    (select v.skill_bodies->>p_name from public.platform_plugin_versions v
      where v.archive_sha256 = p_sha and v.state in ('published', 'withdrawn')
        and public.market_platform_version_open(public.market_app_tenant(), v.entry_id, v.id)
        and not public.market_sha_revoked(public.market_app_tenant(), p_sha)
        and coalesce((select t.status = 'active' from public.tenants t where t.id = public.market_app_tenant()), false)
      limit 1))
  where p_name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' and octet_length(p_sha) = 32
$$;
revoke execute on function market_skill_body(bytea, text) from public;
grant execute on function market_skill_body(bytea, text) to guling_app;
