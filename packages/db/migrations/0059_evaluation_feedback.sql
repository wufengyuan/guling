-- 0059：规格 056 包 D（原型期）：评测与反馈（模块 8）。
-- - 评测集（按空间）与用例：输入提示 + 规则（必须包含 / 不得包含 / 可选正则），每集最多 50 条，由租户管理员或空间负责人填写，只用合成数据。
-- - 评测运行：以发起人身份在该空间逐条新建会话（既有会话服务与事件流，不新增出域通道），按规则判定，记录每条结果与回复摘要；
--   同一租户同时只跑一个运行（部分唯一索引）。
-- - 反馈：工作台点赞 / 点踩与意见（原来只存在浏览器 localStorage），按（会话、轮次）一行，只有会话本人可写；随会话清除级联删除。
-- 原型期明文的 L2 列（eval_cases.prompt、eval_results.reply_excerpt、message_feedback.comment）只用合成数据，上线前改信封加密。
-- 只有 server（guling_app）读写，按租户 RLS。

create table eval_sets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  space_id uuid not null,
  name text not null check (length(name) between 1 and 100),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, id, space_id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id) on delete cascade,
  foreign key (tenant_id, created_by) references members (tenant_id, id)
);
comment on table eval_sets is '规格 056：评测集（按空间）';
comment on column eval_sets.id is 'L1 加密:否 评测集 id';
comment on column eval_sets.tenant_id is 'L1 加密:否 所属租户';
comment on column eval_sets.space_id is 'L1 加密:否 所属空间';
comment on column eval_sets.name is 'L1 加密:否 评测集名称（管理员填写，写入前经敏感标识检测）';
comment on column eval_sets.created_by is 'L1 加密:否 创建人';
comment on column eval_sets.created_at is 'L1 加密:否 创建时间';
comment on column eval_sets.updated_at is 'L1 加密:否 修改时间';
alter table eval_sets enable row level security;
alter table eval_sets force row level security;
create policy tenant_isolation on eval_sets
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on eval_sets to guling_app;

create table eval_cases (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  set_id uuid not null,
  position integer not null check (position between 0 and 49),
  prompt text not null check (length(prompt) between 1 and 4000),
  must_include text[] not null default '{}' check (cardinality(must_include) <= 10),
  must_not_include text[] not null default '{}' check (cardinality(must_not_include) <= 10),
  regex text check (regex is null or length(regex) between 1 and 200),
  unique (tenant_id, set_id, position) deferrable initially deferred,
  foreign key (tenant_id, set_id) references eval_sets (tenant_id, id) on delete cascade
);
comment on table eval_cases is '规格 056：评测用例（输入提示与规则）';
comment on column eval_cases.id is 'L1 加密:否 用例 id（与上次运行逐条对比的键）';
comment on column eval_cases.tenant_id is 'L1 加密:否 所属租户';
comment on column eval_cases.set_id is 'L1 加密:否 所属评测集';
comment on column eval_cases.position is 'L1 加密:否 顺序（0–49）';
comment on column eval_cases.prompt is 'L2 加密:否 输入提示（原型期明文，只用合成数据，上线前改信封加密；写入前经敏感标识检测）';
comment on column eval_cases.must_include is 'L1 加密:否 规则：回复必须包含的文本（写入前经敏感标识检测）';
comment on column eval_cases.must_not_include is 'L1 加密:否 规则：回复不得包含的文本（写入前经敏感标识检测）';
comment on column eval_cases.regex is 'L1 加密:否 规则：回复须匹配的正则（可选；写入前校验与敏感标识检测）';
alter table eval_cases enable row level security;
alter table eval_cases force row level security;
create policy tenant_isolation on eval_cases
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on eval_cases to guling_app;

create table eval_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  set_id uuid not null,
  space_id uuid not null,
  started_by uuid not null,
  target_preset text check (target_preset is null or target_preset ~ '^[a-z0-9][a-z0-9_-]{0,47}$'),
  purpose text not null check (purpose in ('clinical', 'qc_audit', 'research')),
  model text check (model is null or length(model) <= 200),
  status text not null default 'running' check (status in ('running', 'completed', 'failed')),
  total integer not null check (total between 0 and 50),
  done integer not null default 0 check (done between 0 and 50),
  passed integer not null default 0 check (passed between 0 and 50),
  failure_code text check (failure_code is null or failure_code ~ '^[a-z][a-z0-9-]{0,63}$'),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, set_id, space_id) references eval_sets (tenant_id, id, space_id) on delete cascade,
  foreign key (tenant_id, started_by) references members (tenant_id, id)
);
-- One run at a time per tenant (spec 056: 同一租户同时只跑一个运行); the service maps the conflict to 409 eval-busy.
create unique index eval_runs_one_running on eval_runs (tenant_id) where status = 'running';
create index eval_runs_by_set on eval_runs (tenant_id, set_id, started_at desc);
comment on table eval_runs is '规格 056：评测运行（以发起人身份逐条新建会话）';
comment on column eval_runs.id is 'L1 加密:否 运行 id';
comment on column eval_runs.tenant_id is 'L1 加密:否 所属租户';
comment on column eval_runs.set_id is 'L1 加密:否 评测集';
comment on column eval_runs.space_id is 'L1 加密:否 运行所在空间（与评测集一致）';
comment on column eval_runs.started_by is 'L1 加密:否 发起人（会话以其身份新建）';
comment on column eval_runs.target_preset is 'L1 加密:否 被测的空间 preset 名称（空为空间默认）';
comment on column eval_runs.purpose is 'L1 加密:否 会话用途';
comment on column eval_runs.model is 'L1 加密:否 实际使用的模型（取自第一条用例的会话）';
comment on column eval_runs.status is 'L1 加密:否 状态（running / completed / failed）';
comment on column eval_runs.total is 'L1 加密:否 用例数';
comment on column eval_runs.done is 'L1 加密:否 已完成的用例数';
comment on column eval_runs.passed is 'L1 加密:否 通过的用例数';
comment on column eval_runs.failure_code is 'L1 加密:否 运行失败的原因码（固定集合，不含内容）';
comment on column eval_runs.started_at is 'L1 加密:否 开始时间';
comment on column eval_runs.finished_at is 'L1 加密:否 结束时间';
alter table eval_runs enable row level security;
alter table eval_runs force row level security;
create policy tenant_isolation on eval_runs
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on eval_runs to guling_app;

create table eval_results (
  tenant_id uuid not null,
  run_id uuid not null,
  case_id uuid not null,
  position integer not null check (position between 0 and 49),
  passed boolean not null,
  reasons text[] not null default '{}' check (cardinality(reasons) <= 32),
  reply_excerpt text not null default '' check (length(reply_excerpt) <= 2000),
  session_id uuid,
  duration_ms integer check (duration_ms is null or duration_ms >= 0),
  created_at timestamptz not null default now(),
  primary key (tenant_id, run_id, case_id),
  foreign key (tenant_id, run_id) references eval_runs (tenant_id, id) on delete cascade
);
comment on table eval_results is '规格 056：评测运行的逐条结果';
comment on column eval_results.tenant_id is 'L1 加密:否 所属租户';
comment on column eval_results.run_id is 'L1 加密:否 运行';
comment on column eval_results.case_id is 'L1 加密:否 用例 id（用例删除后保留，用于与上次运行对比）';
comment on column eval_results.position is 'L1 加密:否 运行时的顺序';
comment on column eval_results.passed is 'L1 加密:否 是否通过';
comment on column eval_results.reasons is 'L1 加密:否 失败原因码（规则编号，如 must-include:0、regex、timeout；不含回复内容）';
comment on column eval_results.reply_excerpt is 'L2 加密:否 回复摘要（前 2000 字；原型期明文，只用合成数据，上线前改信封加密）';
comment on column eval_results.session_id is 'L1 加密:否 该条用例的会话（发起人本人的会话）';
comment on column eval_results.duration_ms is 'L1 加密:否 耗时（毫秒）';
comment on column eval_results.created_at is 'L1 加密:否 记录时间';
alter table eval_results enable row level security;
alter table eval_results force row level security;
create policy tenant_isolation on eval_results
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on eval_results to guling_app;

create table message_feedback (
  tenant_id uuid not null,
  session_id uuid not null,
  seq bigint not null check (seq > 0),
  space_id uuid not null,
  member_id uuid not null,
  rating text not null check (rating in ('up', 'down')),
  comment text check (comment is null or length(comment) between 1 and 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, session_id, seq),
  foreign key (tenant_id, session_id) references sessions (tenant_id, id) on delete cascade,
  foreign key (tenant_id, space_id) references spaces (tenant_id, id) on delete cascade,
  foreign key (tenant_id, member_id) references members (tenant_id, id)
);
create index message_feedback_by_space on message_feedback (tenant_id, space_id, updated_at desc);
comment on table message_feedback is '规格 056：成员对助手回复的点赞 / 点踩与意见（只有会话本人可写）';
comment on column message_feedback.tenant_id is 'L1 加密:否 所属租户';
comment on column message_feedback.session_id is 'L1 加密:否 会话';
comment on column message_feedback.seq is 'L1 加密:否 轮次（该轮用户消息事件的序号）';
comment on column message_feedback.space_id is 'L1 加密:否 会话所在空间（点评列表按空间筛选）';
comment on column message_feedback.member_id is 'L1 加密:否 评价人（会话本人）';
comment on column message_feedback.rating is 'L1 加密:否 评分（up / down）';
comment on column message_feedback.comment is 'L2 加密:否 意见（≤ 500 字；原型期明文，只用合成数据，上线前改信封加密；写入前经敏感标识检测）';
comment on column message_feedback.created_at is 'L1 加密:否 首次评价时间';
comment on column message_feedback.updated_at is 'L1 加密:否 修改时间';
alter table message_feedback enable row level security;
alter table message_feedback force row level security;
create policy tenant_isolation on message_feedback
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on message_feedback to guling_app;
