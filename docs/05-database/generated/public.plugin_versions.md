# public.plugin_versions

## Description

## Columns

| Name          | Type                     | Default           | Nullable | Children                                                                                                    | Parents                                                                 | Comment                                                                 |
| ------------- | ------------------------ | ----------------- | -------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| id            | uuid                     | gen_random_uuid() | false    | [public.plugins](public.plugins.md) [public.plugin_runner_assignments](public.plugin_runner_assignments.md) |                                                                         | L1 加密:否 版本标识                                                            |
| tenant_id     | uuid                     |                   | false    | [public.plugins](public.plugins.md) [public.plugin_runner_assignments](public.plugin_runner_assignments.md) | [public.members](public.members.md) [public.plugins](public.plugins.md) | L1 加密:否 所属租户                                                            |
| plugin_id     | uuid                     |                   | false    | [public.plugins](public.plugins.md) [public.plugin_runner_assignments](public.plugin_runner_assignments.md) | [public.plugins](public.plugins.md)                                     | L1 加密:否 所属插件                                                            |
| version       | integer                  |                   | false    |                                                                                                             |                                                                         | L1 加密:否 版本号（该插件内递增）                                                     |
| bundle        | jsonb                    |                   | false    |                                                                                                             |                                                                         | L1 加密:否 源码包（只含 .ts 源码与合成或参考数据，R97；审核时全文可见）                              |
| bundle_hash   | bytea                    |                   | false    |                                                                                                             |                                                                         | L1 加密:否 源码包杂凑（SHA-256，规范 JSON；批准时以写入行重算）                                |
| manifest      | jsonb                    |                   | false    |                                                                                                             |                                                                         | L1 加密:否 批准时的工具清单（名称、级别、参数结构）                                            |
| manifest_hash | bytea                    |                   | false    |                                                                                                             |                                                                         | L1 加密:否 清单杂凑（生产收录时须一致，否则 plugin.manifest-mismatch）                      |
| author_id     | uuid                     |                   | true     |                                                                                                             | [public.members](public.members.md)                                     | L1 加密:否 作者（删除权恢复后可置空）                                                   |
| approved_by   | uuid                     |                   | true     |                                                                                                             | [public.members](public.members.md)                                     | L1 加密:否 批准人（不得为作者；删除权恢复后可置空）                                            |
| fallback      | boolean                  | false             | false    |                                                                                                             |                                                                         | L1 加密:否 由租户管理员兜底审核（空间没有作者以外的在职负责人）                                      |
| approved_at   | timestamp with time zone |                   | false    |                                                                                                             |                                                                         | L1 加密:否 批准时间                                                            |
| created_at    | timestamp with time zone | now()             | false    |                                                                                                             |                                                                         | L1 加密:否 写入时间                                                            |

## Constraints

| Name                                       | Type        | Definition                                                                                      |
| ------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------- |
| plugin_versions_bundle_check               | CHECK       | CHECK (((jsonb_typeof(bundle) = 'object'::text) AND (octet_length((bundle)::text) <= 1572864))) |
| plugin_versions_bundle_hash_check          | CHECK       | CHECK ((octet_length(bundle_hash) = 32))                                                        |
| plugin_versions_check                      | CHECK       | CHECK (((author_id IS NULL) OR (approved_by IS NULL) OR (author_id <> approved_by)))            |
| plugin_versions_manifest_check             | CHECK       | CHECK ((jsonb_typeof(manifest) = 'array'::text))                                                |
| plugin_versions_manifest_hash_check        | CHECK       | CHECK ((octet_length(manifest_hash) = 32))                                                      |
| plugin_versions_version_check              | CHECK       | CHECK ((version > 0))                                                                           |
| plugin_versions_tenant_id_approved_by_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, approved_by) REFERENCES members(tenant_id, id)                          |
| plugin_versions_tenant_id_author_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, author_id) REFERENCES members(tenant_id, id)                            |
| plugin_versions_tenant_id_plugin_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, plugin_id) REFERENCES plugins(tenant_id, id)                            |
| plugin_versions_pkey                       | PRIMARY KEY | PRIMARY KEY (id)                                                                                |
| plugin_versions_tenant_id_id_key           | UNIQUE      | UNIQUE (tenant_id, id)                                                                          |
| plugin_versions_tenant_id_plugin_id_id_key | UNIQUE      | UNIQUE (tenant_id, plugin_id, id)                                                               |
| plugin_versions_plugin_id_version_key      | UNIQUE      | UNIQUE (plugin_id, version)                                                                     |

## Indexes

| Name                                       | Definition                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| plugin_versions_pkey                       | CREATE UNIQUE INDEX plugin_versions_pkey ON public.plugin_versions USING btree (id)                                             |
| plugin_versions_tenant_id_id_key           | CREATE UNIQUE INDEX plugin_versions_tenant_id_id_key ON public.plugin_versions USING btree (tenant_id, id)                      |
| plugin_versions_tenant_id_plugin_id_id_key | CREATE UNIQUE INDEX plugin_versions_tenant_id_plugin_id_id_key ON public.plugin_versions USING btree (tenant_id, plugin_id, id) |
| plugin_versions_plugin_id_version_key      | CREATE UNIQUE INDEX plugin_versions_plugin_id_version_key ON public.plugin_versions USING btree (plugin_id, version)            |

## Triggers

| Name                      | Definition                                                                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| plugin_versions_immutable | CREATE TRIGGER plugin_versions_immutable BEFORE DELETE OR UPDATE ON public.plugin_versions FOR EACH ROW EXECUTE FUNCTION plugin_versions_immutable() |

## Relations

![er](public.plugin_versions.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
