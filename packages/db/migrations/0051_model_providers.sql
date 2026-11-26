-- 0051：规格 054（原型期，2026-11-26）：租户在"设置 › 模型"中添加的模型提供商。提供商的每个模型是一行 model_catalog（后端名
-- 'tp-' || id，出域，key_ref 为本租户路径 openbao:kv/guling/<租户>/models/tp-<id>）；密钥只在 OpenBao，不在任何表中。
-- 模型网关在路由时以同一查询读目录行与提供商行（RLS），一律按出域处理。server（guling_app）读写；网关（guling_gateway）只读提供商。

-- 密钥版本取自全局序列（安全审查 M1）：删除后以同一 id 重建、或换密钥，版本都不会与网关缓存中的旧版本相同。
create sequence model_provider_key_version as integer;
grant usage on sequence model_provider_key_version to guling_app;

create table model_providers (
  tenant_id uuid not null references tenants (id),
  id text not null check (id ~ '^[a-z][a-z0-9-]{1,23}$'),
  kind text not null check (kind in ('openai-compatible', 'anthropic', 'deepseek')),
  display_name text not null check (length(display_name) between 1 and 64),
  -- https only outside the compose stack: checked by the server and again by the gateway (deployment fact, not here).
  base_url text not null check (length(base_url) between 8 and 512 and base_url ~ '^https?://[^\s?#@]+$'),
  key_version integer not null default nextval('model_provider_key_version') check (key_version > 0),
  created_at timestamptz not null default now(),
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id, updated_by) references members (tenant_id, id)
);
comment on table model_providers is '规格 054：租户添加的模型提供商（密钥只在 OpenBao）';
comment on column model_providers.tenant_id is 'L1 加密:否 所属租户';
comment on column model_providers.id is 'L1 加密:否 提供商 id（目录后端名为 tp-<id>，模型名为 <id>.<模型>）';
comment on column model_providers.kind is 'L1 加密:否 类型：openai-compatible / anthropic / deepseek';
comment on column model_providers.display_name is 'L1 加密:否 显示名';
comment on column model_providers.base_url is 'L1 加密:否 Base URL（不含用户信息、查询与片段；不是密钥）';
comment on column model_providers.key_version is 'L1 加密:否 密钥版本（全局序列，每次换密钥取新值；网关密钥缓存以它为键）';
comment on column model_providers.created_at is 'L1 加密:否 创建时间';
comment on column model_providers.updated_by is 'L1 加密:否 最后修改人';
comment on column model_providers.updated_at is 'L1 加密:否 最后修改时间';
alter table model_providers enable row level security;
alter table model_providers force row level security;
create policy tenant_isolation on model_providers
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on model_providers to guling_app;
grant select on model_providers to guling_gateway;

-- 最后一次连接测试（状态圆点）：provider 为目录后端名（tp-<id> 或部署后端名，如 claude-gate）。
create table model_provider_status (
  tenant_id uuid not null references tenants (id),
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  ok boolean not null,
  code text not null check (code ~ '^[a-z][a-z0-9-]{1,39}$'),
  model text not null check (length(model) between 1 and 64),
  tested_at timestamptz not null default now(),
  tested_by uuid not null,
  primary key (tenant_id, provider),
  foreign key (tenant_id, tested_by) references members (tenant_id, id)
);
comment on table model_provider_status is '规格 054：模型提供商最后一次连接测试的结果';
comment on column model_provider_status.tenant_id is 'L1 加密:否 所属租户';
comment on column model_provider_status.provider is 'L1 加密:否 提供商键（目录后端名）';
comment on column model_provider_status.ok is 'L1 加密:否 是否成功';
comment on column model_provider_status.code is 'L1 加密:否 结果码（ok、auth-failed、unreachable 等，不含响应内容）';
comment on column model_provider_status.model is 'L1 加密:否 测试所用的目录模型名';
comment on column model_provider_status.tested_at is 'L1 加密:否 测试时间';
comment on column model_provider_status.tested_by is 'L1 加密:否 测试人';
alter table model_provider_status enable row level security;
alter table model_provider_status force row level security;
create policy tenant_isolation on model_provider_status
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on model_provider_status to guling_app;

-- 平台后端（部署清单中 auth: tenant 的后端，如 claude-gate）上本租户自己的密钥覆盖：密钥写在 OpenBao
-- kv/guling/<租户>/models/tp-o-<后端>（只写），本表只记版本（网关缓存以它为键，换密钥下一次请求即生效）。
create table model_backend_keys (
  tenant_id uuid not null references tenants (id),
  backend text not null check (backend ~ '^[a-z][a-z0-9-]{1,31}$' and backend !~ '^tp-'),
  key_version integer not null default nextval('model_provider_key_version') check (key_version > 0),
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, backend),
  foreign key (tenant_id, updated_by) references members (tenant_id, id)
);
comment on table model_backend_keys is '规格 054：本租户对平台后端的密钥覆盖（密钥只在 OpenBao）';
comment on column model_backend_keys.tenant_id is 'L1 加密:否 所属租户';
comment on column model_backend_keys.backend is 'L1 加密:否 部署后端名';
comment on column model_backend_keys.key_version is 'L1 加密:否 密钥版本（全局序列）';
comment on column model_backend_keys.updated_by is 'L1 加密:否 最后修改人';
comment on column model_backend_keys.updated_at is 'L1 加密:否 最后修改时间';
alter table model_backend_keys enable row level security;
alter table model_backend_keys force row level security;
create policy tenant_isolation on model_backend_keys
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on model_backend_keys to guling_app;
grant select on model_backend_keys to guling_gateway;

-- 会话实际使用的模型（创建时确定：preset 编排模型、成员默认模型或空间缺省），输入框下方显示它。
alter table sessions add column model text check (model ~ '^[a-z0-9][a-z0-9._-]{1,63}$');
comment on column sessions.model is 'L1 加密:否 会话使用的模型（目录模型名或 guling-default；规格 054）';

-- 成员自己选的默认模型（目录模型名；不可用时新会话照旧用空间缺省）。
create table member_model_preferences (
  tenant_id uuid not null,
  member_id uuid not null,
  model text not null check (model ~ '^[a-z0-9][a-z0-9._-]{1,63}$'),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, member_id),
  foreign key (tenant_id, member_id) references members (tenant_id, id) on delete cascade
);
comment on table member_model_preferences is '规格 054：成员的默认模型';
comment on column member_model_preferences.tenant_id is 'L1 加密:否 所属租户';
comment on column member_model_preferences.member_id is 'L1 加密:否 成员';
comment on column member_model_preferences.model is 'L1 加密:否 默认模型（目录模型名）';
comment on column member_model_preferences.updated_at is 'L1 加密:否 修改时间';
alter table member_model_preferences enable row level security;
alter table member_model_preferences force row level security;
create policy tenant_isolation on member_model_preferences
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on member_model_preferences to guling_app;
