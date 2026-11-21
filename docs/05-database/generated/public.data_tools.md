# public.data_tools

## Description

## Columns

| Name                | Type                     | Default         | Nullable | Children | Parents                                                                                 | Comment                                                                                                                |
| ------------------- | ------------------------ | --------------- | -------- | -------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| id                  | uuid                     |                 | false    |          |                                                                                         | L1 加密:否 工具记录标识                                                                                                         |
| tenant_id           | uuid                     |                 | false    |          | [public.members](public.members.md) [public.plugin_installs](public.plugin_installs.md) | L1 加密:否 所属租户                                                                                                           |
| install_id          | uuid                     |                 | false    |          | [public.plugin_installs](public.plugin_installs.md)                                     | L1 加密:否 安装（确认按安装记录，安全 M3）                                                                                              |
| archive_sha256      | bytea                    |                 | false    |          |                                                                                         | L1 加密:否 归档杂凑                                                                                                           |
| version_source      | text                     |                 | false    |          |                                                                                         | L1 加密:否 版本来源市场                                                                                                         |
| version_id          | uuid                     |                 | false    |          |                                                                                         | L1 加密:否 版本                                                                                                             |
| server              | text                     |                 | false    |          |                                                                                         | L1 加密:否 服务器名                                                                                                           |
| tool                | text                     |                 | false    |          |                                                                                         | L1 加密:否 工具名                                                                                                            |
| declared            | jsonb                    |                 | false    |          |                                                                                         | L1 加密:否 声明中的工具项（规范化后）                                                                                                  |
| observed            | jsonb                    |                 | true     |          |                                                                                         | L2 加密:否 运行中观察到的名称、说明与输入模式（第三方文本，经回显检查与输入防护；规格 021 T025 改标 L2：外部自由文本）                                                   |
| observed_signature  | bytea                    |                 | true     |          |                                                                                         | L1 加密:否 观察到的工具签名（部署套件的杂凑：intl SHA-256，sm SM3；规格 021 表 A A7）                                                            |
| observed_at         | timestamp with time zone |                 | true     |          |                                                                                         | L1 加密:否 观察时间                                                                                                           |
| state               | text                     | 'pending'::text | false    |          |                                                                                         | L1 加密:否 pending / confirmed / blocked / write-unsupported                                                              |
| blocked_reason      | text                     |                 | true     |          |                                                                                         | L1 加密:否 不可确认的原因                                                                                                        |
| confirmed           | jsonb                    |                 | true     |          |                                                                                         | L1 加密:否 租户管理员的确认值（只能收紧声明）                                                                                              |
| confirmed_signature | bytea                    |                 | true     |          |                                                                                         | L1 加密:否 确认时的签名                                                                                                         |
| confirmed_by        | uuid                     |                 | true     |          | [public.members](public.members.md)                                                     | L1 加密:否 确认者                                                                                                            |
| confirmed_at        | timestamp with time zone |                 | true     |          |                                                                                         | L1 加密:否 确认时间                                                                                                           |

## Constraints

| Name                                                           | Type        | Definition                                                                                                                                                              |
| -------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| data_tools_archive_sha256_check                                | CHECK       | CHECK ((octet_length(archive_sha256) = 32))                                                                                                                             |
| data_tools_blocked_reason_check                                | CHECK       | CHECK ((blocked_reason = ANY (ARRAY['tool-blocked'::text, 'tool-metadata-too-large'::text])))                                                                           |
| data_tools_check                                               | CHECK       | CHECK (((state = 'blocked'::text) = (blocked_reason IS NOT NULL)))                                                                                                      |
| data_tools_check1                                              | CHECK       | CHECK (((state <> 'confirmed'::text) OR ((confirmed IS NOT NULL) AND (confirmed_signature IS NOT NULL) AND (confirmed_by IS NOT NULL) AND (confirmed_at IS NOT NULL)))) |
| data_tools_confirmed_check                                     | CHECK       | CHECK (((confirmed IS NULL) OR ((jsonb_typeof(confirmed) = 'object'::text) AND (octet_length((confirmed)::text) <= 16384))))                                            |
| data_tools_confirmed_signature_check                           | CHECK       | CHECK ((octet_length(confirmed_signature) = 32))                                                                                                                        |
| data_tools_declared_check                                      | CHECK       | CHECK (((jsonb_typeof(declared) = 'object'::text) AND (octet_length((declared)::text) <= 16384)))                                                                       |
| data_tools_observed_check                                      | CHECK       | CHECK (((observed IS NULL) OR ((jsonb_typeof(observed) = 'object'::text) AND (octet_length((observed)::text) <= 24576))))                                               |
| data_tools_observed_signature_check                            | CHECK       | CHECK ((octet_length(observed_signature) = 32))                                                                                                                         |
| data_tools_server_check                                        | CHECK       | CHECK ((server ~ '^[a-z][a-z0-9_-]{0,31}$'::text))                                                                                                                      |
| data_tools_state_check                                         | CHECK       | CHECK ((state = ANY (ARRAY['pending'::text, 'confirmed'::text, 'blocked'::text, 'write-unsupported'::text])))                                                           |
| data_tools_tool_check                                          | CHECK       | CHECK ((tool ~ '^[A-Za-z0-9_-]{1,64}$'::text))                                                                                                                          |
| data_tools_version_source_check                                | CHECK       | CHECK ((version_source = ANY (ARRAY['platform'::text, 'tenant'::text])))                                                                                                |
| data_tools_tenant_id_confirmed_by_fkey                         | FOREIGN KEY | FOREIGN KEY (tenant_id, confirmed_by) REFERENCES members(tenant_id, id)                                                                                                 |
| data_tools_tenant_id_install_id_fkey                           | FOREIGN KEY | FOREIGN KEY (tenant_id, install_id) REFERENCES plugin_installs(tenant_id, id) ON DELETE CASCADE                                                                         |
| data_tools_pkey                                                | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                                                        |
| data_tools_tenant_id_install_id_archive_sha256_server_tool_key | UNIQUE      | UNIQUE (tenant_id, install_id, archive_sha256, server, tool)                                                                                                            |

## Indexes

| Name                                                           | Definition                                                                                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| data_tools_pkey                                                | CREATE UNIQUE INDEX data_tools_pkey ON public.data_tools USING btree (id)                                                                                                 |
| data_tools_tenant_id_install_id_archive_sha256_server_tool_key | CREATE UNIQUE INDEX data_tools_tenant_id_install_id_archive_sha256_server_tool_key ON public.data_tools USING btree (tenant_id, install_id, archive_sha256, server, tool) |

## Triggers

| Name              | Definition                                                                                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| data_catalog_bump | CREATE TRIGGER data_catalog_bump AFTER INSERT OR DELETE OR UPDATE ON public.data_tools FOR EACH ROW EXECUTE FUNCTION data_catalog_bump() |

## Relations

![er](public.data_tools.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
