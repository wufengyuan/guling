-- 规格 055（原型期）：设置 › 内置插件与 Agent 预设。成员在一个空间里停用的内置行（只限方言登记的可停用工具行，由 core 校验）
-- 与新会话的默认预设。按（租户、成员、空间）保存；只含配置，不含业务数据。

create table member_agent_settings (
  tenant_id uuid not null,
  member_id uuid not null,
  space_id uuid not null,
  default_preset text check (default_preset is null or default_preset ~ '^(standard|minimal|preset:[a-z0-9][a-z0-9_-]{0,47})$'),
  disabled_rows text[] not null default '{}' check (cardinality(disabled_rows) <= 64),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, member_id, space_id),
  foreign key (tenant_id, member_id) references members (tenant_id, id) on delete cascade,
  foreign key (tenant_id, space_id) references spaces (tenant_id, id) on delete cascade
);
comment on table member_agent_settings is '规格 055：成员在空间内的内置插件停用与默认 Agent 预设';
comment on column member_agent_settings.tenant_id is 'L1 加密:否 所属租户';
comment on column member_agent_settings.member_id is 'L1 加密:否 成员';
comment on column member_agent_settings.space_id is 'L1 加密:否 空间';
comment on column member_agent_settings.default_preset is 'L1 加密:否 新会话默认预设（standard / minimal / preset:<名称>；空为标准模式）';
comment on column member_agent_settings.disabled_rows is 'L1 加密:否 成员停用的内置行 id（只限方言登记的可停用行）';
comment on column member_agent_settings.updated_at is 'L1 加密:否 修改时间';
alter table member_agent_settings enable row level security;
alter table member_agent_settings force row level security;
create policy tenant_isolation on member_agent_settings
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on member_agent_settings to guling_app;
