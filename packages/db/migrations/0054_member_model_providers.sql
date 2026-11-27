-- 0054：规格 054 修订（原型期，2026-11-27，用户决定"两者都要"）。
-- （1）成员自己的模型提供商：每位成员可在"设置 › 模型"中添加只属于自己的提供商（像 DSH 一样填入自己的 API 密钥）。模型名为
--     mp-<id>.<模型>（不是模型目录行），只进入该成员个人实例的 profile；模型网关只让 auth_model_instance 给出的同一成员的个人
--     实例使用（一律出域，经 EgressGuard）。密钥只在 OpenBao kv/guling/<租户>/models/tp-m-<id>（server 现有 tp-* 只写策略），
--     不在任何表中。server（guling_app）读写；网关（guling_gateway）只读。
-- （2）平台提供的行（部署后端，如 claude-gate）上由租户管理员在"设置 › 模型"中添加的模型：仍是模型目录行（同一后端、同一密钥），
--     本表只记哪些目录行是这样添加的（它们像租户提供商的模型一样在本单位各空间可用）。

create table member_model_providers (
  tenant_id uuid not null references tenants (id),
  member_id uuid not null,
  id text not null check (id ~ '^[a-z0-9]{8}$'),
  kind text not null check (kind in ('openai-compatible', 'anthropic', 'deepseek')),
  display_name text not null check (length(display_name) between 1 and 64),
  -- https only outside the compose stack: checked by the server and again by the gateway (deployment fact, not here).
  base_url text not null check (length(base_url) between 8 and 512 and base_url ~ '^https?://[^\s?#@]+$'),
  models text[] not null default '{}' check (cardinality(models) <= 50),
  key_version integer not null default nextval('model_provider_key_version') check (key_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id, member_id) references members (tenant_id, id) on delete cascade
);
create index member_model_providers_member on member_model_providers (tenant_id, member_id);
comment on table member_model_providers is '规格 054（2026-11-27）：成员自己的模型提供商（只该成员可见、可用；密钥只在 OpenBao）';
comment on column member_model_providers.tenant_id is 'L1 加密:否 所属租户';
comment on column member_model_providers.member_id is 'L1 加密:否 所属成员（只有该成员的个人实例能使用其模型）';
comment on column member_model_providers.id is 'L1 加密:否 提供商 id（随机；后端名 mp-<id>，模型名 mp-<id>.<模型>，密钥 tp-m-<id>）';
comment on column member_model_providers.kind is 'L1 加密:否 类型：openai-compatible / anthropic / deepseek';
comment on column member_model_providers.display_name is 'L1 加密:否 显示名';
comment on column member_model_providers.base_url is 'L1 加密:否 Base URL（不含用户信息、查询与片段；不是密钥）';
comment on column member_model_providers.models is 'L1 加密:否 后端模型名清单（最多 50 个）';
comment on column member_model_providers.key_version is 'L1 加密:否 密钥版本（全局序列，每次换密钥取新值；网关密钥缓存以它为键）';
comment on column member_model_providers.created_at is 'L1 加密:否 创建时间';
comment on column member_model_providers.updated_at is 'L1 加密:否 最后修改时间';
alter table member_model_providers enable row level security;
alter table member_model_providers force row level security;
create policy tenant_isolation on member_model_providers
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on member_model_providers to guling_app;
grant select on member_model_providers to guling_gateway;

create table model_platform_models (
  tenant_id uuid not null,
  name text not null,
  added_by uuid not null,
  added_at timestamptz not null default now(),
  primary key (tenant_id, name),
  foreign key (tenant_id, name) references model_catalog (tenant_id, name) on delete cascade,
  foreign key (tenant_id, added_by) references members (tenant_id, id)
);
comment on table model_platform_models is '规格 054（2026-11-27）：租户管理员在"设置 › 模型"中为平台提供的行添加的模型目录行（本单位各空间可用）';
comment on column model_platform_models.tenant_id is 'L1 加密:否 所属租户';
comment on column model_platform_models.name is 'L1 加密:否 目录模型名';
comment on column model_platform_models.added_by is 'L1 加密:否 添加人';
comment on column model_platform_models.added_at is 'L1 加密:否 添加时间';
alter table model_platform_models enable row level security;
alter table model_platform_models force row level security;
create policy tenant_isolation on model_platform_models
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on model_platform_models to guling_app;

-- 成员个人密钥（tp-m-*）从不作为模型目录行的密钥引用（控制台与网关另行拒绝）。
alter table model_catalog add constraint model_catalog_no_member_key check (key_ref is null or key_ref !~ '/models/tp-m-');

-- 租户提供商 id 不得以 m- / o- 开头（tp-m-<id> 为成员个人密钥、tp-o-<后端> 为平台行密钥覆盖；安全审查 2026-11-27 L1：
-- 已有这样的行时迁移失败，而不是让两个密钥共用一条 OpenBao 路径）。
alter table model_providers add constraint model_providers_reserved_id check (id !~ '^(m|o)-');
