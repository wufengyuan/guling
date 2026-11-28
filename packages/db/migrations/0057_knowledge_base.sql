-- 0057：规格 056 包 B（原型期，2026-11-28）：按空间的知识库——文档、版本、片段（出处）。
-- 入库只接受 UTF-8 文本 / Markdown（≤ 1 MB），写入前过 sensitiveFindings（命中即拒绝），级别只允许 L0–L2（L3 拒绝）。
-- 上传新版本后旧版本退出检索（检索只看 kb_documents.current_version 对应的版本），旧版本仍可查看。
-- 原型期例外：kb_versions.content、kb_chunks.text、kb_chunks.heading 为明文 L2，只用合成数据，上线前改信封加密。
-- server（guling_app）读写；P1 的 kb_search 另需 guling_dataplane 只读授权（届时另写迁移）。

create table kb_documents (
  tenant_id uuid not null references tenants (id),
  id uuid not null default gen_random_uuid(),
  space_id uuid not null,
  title text not null check (length(title) between 1 and 200),
  level text not null check (level in ('L0', 'L1', 'L2')),
  status text not null default 'active' check (status in ('active', 'retired')),
  current_version integer not null default 1 check (current_version >= 1),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  retired_by uuid,
  retired_at timestamptz,
  primary key (tenant_id, id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, created_by) references members (tenant_id, id),
  foreign key (tenant_id, retired_by) references members (tenant_id, id),
  check ((status = 'retired') = (retired_at is not null))
);
create index kb_documents_space on kb_documents (tenant_id, space_id, status);
comment on table kb_documents is '规格 056：知识库文档（按空间）';
comment on column kb_documents.tenant_id is 'L1 加密:否 所属租户';
comment on column kb_documents.id is 'L1 加密:否 文档标识';
comment on column kb_documents.space_id is 'L1 加密:否 所属空间';
comment on column kb_documents.title is 'L1 加密:否 文档标题（成员填写；写入前过 sensitiveFindings，命中即拒绝）';
comment on column kb_documents.level is 'L1 加密:否 数据级别（L0–L2；L3 不允许入库）';
comment on column kb_documents.status is 'L1 加密:否 状态：active / retired（停用后不参与检索）';
comment on column kb_documents.current_version is 'L1 加密:否 当前版本号（只有当前版本参与检索）';
comment on column kb_documents.created_by is 'L1 加密:否 创建人';
comment on column kb_documents.created_at is 'L1 加密:否 创建时间';
comment on column kb_documents.updated_at is 'L1 加密:否 最后修改时间（新版本或停用）';
comment on column kb_documents.retired_by is 'L1 加密:否 停用人';
comment on column kb_documents.retired_at is 'L1 加密:否 停用时间';
alter table kb_documents enable row level security;
alter table kb_documents force row level security;
create policy tenant_isolation on kb_documents
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update on kb_documents to guling_app;

create table kb_versions (
  tenant_id uuid not null references tenants (id),
  id uuid not null default gen_random_uuid(),
  document_id uuid not null,
  version integer not null check (version >= 1),
  format text not null check (format in ('markdown', 'text')),
  content text not null check (octet_length(content) between 1 and 1000000),
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  bytes integer not null check (bytes between 1 and 1000000),
  chunk_count integer not null check (chunk_count between 1 and 2000),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, document_id, version),
  foreign key (tenant_id, document_id) references kb_documents (tenant_id, id),
  foreign key (tenant_id, created_by) references members (tenant_id, id)
);
comment on table kb_versions is '规格 056：知识库文档的版本（每次上传一行，不修改、不删除）';
comment on column kb_versions.tenant_id is 'L1 加密:否 所属租户';
comment on column kb_versions.id is 'L1 加密:否 版本标识';
comment on column kb_versions.document_id is 'L1 加密:否 所属文档';
comment on column kb_versions.version is 'L1 加密:否 版本号（从 1 递增）';
comment on column kb_versions.format is 'L1 加密:否 格式：markdown / text';
comment on column kb_versions.content is 'L2 加密:否 文档全文（换行统一为 LF；写入前过 sensitiveFindings）——原型期明文，只用合成数据，上线前改信封加密';
comment on column kb_versions.content_sha256 is 'L1 加密:否 全文 SHA-256（与当前版本相同则拒绝重复上传）';
comment on column kb_versions.bytes is 'L1 加密:否 全文 UTF-8 字节数';
comment on column kb_versions.chunk_count is 'L1 加密:否 片段数';
comment on column kb_versions.created_by is 'L1 加密:否 上传人';
comment on column kb_versions.created_at is 'L1 加密:否 上传时间';
alter table kb_versions enable row level security;
alter table kb_versions force row level security;
create policy tenant_isolation on kb_versions
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on kb_versions to guling_app;

create table kb_chunks (
  tenant_id uuid not null references tenants (id),
  version_id uuid not null,
  seq integer not null check (seq >= 1),
  text text not null check (length(text) between 1 and 4000),
  start_offset integer not null check (start_offset >= 0),
  end_offset integer not null,
  heading text check (length(heading) between 1 and 300),
  primary key (tenant_id, version_id, seq),
  foreign key (tenant_id, version_id) references kb_versions (tenant_id, id),
  check (end_offset > start_offset)
);
comment on table kb_chunks is '规格 056：知识库片段（按空行切段；每段带版本、段号、字符偏移与所在标题，即"出处"）';
comment on column kb_chunks.tenant_id is 'L1 加密:否 所属租户';
comment on column kb_chunks.version_id is 'L1 加密:否 所属版本';
comment on column kb_chunks.seq is 'L1 加密:否 段号（从 1 起）';
comment on column kb_chunks.text is 'L2 加密:否 片段正文（取自全文）——原型期明文，只用合成数据，上线前改信封加密';
comment on column kb_chunks.start_offset is 'L1 加密:否 片段在全文中的起始字符偏移（UTF-16 码元，含）';
comment on column kb_chunks.end_offset is 'L1 加密:否 片段在全文中的结束字符偏移（UTF-16 码元，不含）';
comment on column kb_chunks.heading is 'L2 加密:否 所在标题路径（Markdown 标题，以 › 连接；取自全文）——原型期明文，只用合成数据，上线前改信封加密';
alter table kb_chunks enable row level security;
alter table kb_chunks force row level security;
create policy tenant_isolation on kb_chunks
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on kb_chunks to guling_app;
