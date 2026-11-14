-- 0009：工具总线写操作（规格 010，ADR-0018）。只记执行阶段；会话、成员、空间、处理人取自 approvals。

create table tool_writes (
  tenant_id uuid not null,
  approval_id uuid not null,
  connector text not null check (connector ~ '^[a-z][a-z0-9-]{1,30}$'),
  tool text not null check (tool ~ '^[a-z][a-z0-9_]{0,47}$'),
  args jsonb not null check (jsonb_typeof(args) = 'object' and length(args::text) <= 16384),
  status text not null default 'awaiting' check (status in ('awaiting', 'approved', 'executing', 'executed', 'failed', 'unknown', 'void')),
  result text check (length(result) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, approval_id),
  foreign key (tenant_id, approval_id) references approvals (tenant_id, id)
);
comment on column tool_writes.tenant_id is 'L1 加密:否 所属租户';
comment on column tool_writes.approval_id is 'L1 加密:否 对应的写操作待办（会话、成员、空间、处理人见 approvals）';
comment on column tool_writes.connector is 'L1 加密:否 连接器名';
comment on column tool_writes.tool is 'L1 加密:否 连接器内工具名';
comment on column tool_writes.args is 'L3 加密:否 写操作参数（可能含业务与个人信息；列级加密见步骤 4.3，R12）';
comment on column tool_writes.status is 'L1 加密:否 awaiting / approved / executing / executed / failed / unknown / void';
comment on column tool_writes.result is 'L3 加密:否 执行结果文本（已按会话用途裁剪；列级加密见步骤 4.3，R12）';
comment on column tool_writes.created_at is 'L1 加密:否 创建时间';
comment on column tool_writes.updated_at is 'L1 加密:否 最后状态变更时间';
create index tool_writes_stale on tool_writes (status, updated_at) where status in ('approved', 'executing');
alter table tool_writes enable row level security;
alter table tool_writes force row level security;
create policy tenant_isolation on tool_writes
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on tool_writes to guling_app;
grant update (status, result, updated_at) on tool_writes to guling_app;

-- 清扫：跨租户列出长时间停在 approved（未领取）或 executing（执行中崩溃）的写操作，只返回定位字段。
create function ops_stale_tool_writes(p_status text, p_older_than_seconds integer, p_limit integer)
returns table (tenant_id uuid, approval_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select w.tenant_id, w.approval_id from public.tool_writes w
  where p_status in ('approved', 'executing') and w.status = p_status
    and w.updated_at <= pg_catalog.now() - pg_catalog.make_interval(secs => greatest(p_older_than_seconds, 60))
  order by w.updated_at
  limit least(greatest(p_limit, 1), 1000)
$$;
revoke execute on function ops_stale_tool_writes(text, integer, integer) from public;
grant execute on function ops_stale_tool_writes(text, integer, integer) to guling_app;
