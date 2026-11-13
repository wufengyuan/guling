-- 0003_sessions：内核实例、会话、会话事件、指令文本（规格 003）

-- ── 内核实例 ────────────────────────────────────────────────────
create table kernel_instances (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  tenant_id uuid not null references tenants (id),
  route_key text not null,
  kernel_version text not null,
  dialect text not null,
  host text not null,
  status text not null default 'starting' check (status in ('starting', 'ready', 'draining', 'failed', 'stopped')),
  active_sessions integer not null default 0 check (active_sessions >= 0),
  restarts integer not null default 0,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id)
);
comment on column kernel_instances.id is 'L1 加密:否 实例标识（同时是 runtime-host 实例目录名，含随机后缀保证全局唯一）';
comment on column kernel_instances.tenant_id is 'L1 加密:否 所属租户（实例从不跨租户）';
comment on column kernel_instances.route_key is 'L1 加密:否 路由键：租户、内核版本、编译后 profile 的哈希';
comment on column kernel_instances.kernel_version is 'L1 加密:否 内核版本';
comment on column kernel_instances.dialect is 'L1 加密:否 适配器方言';
comment on column kernel_instances.host is 'L1 加密:否 运行该实例的 runtime-host 地址';
comment on column kernel_instances.status is 'L1 加密:否 starting / ready / draining / failed / stopped';
comment on column kernel_instances.active_sessions is 'L1 加密:否 活动会话数';
comment on column kernel_instances.restarts is 'L1 加密:否 同路由键连续重启次数';
comment on column kernel_instances.started_at is 'L1 加密:否 启动时间';
comment on column kernel_instances.updated_at is 'L1 加密:否 最近更新时间';
create index kernel_instances_route on kernel_instances (tenant_id, route_key, status);
alter table kernel_instances enable row level security;
alter table kernel_instances force row level security;
create policy tenant_isolation on kernel_instances
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update on kernel_instances to guling_app;

-- ── 会话 ────────────────────────────────────────────────────────
create table sessions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  space_id uuid not null,
  member_id uuid not null,
  instance_id text not null,
  kernel_session_id text,
  purpose text not null check (purpose in ('clinical', 'qc_audit', 'research')),
  preset text,
  status text not null default 'starting' check (status in ('starting', 'active', 'interrupted', 'closed')),
  title text check (length(title) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days'),
  closed_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, instance_id) references kernel_instances (tenant_id, id)
);
comment on column sessions.id is 'L1 加密:否 古灵会话标识';
comment on column sessions.tenant_id is 'L1 加密:否 所属租户';
comment on column sessions.space_id is 'L1 加密:否 所在空间';
comment on column sessions.member_id is 'L1 加密:否 会话所属成员';
comment on column sessions.instance_id is 'L1 加密:否 会话固定的内核实例';
comment on column sessions.kernel_session_id is 'L1 加密:否 内核会话标识（只在服务端使用，不出现在接口响应中）';
comment on column sessions.purpose is 'L1 加密:否 用途：clinical / qc_audit / research';
comment on column sessions.preset is 'L1 加密:否 选用的 agent preset';
comment on column sessions.status is 'L1 加密:否 starting / active / interrupted / closed';
comment on column sessions.title is 'L2 加密:否 会话标题（可能含业务内容）';
comment on column sessions.created_at is 'L1 加密:否 创建时间';
comment on column sessions.updated_at is 'L1 加密:否 最近更新时间';
comment on column sessions.expires_at is 'L1 加密:否 最长有效期（与会话凭据一致，默认 7 天）';
comment on column sessions.closed_at is 'L1 加密:否 关闭时间';
create index sessions_member on sessions (tenant_id, member_id, created_at desc);
create index sessions_instance on sessions (tenant_id, instance_id, status);
alter table sessions enable row level security;
alter table sessions force row level security;
create policy tenant_isolation on sessions
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on sessions to guling_app;
grant update (kernel_session_id, status, title, updated_at, closed_at) on sessions to guling_app;

-- ── 会话事件 ────────────────────────────────────────────────────
create table session_events (
  tenant_id uuid not null,
  session_id uuid not null,
  seq bigint not null check (seq > 0),
  type text not null,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  primary key (session_id, seq),
  foreign key (tenant_id, session_id) references sessions (tenant_id, id)
);
comment on column session_events.tenant_id is 'L1 加密:否 所属租户';
comment on column session_events.session_id is 'L1 加密:否 会话';
comment on column session_events.seq is 'L1 加密:否 会话内单调序号（SSE 事件 id）';
comment on column session_events.type is 'L1 加密:否 标准事件类型';
comment on column session_events.payload is 'L2 加密:否 标准化事件载荷（工具结果已句柄化，凭据已脱敏）';
comment on column session_events.created_at is 'L1 加密:否 记录时间';
alter table session_events enable row level security;
alter table session_events force row level security;
create policy tenant_isolation on session_events
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on session_events to guling_app;

-- ── 指令文本（三级 AGENTS.md 来源）──────────────────────────────
create table instruction_texts (
  tenant_id uuid not null references tenants (id),
  scope text not null check (scope in ('tenant', 'space', 'member')),
  scope_id uuid not null,
  content text not null check (octet_length(content) <= 16384),
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, scope, scope_id),
  foreign key (tenant_id, updated_by) references members (tenant_id, id)
);
comment on column instruction_texts.tenant_id is 'L1 加密:否 所属租户';
comment on column instruction_texts.scope is 'L1 加密:否 tenant / space / member';
comment on column instruction_texts.scope_id is 'L1 加密:否 对应租户、空间或成员的标识';
comment on column instruction_texts.content is 'L1 加密:否 偏好与约定（会进入云端上下文，保存前过规则检查，不得含 L2 以上数据）';
comment on column instruction_texts.updated_by is 'L1 加密:否 最后修改人';
comment on column instruction_texts.updated_at is 'L1 加密:否 最后修改时间';
alter table instruction_texts enable row level security;
alter table instruction_texts force row level security;
create policy tenant_isolation on instruction_texts
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on instruction_texts to guling_app;

-- ── 凭据 → 会话（只约束新行：0001 期间的测试数据没有对应会话）──
alter table kernel_credentials add constraint kernel_credentials_session_fk
  foreign key (tenant_id, session_id) references sessions (tenant_id, id) not valid;

-- ── 启动对账：跨租户列出存活实例（只返回对账所需字段）────────────
create function ops_live_instances()
returns table (tenant_id uuid, id text, host text, status text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.tenant_id, i.id, i.host, i.status from public.kernel_instances i
  where i.status in ('starting', 'ready', 'draining')
$$;
revoke execute on function ops_live_instances() from public;
grant execute on function ops_live_instances() to guling_app;
