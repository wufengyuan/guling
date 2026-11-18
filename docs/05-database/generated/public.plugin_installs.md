# public.plugin_installs

## Description

## Columns

| Name           | Type                     | Default | Nullable | Children | Parents                                                               | Comment                                                   |
| -------------- | ------------------------ | ------- | -------- | -------- | --------------------------------------------------------------------- | --------------------------------------------------------- |
| id             | uuid                     |         | false    |          |                                                                       | L1 加密:否 安装记录标识                                            |
| tenant_id      | uuid                     |         | false    |          | [public.members](public.members.md) [public.spaces](public.spaces.md) | L1 加密:否 所属租户                                              |
| kind           | text                     |         | false    |          |                                                                       | L1 加密:否 install（安装）/ disable（空间禁用或成员停用）                   |
| scope          | text                     |         | false    |          |                                                                       | L1 加密:否 范围                                                |
| space_id       | uuid                     |         | true     |          | [public.spaces](public.spaces.md)                                     | L1 加密:否 空间（space 范围）                                      |
| member_id      | uuid                     |         | true     |          | [public.members](public.members.md)                                   | L1 加密:否 成员（member 范围，恒为建立者）                               |
| source         | text                     |         | true     |          |                                                                       | L1 加密:否 来源市场（install）                                     |
| entry_id       | uuid                     |         | true     |          |                                                                       | L1 加密:否 条目（install）                                       |
| package_name   | text                     |         | false    |          |                                                                       | L1 加密:否 根包名                                               |
| version_id     | uuid                     |         | true     |          |                                                                       | L1 加密:否 固定的版本（install）                                    |
| archive_sha256 | bytea                    |         | true     |          |                                                                       | L1 加密:否 固定的归档杂凑（install，等于版本行）                            |
| created_by     | uuid                     |         | false    |          | [public.members](public.members.md)                                   | L1 加密:否 建立者                                               |
| created_at     | timestamp with time zone | now()   | false    |          |                                                                       | L1 加密:否 建立时间                                              |
| updated_by     | uuid                     |         | true     |          | [public.members](public.members.md)                                   | L1 加密:否 最近更新者                                             |
| updated_at     | timestamp with time zone |         | true     |          |                                                                       | L1 加密:否 最近更新时间                                            |

## Constraints

| Name                                                            | Type        | Definition                                                                                                                                                                                                                                           |
| --------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| plugin_installs_archive_sha256_check                            | CHECK       | CHECK ((octet_length(archive_sha256) = 32))                                                                                                                                                                                                          |
| plugin_installs_check                                           | CHECK       | CHECK ((((scope = 'tenant'::text) AND (space_id IS NULL) AND (member_id IS NULL)) OR ((scope = 'space'::text) AND (space_id IS NOT NULL) AND (member_id IS NULL)) OR ((scope = 'member'::text) AND (space_id IS NULL) AND (member_id IS NOT NULL)))) |
| plugin_installs_check1                                          | CHECK       | CHECK (((scope <> 'member'::text) OR (member_id = created_by)))                                                                                                                                                                                      |
| plugin_installs_check2                                          | CHECK       | CHECK (((kind = 'install'::text) = ((source IS NOT NULL) AND (entry_id IS NOT NULL) AND (version_id IS NOT NULL) AND (archive_sha256 IS NOT NULL))))                                                                                                 |
| plugin_installs_check3                                          | CHECK       | CHECK (((kind = 'install'::text) OR ((source IS NULL) AND (entry_id IS NULL) AND (version_id IS NULL) AND (archive_sha256 IS NULL))))                                                                                                                |
| plugin_installs_kind_check                                      | CHECK       | CHECK ((kind = ANY (ARRAY['install'::text, 'disable'::text])))                                                                                                                                                                                       |
| plugin_installs_package_name_check                              | CHECK       | CHECK (((package_name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$'::text) AND (length(package_name) <= 214)))                                                                                                                             |
| plugin_installs_scope_check                                     | CHECK       | CHECK ((scope = ANY (ARRAY['tenant'::text, 'space'::text, 'member'::text])))                                                                                                                                                                         |
| plugin_installs_source_check                                    | CHECK       | CHECK ((source = ANY (ARRAY['platform'::text, 'tenant'::text])))                                                                                                                                                                                     |
| plugin_installs_tenant_id_created_by_fkey                       | FOREIGN KEY | FOREIGN KEY (tenant_id, created_by) REFERENCES members(tenant_id, id)                                                                                                                                                                                |
| plugin_installs_tenant_id_member_id_fkey                        | FOREIGN KEY | FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)                                                                                                                                                                                 |
| plugin_installs_tenant_id_updated_by_fkey                       | FOREIGN KEY | FOREIGN KEY (tenant_id, updated_by) REFERENCES members(tenant_id, id)                                                                                                                                                                                |
| plugin_installs_tenant_id_space_id_fkey                         | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                                                                                                                                                                   |
| plugin_installs_pkey                                            | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                                                                                                                                     |
| plugin_installs_tenant_id_id_key                                | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                                                                                                                                               |
| plugin_installs_tenant_id_kind_scope_space_id_member_id_pac_key | UNIQUE      | UNIQUE NULLS NOT DISTINCT (tenant_id, kind, scope, space_id, member_id, package_name)                                                                                                                                                                |

## Indexes

| Name                                                            | Definition                                                                                                                                                                                               |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| plugin_installs_pkey                                            | CREATE UNIQUE INDEX plugin_installs_pkey ON public.plugin_installs USING btree (id)                                                                                                                      |
| plugin_installs_tenant_id_id_key                                | CREATE UNIQUE INDEX plugin_installs_tenant_id_id_key ON public.plugin_installs USING btree (tenant_id, id)                                                                                               |
| plugin_installs_tenant_id_kind_scope_space_id_member_id_pac_key | CREATE UNIQUE INDEX plugin_installs_tenant_id_kind_scope_space_id_member_id_pac_key ON public.plugin_installs USING btree (tenant_id, kind, scope, space_id, member_id, package_name) NULLS NOT DISTINCT |
| plugin_installs_sha                                             | CREATE INDEX plugin_installs_sha ON public.plugin_installs USING btree (archive_sha256) WHERE (archive_sha256 IS NOT NULL)                                                                               |

## Triggers

| Name                  | Definition                                                                                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| plugin_installs_guard | CREATE TRIGGER plugin_installs_guard BEFORE INSERT OR UPDATE OF version_id, archive_sha256, source, entry_id, package_name, kind ON public.plugin_installs FOR EACH ROW EXECUTE FUNCTION plugin_installs_guard() |

## Relations

![er](public.plugin_installs.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
