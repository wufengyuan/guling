-- 0005：审批与待办（规格 004，ADR-0013）

-- 待办的空间与成员必须与其会话一致（复合外键，防止答复投递到他人会话）。
alter table sessions add constraint sessions_owner_unique unique (tenant_id, id, space_id, member_id);

create table approvals (
  id uuid primary key,
  tenant_id uuid not null,
  session_id uuid not null,
  space_id uuid not null,
  member_id uuid not null,
  kind text not null check (kind in ('question', 'write')),
  title text not null check (length(title) <= 200),
  question text not null check (length(question) between 1 and 2000),
  options jsonb not null default '[]'::jsonb check (jsonb_typeof(options) = 'array' and jsonb_array_length(options) <= 8),
  status text not null default 'pending' check (status in ('pending', 'answered', 'approved', 'rejected', 'expired', 'cancelled')),
  answer text check (length(answer) <= 2000),
  decided_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  decided_at timestamptz,
  unique (tenant_id, id),
  check (status <> 'answered' or (answer is not null and decided_by is not null)),
  foreign key (tenant_id, session_id, space_id, member_id) references sessions (tenant_id, id, space_id, member_id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, decided_by) references members (tenant_id, id)
);
comment on column approvals.id is 'L1 加密:否 待办标识（前 8 位作为展示编号）';
comment on column approvals.tenant_id is 'L1 加密:否 所属租户';
comment on column approvals.session_id is 'L1 加密:否 产生待办的会话';
comment on column approvals.space_id is 'L1 加密:否 会话所在空间';
comment on column approvals.member_id is 'L1 加密:否 待办所属成员（会话本人）';
comment on column approvals.kind is 'L1 加密:否 question（向用户提问）/ write（写操作审批，步骤 3.1）';
comment on column approvals.title is 'L3 加密:否 标题（问题前 40 字；命中敏感规则时为占位标题；列级加密见步骤 4.3，R12）';
comment on column approvals.question is 'L3 加密:否 问题原文（可能含业务与个人信息；列级加密见步骤 4.3，R12）';
comment on column approvals.options is 'L3 加密:否 候选答案（列级加密见步骤 4.3，R12）';
comment on column approvals.status is 'L1 加密:否 pending / answered / approved / rejected / expired / cancelled';
comment on column approvals.answer is 'L3 加密:否 用户答复原文（列级加密见步骤 4.3，R12）';
comment on column approvals.decided_by is 'L1 加密:否 处理人（超时与取消为空）';
comment on column approvals.created_at is 'L1 加密:否 创建时间';
comment on column approvals.expires_at is 'L1 加密:否 到期时间（按类型超时）';
comment on column approvals.decided_at is 'L1 加密:否 处理、超时或取消的时间';
create index approvals_member on approvals (tenant_id, member_id, status, created_at desc);
create index approvals_session on approvals (tenant_id, session_id) where status = 'pending';
create index approvals_pending_expiry on approvals (expires_at) where status = 'pending';
alter table approvals enable row level security;
alter table approvals force row level security;
create policy tenant_isolation on approvals
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on approvals to guling_app;
grant update (status, answer, decided_by, decided_at) on approvals to guling_app;

-- 超时清扫：跨租户列出过期的 pending 待办（只返回定位所需字段）。
create function ops_approvals_to_expire(p_limit integer)
returns table (tenant_id uuid, id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.tenant_id, a.id from public.approvals a
  where a.status = 'pending' and a.expires_at <= pg_catalog.now()
  order by a.expires_at
  limit least(greatest(p_limit, 1), 1000)
$$;
revoke execute on function ops_approvals_to_expire(integer) from public;
grant execute on function ops_approvals_to_expire(integer) to guling_app;
