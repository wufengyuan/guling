-- 0022：连接器插件（规格 038，ADR-0043）：插件、草稿、不可变的发布版本、插件运行容器的分配；会话的草稿插件快照。
-- 全部新表带 tenant_id 并强制 RLS，只授予 guling_app（server）；data-plane 只经定义者函数 plugin_catalog_assignments() 与
-- auth_tool_context() 读取。运行容器的分配经定义者函数 plugin_runner_claim() 以咨询锁原子写入（应用角色没有 INSERT）。
-- kernel_instances.trial（试跑底座）已由 0021 交付（规格 036 先实施），本迁移不再添加。
-- 删除权与下线（规格 032，步骤 5.3 暂停）：member_erase 与下线登记表尚不存在。5.3 恢复时登记：member_erase 删除该成员的
-- plugin_drafts 与试跑分配，置空 plugins.author_id、plugin_versions.author_id / approved_by、plugin_runner_assignments.author_id
-- （版本的不可变触发器只允许置空人员列）；下线登记表中 plugins、plugin_drafts、plugin_versions、plugin_runner_assignments 均为 delete。
-- 在此之前的缺口同规格 036 的 R101（源码包与清单只含合成或参考数据，R97）。

-- ── 插件 ─────────────────────────────────────────────────────────
create table plugins (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  space_id uuid not null,
  name text not null check (name ~ '^p-[a-z][a-z0-9-]{1,28}$'),
  title text not null check (char_length(title) between 1 and 40),
  description text not null default '' check (char_length(description) <= 200),
  author_id uuid,
  status text not null default 'active' check (status in ('active', 'suspended', 'retired')),
  current_version_id uuid,
  suspended_reason text check (char_length(suspended_reason) between 1 and 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, space_id, id),
  unique (tenant_id, name),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, author_id) references members (tenant_id, id),
  check (status = 'suspended' or suspended_reason is null)
);
comment on column plugins.id is 'L1 加密:否 插件标识（运行容器令牌的 aud）';
comment on column plugins.tenant_id is 'L1 加密:否 所属租户';
comment on column plugins.space_id is 'L1 加密:否 所属空间（已发布插件只在本空间可见）';
comment on column plugins.name is 'L1 加密:否 名称 p-<slug>（租户内唯一，新建时占用）';
comment on column plugins.title is 'L1 加密:否 标题';
comment on column plugins.description is 'L1 加密:否 描述';
comment on column plugins.author_id is 'L1 加密:否 作者（删除权恢复后可置空）';
comment on column plugins.status is 'L1 加密:否 active / suspended（生产重载过多，自动暂停）/ retired（停用）';
comment on column plugins.current_version_id is 'L1 加密:否 当前发布版本（从未发布为空）';
comment on column plugins.suspended_reason is 'L1 加密:否 暂停原因（固定代码，如 reload-limit；只在 suspended 时）';
comment on column plugins.created_at is 'L1 加密:否 创建时间';
comment on column plugins.updated_at is 'L1 加密:否 最近更新时间';
create index plugins_space on plugins (tenant_id, space_id, status);
alter table plugins enable row level security;
alter table plugins force row level security;
create policy tenant_isolation on plugins
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- ── 不可变的发布版本 ───────────────────────────────────────────
create table plugin_versions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  plugin_id uuid not null,
  version integer not null check (version > 0),
  bundle jsonb not null check (jsonb_typeof(bundle) = 'object' and octet_length(bundle::text) <= 1572864),
  bundle_hash bytea not null check (octet_length(bundle_hash) = 32),
  manifest jsonb not null check (jsonb_typeof(manifest) = 'array'),
  manifest_hash bytea not null check (octet_length(manifest_hash) = 32),
  author_id uuid,
  approved_by uuid,
  fallback boolean not null default false,
  approved_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, plugin_id, id),
  unique (plugin_id, version),
  foreign key (tenant_id, plugin_id) references plugins (tenant_id, id),
  foreign key (tenant_id, author_id) references members (tenant_id, id),
  foreign key (tenant_id, approved_by) references members (tenant_id, id),
  check (author_id is null or approved_by is null or author_id <> approved_by)
);
comment on column plugin_versions.id is 'L1 加密:否 版本标识';
comment on column plugin_versions.tenant_id is 'L1 加密:否 所属租户';
comment on column plugin_versions.plugin_id is 'L1 加密:否 所属插件';
comment on column plugin_versions.version is 'L1 加密:否 版本号（该插件内递增）';
comment on column plugin_versions.bundle is 'L1 加密:否 源码包（只含 .ts 源码与合成或参考数据，R97；审核时全文可见）';
comment on column plugin_versions.bundle_hash is 'L1 加密:否 源码包杂凑（SHA-256，规范 JSON；批准时以写入行重算）';
comment on column plugin_versions.manifest is 'L1 加密:否 批准时的工具清单（名称、级别、参数结构）';
comment on column plugin_versions.manifest_hash is 'L1 加密:否 清单杂凑（生产收录时须一致，否则 plugin.manifest-mismatch）';
comment on column plugin_versions.author_id is 'L1 加密:否 作者（删除权恢复后可置空）';
comment on column plugin_versions.approved_by is 'L1 加密:否 批准人（不得为作者；删除权恢复后可置空）';
comment on column plugin_versions.fallback is 'L1 加密:否 由租户管理员兜底审核（空间没有作者以外的在职负责人）';
comment on column plugin_versions.approved_at is 'L1 加密:否 批准时间';
comment on column plugin_versions.created_at is 'L1 加密:否 写入时间';
alter table plugin_versions enable row level security;
alter table plugin_versions force row level security;
create policy tenant_isolation on plugin_versions
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- The current version is a version of THIS plugin.
alter table plugins add constraint plugins_current_version_fk
  foreign key (tenant_id, id, current_version_id) references plugin_versions (tenant_id, plugin_id, id);

create function plugin_versions_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'plugin versions are immutable' using errcode = 'P0001';
  end if;
  -- Only the person columns may be cleared (member erasure, spec 032 when step 5.3 resumes).
  if (new.author_id is not null and new.author_id is distinct from old.author_id)
     or (new.approved_by is not null and new.approved_by is distinct from old.approved_by)
     or row(new.id, new.tenant_id, new.plugin_id, new.version, new.bundle, new.bundle_hash, new.manifest, new.manifest_hash,
            new.fallback, new.approved_at, new.created_at)
        is distinct from
        row(old.id, old.tenant_id, old.plugin_id, old.version, old.bundle, old.bundle_hash, old.manifest, old.manifest_hash,
            old.fallback, old.approved_at, old.created_at) then
    raise exception 'plugin versions are immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger plugin_versions_immutable before update or delete on plugin_versions for each row execute function plugin_versions_immutable();

create function plugins_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.name is distinct from old.name or new.space_id is distinct from old.space_id or new.tenant_id is distinct from old.tenant_id then
    raise exception 'plugin identity is immutable' using errcode = 'P0001';
  end if;
  if new.author_id is not null and new.author_id is distinct from old.author_id then
    raise exception 'plugin author may only be cleared' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger plugins_guard before update on plugins for each row execute function plugins_guard();

-- ── 草稿（每个插件一个，作者独享）──────────────────────────────────
create table plugin_drafts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  plugin_id uuid not null unique,
  author_id uuid not null,
  bundle jsonb check (jsonb_typeof(bundle) = 'object' and octet_length(bundle::text) <= 1572864),
  bundle_hash bytea check (octet_length(bundle_hash) = 32),
  state text not null default 'editing' check (state in ('editing', 'submitted')),
  check_status text not null default 'unchecked' check (check_status in ('unchecked', 'checking', 'passed', 'failed')),
  checked_bundle_hash bytea check (octet_length(checked_bundle_hash) = 32),
  check_manifest jsonb check (jsonb_typeof(check_manifest) = 'array'),
  check_manifest_hash bytea check (octet_length(check_manifest_hash) = 32),
  check_problems jsonb check (jsonb_typeof(check_problems) = 'array'),
  check_advisories jsonb check (jsonb_typeof(check_advisories) = 'array'),
  checked_at timestamptz,
  submitted_at timestamptz,
  synthetic_only boolean not null default false,
  review_note text check (char_length(review_note) between 1 and 500),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, plugin_id, id),
  foreign key (tenant_id, plugin_id) references plugins (tenant_id, id) on delete cascade,
  foreign key (tenant_id, author_id) references members (tenant_id, id),
  check ((bundle is null) = (bundle_hash is null)),
  -- A passed check names the bundle it checked and the manifest it found.
  check (check_status <> 'passed' or (checked_bundle_hash is not null and check_manifest is not null and check_manifest_hash is not null and checked_at is not null)),
  -- Only a checked, current, synthetic-only bundle can be submitted.
  check (state <> 'submitted' or (check_status = 'passed' and checked_bundle_hash = bundle_hash and submitted_at is not null and synthetic_only))
);
comment on column plugin_drafts.id is 'L1 加密:否 草稿标识';
comment on column plugin_drafts.tenant_id is 'L1 加密:否 所属租户';
comment on column plugin_drafts.plugin_id is 'L1 加密:否 所属插件（每个插件一个草稿）';
comment on column plugin_drafts.author_id is 'L1 加密:否 作者（草稿只对作者可读写；提交后审核人可读）';
comment on column plugin_drafts.bundle is 'L1 加密:否 当前源码包（只含 .ts 源码与合成或参考数据，R97；上传前为空）';
comment on column plugin_drafts.bundle_hash is 'L1 加密:否 当前源码包杂凑（SHA-256，规范 JSON）';
comment on column plugin_drafts.state is 'L1 加密:否 editing / submitted（批准、退回、撤回后回到 editing）';
comment on column plugin_drafts.check_status is 'L1 加密:否 unchecked / checking / passed / failed（上传新源码包即重置为 unchecked）';
comment on column plugin_drafts.checked_bundle_hash is 'L1 加密:否 检查所针对的源码包杂凑（与当前杂凑不同即失效）';
comment on column plugin_drafts.check_manifest is 'L1 加密:否 检查时得到的工具清单';
comment on column plugin_drafts.check_manifest_hash is 'L1 加密:否 检查时得到的清单杂凑';
comment on column plugin_drafts.check_problems is 'L1 加密:否 检查问题（固定代码与中文原因，不含插件输出）';
comment on column plugin_drafts.check_advisories is 'L1 加密:否 提示项（文件与行位置）';
comment on column plugin_drafts.checked_at is 'L1 加密:否 检查时间';
comment on column plugin_drafts.submitted_at is 'L1 加密:否 提交时间';
comment on column plugin_drafts.synthetic_only is 'L1 加密:否 作者声明只含合成或参考数据（提交时须为真）';
comment on column plugin_drafts.review_note is 'L1 加密:否 退回意见（只对作者与审核人可见）';
comment on column plugin_drafts.updated_at is 'L1 加密:否 最近修改时间';
create index plugin_drafts_author on plugin_drafts (tenant_id, author_id);
create index plugin_drafts_review on plugin_drafts (tenant_id, state);
alter table plugin_drafts enable row level security;
alter table plugin_drafts force row level security;
create policy tenant_isolation on plugin_drafts
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create function plugin_drafts_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.author_id is distinct from old.author_id or new.plugin_id is distinct from old.plugin_id or new.tenant_id is distinct from old.tenant_id then
    raise exception 'plugin draft ownership is immutable' using errcode = 'P0001';
  end if;
  -- A submitted draft is frozen: what the reviewer sees (bundle, check result) is what gets approved.
  if old.state = 'submitted' and row(new.bundle, new.bundle_hash, new.check_status, new.checked_bundle_hash, new.check_manifest,
                                     new.check_manifest_hash, new.check_problems, new.check_advisories, new.checked_at)
       is distinct from row(old.bundle, old.bundle_hash, old.check_status, old.checked_bundle_hash, old.check_manifest,
                            old.check_manifest_hash, old.check_problems, old.check_advisories, old.checked_at) then
    raise exception 'a submitted plugin draft is frozen' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger plugin_drafts_guard before update on plugin_drafts for each row execute function plugin_drafts_guard();

-- ── 插件运行容器的分配（按租户固定；行存在即该运行容器被占用）─────────────
create table plugin_runner_assignments (
  runner_id text primary key check (runner_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  tenant_id uuid not null,
  class text not null check (class in ('trial', 'production')),
  plugin_id uuid not null,
  draft_id uuid,
  version_id uuid,
  author_id uuid,
  bundle_hash bytea not null check (octet_length(bundle_hash) = 32),
  runner_instance text check (char_length(runner_instance) between 1 and 64),
  status text not null default 'loading' check (status in ('loading', 'ready', 'restarted', 'evicting')),
  reloads integer not null default 0 check (reloads >= 0),
  reload_window_start timestamptz,
  assigned_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  foreign key (tenant_id, plugin_id) references plugins (tenant_id, id),
  -- The draft / version belongs to the assigned plugin. A deleted draft clears draft_id (the row is then recycled).
  foreign key (tenant_id, plugin_id, draft_id) references plugin_drafts (tenant_id, plugin_id, id) on delete set null (draft_id),
  foreign key (tenant_id, plugin_id, version_id) references plugin_versions (tenant_id, plugin_id, id),
  foreign key (tenant_id, author_id) references members (tenant_id, id),
  check ((class = 'trial' and version_id is null) or (class = 'production' and draft_id is null and version_id is not null))
);
comment on column plugin_runner_assignments.runner_id is 'L1 加密:否 运行容器 id（如 plugin-runner-t1；配置 PLUGIN_RUNNERS 中的 id）';
comment on column plugin_runner_assignments.tenant_id is 'L1 加密:否 固定的租户（换租户须先回收并由监督进程确认）';
comment on column plugin_runner_assignments.class is 'L1 加密:否 运行容器类别：trial / production';
comment on column plugin_runner_assignments.plugin_id is 'L1 加密:否 加载的插件';
comment on column plugin_runner_assignments.draft_id is 'L1 加密:否 试跑：加载的草稿';
comment on column plugin_runner_assignments.version_id is 'L1 加密:否 生产：加载的发布版本';
comment on column plugin_runner_assignments.author_id is 'L1 加密:否 试跑：草稿作者（不同作者从不共用运行容器）';
comment on column plugin_runner_assignments.bundle_hash is 'L1 加密:否 加载的源码包杂凑（令牌 bundle 声明）';
comment on column plugin_runner_assignments.runner_instance is 'L1 加密:否 加载前监督进程观察到的实例标识（运行容器 cgroup inode）';
comment on column plugin_runner_assignments.status is 'L1 加密:否 loading / ready / restarted / evicting';
comment on column plugin_runner_assignments.reloads is 'L1 加密:否 生产：窗口内重新加载次数（10 分钟内 ≥ 3 次即暂停插件）';
comment on column plugin_runner_assignments.reload_window_start is 'L1 加密:否 生产：重新加载计数窗口的起点';
comment on column plugin_runner_assignments.assigned_at is 'L1 加密:否 分配时间';
comment on column plugin_runner_assignments.last_used_at is 'L1 加密:否 最近使用时间（试跑空闲回收）';
create index plugin_runner_assignments_plugin on plugin_runner_assignments (tenant_id, plugin_id);
alter table plugin_runner_assignments enable row level security;
alter table plugin_runner_assignments force row level security;
create policy tenant_isolation on plugin_runner_assignments
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create function plugin_runner_assignments_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- Tenant pinning: an assignment never changes tenant, plugin, class or bundle; rebinding = recycle + delete + claim.
  if row(new.runner_id, new.tenant_id, new.class, new.plugin_id, new.version_id, new.bundle_hash, new.assigned_at)
       is distinct from row(old.runner_id, old.tenant_id, old.class, old.plugin_id, old.version_id, old.bundle_hash, old.assigned_at)
     or (new.draft_id is not null and new.draft_id is distinct from old.draft_id)
     or (new.author_id is not null and new.author_id is distinct from old.author_id) then
    raise exception 'a plugin runner assignment is pinned' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger plugin_runner_assignments_guard before update on plugin_runner_assignments for each row execute function plugin_runner_assignments_guard();

-- ── 会话的草稿插件快照（建会话时写入，之后不可改）────────────────────
alter table sessions add column plugin_drafts jsonb check (
  case when plugin_drafts is null then true
       when jsonb_typeof(plugin_drafts) = 'array' then jsonb_array_length(plugin_drafts) between 1 and 3
       else false end);
comment on column sessions.plugin_drafts is 'L1 加密:否 试跑会话绑定的草稿插件快照 [{ draftId, bundleHash, runnerId }]（≤ 3；非空即试跑会话）';

create or replace function sessions_preset_snapshot() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if row(new.preset_kind, new.preset_revision_id, new.preset_hash, new.preset_tools, new.preset_routes)
       is distinct from row(old.preset_kind, old.preset_revision_id, old.preset_hash, old.preset_tools, old.preset_routes)
     or (new.preset_draft_id is not null and new.preset_draft_id is distinct from old.preset_draft_id) then
    raise exception 'a session''s preset snapshot is immutable' using errcode = 'P0001';
  end if;
  if new.plugin_drafts is distinct from old.plugin_drafts then
    raise exception 'a session''s plugin draft snapshot is immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;

-- ── 授权（只授予 server；data-plane 只经定义者函数读取）───────────────
grant select, insert, delete on plugins to guling_app;
grant update (title, description, status, current_version_id, suspended_reason, updated_at) on plugins to guling_app;
grant select, insert on plugin_versions to guling_app;
grant select, insert, delete on plugin_drafts to guling_app;
grant update (bundle, bundle_hash, state, check_status, checked_bundle_hash, check_manifest, check_manifest_hash, check_problems,
              check_advisories, checked_at, submitted_at, synthetic_only, review_note, updated_at) on plugin_drafts to guling_app;
-- No INSERT: an assignment is only created by plugin_runner_claim (advisory lock across tenants).
grant select, delete on plugin_runner_assignments to guling_app;
grant update (status, runner_instance, reloads, reload_window_start, last_used_at) on plugin_runner_assignments to guling_app;
-- guling_app holds table-level SELECT on sessions (0003); INSERT is column-level since 0019.
grant insert (plugin_drafts) on sessions to guling_app;
-- The data plane's session read keeps "every column but the title" (spec 019 AC9).
grant select (plugin_drafts) on sessions to guling_dataplane;

-- ── 运行容器的分配（server，规格 038 设计第 4 节）──────────────────────
-- 在当前租户上下文（app.tenant_id）中，以咨询锁原子地从候选中选出第一个未分配（任何租户都没有分配行）的运行容器，
-- 插入 loading 分配行并只返回其 id；没有空闲运行容器时返回 null（server 返回 503 plugin-runner-unavailable）。
-- 分配行对其他租户不可见（RLS），因此"未分配"只能由定义者函数判定。
create function plugin_runner_claim(p_class text, p_candidates text[], p_plugin_id uuid, p_draft_id uuid, p_version_id uuid,
                                    p_author_id uuid, p_bundle_hash bytea)
returns text
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_tenant uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
  v_runner text;
begin
  if v_tenant is null then
    raise exception 'plugin_runner_claim requires a tenant context' using errcode = '42501';
  end if;
  if p_class is null or p_class not in ('trial', 'production') then
    raise exception 'plugin_runner_claim: unknown class' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('guling.plugin_runner_claim'));
  -- At most one trial runner per author at a time (independent review L5): one author cannot hold the whole trial pool.
  if p_class = 'trial' and p_author_id is not null and exists (
       select 1 from public.plugin_runner_assignments a where a.tenant_id = v_tenant and a.author_id = p_author_id and a.class = 'trial') then
    return null;
  end if;
  select u.c into v_runner
    from pg_catalog.unnest(p_candidates) with ordinality as u (c, o)
   where u.c ~ '^[a-z0-9][a-z0-9-]{0,62}$'
     and not exists (select 1 from public.plugin_runner_assignments a where a.runner_id = u.c)
   order by u.o
   limit 1;
  if v_runner is null then
    return null;
  end if;
  insert into public.plugin_runner_assignments (runner_id, tenant_id, class, plugin_id, draft_id, version_id, author_id, bundle_hash, status)
  values (v_runner, v_tenant, p_class, p_plugin_id, p_draft_id, p_version_id, p_author_id, p_bundle_hash, 'loading');
  return v_runner;
end
$$;
revoke execute on function plugin_runner_claim(text, text[], uuid, uuid, uuid, uuid, bytea) from public;
grant execute on function plugin_runner_claim(text, text[], uuid, uuid, uuid, uuid, bytea) to guling_app;

-- ── 后台循环（server：空闲回收、状态轮询、生产对账、启动回收）：只返回租户 id；之后逐租户在 RLS 下查询 ──
-- 有分配行，或有 active 且已发布的插件（生产对账）的租户。
create function plugin_sweep_tenants()
returns table (tenant_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.tenant_id from public.plugin_runner_assignments a
  union
  select p.tenant_id from public.plugins p where p.status = 'active' and p.current_version_id is not null
$$;
revoke execute on function plugin_sweep_tenants() from public;
grant execute on function plugin_sweep_tenants() to guling_app;

-- ── 插件目录（data-plane，规格 038 设计第 5 节）────────────────────────
-- 全部租户的有效分配：生产分配只在插件 active 且加载的是当前版本时返回；试跑分配只在草稿仍存在、插件未停用时返回。
-- manifest_hash 为期望的清单杂凑：生产取批准时的值；试跑取检查通过时的值（检查进行中为 null，不比较）。不返回源码与清单内容。
create function plugin_catalog_assignments()
returns table (
  runner_id text, tenant_id uuid, space_id uuid, class text, plugin_id uuid, plugin_name text, draft_id uuid, version_id uuid,
  author_id uuid, bundle_hash bytea, manifest_hash bytea, runner_instance text, status text
)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.runner_id, a.tenant_id, p.space_id, a.class, a.plugin_id, p.name, a.draft_id, a.version_id,
         a.author_id, a.bundle_hash,
         case when a.class = 'production' then v.manifest_hash
              when d.check_status = 'passed' and d.checked_bundle_hash = a.bundle_hash then d.check_manifest_hash end,
         a.runner_instance, a.status
    from public.plugin_runner_assignments a
    join public.plugins p on p.tenant_id = a.tenant_id and p.id = a.plugin_id
    join public.tenants t on t.id = a.tenant_id
    join public.spaces s on s.tenant_id = p.tenant_id and s.id = p.space_id
    left join public.plugin_versions v on v.tenant_id = a.tenant_id and v.id = a.version_id
    left join public.plugin_drafts d on d.tenant_id = a.tenant_id and d.id = a.draft_id
   where t.status = 'active' and s.status = 'active'
     and ((a.class = 'production' and p.status = 'active' and a.version_id = p.current_version_id)
          or (a.class = 'trial' and a.draft_id is not null and p.status <> 'retired'))
$$;
revoke execute on function plugin_catalog_assignments() from public;
grant execute on function plugin_catalog_assignments() to guling_dataplane;

-- ── 工具总线的单次上下文查询（重建，规格 038 设计第 5 节）──────────────
-- 与 0021 相同，另返回根会话的 plugin_drafts（试跑会话绑定的草稿插件快照；非空即试跑会话）。
-- 作者复核沿用 preset_author（本空间正式成员关系中的 developer / space_owner，即 plugin.author）。
drop function auth_tool_context(text);
create function auth_tool_context(p_credential_hash text)
returns table (
  tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text,
  space_roles text[], config jsonb, regular_member boolean, grant_id uuid,
  break_glass_id uuid, break_glass_minutes integer, break_glass_elapsed_s double precision,
  preset_kind text, preset_tools text[], instance_trial boolean, preset_author boolean,
  plugin_drafts jsonb
)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id, ss.purpose,
         coalesce(sm.roles, '{}'::text[]) || coalesce(g.roles, '{}'::text[]), s.config,
         sm.member_id is not null, g.id,
         bg.id, bg.minutes, bg.elapsed::double precision,
         rs.preset_kind, rs.preset_tools, ki.trial,
         coalesce(sm.roles && array['developer', 'space_owner']::text[], false),
         rs.plugin_drafts
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  join public.sessions ss on ss.tenant_id = c.tenant_id and ss.id = c.session_id
  join public.kernel_instances ki on ki.tenant_id = c.tenant_id and ki.id = c.instance_id
  -- The snapshots of the ROOT session: an executor credential (parent_session_id set, step 4.10) inherits them.
  join public.sessions rs on rs.tenant_id = c.tenant_id and rs.id = coalesce(c.parent_session_id, c.session_id)
  left join public.space_members sm
    on sm.tenant_id = c.tenant_id and sm.space_id = c.space_id and sm.member_id = c.member_id
  left join lateral (
    select g.id, g.roles from public.space_grants g
    where g.tenant_id = c.tenant_id and g.space_id = c.space_id and g.member_id = c.member_id
      and g.status = 'approved' and g.starts_at <= pg_catalog.now() and g.expires_at > pg_catalog.now()
    limit 1) g on true
  left join lateral (
    select bg.id, bg.minutes, extract(epoch from pg_catalog.now() - bg.started_at) as elapsed
    from public.break_glass bg
    where bg.tenant_id = c.tenant_id and bg.session_id = c.session_id and bg.member_id = c.member_id
      and bg.space_id = c.space_id and c.parent_session_id is null
      and bg.ended_at is null and bg.expires_at > pg_catalog.now()
    limit 1) bg on true
  where c.credential_hash = p_credential_hash and c.revoked_at is null and c.expires_at > pg_catalog.now()
    and m.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now()
    and (sm.member_id is not null or g.id is not null);
end
$$;
revoke execute on function auth_tool_context(text) from public;
grant execute on function auth_tool_context(text) to guling_dataplane;

-- 网关监听类别核对（规格 038 设计第 8 节，ADR-0043）：auth_model_instance 增加实例的 trial 标志。
-- 返回列变化须先删除再重建；授权与 0018 之后的状态一致：只授予 guling_gateway。
drop function auth_model_instance(text);
create function auth_model_instance(p_instance_id text)
returns table (tenant_id uuid, egress_allowed boolean, trial boolean)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
    select i.tenant_id, t.egress_allowed, i.trial from public.kernel_instances i join public.tenants t on t.id = i.tenant_id
    where i.id = p_instance_id and i.status in ('starting', 'ready', 'draining') and t.status = 'active';
end
$$;
revoke execute on function auth_model_instance(text) from public;
grant execute on function auth_model_instance(text) to guling_gateway;

-- ── 调用后监督异常（data-plane，安全审查 M1）────────────────────────────
-- data-plane 在调用后的监督 verify 不通过时，把该运行容器在分配时记录的实例上的分配置为 restarted：异常是持久的，
-- 运行器事后"恢复干净"也不会被重新使用；server 的状态轮询据此回收（以监督确认的重启为准）。只改状态列，只针对给出的实例。
create function plugin_runner_mark_anomalous(p_runner_id text, p_runner_instance text)
returns boolean
language sql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
  -- Only a ready assignment on exactly the given (non-null) instance (independent review L3): a null instance marks nothing.
  with u as (
    update public.plugin_runner_assignments set status = 'restarted'
     where p_runner_instance is not null and runner_id = p_runner_id and runner_instance = p_runner_instance and status = 'ready'
     returning 1)
  select exists (select 1 from u)
$$;
revoke execute on function plugin_runner_mark_anomalous(text, text) from public;
grant execute on function plugin_runner_mark_anomalous(text, text) to guling_dataplane;
