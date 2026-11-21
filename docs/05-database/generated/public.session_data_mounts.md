# public.session_data_mounts

## Description

## Columns

| Name           | Type                     | Default | Nullable | Children | Parents                               | Comment                                                             |
| -------------- | ------------------------ | ------- | -------- | -------- | ------------------------------------- | ------------------------------------------------------------------- |
| tenant_id      | uuid                     |         | false    |          | [public.sessions](public.sessions.md) | L1 加密:否 所属租户                                                        |
| session_id     | uuid                     |         | false    |          | [public.sessions](public.sessions.md) | L1 加密:否 会话                                                          |
| mount_id       | text                     |         | false    |          |                                       | L1 加密:否 挂载 id（安装与服务器名的确定性摘要）                                        |
| install_id     | uuid                     |         | false    |          |                                       | L1 加密:否 安装（不设外键：卸载后挂载拒绝 data-plugin-unavailable）                    |
| version_source | text                     |         | false    |          |                                       | L1 加密:否 版本来源市场                                                      |
| version_id     | uuid                     |         | false    |          |                                       | L1 加密:否 会话创建时的版本                                                    |
| archive_sha256 | bytea                    |         | false    |          |                                       | L1 加密:否 会话创建时的归档杂凑                                                  |
| server         | text                     |         | false    |          |                                       | L1 加密:否 服务器名（挂载名）                                                   |
| kernel_version | text                     |         | false    |          |                                       | L1 加密:否 会话创建时实例的内核版本                                                |
| created_at     | timestamp with time zone | now()   | false    |          |                                       | L1 加密:否 创建时间                                                        |

## Constraints

| Name                                                | Type        | Definition                                                                               |
| --------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------- |
| session_data_mounts_archive_sha256_check            | CHECK       | CHECK ((octet_length(archive_sha256) = 32))                                              |
| session_data_mounts_kernel_version_check            | CHECK       | CHECK (((length(kernel_version) >= 1) AND (length(kernel_version) <= 64)))               |
| session_data_mounts_mount_id_check                  | CHECK       | CHECK ((mount_id ~ '^[a-z2-7]{16}$'::text))                                              |
| session_data_mounts_server_check                    | CHECK       | CHECK ((server ~ '^[a-z][a-z0-9_-]{0,31}$'::text))                                       |
| session_data_mounts_version_source_check            | CHECK       | CHECK ((version_source = ANY (ARRAY['platform'::text, 'tenant'::text])))                 |
| session_data_mounts_tenant_id_session_id_fkey       | FOREIGN KEY | FOREIGN KEY (tenant_id, session_id) REFERENCES sessions(tenant_id, id) ON DELETE CASCADE |
| session_data_mounts_pkey                            | PRIMARY KEY | PRIMARY KEY (tenant_id, session_id, mount_id)                                            |
| session_data_mounts_tenant_id_session_id_server_key | UNIQUE      | UNIQUE (tenant_id, session_id, server)                                                   |

## Indexes

| Name                                                | Definition                                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| session_data_mounts_pkey                            | CREATE UNIQUE INDEX session_data_mounts_pkey ON public.session_data_mounts USING btree (tenant_id, session_id, mount_id)                          |
| session_data_mounts_tenant_id_session_id_server_key | CREATE UNIQUE INDEX session_data_mounts_tenant_id_session_id_server_key ON public.session_data_mounts USING btree (tenant_id, session_id, server) |

## Triggers

| Name                          | Definition                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| session_data_mounts_immutable | CREATE TRIGGER session_data_mounts_immutable BEFORE UPDATE ON public.session_data_mounts FOR EACH ROW EXECUTE FUNCTION session_data_mounts_immutable() |

## Relations

![er](public.session_data_mounts.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
