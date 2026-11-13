-- 0001_tenancy：租户、成员、空间、Web 会话、内核会话凭据（规格 002，ADR-0010、ADR-0015）
-- 约定：业务表 enable + force RLS；同租户引用用 (tenant_id, id) 复合外键；应用角色 guling_app 只有列级写权限。

-- ── 平台级：租户 ────────────────────────────────────────────────
create table tenants (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text not null check (length(name) between 1 and 200),
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_at timestamptz not null default now()
);
comment on column tenants.id is 'L1 加密:否 租户标识';
comment on column tenants.code is 'L1 加密:否 租户代码，登录时使用，创建后不可修改';
comment on column tenants.name is 'L1 加密:否 租户名称';
comment on column tenants.status is 'L1 加密:否 active / disabled';
comment on column tenants.created_at is 'L1 加密:否 创建时间';
grant select on tenants to guling_app;
grant insert (code, name, status), update (name, status) on tenants to guling_app;

-- ── 成员 ────────────────────────────────────────────────────────
create table members (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  login text not null check (login ~ '^[A-Za-z0-9._@-]{2,64}$'),
  display_name text not null check (length(display_name) between 1 and 100),
  password_hash text,
  tenant_roles text[] not null default '{}' check (tenant_roles <@ array['tenant_admin', 'auditor']::text[]),
  platform_admin boolean not null default false,
  status text not null default 'active' check (status in ('active', 'disabled')),
  failed_logins integer not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, login),
  unique (tenant_id, id)
);
comment on column members.id is 'L1 加密:否 成员标识';
comment on column members.tenant_id is 'L1 加密:否 所属租户';
comment on column members.login is 'L2 加密:否 登录名';
comment on column members.display_name is 'L2 加密:否 显示名';
comment on column members.password_hash is 'L3 加密:否 scrypt 哈希（不可逆）；SSO 用户为空';
comment on column members.tenant_roles is 'L1 加密:否 租户级角色：tenant_admin、auditor';
comment on column members.platform_admin is 'L1 加密:否 平台管理员标记，只能由初始化命令设置（应用角色无写权限）';
comment on column members.status is 'L1 加密:否 active / disabled';
comment on column members.failed_logins is 'L1 加密:否 连续登录失败次数';
comment on column members.locked_until is 'L1 加密:否 锁定截止时间';
comment on column members.created_at is 'L1 加密:否 创建时间';
alter table members enable row level security;
alter table members force row level security;
create policy tenant_isolation on members
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, delete on members to guling_app;
grant insert (id, tenant_id, login, display_name, password_hash, tenant_roles, status) on members to guling_app;
grant update (display_name, password_hash, tenant_roles, status, failed_logins, locked_until) on members to guling_app;

-- ── 空间 ────────────────────────────────────────────────────────
create table spaces (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  name text not null check (length(name) between 1 and 100),
  status text not null default 'active' check (status in ('active', 'disabled')),
  config jsonb not null default '{}'::jsonb,
  config_revision integer not null default 1,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, name)
);
comment on column spaces.id is 'L1 加密:否 空间标识';
comment on column spaces.tenant_id is 'L1 加密:否 所属租户';
comment on column spaces.name is 'L1 加密:否 空间名称';
comment on column spaces.status is 'L1 加密:否 active / disabled';
comment on column spaces.config is 'L1 加密:否 空间配置（preset、模型路由、工具白名单、默认范围与用途）';
comment on column spaces.config_revision is 'L1 加密:否 配置版本号，每次修改加一';
comment on column spaces.created_at is 'L1 加密:否 创建时间';
alter table spaces enable row level security;
alter table spaces force row level security;
create policy tenant_isolation on spaces
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on spaces to guling_app;

create table space_members (
  tenant_id uuid not null,
  space_id uuid not null,
  member_id uuid not null,
  roles text[] not null default '{member}' check (cardinality(roles) between 1 and 16),
  primary key (space_id, member_id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, member_id) references members (tenant_id, id)
);
comment on column space_members.tenant_id is 'L1 加密:否 所属租户';
comment on column space_members.space_id is 'L1 加密:否 空间';
comment on column space_members.member_id is 'L1 加密:否 成员';
comment on column space_members.roles is 'L1 加密:否 空间级角色：space_owner、member、developer 及业务角色标签';
alter table space_members enable row level security;
alter table space_members force row level security;
create policy tenant_isolation on space_members
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on space_members to guling_app;

-- ── Web 会话 ────────────────────────────────────────────────────
create table web_sessions (
  token_hash text primary key,
  tenant_id uuid not null,
  member_id uuid not null,
  current_space_id uuid,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, current_space_id) references spaces (tenant_id, id)
);
comment on column web_sessions.token_hash is 'L3 加密:否 Web 会话令牌的 SHA-256（令牌本身不存储）';
comment on column web_sessions.tenant_id is 'L1 加密:否 所属租户';
comment on column web_sessions.member_id is 'L1 加密:否 成员';
comment on column web_sessions.current_space_id is 'L1 加密:否 当前空间';
comment on column web_sessions.created_at is 'L1 加密:否 签发时间';
comment on column web_sessions.last_seen_at is 'L1 加密:否 最近使用时间（空闲过期）';
comment on column web_sessions.expires_at is 'L1 加密:否 绝对过期时间';
comment on column web_sessions.revoked_at is 'L1 加密:否 吊销时间';
create index web_sessions_member on web_sessions (tenant_id, member_id);
alter table web_sessions enable row level security;
alter table web_sessions force row level security;
create policy tenant_isolation on web_sessions
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on web_sessions to guling_app;
grant update (current_space_id, last_seen_at, revoked_at) on web_sessions to guling_app;

-- ── 内核会话凭据（ADR-0010）─────────────────────────────────────
create table kernel_credentials (
  credential_hash text primary key,
  tenant_id uuid not null,
  member_id uuid not null,
  space_id uuid not null,
  session_id uuid not null,
  instance_id text not null,
  parent_session_id uuid,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id)
);
comment on column kernel_credentials.credential_hash is 'L3 加密:否 会话凭据的 SHA-256（凭据本身不存储）';
comment on column kernel_credentials.tenant_id is 'L1 加密:否 所属租户';
comment on column kernel_credentials.member_id is 'L1 加密:否 会话所属成员';
comment on column kernel_credentials.space_id is 'L1 加密:否 会话所在空间';
comment on column kernel_credentials.session_id is 'L1 加密:否 古灵会话标识';
comment on column kernel_credentials.instance_id is 'L1 加密:否 运行该会话的内核实例';
comment on column kernel_credentials.parent_session_id is 'L1 加密:否 执行者会话的父会话（ADR-0012）';
comment on column kernel_credentials.created_at is 'L1 加密:否 签发时间';
comment on column kernel_credentials.revoked_at is 'L1 加密:否 吊销时间（会话关闭、轮换、成员停用）';
create index kernel_credentials_member on kernel_credentials (tenant_id, member_id);
create index kernel_credentials_session on kernel_credentials (tenant_id, session_id);
alter table kernel_credentials enable row level security;
alter table kernel_credentials force row level security;
create policy tenant_isolation on kernel_credentials
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on kernel_credentials to guling_app;
grant update (revoked_at) on kernel_credentials to guling_app;

-- ── 无租户上下文的查找（security definer；属主须有 BYPASSRLS）─────────
create function auth_login_lookup(p_tenant_code text, p_login text)
returns table (tenant_id uuid, member_id uuid, password_hash text, status text, locked_until timestamptz, failed_logins integer)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select m.tenant_id, m.id, m.password_hash, m.status, m.locked_until, m.failed_logins
  from public.members m join public.tenants t on t.id = m.tenant_id
  where t.code = p_tenant_code and t.status = 'active' and m.login = p_login
$$;

create function auth_web_session(p_token_hash text)
returns table (tenant_id uuid, member_id uuid, current_space_id uuid, last_seen_at timestamptz, expires_at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select s.tenant_id, s.member_id, s.current_space_id, s.last_seen_at, s.expires_at
  from public.web_sessions s
  join public.members m on m.tenant_id = s.tenant_id and m.id = s.member_id
  join public.tenants t on t.id = s.tenant_id
  where s.token_hash = p_token_hash and s.revoked_at is null and s.expires_at > pg_catalog.now()
    and m.status = 'active' and t.status = 'active'
$$;

create function auth_kernel_credential(p_credential_hash text)
returns table (tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  where c.credential_hash = p_credential_hash and c.revoked_at is null
    and m.status = 'active' and s.status = 'active' and t.status = 'active'
$$;

revoke execute on function auth_login_lookup(text, text) from public;
revoke execute on function auth_web_session(text) from public;
revoke execute on function auth_kernel_credential(text) from public;
grant execute on function auth_login_lookup(text, text) to guling_app;
grant execute on function auth_web_session(text) to guling_app;
grant execute on function auth_kernel_credential(text) to guling_app;
