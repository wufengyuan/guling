-- 0060：规格 056 包 D（原型期）：产物中心（模块 9）。成员把一条助手回复"沉淀为产物"：内容由 server 按（会话、轮次）从会话事件中取出
-- （校验会话属于调用者，不信任客户端内容），写入前经敏感标识检测。状态：draft（本人可见）→ pending（申请发布）→ published / rejected；
-- 发布后作者可撤回 withdrawn；范围为"本人"的直接 published。空间范围由该空间负责人、租户范围由租户管理员审核，作者不能审核自己的产物
-- （服务判定，数据库另以检查约束兜底）。原型期明文的 L2 列 artifacts.content 只用合成数据，上线前改信封加密。
-- 只有 server（guling_app）读写，按租户 RLS。

create table artifacts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  space_id uuid not null,
  author_id uuid not null,
  title text not null check (length(title) between 1 and 100),
  scope text not null check (scope in ('private', 'space', 'tenant')),
  status text not null check (status in ('draft', 'pending', 'published', 'rejected', 'withdrawn')),
  content text not null check (length(content) between 1 and 100000),
  source_session_id uuid not null,
  source_seq bigint not null check (source_seq > 0),
  model text check (model is null or length(model) <= 200),
  reviewer_id uuid,
  review_note text check (review_note is null or length(review_note) between 1 and 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  submitted_at timestamptz,
  decided_at timestamptz,
  unique (tenant_id, id),
  -- Spec 056: an author never reviews their own artifact (the service refuses first; this is the backstop).
  check (reviewer_id is null or reviewer_id <> author_id),
  -- A private artifact is published at once and never goes through review.
  check (scope <> 'private' or status in ('published', 'withdrawn')),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id) on delete cascade,
  foreign key (tenant_id, author_id) references members (tenant_id, id),
  foreign key (tenant_id, reviewer_id) references members (tenant_id, id)
);
create index artifacts_by_status on artifacts (tenant_id, status, updated_at desc);
create index artifacts_by_author on artifacts (tenant_id, author_id, updated_at desc);
comment on table artifacts is '规格 056：产物（从助手回复沉淀，审核后按范围发布）';
comment on column artifacts.id is 'L1 加密:否 产物 id';
comment on column artifacts.tenant_id is 'L1 加密:否 所属租户';
comment on column artifacts.space_id is 'L1 加密:否 来源会话所在空间（空间范围的发布范围）';
comment on column artifacts.author_id is 'L1 加密:否 作者（来源会话本人）';
comment on column artifacts.title is 'L1 加密:否 标题（作者填写，写入前经敏感标识检测）';
comment on column artifacts.scope is 'L1 加密:否 发布范围（private 本人 / space 空间 / tenant 租户）';
comment on column artifacts.status is 'L1 加密:否 状态（draft / pending / published / rejected / withdrawn）';
comment on column artifacts.content is 'L2 加密:否 内容（server 从会话事件取出的回复文本；原型期明文，只用合成数据，上线前改信封加密；写入前经敏感标识检测）';
comment on column artifacts.source_session_id is 'L1 加密:否 来源会话（会话清除后仍保留 id）';
comment on column artifacts.source_seq is 'L1 加密:否 来源轮次（该轮用户消息事件的序号）';
comment on column artifacts.model is 'L1 加密:否 来源会话所用模型';
comment on column artifacts.reviewer_id is 'L1 加密:否 审核人（不得为作者）';
comment on column artifacts.review_note is 'L1 加密:否 审核意见（≤ 200 字，写入前经敏感标识检测）';
comment on column artifacts.created_at is 'L1 加密:否 沉淀时间';
comment on column artifacts.updated_at is 'L1 加密:否 修改时间';
comment on column artifacts.submitted_at is 'L1 加密:否 申请发布时间';
comment on column artifacts.decided_at is 'L1 加密:否 审核决定时间';
alter table artifacts enable row level security;
alter table artifacts force row level security;
create policy tenant_isolation on artifacts
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update on artifacts to guling_app;
