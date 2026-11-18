-- 0025：插件市场与供应链（规格 041，ADR-0047、ADR-0045 2026-11-18 注记）。
-- 平台表（平台市场的条目、版本与分块，包决定与请求，公共注册表记录，全局撤回清单，平台撤回请求，漏洞库导入记录）无 tenant_id、
-- 无 RLS，revoke all from public 且不授予任何角色：只经下方的定义者函数访问（ADR-0047"平台表"，先例 handle_key_fingerprints）。
-- 租户表（租户市场的条目、版本与分块，租户撤回清单，平台条目开放记录，阻断记录，安装记录）带 tenant_id 并强制 RLS。
-- 全部新函数 set search_path = pg_catalog, public, pg_temp，revoke execute from public 后只授予所列角色。
-- 删除权与下线（规格 032，步骤 5.3 暂停）：恢复时 member_erase 置空新表中的人员列（submitted_by 等以占位成员代替，版本行的不可变
-- 触发器届时只允许置换人员列）；下线登记表加入 market_entries、market_versions、market_archive_chunks、tenant_revoked_archives、
-- platform_entry_openings、platform_version_blocks、plugin_installs（delete）。

-- ── 平台表（无 tenant_id、无 RLS；不授予任何角色，只经下方定义者函数访问）──
create table platform_plugin_entries (
  id uuid primary key,
  package_name text not null check (package_name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' and length(package_name) <= 214),
  title text not null check (char_length(title) between 1 and 60),
  description text not null default '' check (char_length(description) <= 300),
  categories text[] not null default '{}' check (cardinality(categories) <= 8),
  labels text[] not null default '{}' check (cardinality(labels) <= 16),
  kind text not null default 'dsh' check (kind in ('dsh')),
  author_label text not null check (char_length(author_label) between 1 and 80),
  source text not null check (source in ('guling', 'promotion')),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  status text not null default 'active' check (status in ('active', 'retired')),
  unique (package_name)
);
comment on column platform_plugin_entries.id is 'L1 加密:否 条目标识';
comment on column platform_plugin_entries.package_name is 'L1 加密:否 根包名（npm 包名）';
comment on column platform_plugin_entries.title is 'L1 加密:否 标题（写入前经敏感数据检测）';
comment on column platform_plugin_entries.description is 'L1 加密:否 说明（写入前经敏感数据检测）';
comment on column platform_plugin_entries.categories is 'L1 加密:否 分类（≤ 8）';
comment on column platform_plugin_entries.labels is 'L1 加密:否 标签（≤ 16）';
comment on column platform_plugin_entries.kind is 'L1 加密:否 条目类别（9.3 只有 dsh；data 随 9.6）';
comment on column platform_plugin_entries.author_label is 'L1 加密:否 作者标注（晋升且中性标注时为"租户提交"）';
comment on column platform_plugin_entries.source is 'L1 加密:否 来源：guling（平台导入）/ promotion（租户晋升）';
comment on column platform_plugin_entries.created_by is 'L1 加密:否 建立者';
comment on column platform_plugin_entries.created_at is 'L1 加密:否 建立时间';
comment on column platform_plugin_entries.status is 'L1 加密:否 active / retired';
revoke all on platform_plugin_entries from public;

create table platform_plugin_versions (
  id uuid primary key,
  entry_id uuid not null references platform_plugin_entries (id),
  version text check (version ~ '^[0-9A-Za-z.+-]{1,64}$'),
  archive_sha256 bytea not null check (octet_length(archive_sha256) = 32),
  archive_bytes integer not null check (archive_bytes between 1 and 67108864),
  state text not null default 'checking' check (state in ('checking', 'rejected', 'needs-decision', 'pending-review', 'returned', 'published', 'withdrawn', 'revoked')),
  reject_code text check (reject_code ~ '^[a-z][a-z0-9-]{1,48}$'),
  install_suspended boolean not null default false,
  submitted_by uuid not null,
  reviewer_id uuid,
  decided_by uuid,
  decided_at timestamptz,
  intake jsonb check (intake is null or (jsonb_typeof(intake) = 'object' and octet_length(intake::text) <= 2097152)),
  files jsonb check (files is null or (jsonb_typeof(files) = 'array' and octet_length(files::text) <= 8388608)),
  packages jsonb check (packages is null or jsonb_typeof(packages) = 'array'),
  sbom_sha256 bytea check (octet_length(sbom_sha256) = 32),
  vulndb_import_id uuid,
  executable_static boolean,
  has_skills boolean,
  skills jsonb check (skills is null or jsonb_typeof(skills) = 'array'),
  categories_detected text[] not null default '{}',
  reference_rows jsonb check (reference_rows is null or jsonb_typeof(reference_rows) = 'object'),
  mcp_servers jsonb check (mcp_servers is null or jsonb_typeof(mcp_servers) = 'array'),
  kernel_versions text[] not null default '{}',
  readme text check (octet_length(readme) <= 65536),
  icon bytea check (octet_length(icon) <= 262144),
  icon_type text check (icon_type in ('png', 'svg')),
  decision_comment text check (char_length(decision_comment) between 1 and 500),
  withdrawn_reason text check (char_length(withdrawn_reason) between 1 and 200),
  withdrawn_by uuid,
  withdrawn_at timestamptz,
  revoked_at timestamptz,
  intake_started_at timestamptz,
  intake_attempts smallint not null default 0 check (intake_attempts between 0 and 2),
  created_at timestamptz not null default now(),
  published_at timestamptz,
  source_tenant_id uuid,
  source_version_id uuid,
  source_submitted_by uuid,
  consent_by uuid,
  consent_at timestamptz,
  attribution text check (attribution in ('neutral', 'tenant')),
  unique (archive_sha256),
  check (reviewer_id is null or reviewer_id <> submitted_by),
  check ((state = 'rejected') = (reject_code is not null)),
  check (reviewer_id is distinct from consent_by and reviewer_id is distinct from source_submitted_by)
);
comment on column platform_plugin_versions.id is 'L1 加密:否 版本标识';
comment on column platform_plugin_versions.entry_id is 'L1 加密:否 所属平台条目';
comment on column platform_plugin_versions.version is 'L1 加密:否 根包版本号（manifest.root 的版本，入库后写入）';
comment on column platform_plugin_versions.archive_sha256 is 'L1 加密:否 归档 SHA-256（内容寻址，不可变）';
comment on column platform_plugin_versions.archive_bytes is 'L1 加密:否 归档字节数（≤ 64 MiB）';
comment on column platform_plugin_versions.state is 'L1 加密:否 状态（状态机由 market_version_state_guard 锁定）';
comment on column platform_plugin_versions.reject_code is 'L1 加密:否 拒绝原因码（只在 rejected）';
comment on column platform_plugin_versions.install_suspended is 'L1 加密:否 暂停安装（依赖的包决定被撤销或过期）';
comment on column platform_plugin_versions.submitted_by is 'L1 加密:否 提交者';
comment on column platform_plugin_versions.reviewer_id is 'L1 加密:否 被分配的审核人（不得是提交者）';
comment on column platform_plugin_versions.decided_by is 'L1 加密:否 决定人';
comment on column platform_plugin_versions.decided_at is 'L1 加密:否 决定时间';
comment on column platform_plugin_versions.intake is 'L1 加密:否 入库报告摘要（不含命中文本，≤ 2 MiB）';
comment on column platform_plugin_versions.files is 'L1 加密:否 文件清单（路径命中以占位，≤ 8 MiB）';
comment on column platform_plugin_versions.packages is 'L1 加密:否 包清单：三元组、文件名、偏移、长度、hasInstallScript、依赖说明、package.json 子集';
comment on column platform_plugin_versions.sbom_sha256 is 'L1 加密:否 漏洞扫描输入 SBOM 的 SHA-256';
comment on column platform_plugin_versions.vulndb_import_id is 'L1 加密:否 扫描所用的漏洞库导入记录';
comment on column platform_plugin_versions.executable_static is 'L1 加密:否 静态分类：含可执行内容';
comment on column platform_plugin_versions.has_skills is 'L1 加密:否 含 skill';
comment on column platform_plugin_versions.skills is 'L1 加密:否 skill 清单（名、描述）';
comment on column platform_plugin_versions.categories_detected is 'L1 加密:否 内容类别（host-code、mcp、skill、preset、browser-module、native）';
comment on column platform_plugin_versions.reference_rows is 'L1 加密:否 参考行（一致性数据，非审核依据；按内核版本与策略）';
comment on column platform_plugin_versions.mcp_servers is 'L1 加密:否 参考准备记录的 MCP 服务器定义（9.6 钩子）';
comment on column platform_plugin_versions.kernel_versions is 'L1 加密:否 兼容的内核版本';
comment on column platform_plugin_versions.readme is 'L1 加密:否 净化后的详细介绍（≤ 64 KiB）';
comment on column platform_plugin_versions.icon is 'L1 加密:否 图标（≤ 256 KiB）';
comment on column platform_plugin_versions.icon_type is 'L1 加密:否 图标类型';
comment on column platform_plugin_versions.decision_comment is 'L2 加密:否 退回意见（写入前经敏感数据检测）';
comment on column platform_plugin_versions.withdrawn_reason is 'L2 加密:否 撤回原因（写入前经敏感数据检测）';
comment on column platform_plugin_versions.withdrawn_by is 'L1 加密:否 撤回人';
comment on column platform_plugin_versions.withdrawn_at is 'L1 加密:否 撤回时间';
comment on column platform_plugin_versions.revoked_at is 'L1 加密:否 安全撤回时间';
comment on column platform_plugin_versions.intake_started_at is 'L1 加密:否 本次入库开始时间（领取时写入）';
comment on column platform_plugin_versions.intake_attempts is 'L1 加密:否 本次进入 checking 后的入库尝试次数（≤ 2）';
comment on column platform_plugin_versions.created_at is 'L1 加密:否 提交时间';
comment on column platform_plugin_versions.published_at is 'L1 加密:否 发布时间';
comment on column platform_plugin_versions.source_tenant_id is 'L1 加密:否 晋升来源租户（只对平台管理员可见）';
comment on column platform_plugin_versions.source_version_id is 'L1 加密:否 晋升来源版本';
comment on column platform_plugin_versions.source_submitted_by is 'L1 加密:否 来源版本的原提交者（不得审核）';
comment on column platform_plugin_versions.consent_by is 'L1 加密:否 签署晋升同意的租户管理员（不得审核）';
comment on column platform_plugin_versions.consent_at is 'L1 加密:否 签署时间';
comment on column platform_plugin_versions.attribution is 'L1 加密:否 晋升的作者标注形式';
revoke all on platform_plugin_versions from public;

create unique index platform_plugin_versions_live_version on platform_plugin_versions (entry_id, version) where version is not null and state not in ('rejected', 'returned');

create table platform_archive_chunks (
  archive_sha256 bytea not null check (octet_length(archive_sha256) = 32),
  seq smallint not null check (seq between 0 and 63),
  data bytea not null check (octet_length(data) between 1 and 1048576),
  primary key (archive_sha256, seq)
);
comment on column platform_archive_chunks.archive_sha256 is 'L1 加密:否 归档 SHA-256';
comment on column platform_archive_chunks.seq is 'L1 加密:否 分块序号';
comment on column platform_archive_chunks.data is 'L2 加密:否 归档分块（插件代码；入库扫描保证不含敏感数据）';
revoke all on platform_archive_chunks from public;

create table plugin_package_decisions (
  id uuid primary key,
  kind text not null check (kind in ('sensitive-exemption', 'vuln-acceptance', 'build-approval')),
  name text not null check (name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' and length(name) <= 214),
  version text not null check (version ~ '^[0-9A-Za-z.+-]{1,64}$'),
  integrity text not null check (integrity ~ '^sha512-[A-Za-z0-9+/]{86}==$'),
  detail jsonb not null check (jsonb_typeof(detail) = 'object' and octet_length(detail::text) <= 1048576),
  detail_sha256 bytea not null check (octet_length(detail_sha256) = 32),
  reason text not null check (char_length(reason) between 1 and 500),
  compensating_control text check (char_length(compensating_control) between 1 and 500),
  severity text check (severity in ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL', 'UNKNOWN')),
  expires_at timestamptz,
  decided_by uuid not null,
  decided_at timestamptz not null default now(),
  second_approver uuid,
  second_approved_at timestamptz,
  revoked_by uuid,
  revoked_at timestamptz,
  lapsed_at timestamptz,
  check (kind <> 'vuln-acceptance' or (compensating_control is not null and expires_at is not null and severity is not null and expires_at <= decided_at + interval '90 days')),
  check (second_approver is null or second_approver <> decided_by),
  check ((second_approver is null) = (second_approved_at is null))
);
comment on column plugin_package_decisions.id is 'L1 加密:否 决定标识';
comment on column plugin_package_decisions.kind is 'L1 加密:否 决定类别';
comment on column plugin_package_decisions.name is 'L1 加密:否 包名';
comment on column plugin_package_decisions.version is 'L1 加密:否 包版本';
comment on column plugin_package_decisions.integrity is 'L1 加密:否 完整性值';
comment on column plugin_package_decisions.detail is 'L1 加密:否 豁免：命中清单（位置、规则、次数）；漏洞：编号与级别；构建：脚本键';
comment on column plugin_package_decisions.detail_sha256 is 'L1 加密:否 detail 规范 JSON 的 SHA-256';
comment on column plugin_package_decisions.reason is 'L2 加密:否 理由（写入前经敏感数据检测）';
comment on column plugin_package_decisions.compensating_control is 'L2 加密:否 补偿控制（漏洞接受必填，写入前经敏感数据检测）';
comment on column plugin_package_decisions.severity is 'L1 加密:否 漏洞级别（漏洞接受必填）';
comment on column plugin_package_decisions.expires_at is 'L1 加密:否 到期时间（漏洞接受必填，≤ 决定时间 + 90 天）';
comment on column plugin_package_decisions.decided_by is 'L1 加密:否 决定人（平台管理员）';
comment on column plugin_package_decisions.decided_at is 'L1 加密:否 决定时间';
comment on column plugin_package_decisions.second_approver is 'L1 加密:否 第二确认人（严重漏洞必填，不得等于决定人）';
comment on column plugin_package_decisions.second_approved_at is 'L1 加密:否 第二确认时间';
comment on column plugin_package_decisions.revoked_by is 'L1 加密:否 撤销人';
comment on column plugin_package_decisions.revoked_at is 'L1 加密:否 撤销时间';
comment on column plugin_package_decisions.lapsed_at is 'L1 加密:否 过期处理时间（定时任务暂停依赖它的版本后写入）';
revoke all on plugin_package_decisions from public;

create unique index plugin_package_decisions_live on plugin_package_decisions (kind, name, version, integrity, detail_sha256) where revoked_at is null;

create table plugin_package_requests (
  kind text not null check (kind in ('sensitive-exemption', 'vuln-acceptance', 'build-approval')),
  name text not null check (name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' and length(name) <= 214),
  version text not null check (version ~ '^[0-9A-Za-z.+-]{1,64}$'),
  integrity text not null check (integrity ~ '^sha512-[A-Za-z0-9+/]{86}==$'),
  detail jsonb not null check (jsonb_typeof(detail) = 'object' and octet_length(detail::text) <= 1048576),
  detail_sha256 bytea not null check (octet_length(detail_sha256) = 32),
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  count integer not null default 1 check (count >= 1),
  primary key (kind, name, version, integrity, detail_sha256)
);
comment on column plugin_package_requests.kind is 'L1 加密:否 决定类别';
comment on column plugin_package_requests.name is 'L1 加密:否 包名';
comment on column plugin_package_requests.version is 'L1 加密:否 包版本';
comment on column plugin_package_requests.integrity is 'L1 加密:否 完整性值';
comment on column plugin_package_requests.detail is 'L1 加密:否 请求内容（命中的规则、位置与次数；漏洞编号与级别；脚本键）';
comment on column plugin_package_requests.detail_sha256 is 'L1 加密:否 detail 的 SHA-256';
comment on column plugin_package_requests.first_at is 'L1 加密:否 首次请求';
comment on column plugin_package_requests.last_at is 'L1 加密:否 最近请求';
comment on column plugin_package_requests.count is 'L1 加密:否 请求次数';
revoke all on plugin_package_requests from public;

create table public_registry_records (
  name text not null check (name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' and length(name) <= 214),
  version text not null check (version ~ '^[0-9A-Za-z.+-]{1,64}$'),
  integrity text not null check (integrity ~ '^sha512-[A-Za-z0-9+/]{86}==$'),
  registry text not null check (char_length(registry) between 1 and 200),
  imported_by uuid not null,
  imported_at timestamptz not null default now(),
  primary key (name, version)
);
comment on column public_registry_records.name is 'L1 加密:否 包名';
comment on column public_registry_records.version is 'L1 加密:否 包版本';
comment on column public_registry_records.integrity is 'L1 加密:否 完整性值';
comment on column public_registry_records.registry is 'L1 加密:否 来源注册表';
comment on column public_registry_records.imported_by is 'L1 加密:否 导入人（平台管理员）';
comment on column public_registry_records.imported_at is 'L1 加密:否 导入时间';
revoke all on public_registry_records from public;

create table revoked_archives (
  archive_sha256 bytea primary key check (octet_length(archive_sha256) = 32),
  version_id uuid,
  revoked_by uuid not null,
  revoked_at timestamptz not null default now(),
  reason_sha256 bytea not null check (octet_length(reason_sha256) = 32),
  cleared_at timestamptz
);
comment on column revoked_archives.archive_sha256 is 'L1 加密:否 被平台撤回的归档杂凑（全局）';
comment on column revoked_archives.version_id is 'L1 加密:否 撤回的平台版本（只登记全局清单时为空）';
comment on column revoked_archives.revoked_by is 'L1 加密:否 撤回人';
comment on column revoked_archives.revoked_at is 'L1 加密:否 撤回时间';
comment on column revoked_archives.reason_sha256 is 'L1 加密:否 撤回原因的 SHA-256';
comment on column revoked_archives.cleared_at is 'L1 加密:否 定位不到任何实例的时间（重扫写入）';
revoke all on revoked_archives from public;

create table platform_revocation_requests (
  archive_sha256 bytea primary key check (octet_length(archive_sha256) = 32),
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  count integer not null default 1 check (count >= 1),
  resolved_at timestamptz,
  resolved_by uuid
);
comment on column platform_revocation_requests.archive_sha256 is 'L1 加密:否 租户撤回登记的归档杂凑（不含租户信息）';
comment on column platform_revocation_requests.first_at is 'L1 加密:否 首次登记';
comment on column platform_revocation_requests.last_at is 'L1 加密:否 最近登记';
comment on column platform_revocation_requests.count is 'L1 加密:否 登记次数';
comment on column platform_revocation_requests.resolved_at is 'L1 加密:否 处理时间';
comment on column platform_revocation_requests.resolved_by is 'L1 加密:否 处理人';
revoke all on platform_revocation_requests from public;

create table vulndb_imports (
  id uuid primary key,
  digest bytea not null check (octet_length(digest) = 32),
  updated_at_db timestamptz not null,
  imported_by uuid not null,
  imported_at timestamptz not null default now()
);
comment on column vulndb_imports.id is 'L1 加密:否 导入标识';
comment on column vulndb_imports.digest is 'L1 加密:否 漏洞库 trivy.db 的 SHA-256';
comment on column vulndb_imports.updated_at_db is 'L1 加密:否 漏洞库 metadata.json 的 UpdatedAt';
comment on column vulndb_imports.imported_by is 'L1 加密:否 导入人（平台管理员）';
comment on column vulndb_imports.imported_at is 'L1 加密:否 导入时间（年龄以此记录为准）';
revoke all on vulndb_imports from public;

-- ── 租户表（带 tenant_id，启用并强制 RLS）──────────────────────
create table market_entries (
  id uuid primary key,
  tenant_id uuid not null references tenants (id),
  package_name text not null check (package_name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' and length(package_name) <= 214),
  title text not null check (char_length(title) between 1 and 60),
  description text not null default '' check (char_length(description) <= 300),
  categories text[] not null default '{}' check (cardinality(categories) <= 8),
  labels text[] not null default '{}' check (cardinality(labels) <= 16),
  kind text not null default 'dsh' check (kind in ('dsh')),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  status text not null default 'active' check (status in ('active', 'retired')),
  unique (tenant_id, id),
  unique (tenant_id, package_name),
  foreign key (tenant_id, created_by) references members (tenant_id, id)
);
comment on column market_entries.id is 'L1 加密:否 条目标识';
comment on column market_entries.tenant_id is 'L1 加密:否 所属租户';
comment on column market_entries.package_name is 'L1 加密:否 根包名（npm 包名）';
comment on column market_entries.title is 'L1 加密:否 标题（写入前经敏感数据检测）';
comment on column market_entries.description is 'L1 加密:否 说明（写入前经敏感数据检测）';
comment on column market_entries.categories is 'L1 加密:否 分类（≤ 8）';
comment on column market_entries.labels is 'L1 加密:否 标签（≤ 16）';
comment on column market_entries.kind is 'L1 加密:否 条目类别（9.3 只有 dsh；data 随 9.6）';
comment on column market_entries.created_by is 'L1 加密:否 建立者';
comment on column market_entries.created_at is 'L1 加密:否 建立时间';
comment on column market_entries.status is 'L1 加密:否 active / retired';
alter table market_entries enable row level security;
alter table market_entries force row level security;
create policy tenant_isolation on market_entries
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table market_versions (
  id uuid primary key,
  tenant_id uuid not null,
  entry_id uuid not null,
  version text check (version ~ '^[0-9A-Za-z.+-]{1,64}$'),
  archive_sha256 bytea not null check (octet_length(archive_sha256) = 32),
  archive_bytes integer not null check (archive_bytes between 1 and 67108864),
  state text not null default 'checking' check (state in ('checking', 'rejected', 'needs-decision', 'pending-review', 'returned', 'published', 'withdrawn', 'revoked')),
  reject_code text check (reject_code ~ '^[a-z][a-z0-9-]{1,48}$'),
  install_suspended boolean not null default false,
  submitted_by uuid not null,
  reviewer_id uuid,
  decided_by uuid,
  decided_at timestamptz,
  intake jsonb check (intake is null or (jsonb_typeof(intake) = 'object' and octet_length(intake::text) <= 2097152)),
  files jsonb check (files is null or (jsonb_typeof(files) = 'array' and octet_length(files::text) <= 8388608)),
  packages jsonb check (packages is null or jsonb_typeof(packages) = 'array'),
  sbom_sha256 bytea check (octet_length(sbom_sha256) = 32),
  vulndb_import_id uuid,
  executable_static boolean,
  has_skills boolean,
  skills jsonb check (skills is null or jsonb_typeof(skills) = 'array'),
  categories_detected text[] not null default '{}',
  reference_rows jsonb check (reference_rows is null or jsonb_typeof(reference_rows) = 'object'),
  mcp_servers jsonb check (mcp_servers is null or jsonb_typeof(mcp_servers) = 'array'),
  kernel_versions text[] not null default '{}',
  readme text check (octet_length(readme) <= 65536),
  icon bytea check (octet_length(icon) <= 262144),
  icon_type text check (icon_type in ('png', 'svg')),
  decision_comment text check (char_length(decision_comment) between 1 and 500),
  withdrawn_reason text check (char_length(withdrawn_reason) between 1 and 200),
  withdrawn_by uuid,
  withdrawn_at timestamptz,
  revoked_at timestamptz,
  intake_started_at timestamptz,
  intake_attempts smallint not null default 0 check (intake_attempts between 0 and 2),
  created_at timestamptz not null default now(),
  published_at timestamptz,
  promoted_version_id uuid,
  fallback_review boolean not null default false,
  unique (tenant_id, id),
  unique (tenant_id, archive_sha256),
  foreign key (tenant_id, entry_id) references market_entries (tenant_id, id),
  foreign key (tenant_id, submitted_by) references members (tenant_id, id),
  check (reviewer_id is null or reviewer_id <> submitted_by),
  check ((state = 'rejected') = (reject_code is not null))
);
comment on column market_versions.id is 'L1 加密:否 版本标识';
comment on column market_versions.tenant_id is 'L1 加密:否 所属租户';
comment on column market_versions.entry_id is 'L1 加密:否 所属条目';
comment on column market_versions.version is 'L1 加密:否 根包版本号（manifest.root 的版本，入库后写入）';
comment on column market_versions.archive_sha256 is 'L1 加密:否 归档 SHA-256（内容寻址，不可变）';
comment on column market_versions.archive_bytes is 'L1 加密:否 归档字节数（≤ 64 MiB）';
comment on column market_versions.state is 'L1 加密:否 状态（状态机由 market_version_state_guard 锁定）';
comment on column market_versions.reject_code is 'L1 加密:否 拒绝原因码（只在 rejected）';
comment on column market_versions.install_suspended is 'L1 加密:否 暂停安装（依赖的包决定被撤销或过期）';
comment on column market_versions.submitted_by is 'L1 加密:否 提交者';
comment on column market_versions.reviewer_id is 'L1 加密:否 被分配的审核人（不得是提交者）';
comment on column market_versions.decided_by is 'L1 加密:否 决定人';
comment on column market_versions.decided_at is 'L1 加密:否 决定时间';
comment on column market_versions.intake is 'L1 加密:否 入库报告摘要（不含命中文本，≤ 2 MiB）';
comment on column market_versions.files is 'L1 加密:否 文件清单（路径命中以占位，≤ 8 MiB）';
comment on column market_versions.packages is 'L1 加密:否 包清单：三元组、文件名、偏移、长度、hasInstallScript、依赖说明、package.json 子集';
comment on column market_versions.sbom_sha256 is 'L1 加密:否 漏洞扫描输入 SBOM 的 SHA-256';
comment on column market_versions.vulndb_import_id is 'L1 加密:否 扫描所用的漏洞库导入记录';
comment on column market_versions.executable_static is 'L1 加密:否 静态分类：含可执行内容';
comment on column market_versions.has_skills is 'L1 加密:否 含 skill';
comment on column market_versions.skills is 'L1 加密:否 skill 清单（名、描述）';
comment on column market_versions.categories_detected is 'L1 加密:否 内容类别（host-code、mcp、skill、preset、browser-module、native）';
comment on column market_versions.reference_rows is 'L1 加密:否 参考行（一致性数据，非审核依据；按内核版本与策略）';
comment on column market_versions.mcp_servers is 'L1 加密:否 参考准备记录的 MCP 服务器定义（9.6 钩子）';
comment on column market_versions.kernel_versions is 'L1 加密:否 兼容的内核版本';
comment on column market_versions.readme is 'L1 加密:否 净化后的详细介绍（≤ 64 KiB）';
comment on column market_versions.icon is 'L1 加密:否 图标（≤ 256 KiB）';
comment on column market_versions.icon_type is 'L1 加密:否 图标类型';
comment on column market_versions.decision_comment is 'L2 加密:否 退回意见（写入前经敏感数据检测）';
comment on column market_versions.withdrawn_reason is 'L2 加密:否 撤回原因（写入前经敏感数据检测）';
comment on column market_versions.withdrawn_by is 'L1 加密:否 撤回人';
comment on column market_versions.withdrawn_at is 'L1 加密:否 撤回时间';
comment on column market_versions.revoked_at is 'L1 加密:否 安全撤回时间';
comment on column market_versions.intake_started_at is 'L1 加密:否 本次入库开始时间（领取时写入）';
comment on column market_versions.intake_attempts is 'L1 加密:否 本次进入 checking 后的入库尝试次数（≤ 2）';
comment on column market_versions.created_at is 'L1 加密:否 提交时间';
comment on column market_versions.published_at is 'L1 加密:否 发布时间';
comment on column market_versions.promoted_version_id is 'L1 加密:否 晋升后对应的平台版本';
comment on column market_versions.fallback_review is 'L1 加密:否 审核人是兜底的平台管理员（本租户没有其他合格的租户管理员）';
alter table market_versions enable row level security;
alter table market_versions force row level security;
create policy tenant_isolation on market_versions
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create unique index market_versions_live_version on market_versions (tenant_id, entry_id, version) where version is not null and state not in ('rejected', 'returned');
create index market_versions_state on market_versions (state) where state = 'checking';

create table market_archive_chunks (
  tenant_id uuid not null,
  archive_sha256 bytea not null check (octet_length(archive_sha256) = 32),
  seq smallint not null check (seq between 0 and 63),
  data bytea not null check (octet_length(data) between 1 and 1048576),
  primary key (tenant_id, archive_sha256, seq),
  foreign key (tenant_id, archive_sha256) references market_versions (tenant_id, archive_sha256)
);
comment on column market_archive_chunks.tenant_id is 'L1 加密:否 所属租户';
comment on column market_archive_chunks.archive_sha256 is 'L1 加密:否 归档 SHA-256';
comment on column market_archive_chunks.seq is 'L1 加密:否 分块序号';
comment on column market_archive_chunks.data is 'L2 加密:否 归档分块（插件代码；入库扫描保证不含敏感数据）';
alter table market_archive_chunks enable row level security;
alter table market_archive_chunks force row level security;
create policy tenant_isolation on market_archive_chunks
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table tenant_revoked_archives (
  tenant_id uuid not null,
  archive_sha256 bytea not null check (octet_length(archive_sha256) = 32),
  version_id uuid not null,
  revoked_by uuid not null,
  revoked_at timestamptz not null default now(),
  cleared_at timestamptz,
  primary key (tenant_id, archive_sha256),
  foreign key (tenant_id, version_id) references market_versions (tenant_id, id),
  foreign key (tenant_id, revoked_by) references members (tenant_id, id)
);
comment on column tenant_revoked_archives.tenant_id is 'L1 加密:否 所属租户';
comment on column tenant_revoked_archives.archive_sha256 is 'L1 加密:否 本租户撤回的归档杂凑';
comment on column tenant_revoked_archives.version_id is 'L1 加密:否 撤回的租户版本';
comment on column tenant_revoked_archives.revoked_by is 'L1 加密:否 撤回人';
comment on column tenant_revoked_archives.revoked_at is 'L1 加密:否 撤回时间';
comment on column tenant_revoked_archives.cleared_at is 'L1 加密:否 定位不到任何实例的时间';
alter table tenant_revoked_archives enable row level security;
alter table tenant_revoked_archives force row level security;
create policy tenant_isolation on tenant_revoked_archives
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table platform_entry_openings (
  id uuid primary key,
  tenant_id uuid not null,
  entry_id uuid,
  opened_by uuid not null,
  opened_at timestamptz not null default now(),
  unique nulls not distinct (tenant_id, entry_id),
  foreign key (tenant_id, opened_by) references members (tenant_id, id)
);
comment on column platform_entry_openings.id is 'L1 加密:否 开放记录标识';
comment on column platform_entry_openings.tenant_id is 'L1 加密:否 所属租户';
comment on column platform_entry_openings.entry_id is 'L1 加密:否 开放的平台条目（空 = 开放全部；存在性由定义者触发器核对）';
comment on column platform_entry_openings.opened_by is 'L1 加密:否 开放人（租户管理员）';
comment on column platform_entry_openings.opened_at is 'L1 加密:否 开放时间';
alter table platform_entry_openings enable row level security;
alter table platform_entry_openings force row level security;
create policy tenant_isolation on platform_entry_openings
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table platform_version_blocks (
  tenant_id uuid not null references tenants (id),
  version_id uuid not null,
  conflicts text[] not null check (cardinality(conflicts) between 1 and 2000),
  created_at timestamptz not null default now(),
  primary key (tenant_id, version_id)
);
comment on column platform_version_blocks.tenant_id is 'L1 加密:否 所属租户';
comment on column platform_version_blocks.version_id is 'L1 加密:否 在本租户中被阻断的平台版本';
comment on column platform_version_blocks.conflicts is 'L1 加密:否 冲突的 name@version（不含对方来源）';
comment on column platform_version_blocks.created_at is 'L1 加密:否 阻断时间';
alter table platform_version_blocks enable row level security;
alter table platform_version_blocks force row level security;
create policy tenant_isolation on platform_version_blocks
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table plugin_installs (
  id uuid primary key,
  tenant_id uuid not null,
  kind text not null check (kind in ('install', 'disable')),
  scope text not null check (scope in ('tenant', 'space', 'member')),
  space_id uuid,
  member_id uuid,
  source text check (source in ('platform', 'tenant')),
  entry_id uuid,
  package_name text not null check (package_name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' and length(package_name) <= 214),
  version_id uuid,
  archive_sha256 bytea check (octet_length(archive_sha256) = 32),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_by uuid,
  updated_at timestamptz,
  unique (tenant_id, id),
  unique nulls not distinct (tenant_id, kind, scope, space_id, member_id, package_name),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, created_by) references members (tenant_id, id),
  foreign key (tenant_id, updated_by) references members (tenant_id, id),
  check ((scope = 'tenant' and space_id is null and member_id is null) or (scope = 'space' and space_id is not null and member_id is null) or (scope = 'member' and space_id is null and member_id is not null)),
  check (scope <> 'member' or member_id = created_by),
  check ((kind = 'install') = (source is not null and entry_id is not null and version_id is not null and archive_sha256 is not null)),
  check (kind = 'install' or (source is null and entry_id is null and version_id is null and archive_sha256 is null))
);
comment on column plugin_installs.id is 'L1 加密:否 安装记录标识';
comment on column plugin_installs.tenant_id is 'L1 加密:否 所属租户';
comment on column plugin_installs.kind is 'L1 加密:否 install（安装）/ disable（空间禁用或成员停用）';
comment on column plugin_installs.scope is 'L1 加密:否 范围';
comment on column plugin_installs.space_id is 'L1 加密:否 空间（space 范围）';
comment on column plugin_installs.member_id is 'L1 加密:否 成员（member 范围，恒为建立者）';
comment on column plugin_installs.source is 'L1 加密:否 来源市场（install）';
comment on column plugin_installs.entry_id is 'L1 加密:否 条目（install）';
comment on column plugin_installs.package_name is 'L1 加密:否 根包名';
comment on column plugin_installs.version_id is 'L1 加密:否 固定的版本（install）';
comment on column plugin_installs.archive_sha256 is 'L1 加密:否 固定的归档杂凑（install，等于版本行）';
comment on column plugin_installs.created_by is 'L1 加密:否 建立者';
comment on column plugin_installs.created_at is 'L1 加密:否 建立时间';
comment on column plugin_installs.updated_by is 'L1 加密:否 最近更新者';
comment on column plugin_installs.updated_at is 'L1 加密:否 最近更新时间';
alter table plugin_installs enable row level security;
alter table plugin_installs force row level security;
create policy tenant_isolation on plugin_installs
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create index plugin_installs_sha on plugin_installs (archive_sha256) where archive_sha256 is not null;
-- ── 状态机与不可变（租户与平台版本共用函数体）──────────────────────
create function market_version_state_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  ok boolean;
begin
  if tg_op = 'DELETE' then
    raise exception 'market versions cannot be deleted' using errcode = 'P0001';
  end if;
  if new.id <> old.id or new.archive_sha256 <> old.archive_sha256 or new.archive_bytes <> old.archive_bytes or new.entry_id <> old.entry_id
     or new.submitted_by <> old.submitted_by or new.created_at <> old.created_at then
    raise exception 'market version identity is immutable' using errcode = 'P0001';
  end if;
  if new.state <> old.state then
    ok := case old.state
      when 'checking' then new.state in ('pending-review', 'needs-decision', 'rejected')
      when 'needs-decision' then new.state = 'checking'
      when 'rejected' then new.state = 'checking'
        and old.reject_code in ('vulndb-unavailable', 'intake-timeout', 'intake-crash', 'reference-failed', 'intake-unavailable')
      when 'pending-review' then new.state in ('published', 'returned')
      when 'published' then new.state in ('withdrawn', 'revoked')
      when 'withdrawn' then new.state = 'revoked'
      else false
    end;
    if not ok then
      raise exception 'state-conflict' using errcode = 'P0001', detail = old.state || ' -> ' || new.state;
    end if;
    if new.state = 'pending-review' and new.reviewer_id is null then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
    -- The decision is the assigned reviewer's (spec 041 AC12): the database refuses any other decider.
    if new.state in ('published', 'returned') and (new.decided_by is null or new.decided_by is distinct from old.reviewer_id) then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
  end if;
  if old.state in ('published', 'withdrawn', 'revoked')
     and (new.version, new.packages, new.files, new.intake, new.kernel_versions, new.reference_rows, new.mcp_servers, new.readme, new.icon,
          new.icon_type, new.skills, new.executable_static, new.has_skills, new.categories_detected, new.sbom_sha256, new.vulndb_import_id,
          new.reviewer_id, new.decided_by, new.decided_at, new.published_at, new.decision_comment)
       is distinct from
         (old.version, old.packages, old.files, old.intake, old.kernel_versions, old.reference_rows, old.mcp_servers, old.readme, old.icon,
          old.icon_type, old.skills, old.executable_static, old.has_skills, old.categories_detected, old.sbom_sha256, old.vulndb_import_id,
          old.reviewer_id, old.decided_by, old.decided_at, old.published_at, old.decision_comment) then
    raise exception 'published market versions are immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function market_version_state_guard() from public;
create trigger market_version_state_guard before update or delete on market_versions for each row execute function market_version_state_guard();
create trigger market_version_state_guard before update or delete on platform_plugin_versions for each row execute function market_version_state_guard();

create function market_chunks_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'archive chunks are immutable' using errcode = 'P0001';
end
$$;
revoke execute on function market_chunks_immutable() from public;
create trigger market_chunks_immutable before update on market_archive_chunks for each row execute function market_chunks_immutable();
create trigger market_chunks_immutable before update on platform_archive_chunks for each row execute function market_chunks_immutable();

-- ── 内部辅助（不授予任何角色）──────────────────────────────────────
create function market_app_tenant() returns uuid
language plpgsql stable set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
begin
  if t is null then
    raise exception 'tenant context required' using errcode = '42501';
  end if;
  return t;
end
$$;
revoke execute on function market_app_tenant() from public;

create function market_is_platform_admin(p_member uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select m.platform_admin and m.status = 'active' and t.status = 'active'
                   from public.members m join public.tenants t on t.id = m.tenant_id where m.id = p_member), false)
$$;
revoke execute on function market_is_platform_admin(uuid) from public;

create function market_require_platform_admin(p_actor uuid) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_actor is null or not public.market_is_platform_admin(p_actor) then
    raise exception 'not a platform admin' using errcode = '42501';
  end if;
end
$$;
revoke execute on function market_require_platform_admin(uuid) from public;

create function market_is_tenant_admin(p_tenant uuid, p_member uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from public.members m where m.tenant_id = p_tenant and m.id = p_member and m.status = 'active'
                 and 'tenant_admin' = any(m.tenant_roles))
$$;
revoke execute on function market_is_tenant_admin(uuid, uuid) from public;

-- Comparison set (spec 041 AC6): the triples of versions in these states.
create function market_cmp_state(p_state text) returns boolean
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$ select p_state in ('pending-review', 'needs-decision', 'published', 'withdrawn', 'revoked') $$;
revoke execute on function market_cmp_state(text) from public;

-- A platform version is visible to a tenant: entry opened (or all opened) and no block row for the tenant.
create function market_platform_version_open(p_tenant uuid, p_entry uuid, p_version uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from public.platform_plugin_entries e where e.id = p_entry and e.status = 'active')
     and exists (select 1 from public.platform_entry_openings o where o.tenant_id = p_tenant and (o.entry_id = p_entry or o.entry_id is null))
     and not exists (select 1 from public.platform_version_blocks b where b.tenant_id = p_tenant and b.version_id = p_version)
$$;
revoke execute on function market_platform_version_open(uuid, uuid, uuid) from public;

create function market_comparison_triples(p_tenant uuid, p_exclude_entry uuid) returns table (name text, version text, integrity text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select p->>'name', p->>'version', p->>'integrity'
  from public.market_versions v, jsonb_array_elements(coalesce(v.packages, '[]'::jsonb)) p
  where v.tenant_id = p_tenant and public.market_cmp_state(v.state)
  union
  select p->>'name', p->>'version', p->>'integrity'
  from public.platform_plugin_versions v, jsonb_array_elements(coalesce(v.packages, '[]'::jsonb)) p
  where public.market_cmp_state(v.state) and v.entry_id is distinct from p_exclude_entry
    and public.market_platform_version_open(p_tenant, v.entry_id, v.id)
$$;
revoke execute on function market_comparison_triples(uuid, uuid) from public;

create function market_conflicts_with(p_candidate jsonb, p_set_tenant uuid, p_exclude_entry uuid, p_platform boolean) returns text[]
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(array_agg(distinct (c->>'name') || '@' || (c->>'version') order by (c->>'name') || '@' || (c->>'version')), '{}')
  from jsonb_array_elements(coalesce(p_candidate, '[]'::jsonb)) c
  where exists (
    select 1 from (
      select s.name, s.version, s.integrity from public.market_comparison_triples(p_set_tenant, p_exclude_entry) s where not p_platform
      union all
      select p->>'name', p->>'version', p->>'integrity'
      from public.platform_plugin_versions v, jsonb_array_elements(coalesce(v.packages, '[]'::jsonb)) p
      where p_platform and public.market_cmp_state(v.state) and v.entry_id is distinct from p_exclude_entry
    ) s where s.name = c->>'name' and s.version = c->>'version' and s.integrity <> c->>'integrity')
$$;
revoke execute on function market_conflicts_with(jsonb, uuid, uuid, boolean) from public;

-- ── 审核人守卫（规格 041 AC12，含兜底）──────────────────────────────
create function market_versions_reviewer_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.reviewer_id is null then
    if new.fallback_review then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if new.reviewer_id = new.submitted_by then
    raise exception 'reviewer-invalid' using errcode = 'P0001';
  end if;
  if not new.fallback_review then
    if not public.market_is_tenant_admin(new.tenant_id, new.reviewer_id) then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
  elsif not public.market_is_platform_admin(new.reviewer_id)
     or exists (select 1 from public.members m where m.tenant_id = new.tenant_id and m.id <> new.submitted_by and m.status = 'active'
                and 'tenant_admin' = any(m.tenant_roles)) then
    raise exception 'reviewer-invalid' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function market_versions_reviewer_guard() from public;
create trigger market_versions_reviewer_guard before insert or update of reviewer_id, fallback_review, submitted_by on market_versions
  for each row execute function market_versions_reviewer_guard();

create function platform_versions_reviewer_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.reviewer_id is not null and not public.market_is_platform_admin(new.reviewer_id) then
    raise exception 'reviewer-invalid' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function platform_versions_reviewer_guard() from public;
create trigger platform_versions_reviewer_guard before insert or update of reviewer_id on platform_plugin_versions
  for each row execute function platform_versions_reviewer_guard();

-- ── 开放记录与安装守卫 ─────────────────────────────────────────────
create function platform_entry_openings_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.entry_id is not null and not exists (select 1 from public.platform_plugin_entries e where e.id = new.entry_id and e.status = 'active') then
    raise exception 'entry-not-found' using errcode = 'P0001';
  end if;
  if not public.market_is_tenant_admin(new.tenant_id, new.opened_by) then
    raise exception 'market-forbidden' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function platform_entry_openings_guard() from public;
create trigger platform_entry_openings_guard before insert or update on platform_entry_openings
  for each row execute function platform_entry_openings_guard();

create function market_sha_revoked(p_tenant uuid, p_sha bytea) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from public.revoked_archives r where r.archive_sha256 = p_sha)
      or exists (select 1 from public.tenant_revoked_archives r where r.tenant_id = p_tenant and r.archive_sha256 = p_sha)
$$;
revoke execute on function market_sha_revoked(uuid, bytea) from public;

create function plugin_installs_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  ok boolean;
begin
  if new.kind = 'disable' then
    return new;
  end if;
  if new.source = 'tenant' then
    ok := exists (select 1 from public.market_versions v join public.market_entries e on e.tenant_id = v.tenant_id and e.id = v.entry_id
                  where v.tenant_id = new.tenant_id and v.id = new.version_id and v.entry_id = new.entry_id and v.state = 'published'
                    and not v.install_suspended and v.archive_sha256 = new.archive_sha256 and e.package_name = new.package_name
                    and e.status = 'active');
  else
    ok := exists (select 1 from public.platform_plugin_versions v join public.platform_plugin_entries e on e.id = v.entry_id
                  where v.id = new.version_id and v.entry_id = new.entry_id and v.state = 'published' and not v.install_suspended
                    and v.archive_sha256 = new.archive_sha256 and e.package_name = new.package_name
                    and public.market_platform_version_open(new.tenant_id, v.entry_id, v.id));
  end if;
  if not ok or public.market_sha_revoked(new.tenant_id, new.archive_sha256) then
    raise exception 'version-not-installable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function plugin_installs_guard() from public;
create trigger plugin_installs_guard before insert or update of version_id, archive_sha256, source, entry_id, package_name, kind on plugin_installs
  for each row execute function plugin_installs_guard();
-- ── 可见性与包源（规格 041 AC17）────────────────────────────────────
create function market_archive_visible(p_tenant uuid, p_sha bytea) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select t.status = 'active' from public.tenants t where t.id = p_tenant), false)
     and not public.market_sha_revoked(p_tenant, p_sha)
     and (exists (select 1 from public.market_versions v where v.tenant_id = p_tenant and v.archive_sha256 = p_sha and v.state in ('published', 'withdrawn'))
          or exists (select 1 from public.platform_plugin_versions v where v.archive_sha256 = p_sha and v.state in ('published', 'withdrawn')
                     and public.market_platform_version_open(p_tenant, v.entry_id, v.id)))
$$;
revoke execute on function market_archive_visible(uuid, bytea) from public;

-- The tenant and the authorised view come from the preparation record (auth_pkg_instance), never from the caller. No row:
-- not in the view, or not a market archive (the composite store then asks the fixture store). `visible` false: 403.
create function pkgsrc_archive_index(p_instance_id text, p_host text, p_generation integer, p_sha text)
returns table (tenant_id uuid, visible boolean, packages jsonb, archive_bytes integer)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v_tenant uuid;
  v_view text[];
  v_sha bytea;
  v_packages jsonb;
  v_bytes integer;
  v_visible boolean;
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'archive hash must be 64 lowercase hex digits' using errcode = '22023';
  end if;
  select a.tenant_id, a.view into v_tenant, v_view from public.auth_pkg_instance(p_instance_id, p_host, p_generation) a;
  if v_tenant is null or not (p_sha = any(v_view)) then
    return;
  end if;
  v_sha := pg_catalog.decode(p_sha, 'hex');
  select v.packages, v.archive_bytes into v_packages, v_bytes from public.market_versions v
    where v.tenant_id = v_tenant and v.archive_sha256 = v_sha and v.packages is not null;
  if v_packages is null then
    select v.packages, v.archive_bytes into v_packages, v_bytes from public.platform_plugin_versions v
      where v.archive_sha256 = v_sha and v.packages is not null;
  end if;
  if v_packages is null then
    return;
  end if;
  v_visible := public.market_archive_visible(v_tenant, v_sha);
  return query select v_tenant, v_visible, case when v_visible then v_packages end, case when v_visible then v_bytes end;
end
$$;
revoke execute on function pkgsrc_archive_index(text, text, integer, text) from public;
grant execute on function pkgsrc_archive_index(text, text, integer, text) to guling_pkgsrc;

create function pkgsrc_archive_chunk(p_instance_id text, p_host text, p_generation integer, p_sha text, p_seq integer)
returns table (tenant_id uuid, data bytea)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v_tenant uuid;
  v_view text[];
  v_sha bytea;
  v_data bytea;
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'archive hash must be 64 lowercase hex digits' using errcode = '22023';
  end if;
  select a.tenant_id, a.view into v_tenant, v_view from public.auth_pkg_instance(p_instance_id, p_host, p_generation) a;
  if v_tenant is null or not (p_sha = any(v_view)) then
    return;
  end if;
  v_sha := pg_catalog.decode(p_sha, 'hex');
  if not public.market_archive_visible(v_tenant, v_sha) then
    return;
  end if;
  select c.data into v_data from public.market_archive_chunks c where c.tenant_id = v_tenant and c.archive_sha256 = v_sha and c.seq = p_seq;
  if v_data is null then
    select c.data into v_data from public.platform_archive_chunks c where c.archive_sha256 = v_sha and c.seq = p_seq;
  end if;
  if v_data is not null then
    return query select v_tenant, v_data;
  end if;
end
$$;
revoke execute on function pkgsrc_archive_chunk(text, text, integer, text, integer) from public;
grant execute on function pkgsrc_archive_chunk(text, text, integer, text, integer) to guling_pkgsrc;

-- ── 租户路径的只读投影 ─────────────────────────────────────────────
-- Platform entries and their published / withdrawn / revoked versions visible to app.tenant_id (opened), with `blocked`.
create function market_platform_catalog()
returns table (entry_id uuid, package_name text, title text, description text, categories text[], labels text[], author_label text,
               version_id uuid, version text, state text, archive_sha256 bytea, install_suspended boolean, kernel_versions text[],
               executable_static boolean, has_skills boolean, skills jsonb, categories_detected text[], packages jsonb, reference_rows jsonb,
               readme text, icon bytea, icon_type text, reviewer_id uuid, decided_at timestamptz, published_at timestamptz, hints text[], blocked boolean)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select e.id, e.package_name, e.title, e.description, e.categories, e.labels, e.author_label,
         v.id, v.version, v.state, v.archive_sha256, v.install_suspended, v.kernel_versions,
         v.executable_static, v.has_skills, v.skills, v.categories_detected, v.packages, v.reference_rows,
         v.readme, v.icon, v.icon_type, v.reviewer_id, v.decided_at, v.published_at,
         array(select distinct h->>'kind' from jsonb_array_elements(coalesce(v.intake->'hints', '[]'::jsonb)) h order by 1),
         exists (select 1 from public.platform_version_blocks b where b.tenant_id = public.market_app_tenant() and b.version_id = v.id)
  from public.platform_plugin_entries e join public.platform_plugin_versions v on v.entry_id = e.id
  where e.status = 'active' and v.state in ('published', 'withdrawn', 'revoked')
    and exists (select 1 from public.platform_entry_openings o where o.tenant_id = public.market_app_tenant() and (o.entry_id = e.id or o.entry_id is null))
$$;
revoke execute on function market_platform_catalog() from public;
grant execute on function market_platform_catalog() to guling_app;

-- What a tenant admin may open: every active platform entry with a published / withdrawn version (metadata only).
create function market_platform_offer(p_actor uuid)
returns table (entry_id uuid, package_name text, title text, description text, categories text[], labels text[], author_label text,
               latest_version text, updated_at timestamptz, opening_id uuid, blocked jsonb)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  t uuid := public.market_app_tenant();
begin
  if not public.market_is_tenant_admin(t, p_actor) then
    raise exception 'market-forbidden' using errcode = '42501';
  end if;
  return query
  select e.id, e.package_name, e.title, e.description, e.categories, e.labels, e.author_label,
         (select v.version from public.platform_plugin_versions v where v.entry_id = e.id and v.state = 'published' order by v.published_at desc nulls last limit 1),
         (select max(coalesce(v.published_at, v.created_at)) from public.platform_plugin_versions v where v.entry_id = e.id),
         (select o.id from public.platform_entry_openings o where o.tenant_id = t and o.entry_id = e.id),
         coalesce((select jsonb_agg(jsonb_build_object('versionId', b.version_id, 'conflicts', b.conflicts))
                   from public.platform_version_blocks b join public.platform_plugin_versions v on v.id = b.version_id
                   where b.tenant_id = t and v.entry_id = e.id), '[]'::jsonb)
  from public.platform_plugin_entries e
  where e.status = 'active' and exists (select 1 from public.platform_plugin_versions v where v.entry_id = e.id and v.state in ('published', 'withdrawn'));
end
$$;
revoke execute on function market_platform_offer(uuid) from public;
grant execute on function market_platform_offer(uuid) to guling_app;

create function market_revoked_shas(p_shas bytea[]) returns setof bytea
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select s from unnest(p_shas) s where public.market_sha_revoked(public.market_app_tenant(), s)
$$;
revoke execute on function market_revoked_shas(bytea[]) from public;
grant execute on function market_revoked_shas(bytea[]) to guling_app;

-- Conflicts of a candidate's triples with app.tenant_id's comparison set (AC6); the caller holds the tenant's conflict lock.
create function market_conflicts(p_candidate jsonb, p_exclude_entry uuid) returns text[]
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.market_conflicts_with(p_candidate, public.market_app_tenant(), p_exclude_entry, false) $$;
revoke execute on function market_conflicts(jsonb, uuid) from public;
grant execute on function market_conflicts(jsonb, uuid) to guling_app;

-- Conflicts of a platform entry's versions with app.tenant_id's comparison set (opening, AC2).
create function market_opening_conflicts(p_entry uuid) returns text[]
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select public.market_conflicts_with(coalesce(jsonb_agg(p), '[]'::jsonb), public.market_app_tenant(), p_entry, false)
  from public.platform_plugin_versions v, jsonb_array_elements(coalesce(v.packages, '[]'::jsonb)) p
  where v.entry_id = p_entry and public.market_cmp_state(v.state)
$$;
revoke execute on function market_opening_conflicts(uuid) from public;
grant execute on function market_opening_conflicts(uuid) to guling_app;

-- Open-all skipping a conflicting entry (AC2): block rows for app.tenant_id on every comparison-state version of the entry.
create function market_block_entry(p_entry uuid, p_conflicts text[]) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  insert into public.platform_version_blocks (tenant_id, version_id, conflicts)
  select public.market_app_tenant(), v.id, p_conflicts from public.platform_plugin_versions v
  where v.entry_id = p_entry and public.market_cmp_state(v.state)
  on conflict do nothing
$$;
revoke execute on function market_block_entry(uuid, text[]) from public;
grant execute on function market_block_entry(uuid, text[]) to guling_app;

-- Before every start (AC16): each archive of the generation's latest successful preparation is still visible to the tenant
-- and not revoked. Fixture archives pass only by the record's own `fixture` mark (written by the pipeline in development).
create function market_generation_admissible(p_instance_id text, p_generation integer) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := public.market_app_tenant();
  v_plugins jsonb;
  e jsonb;
  v_sha bytea;
begin
  select p.plugins into v_plugins from public.profile_preparations p
    where p.tenant_id = t and p.instance_id = p_instance_id and p.generation = p_generation and p.outcome = 'ok'
    order by p.attempt desc limit 1;
  if v_plugins is null then
    return false;
  end if;
  for e in select * from jsonb_array_elements(v_plugins) loop
    if coalesce(e->>'sha256', '') !~ '^[0-9a-f]{64}$' then
      return false;
    end if;
    v_sha := pg_catalog.decode(e->>'sha256', 'hex');
    if public.market_sha_revoked(t, v_sha) then
      return false;
    end if;
    -- Security review L5: the record's fixture mark counts only for an archive neither this tenant's market nor the platform
    -- market knows; such a hash is judged by visibility like any other (another tenant's market is not this tenant's).
    if not (coalesce(jsonb_typeof(e->'fixture') = 'boolean' and (e->>'fixture')::boolean, false)
            and not exists (select 1 from public.market_versions mv where mv.tenant_id = t and mv.archive_sha256 = v_sha)
            and not exists (select 1 from public.platform_plugin_versions pv where pv.archive_sha256 = v_sha))
       and not public.market_archive_visible(t, v_sha) then
      return false;
    end if;
  end loop;
  return true;
end
$$;
revoke execute on function market_generation_admissible(text, integer) from public;
grant execute on function market_generation_admissible(text, integer) to guling_app;

-- Build admission (AC13): per triple, an effective build approval and an identical public registry record.
create function market_build_admission(p_triples jsonb)
returns table (name text, version text, integrity text, approved boolean, public_record boolean)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select x->>'name', x->>'version', x->>'integrity',
         exists (select 1 from public.plugin_package_decisions d where d.kind = 'build-approval' and d.revoked_at is null
                 and d.name = x->>'name' and d.version = x->>'version' and d.integrity = x->>'integrity'),
         exists (select 1 from public.public_registry_records r where r.name = x->>'name' and r.version = x->>'version' and r.integrity = x->>'integrity')
  from jsonb_array_elements(p_triples) x
$$;
revoke execute on function market_build_admission(jsonb) from public;
grant execute on function market_build_admission(jsonb) to guling_app;

-- System (revocation.ts only): running personal instances whose mounted generation or ongoing preparation holds the archive.
create function instances_with_archive(p_sha bytea, p_tenant uuid) returns table (tenant_id uuid, instance_id text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.tenant_id, i.id from public.kernel_instances i
  where i.instance_class = 'personal' and i.status in ('starting', 'ready', 'draining')
    and (p_tenant is null or i.tenant_id = p_tenant)
    and exists (select 1 from public.profile_preparations p, jsonb_array_elements(p.plugins) e
                where p.tenant_id = i.tenant_id and p.instance_id = i.id and e->>'sha256' = pg_catalog.encode(p_sha, 'hex')
                  and ((p.generation = i.profile_generation and p.outcome = 'ok') or p.outcome = 'preparing'))
$$;
revoke execute on function instances_with_archive(bytea, uuid) from public;
grant execute on function instances_with_archive(bytea, uuid) to guling_app;

create function market_opening_tenants(p_entry_id uuid) returns setof uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select distinct o.tenant_id from public.platform_entry_openings o join public.tenants t on t.id = o.tenant_id
  where t.status = 'active' and (o.entry_id = p_entry_id or o.entry_id is null) order by 1
$$;
revoke execute on function market_opening_tenants(uuid) from public;
grant execute on function market_opening_tenants(uuid) to guling_app;

-- ── 审核人指派与兜底审核（AC12）──────────────────────────────────────
create function market_assign_reviewer(p_actor uuid, p_version uuid, p_reviewer uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := public.market_app_tenant();
  v_fallback boolean;
begin
  if not public.market_is_tenant_admin(t, p_actor) then
    raise exception 'market-forbidden' using errcode = '42501';
  end if;
  if not exists (select 1 from public.market_versions v where v.tenant_id = t and v.id = p_version
                 and v.state in ('checking', 'needs-decision', 'pending-review')) then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  if public.market_is_tenant_admin(t, p_reviewer) then
    v_fallback := false;
  elsif public.market_is_platform_admin(p_reviewer) then
    v_fallback := true;
  else
    raise exception 'reviewer-invalid' using errcode = 'P0001';
  end if;
  update public.market_versions set reviewer_id = p_reviewer, fallback_review = v_fallback where tenant_id = t and id = p_version;
  return v_fallback;
end
$$;
revoke execute on function market_assign_reviewer(uuid, uuid, uuid) from public;
grant execute on function market_assign_reviewer(uuid, uuid, uuid) to guling_app;

create function market_fallback_assignment(p_member uuid, p_version uuid) returns table (tenant_id uuid, version_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select v.tenant_id, v.id from public.market_versions v
  where v.id = p_version and v.reviewer_id = p_member and v.fallback_review and v.state = 'pending-review'
    and public.market_is_platform_admin(p_member)
$$;
revoke execute on function market_fallback_assignment(uuid, uuid) from public;
grant execute on function market_fallback_assignment(uuid, uuid) to guling_app;

create function market_fallback_assignments(p_member uuid)
returns table (tenant_id uuid, version_id uuid, entry_id uuid, entry_title text, package_name text, version text, state text,
               submitted_by uuid, created_at timestamptz, archive_sha256 bytea)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select v.tenant_id, v.id, e.id, e.title, e.package_name, v.version, v.state, v.submitted_by, v.created_at, v.archive_sha256
  from public.market_versions v join public.market_entries e on e.tenant_id = v.tenant_id and e.id = v.entry_id
  where v.reviewer_id = p_member and v.fallback_review and v.state = 'pending-review' and public.market_is_platform_admin(p_member)
  order by v.created_at
$$;
revoke execute on function market_fallback_assignments(uuid) from public;
grant execute on function market_fallback_assignments(uuid) to guling_app;
-- ── 平台管理员函数（p_actor 须是在职平台管理员，否则 42501；p_actor 只取自会话主体，R122）──────────
create function platform_market_ensure_entry(p_actor uuid, p_entry jsonb) returns table (entry_id uuid, created boolean)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v_id uuid;
begin
  perform public.market_require_platform_admin(p_actor);
  select e.id into v_id from public.platform_plugin_entries e where e.package_name = p_entry->>'packageName';
  if v_id is not null then
    return query select v_id, false;
    return;
  end if;
  v_id := gen_random_uuid();
  insert into public.platform_plugin_entries (id, package_name, title, description, categories, labels, kind, author_label, source, created_by)
  values (v_id, p_entry->>'packageName', p_entry->>'title', coalesce(p_entry->>'description', ''),
          coalesce(array(select jsonb_array_elements_text(p_entry->'categories')), '{}'), coalesce(array(select jsonb_array_elements_text(p_entry->'labels')), '{}'),
          coalesce(p_entry->>'kind', 'dsh'), coalesce(p_entry->>'authorLabel', '古灵'), coalesce(p_entry->>'source', 'guling'), p_actor);
  return query select v_id, true;
end
$$;

create function platform_market_import_version(p_actor uuid, p_entry uuid, p_version uuid, p_sha bytea, p_bytes integer, p_reviewer uuid)
returns table (version_id uuid, created boolean, state text)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v_existing uuid;
  v_state text;
begin
  perform public.market_require_platform_admin(p_actor);
  select v.id, v.state into v_existing, v_state from public.platform_plugin_versions v where v.archive_sha256 = p_sha;
  if v_existing is not null then
    return query select v_existing, false, v_state;
    return;
  end if;
  if p_reviewer is null or p_reviewer = p_actor then
    raise exception 'reviewer-invalid' using errcode = 'P0001';
  end if;
  insert into public.platform_plugin_versions (id, entry_id, archive_sha256, archive_bytes, submitted_by, reviewer_id)
  values (p_version, p_entry, p_sha, p_bytes, p_actor, p_reviewer);
  return query select p_version, true, 'checking'::text;
end
$$;

create function platform_market_put_chunk(p_actor uuid, p_sha bytea, p_seq integer, p_data bytea) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.market_require_platform_admin(p_actor);
  if not exists (select 1 from public.platform_plugin_versions v where v.archive_sha256 = p_sha and v.state = 'checking') then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  insert into public.platform_archive_chunks (archive_sha256, seq, data) values (p_sha, p_seq, p_data) on conflict do nothing;
end
$$;

create function platform_market_assign_reviewer(p_actor uuid, p_version uuid, p_reviewer uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_from uuid;
begin
  perform public.market_require_platform_admin(p_actor);
  select v.reviewer_id into v_from from public.platform_plugin_versions v
    where v.id = p_version and v.state in ('checking', 'needs-decision', 'pending-review') for update;
  if not found then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  begin
    update public.platform_plugin_versions set reviewer_id = p_reviewer where id = p_version;
  exception when check_violation then
    raise exception 'reviewer-invalid' using errcode = 'P0001';
  end;
  return v_from;
end
$$;

-- Approve (the caller holds the platform lock and the conflict locks of market_opening_tenants, AC6) or return.
create function platform_market_decide(p_actor uuid, p_version uuid, p_decision text, p_sha bytea, p_comment text)
returns table (entry_id uuid, blocked_tenant uuid, conflicts text[])
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v public.platform_plugin_versions%rowtype;
begin
  perform public.market_require_platform_admin(p_actor);
  select * into v from public.platform_plugin_versions x where x.id = p_version for update;
  if not found or v.reviewer_id is distinct from p_actor then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  if v.state <> 'pending-review' then
    raise exception 'state-conflict' using errcode = 'P0001';
  end if;
  if v.archive_sha256 <> p_sha then
    raise exception 'archive-sha-mismatch' using errcode = 'P0001';
  end if;
  if p_decision = 'approve' then
    update public.platform_plugin_versions set state = 'published', decided_by = p_actor, decided_at = pg_catalog.now(), published_at = pg_catalog.now()
      where id = p_version;
    return query select v.entry_id, b.tenant_id, b.conflicts from public.platform_version_publish_blocks(p_version) b;
    if not found then
      return query select v.entry_id, null::uuid, null::text[];
    end if;
  elsif p_decision = 'return' and p_comment is not null then
    update public.platform_plugin_versions set state = 'returned', decided_by = p_actor, decided_at = pg_catalog.now(), decision_comment = p_comment
      where id = p_version;
    return query select v.entry_id, null::uuid, null::text[];
  else
    raise exception 'invalid decision' using errcode = '22023';
  end if;
end
$$;

create function platform_market_withdraw(p_actor uuid, p_version uuid, p_reason text, p_security boolean, p_reason_sha bytea)
returns table (archive_sha256 bytea, entry_id uuid, from_state text)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v public.platform_plugin_versions%rowtype;
begin
  perform public.market_require_platform_admin(p_actor);
  select * into v from public.platform_plugin_versions x where x.id = p_version for update;
  if not found then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  if p_security then
    if v.state not in ('published', 'withdrawn') then
      raise exception 'state-conflict' using errcode = 'P0001';
    end if;
    update public.platform_plugin_versions set state = 'revoked', revoked_at = pg_catalog.now(),
      withdrawn_by = coalesce(withdrawn_by, p_actor), withdrawn_at = coalesce(withdrawn_at, pg_catalog.now()), withdrawn_reason = coalesce(withdrawn_reason, p_reason)
      where id = p_version;
    insert into public.revoked_archives (archive_sha256, version_id, revoked_by, reason_sha256) values (v.archive_sha256, p_version, p_actor, p_reason_sha)
      on conflict (archive_sha256) do nothing;
  else
    if v.state <> 'published' then
      raise exception 'state-conflict' using errcode = 'P0001';
    end if;
    update public.platform_plugin_versions set state = 'withdrawn', withdrawn_by = p_actor, withdrawn_at = pg_catalog.now(), withdrawn_reason = p_reason
      where id = p_version;
  end if;
  return query select v.archive_sha256, v.entry_id, v.state;
end
$$;

create function platform_market_recheck(p_actor uuid, p_version uuid) returns table (from_state text, reject_code text)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v public.platform_plugin_versions%rowtype;
begin
  perform public.market_require_platform_admin(p_actor);
  select * into v from public.platform_plugin_versions x where x.id = p_version for update;
  if not found then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  update public.platform_plugin_versions set state = 'checking', reject_code = null, intake_started_at = null, intake_attempts = 0 where id = p_version;
  return query select v.state, v.reject_code;
end
$$;

create function platform_market_versions(p_actor uuid, p_state text)
returns table (version_id uuid, entry_id uuid, entry_title text, package_name text, version text, state text, reject_code text,
               install_suspended boolean, submitted_by uuid, reviewer_id uuid, created_at timestamptz, decided_at timestamptz, archive_sha256 bytea)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query
  select v.id, e.id, e.title, e.package_name, v.version, v.state, v.reject_code, v.install_suspended, v.submitted_by, v.reviewer_id, v.created_at,
         v.decided_at, v.archive_sha256
  from public.platform_plugin_versions v join public.platform_plugin_entries e on e.id = v.entry_id
  where p_state is null or v.state = p_state order by v.created_at desc limit 500;
end
$$;

-- One platform version; the content (report, files, reference rows, promotion record) only for its submitter and reviewer, or
-- once published (REQ-PLG-002 第 4 条).
create function platform_market_version(p_actor uuid, p_version uuid)
returns table (version_id uuid, entry_id uuid, entry_title text, package_name text, version text, state text, reject_code text,
               install_suspended boolean, submitted_by uuid, reviewer_id uuid, created_at timestamptz, decided_at timestamptz, archive_sha256 bytea,
               content_visible boolean, intake jsonb, files jsonb, packages jsonb, reference_rows jsonb, kernel_versions text[], promotion jsonb)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query
  select v.id, e.id, e.title, e.package_name, v.version, v.state, v.reject_code, v.install_suspended, v.submitted_by, v.reviewer_id, v.created_at,
         v.decided_at, v.archive_sha256, c.ok,
         case when c.ok then v.intake end, case when c.ok then v.files end, case when c.ok then v.packages end,
         case when c.ok then v.reference_rows end, case when c.ok then v.kernel_versions end,
         case when c.ok and v.source_tenant_id is not null then jsonb_build_object('sourceTenantId', v.source_tenant_id, 'sourceVersionId', v.source_version_id,
           'sourceSubmittedBy', v.source_submitted_by, 'consentBy', v.consent_by, 'consentAt', v.consent_at, 'attribution', v.attribution) end
  from public.platform_plugin_versions v join public.platform_plugin_entries e on e.id = v.entry_id
  cross join lateral (select v.submitted_by = p_actor or v.reviewer_id = p_actor or v.state in ('published', 'withdrawn', 'revoked') as ok) c
  where v.id = p_version;
end
$$;

create function platform_market_chunks(p_actor uuid, p_version uuid) returns table (seq smallint, data bytea)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query
  select c.seq, c.data from public.platform_plugin_versions v join public.platform_archive_chunks c on c.archive_sha256 = v.archive_sha256
  where v.id = p_version and (v.submitted_by = p_actor or v.reviewer_id = p_actor or v.state in ('published', 'withdrawn', 'revoked'))
  order by c.seq;
end
$$;

create function platform_market_decision_create(p_actor uuid, p_id uuid, p_kind text, p_name text, p_version text, p_integrity text, p_detail jsonb,
  p_detail_sha bytea, p_reason text, p_compensating text, p_severity text, p_expires_at timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.market_require_platform_admin(p_actor);
  -- Only triples identical to a public registry record can be decided on (ADR-0047 H2, AC7 / AC8 / AC13).
  if not exists (select 1 from public.public_registry_records r where r.name = p_name and r.version = p_version and r.integrity = p_integrity) then
    raise exception 'package-not-public' using errcode = 'P0001';
  end if;
  -- An exemption lists exactly the reviewed findings of an open request; a vulnerability acceptance names exactly the
  -- finding the scanner reported ({id, severity} of a request: the severity is the scanner's, never the decider's label).
  if p_kind = 'vuln-acceptance' and (p_severity is distinct from p_detail->>'severity' or not exists (select 1 from public.plugin_package_requests q
       where q.kind = p_kind and q.name = p_name and q.version = p_version and q.integrity = p_integrity and q.detail_sha256 = p_detail_sha)) then
    raise exception 'request-mismatch' using errcode = 'P0001';
  end if;
  if p_kind = 'sensitive-exemption' and not exists (select 1 from public.plugin_package_requests q where q.kind = p_kind and q.name = p_name
       and q.version = p_version and q.integrity = p_integrity and q.detail_sha256 = p_detail_sha) then
    raise exception 'request-mismatch' using errcode = 'P0001';
  end if;
  insert into public.plugin_package_decisions (id, kind, name, version, integrity, detail, detail_sha256, reason, compensating_control, severity, expires_at, decided_by)
  values (p_id, p_kind, p_name, p_version, p_integrity, p_detail, p_detail_sha, p_reason, p_compensating, p_severity, p_expires_at, p_actor);
  return not (p_kind = 'vuln-acceptance' and p_severity = 'CRITICAL');
end
$$;

create function platform_market_decision_confirm(p_actor uuid, p_id uuid) returns table (kind text, name text, version text, integrity text, detail_sha256 bytea)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  d public.plugin_package_decisions%rowtype;
begin
  perform public.market_require_platform_admin(p_actor);
  select * into d from public.plugin_package_decisions x where x.id = p_id and x.revoked_at is null for update;
  if not found then
    raise exception 'decision-not-found' using errcode = 'P0001';
  end if;
  if d.kind <> 'vuln-acceptance' or d.severity <> 'CRITICAL' or d.second_approver is not null or d.decided_by = p_actor then
    raise exception 'state-conflict' using errcode = 'P0001';
  end if;
  update public.plugin_package_decisions set second_approver = p_actor, second_approved_at = pg_catalog.now() where id = p_id;
  return query select d.kind, d.name, d.version, d.integrity, d.detail_sha256;
end
$$;

create function platform_market_decision_revoke(p_actor uuid, p_id uuid) returns table (kind text, name text, version text, integrity text, detail_sha256 bytea)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  d public.plugin_package_decisions%rowtype;
begin
  perform public.market_require_platform_admin(p_actor);
  update public.plugin_package_decisions set revoked_by = p_actor, revoked_at = pg_catalog.now() where id = p_id and revoked_at is null returning * into d;
  if d.id is null then
    raise exception 'decision-not-found' using errcode = 'P0001';
  end if;
  return query select d.kind, d.name, d.version, d.integrity, d.detail_sha256;
end
$$;

create function platform_market_requests(p_actor uuid)
returns table (kind text, name text, version text, integrity text, detail jsonb, detail_sha256 bytea, first_at timestamptz, last_at timestamptz, count integer)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query select q.kind, q.name, q.version, q.integrity, q.detail, q.detail_sha256, q.first_at, q.last_at, q.count
    from public.plugin_package_requests q
    where not exists (select 1 from public.plugin_package_decisions d where d.revoked_at is null and d.kind = q.kind and d.name = q.name
                      and d.version = q.version and d.integrity = q.integrity and d.detail_sha256 = q.detail_sha256)
    order by q.last_at desc limit 500;
end
$$;

-- Decisions that touch an archive's triples (inherited decisions shown on review pages, AC19).
create function platform_market_decisions_for(p_actor uuid, p_triples jsonb)
returns table (id uuid, kind text, name text, version text, integrity text, detail jsonb, reason text, severity text, expires_at timestamptz,
               decided_by uuid, decided_at timestamptz, second_approver uuid)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  if p_actor is null or not (public.market_is_platform_admin(p_actor) or public.market_is_tenant_admin(public.market_app_tenant(), p_actor)) then
    raise exception 'market-forbidden' using errcode = '42501';
  end if;
  return query select d.id, d.kind, d.name, d.version, d.integrity, d.detail, d.reason, d.severity, d.expires_at, d.decided_by, d.decided_at, d.second_approver
    from public.plugin_package_decisions d, jsonb_array_elements(p_triples) x
    where d.revoked_at is null and d.name = x->>'name' and d.version = x->>'version' and d.integrity = x->>'integrity';
end
$$;

create function platform_market_registry_import(p_actor uuid, p_registry text, p_records jsonb) returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  n integer := 0;
  r jsonb;
  v_existing text;
begin
  perform public.market_require_platform_admin(p_actor);
  for r in select * from jsonb_array_elements(p_records) loop
    select x.integrity into v_existing from public.public_registry_records x where x.name = r->>'name' and x.version = r->>'version';
    if v_existing is null then
      insert into public.public_registry_records (name, version, integrity, registry, imported_by) values (r->>'name', r->>'version', r->>'integrity', p_registry, p_actor);
      n := n + 1;
    elsif v_existing <> r->>'integrity' then
      raise exception 'registry-record-conflict' using errcode = 'P0001';
    end if;
  end loop;
  return n;
end
$$;

create function platform_market_vulndb_import(p_actor uuid, p_id uuid, p_digest bytea, p_updated_at timestamptz) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.market_require_platform_admin(p_actor);
  insert into public.vulndb_imports (id, digest, updated_at_db, imported_by) values (p_id, p_digest, p_updated_at, p_actor);
  return p_id;
end
$$;

create function platform_market_revocation_requests(p_actor uuid)
returns table (archive_sha256 bytea, first_at timestamptz, last_at timestamptz, count integer, resolved_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query select r.archive_sha256, r.first_at, r.last_at, r.count, r.resolved_at from public.platform_revocation_requests r order by r.last_at desc limit 500;
end
$$;

-- `revoke`: the global list (and, with p_version, the platform version is revoked too); `dismiss`: only marked resolved.
create function platform_market_revocation_resolve(p_actor uuid, p_sha bytea, p_action text, p_reason_sha bytea, p_version uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.market_require_platform_admin(p_actor);
  update public.platform_revocation_requests set resolved_at = pg_catalog.now(), resolved_by = p_actor where archive_sha256 = p_sha and resolved_at is null;
  if not found then
    raise exception 'request-not-found' using errcode = 'P0001';
  end if;
  if p_action = 'revoke' then
    if p_version is not null then
      update public.platform_plugin_versions set state = 'revoked', revoked_at = pg_catalog.now() where id = p_version and archive_sha256 = p_sha
        and state in ('published', 'withdrawn');
      if not found then
        raise exception 'state-conflict' using errcode = 'P0001';
      end if;
    end if;
    insert into public.revoked_archives (archive_sha256, version_id, revoked_by, reason_sha256) values (p_sha, p_version, p_actor, p_reason_sha)
      on conflict (archive_sha256) do nothing;
  elsif p_action <> 'dismiss' then
    raise exception 'invalid action' using errcode = '22023';
  end if;
end
$$;

-- Promotion (AC19): a tenant admin signs consent for a published tenant version; the same archive becomes a platform version
-- in `checking` (full intake again). Called on the tenant path; the actor is checked against app.tenant_id.
create function market_platform_promote(p_actor uuid, p_version uuid, p_attribution text, p_platform_version uuid)
returns table (platform_version_id uuid, entry_id uuid, created boolean)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  t uuid := public.market_app_tenant();
  v public.market_versions%rowtype;
  e public.market_entries%rowtype;
  v_entry uuid;
  v_existing uuid;
  v_tenant_name text;
begin
  if not public.market_is_tenant_admin(t, p_actor) then
    raise exception 'market-forbidden' using errcode = '42501';
  end if;
  select * into v from public.market_versions x where x.tenant_id = t and x.id = p_version for update;
  if not found then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  if v.state <> 'published' then
    raise exception 'state-conflict' using errcode = 'P0001';
  end if;
  select * into e from public.market_entries x where x.tenant_id = t and x.id = v.entry_id;
  select x.id into v_existing from public.platform_plugin_versions x where x.archive_sha256 = v.archive_sha256;
  if v_existing is not null then
    return query select v_existing, (select x.entry_id from public.platform_plugin_versions x where x.id = v_existing), false;
    return;
  end if;
  select x.id into v_entry from public.platform_plugin_entries x where x.package_name = e.package_name;
  if v_entry is null then
    select tn.name into v_tenant_name from public.tenants tn where tn.id = t;
    v_entry := gen_random_uuid();
    insert into public.platform_plugin_entries (id, package_name, title, description, categories, labels, kind, author_label, source, created_by)
    values (v_entry, e.package_name, e.title, e.description, e.categories, e.labels, e.kind,
            case when p_attribution = 'tenant' then left(coalesce(v_tenant_name, '租户提交'), 80) else '租户提交' end, 'promotion', p_actor);
  end if;
  insert into public.platform_plugin_versions (id, entry_id, archive_sha256, archive_bytes, submitted_by, source_tenant_id, source_version_id,
    source_submitted_by, consent_by, consent_at, attribution)
  values (p_platform_version, v_entry, v.archive_sha256, v.archive_bytes, p_actor, t, v.id, v.submitted_by, p_actor, pg_catalog.now(), p_attribution);
  insert into public.platform_archive_chunks (archive_sha256, seq, data)
    select c.archive_sha256, c.seq, c.data from public.market_archive_chunks c where c.tenant_id = t and c.archive_sha256 = v.archive_sha256
    on conflict do nothing;
  update public.market_versions set promoted_version_id = p_platform_version where tenant_id = t and id = p_version;
  return query select p_platform_version, v_entry, true;
end
$$;

-- ── 系统函数：入库（只由 intake-worker.ts 调用）───────────────────────
-- Oldest first across both markets; a version without a reviewer (a promoted platform version waiting for one, AC19)
-- is not offered — it would otherwise sit at the head of the queue and starve every later version.
create function platform_intake_pending(p_stale_seconds integer)
returns table (source text, tenant_id uuid, version_id uuid, intake_attempts smallint)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select x.source, x.tenant_id, x.version_id, x.intake_attempts from (
    select 'platform'::text as source, null::uuid as tenant_id, v.id as version_id, v.intake_attempts, v.created_at from public.platform_plugin_versions v
    where v.state = 'checking' and v.reviewer_id is not null
      and (v.intake_started_at is null or v.intake_started_at < pg_catalog.now() - make_interval(secs => p_stale_seconds))
    union all
    select 'tenant', v.tenant_id, v.id, v.intake_attempts, v.created_at from public.market_versions v join public.tenants t on t.id = v.tenant_id
    where t.status = 'active' and v.state = 'checking' and v.reviewer_id is not null
      and (v.intake_started_at is null or v.intake_started_at < pg_catalog.now() - make_interval(secs => p_stale_seconds))
  ) x
  order by x.created_at, x.version_id
  limit 64
$$;

create function platform_intake_claim(p_version uuid, p_stale_seconds integer)
returns table (archive_sha256 bytea, archive_bytes integer, entry_package_name text, entry_id uuid, intake_attempts smallint, submitted_by uuid,
               source_submitted_by uuid, consent_by uuid, reviewer_id uuid, submitter_tenant uuid)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  -- submitter_tenant: the audit chain of the intake result (platform actions land in the actor's tenant chain, AC21).
  return query
  update public.platform_plugin_versions v set intake_started_at = pg_catalog.now(), intake_attempts = least(v.intake_attempts + 1, 2)
  from public.platform_plugin_entries e, public.members m
  where v.id = p_version and e.id = v.entry_id and m.id = v.submitted_by and v.state = 'checking'
    and (v.intake_started_at is null or v.intake_started_at < pg_catalog.now() - make_interval(secs => p_stale_seconds))
  returning v.archive_sha256, v.archive_bytes, e.package_name, e.id, v.intake_attempts, v.submitted_by, v.source_submitted_by, v.consent_by, v.reviewer_id, m.tenant_id;
end
$$;

-- Overlapping jobs on a recycled host are re-queued without counting an attempt (design 4.1).
create function platform_intake_requeue(p_version uuid) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  update public.platform_plugin_versions set intake_started_at = null, intake_attempts = greatest(intake_attempts - 1, 0)
  where id = p_version and state = 'checking'
$$;

create function platform_intake_chunks(p_sha bytea) returns table (seq smallint, data bytea)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select c.seq, c.data from public.platform_archive_chunks c where c.archive_sha256 = p_sha order by c.seq $$;

-- Writes an intake result onto a platform version still in `checking`.
create function platform_intake_finish(p_version uuid, p_state text, p_reject_code text, p_result jsonb) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update public.platform_plugin_versions set
    state = p_state, reject_code = p_reject_code,
    version = coalesce(p_result->>'version', version),
    intake = coalesce(p_result->'intake', intake), files = coalesce(p_result->'files', files), packages = coalesce(p_result->'packages', packages),
    sbom_sha256 = coalesce(pg_catalog.decode(p_result->>'sbomSha256', 'hex'), sbom_sha256),
    vulndb_import_id = coalesce((p_result->>'vulndbImportId')::uuid, vulndb_import_id),
    executable_static = coalesce((p_result->>'executable')::boolean, executable_static),
    has_skills = coalesce((p_result->>'hasSkills')::boolean, has_skills), skills = coalesce(p_result->'skills', skills),
    categories_detected = coalesce(array(select jsonb_array_elements_text(p_result->'contentKinds')), categories_detected),
    reference_rows = coalesce(p_result->'referenceRows', reference_rows), mcp_servers = coalesce(p_result->'mcpServers', mcp_servers),
    kernel_versions = coalesce(array(select jsonb_array_elements_text(p_result->'kernelVersions')), kernel_versions),
    readme = coalesce(p_result->>'readme', readme), icon = coalesce(pg_catalog.decode(p_result->>'iconBase64', 'base64'), icon),
    icon_type = coalesce(p_result->>'iconType', icon_type)
  where id = p_version and state = 'checking';
  return found;
end
$$;

create function platform_intake_decisions(p_triples jsonb)
returns table (id uuid, kind text, name text, version text, integrity text, detail jsonb, detail_sha256 bytea, severity text,
               expires_at timestamptz, second_approver uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select d.id, d.kind, d.name, d.version, d.integrity, d.detail, d.detail_sha256, d.severity, d.expires_at, d.second_approver
  from public.plugin_package_decisions d
  where d.revoked_at is null and exists (select 1 from jsonb_array_elements(p_triples) x
        where x->>'name' = d.name and x->>'version' = d.version and x->>'integrity' = d.integrity)
$$;

create function platform_intake_registry(p_triples jsonb) returns table (name text, version text, integrity text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select r.name, r.version, r.integrity from public.public_registry_records r
  where exists (select 1 from jsonb_array_elements(p_triples) x where x->>'name' = r.name and x->>'version' = r.version)
$$;

-- Only triples identical to a public registry record are ever registered (AC7).
create function platform_intake_request(p_kind text, p_name text, p_version text, p_integrity text, p_detail jsonb, p_detail_sha bytea) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from public.public_registry_records r where r.name = p_name and r.version = p_version and r.integrity = p_integrity) then
    raise exception 'package-not-public' using errcode = 'P0001';
  end if;
  insert into public.plugin_package_requests (kind, name, version, integrity, detail, detail_sha256) values (p_kind, p_name, p_version, p_integrity, p_detail, p_detail_sha)
  on conflict (kind, name, version, integrity, detail_sha256) do update set last_at = pg_catalog.now(), count = plugin_package_requests.count + 1;
end
$$;

create function platform_intake_conflicts(p_candidate jsonb, p_exclude_entry uuid) returns text[]
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.market_conflicts_with(p_candidate, null, p_exclude_entry, true) $$;

create function platform_intake_vulndb_latest() returns table (id uuid, digest bytea, updated_at_db timestamptz, imported_at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select v.id, v.digest, v.updated_at_db, v.imported_at from public.vulndb_imports v order by v.imported_at desc limit 1 $$;

-- Publishing a platform version (AC12): for each tenant that opened the entry, a conflict with its comparison set blocks the
-- version there. The caller holds the platform lock and those tenants' conflict locks.
create function platform_version_publish_blocks(p_version uuid) returns table (tenant_id uuid, conflicts text[])
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v public.platform_plugin_versions%rowtype;
  t uuid;
  c text[];
begin
  select * into v from public.platform_plugin_versions x where x.id = p_version;
  for t in select * from public.market_opening_tenants(v.entry_id) loop
    c := public.market_conflicts_with(v.packages, t, v.entry_id, false);
    if cardinality(c) > 0 then
      insert into public.platform_version_blocks (tenant_id, version_id, conflicts) values (t, p_version, c) on conflict do nothing;
      return query select t, c;
    end if;
  end loop;
end
$$;

-- A revoked or lapsed package decision suspends new installs of every published version holding the triple (AC7).
create function platform_decision_suspend(p_decision uuid) returns table (tenant_id uuid, version_id uuid)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  d public.plugin_package_decisions%rowtype;
  needle jsonb;
begin
  select * into d from public.plugin_package_decisions x where x.id = p_decision;
  if not found then
    raise exception 'decision-not-found' using errcode = 'P0001';
  end if;
  needle := jsonb_build_array(jsonb_build_object('name', d.name, 'version', d.version, 'integrity', d.integrity));
  return query
  with p as (update public.platform_plugin_versions v set install_suspended = true where v.state = 'published' and v.packages @> needle and not v.install_suspended returning v.id),
       t as (update public.market_versions v set install_suspended = true where v.state = 'published' and v.packages @> needle and not v.install_suspended returning v.tenant_id, v.id)
  select null::uuid, p.id from p union all select t.tenant_id, t.id from t;
end
$$;

-- Expired vulnerability acceptances, each returned once (the 10-minute job then calls platform_decision_suspend).
create function platform_decisions_lapse() returns setof uuid
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  update public.plugin_package_decisions set lapsed_at = pg_catalog.now()
  where kind = 'vuln-acceptance' and revoked_at is null and lapsed_at is null and expires_at <= pg_catalog.now()
  returning id
$$;

-- ── 系统函数：撤回（只由 revocation.ts 调用）──────────────────────────
create function platform_revocation_request(p_sha bytea) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  insert into public.platform_revocation_requests (archive_sha256) values (p_sha)
  on conflict (archive_sha256) do update set last_at = pg_catalog.now(), count = platform_revocation_requests.count + 1, resolved_at = null, resolved_by = null
$$;

-- Every uncleared hash of both lists (no time window, AC18); tenant_id null = the global list.
create function platform_revocation_pending() returns table (archive_sha256 bytea, tenant_id uuid, revoked_at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select r.archive_sha256, null::uuid, r.revoked_at from public.revoked_archives r where r.cleared_at is null
  union all
  select r.archive_sha256, r.tenant_id, r.revoked_at from public.tenant_revoked_archives r where r.cleared_at is null
$$;

create function platform_revocation_clear(p_sha bytea, p_tenant uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_tenant is null then
    update public.revoked_archives set cleared_at = pg_catalog.now() where archive_sha256 = p_sha and cleared_at is null;
  else
    update public.tenant_revoked_archives set cleared_at = pg_catalog.now() where tenant_id = p_tenant and archive_sha256 = p_sha and cleared_at is null;
  end if;
end
$$;

-- Rows holding the hash in tenant markets (other than the revoking row), for "revoked elsewhere" notices: each tenant only
-- ever learns its own version ids.
create function platform_revocation_rows(p_sha bytea) returns table (tenant_id uuid, version_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select v.tenant_id, v.id from public.market_versions v where v.archive_sha256 = p_sha order by 1, 2 $$;

-- ── 授予：以上平台与系统函数只授予 guling_app（调用点由 docs-gate 静态检查限定，R122）──
revoke execute on function platform_market_ensure_entry(uuid, jsonb) from public;
grant execute on function platform_market_ensure_entry(uuid, jsonb) to guling_app;
revoke execute on function platform_market_import_version(uuid, uuid, uuid, bytea, integer, uuid) from public;
grant execute on function platform_market_import_version(uuid, uuid, uuid, bytea, integer, uuid) to guling_app;
revoke execute on function platform_market_put_chunk(uuid, bytea, integer, bytea) from public;
grant execute on function platform_market_put_chunk(uuid, bytea, integer, bytea) to guling_app;
revoke execute on function platform_market_assign_reviewer(uuid, uuid, uuid) from public;
grant execute on function platform_market_assign_reviewer(uuid, uuid, uuid) to guling_app;
revoke execute on function platform_market_decide(uuid, uuid, text, bytea, text) from public;
grant execute on function platform_market_decide(uuid, uuid, text, bytea, text) to guling_app;
revoke execute on function platform_market_withdraw(uuid, uuid, text, boolean, bytea) from public;
grant execute on function platform_market_withdraw(uuid, uuid, text, boolean, bytea) to guling_app;
revoke execute on function platform_market_recheck(uuid, uuid) from public;
grant execute on function platform_market_recheck(uuid, uuid) to guling_app;
revoke execute on function platform_market_versions(uuid, text) from public;
grant execute on function platform_market_versions(uuid, text) to guling_app;
revoke execute on function platform_market_version(uuid, uuid) from public;
grant execute on function platform_market_version(uuid, uuid) to guling_app;
revoke execute on function platform_market_chunks(uuid, uuid) from public;
grant execute on function platform_market_chunks(uuid, uuid) to guling_app;
revoke execute on function platform_market_decision_create(uuid, uuid, text, text, text, text, jsonb, bytea, text, text, text, timestamptz) from public;
grant execute on function platform_market_decision_create(uuid, uuid, text, text, text, text, jsonb, bytea, text, text, text, timestamptz) to guling_app;
revoke execute on function platform_market_decision_confirm(uuid, uuid) from public;
grant execute on function platform_market_decision_confirm(uuid, uuid) to guling_app;
revoke execute on function platform_market_decision_revoke(uuid, uuid) from public;
grant execute on function platform_market_decision_revoke(uuid, uuid) to guling_app;
revoke execute on function platform_market_requests(uuid) from public;
grant execute on function platform_market_requests(uuid) to guling_app;
revoke execute on function platform_market_decisions_for(uuid, jsonb) from public;
grant execute on function platform_market_decisions_for(uuid, jsonb) to guling_app;
revoke execute on function platform_market_registry_import(uuid, text, jsonb) from public;
grant execute on function platform_market_registry_import(uuid, text, jsonb) to guling_app;
revoke execute on function platform_market_vulndb_import(uuid, uuid, bytea, timestamptz) from public;
grant execute on function platform_market_vulndb_import(uuid, uuid, bytea, timestamptz) to guling_app;
revoke execute on function platform_market_revocation_requests(uuid) from public;
grant execute on function platform_market_revocation_requests(uuid) to guling_app;
revoke execute on function platform_market_revocation_resolve(uuid, bytea, text, bytea, uuid) from public;
grant execute on function platform_market_revocation_resolve(uuid, bytea, text, bytea, uuid) to guling_app;
revoke execute on function market_platform_promote(uuid, uuid, text, uuid) from public;
grant execute on function market_platform_promote(uuid, uuid, text, uuid) to guling_app;
revoke execute on function platform_intake_pending(integer) from public;
grant execute on function platform_intake_pending(integer) to guling_app;
revoke execute on function platform_intake_claim(uuid, integer) from public;
grant execute on function platform_intake_claim(uuid, integer) to guling_app;
revoke execute on function platform_intake_requeue(uuid) from public;
grant execute on function platform_intake_requeue(uuid) to guling_app;
revoke execute on function platform_intake_chunks(bytea) from public;
grant execute on function platform_intake_chunks(bytea) to guling_app;
revoke execute on function platform_intake_finish(uuid, text, text, jsonb) from public;
grant execute on function platform_intake_finish(uuid, text, text, jsonb) to guling_app;
revoke execute on function platform_intake_decisions(jsonb) from public;
grant execute on function platform_intake_decisions(jsonb) to guling_app;
revoke execute on function platform_intake_registry(jsonb) from public;
grant execute on function platform_intake_registry(jsonb) to guling_app;
revoke execute on function platform_intake_request(text, text, text, text, jsonb, bytea) from public;
grant execute on function platform_intake_request(text, text, text, text, jsonb, bytea) to guling_app;
revoke execute on function platform_intake_conflicts(jsonb, uuid) from public;
grant execute on function platform_intake_conflicts(jsonb, uuid) to guling_app;
revoke execute on function platform_intake_vulndb_latest() from public;
grant execute on function platform_intake_vulndb_latest() to guling_app;
revoke execute on function platform_version_publish_blocks(uuid) from public;
grant execute on function platform_version_publish_blocks(uuid) to guling_app;
revoke execute on function platform_decision_suspend(uuid) from public;
grant execute on function platform_decision_suspend(uuid) to guling_app;
revoke execute on function platform_decisions_lapse() from public;
grant execute on function platform_decisions_lapse() to guling_app;
revoke execute on function platform_revocation_request(bytea) from public;
grant execute on function platform_revocation_request(bytea) to guling_app;
revoke execute on function platform_revocation_pending() from public;
grant execute on function platform_revocation_pending() to guling_app;
revoke execute on function platform_revocation_clear(bytea, uuid) from public;
grant execute on function platform_revocation_clear(bytea, uuid) to guling_app;
revoke execute on function platform_revocation_rows(bytea) from public;
grant execute on function platform_revocation_rows(bytea) to guling_app;

-- ── 租户表的授予（guling_app；审核人、暂停安装与阻断只经定义者函数写入）──────
grant select, insert on market_entries to guling_app;
grant update (title, description, categories, labels, status) on market_entries to guling_app;
grant select on market_versions to guling_app;
grant insert (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) on market_versions to guling_app;
grant update (version, state, reject_code, decided_by, decided_at, intake, files, packages, sbom_sha256, vulndb_import_id, executable_static, has_skills,
  skills, categories_detected, reference_rows, mcp_servers, kernel_versions, readme, icon, icon_type, decision_comment, withdrawn_reason, withdrawn_by,
  withdrawn_at, revoked_at, intake_started_at, intake_attempts, published_at, promoted_version_id) on market_versions to guling_app;
grant select, insert on market_archive_chunks to guling_app;
grant select, insert on tenant_revoked_archives to guling_app;
grant select, insert, delete on platform_entry_openings to guling_app;
grant select on platform_version_blocks to guling_app;
grant select, insert, delete on plugin_installs to guling_app;
grant update (version_id, archive_sha256, updated_by, updated_at) on plugin_installs to guling_app;

-- ── 准备记录：批准构建与启动前复核（规格 041 AC13、AC16）──────────────
alter table profile_preparations drop constraint profile_preparations_failure_code_check;
alter table profile_preparations add constraint profile_preparations_failure_code_check check (failure_code in ('prepare-failed', 'verify-failed',
  'verify-timeout', 'row-mismatch', 'build-not-approved', 'not-traceable', 'reference-missing', 'timeout', 'workspace-op-failed',
  'quarantine-fallback-failed', 'mount-type-mismatch', 'plugin-set-unavailable', 'host-error', 'build-failed', 'build-closure-unverifiable'));
alter table profile_preparations drop constraint profile_preparations_rebuild_reason_check;
alter table profile_preparations add constraint profile_preparations_rebuild_reason_check check (rebuild_reason in ('executable-left', 'verify-failed',
  'mount-type-mismatch', 'kernel-changed', 'archive-inadmissible'));
alter table profile_preparations add column builds jsonb check (builds is null or (jsonb_typeof(builds) = 'array' and jsonb_array_length(builds) <= 32));
comment on column profile_preparations.builds is 'L1 加密:否 本代执行的批准构建（三元组，≤ 32；规格 041 AC13）';
grant update (builds) on profile_preparations to guling_app;
comment on column profile_preparations.plugins is 'L1 加密:否 插件集：[{ sha256, name, version, executable, fixture? }]（executable 为自上次重建起的粘滞值；fixture 只由流水线在开发形态下为夹具写入，启动前复核只认此标记），≤ 64 项';
comment on column profile_preparations.rebuild_reason is 'L1 加密:否 重建原因：executable-left / verify-failed / mount-type-mismatch / kernel-changed / archive-inadmissible';
