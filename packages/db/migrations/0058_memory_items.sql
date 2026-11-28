-- 0058：规格 056 包 C（原型期，2026-11-28）：记忆条目。租户 / 空间 / 成员三个范围的短条目；已确认的条目在新建会话时追加到该范围
-- AGENTS.md 的"## 记忆"小节，会进入可能出域的模型上下文，因此内容只允许 L1：写入与渲染时都过 sensitiveFindings（与偏好与约定同一
-- 规则），命中即拒绝。候选（candidate）由成员提出，经租户管理员（租户范围）或空间负责人 / 租户管理员（空间范围）确认；提出人不能
-- 确认自己的候选；拒绝与删除都是硬删除。对象记忆（实体句柄 + 加密）不在本表（规格 032，P2）。只经 server（guling_app）的仓储读写。

create table memory_items (
  tenant_id uuid not null references tenants (id),
  id uuid not null default gen_random_uuid(),
  scope text not null check (scope in ('tenant', 'space', 'member')),
  space_id uuid,
  owner_member_id uuid,
  content text not null check (char_length(content) between 1 and 500 and content !~ '[\r\n]'),
  status text not null check (status in ('candidate', 'confirmed')),
  source text not null check (source in ('manual', 'suggested')),
  proposed_by uuid not null,
  confirmed_by uuid,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  updated_at timestamptz not null default now(),
  revision integer not null default 1 check (revision > 0),
  primary key (tenant_id, id),
  check ((scope = 'tenant' and space_id is null and owner_member_id is null) or (scope = 'space' and space_id is not null and owner_member_id is null) or (scope = 'member' and owner_member_id is not null and space_id is null)),
  check ((status = 'confirmed') = (confirmed_at is not null)),
  check (status = 'candidate' or confirmed_by is not null),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id) on delete cascade,
  foreign key (tenant_id, owner_member_id) references members (tenant_id, id) on delete cascade,
  foreign key (tenant_id, proposed_by) references members (tenant_id, id),
  foreign key (tenant_id, confirmed_by) references members (tenant_id, id)
);
create index memory_items_scope_idx on memory_items (tenant_id, scope, space_id, owner_member_id, status);
comment on table memory_items is '规格 056 包 C：记忆条目（租户 / 空间 / 成员范围；已确认的条目渲染进 AGENTS.md）';
comment on column memory_items.tenant_id is 'L1 加密:否 所属租户';
comment on column memory_items.id is 'L1 加密:否 条目 id';
comment on column memory_items.scope is 'L1 加密:否 范围：tenant / space / member';
comment on column memory_items.space_id is 'L1 加密:否 空间范围的空间（其他范围为空）';
comment on column memory_items.owner_member_id is 'L1 加密:否 成员范围的所属成员（其他范围为空）';
comment on column memory_items.content is 'L1 加密:否 记忆内容（≤500 字、单行；会进入可能出域的上下文，写入与渲染时都过 sensitiveFindings 检测，不得含 L2 以上数据）';
comment on column memory_items.status is 'L1 加密:否 状态：candidate（待确认）/ confirmed（已确认，生效）';
comment on column memory_items.source is 'L1 加密:否 来源：manual（管理者直接添加）/ suggested（成员提出的候选）';
comment on column memory_items.proposed_by is 'L1 加密:否 提出人（直接添加时为添加人）';
comment on column memory_items.confirmed_by is 'L1 加密:否 确认人（直接添加时为添加人；候选为空）';
comment on column memory_items.created_at is 'L1 加密:否 创建时间';
comment on column memory_items.confirmed_at is 'L1 加密:否 确认时间';
comment on column memory_items.updated_at is 'L1 加密:否 最后修改时间';
comment on column memory_items.revision is 'L1 加密:否 修订号（每次修改加一；确认 / 拒绝 / 修改须带上调用者看到的修订号，不一致即 409，安全审查 M2）';
alter table memory_items enable row level security;
alter table memory_items force row level security;
create policy tenant_isolation on memory_items
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on memory_items to guling_app;
