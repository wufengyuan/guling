# public.data_plugin_bindings

## Description

## Columns

| Name           | Type                     | Default | Nullable | Children | Parents                                                                                                                                                                                             | Comment                                             |
| -------------- | ------------------------ | ------- | -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| id             | uuid                     |         | false    |          |                                                                                                                                                                                                     | L1 加密:否 绑定标识                                        |
| tenant_id      | uuid                     |         | false    |          | [public.members](public.members.md) [public.plugin_installs](public.plugin_installs.md) [public.data_sources](public.data_sources.md) [public.data_credential_refs](public.data_credential_refs.md) | L1 加密:否 所属租户                                        |
| install_id     | uuid                     |         | false    |          | [public.plugin_installs](public.plugin_installs.md) [public.data_credential_refs](public.data_credential_refs.md)                                                                                   | L1 加密:否 数据插件安装                                      |
| server         | text                     |         | false    |          |                                                                                                                                                                                                     | L1 加密:否 声明中的服务器名                                    |
| source_name    | text                     |         | false    |          |                                                                                                                                                                                                     | L1 加密:否 声明中的逻辑数据源名                                  |
| data_source_id | uuid                     |         | false    |          | [public.data_sources](public.data_sources.md)                                                                                                                                                       | L1 加密:否 绑定的登记数据源                                    |
| credential_ref | text                     |         | false    |          | [public.data_credential_refs](public.data_credential_refs.md)                                                                                                                                       | L1 加密:否 凭据引用（不是凭据；归属须为同一安装）                         |
| account_ack    | boolean                  |         | false    |          |                                                                                                                                                                                                     | L1 加密:否 已确认该账号为最小权限的只读账号（恒真）                        |
| created_by     | uuid                     |         | false    |          | [public.members](public.members.md)                                                                                                                                                                 | L1 加密:否 绑定者（租户管理员）                                  |
| created_at     | timestamp with time zone | now()   | false    |          |                                                                                                                                                                                                     | L1 加密:否 绑定时间                                        |

## Constraints

| Name                                                            | Type        | Definition                                                                                                                 |
| --------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| data_plugin_bindings_account_ack_check                          | CHECK       | CHECK (account_ack)                                                                                                        |
| data_plugin_bindings_server_check                               | CHECK       | CHECK ((server ~ '^[a-z][a-z0-9_-]{0,31}$'::text))                                                                         |
| data_plugin_bindings_source_name_check                          | CHECK       | CHECK ((source_name ~ '^[a-z][a-z0-9_-]{0,31}$'::text))                                                                    |
| data_plugin_bindings_tenant_id_created_by_fkey                  | FOREIGN KEY | FOREIGN KEY (tenant_id, created_by) REFERENCES members(tenant_id, id)                                                      |
| data_plugin_bindings_tenant_id_install_id_fkey                  | FOREIGN KEY | FOREIGN KEY (tenant_id, install_id) REFERENCES plugin_installs(tenant_id, id) ON DELETE CASCADE                            |
| data_plugin_bindings_tenant_id_data_source_id_fkey              | FOREIGN KEY | FOREIGN KEY (tenant_id, data_source_id) REFERENCES data_sources(tenant_id, id)                                             |
| data_plugin_bindings_tenant_id_credential_ref_install_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, credential_ref, install_id) REFERENCES data_credential_refs(tenant_id, credential_ref, install_id) |
| data_plugin_bindings_pkey                                       | PRIMARY KEY | PRIMARY KEY (id)                                                                                                           |
| data_plugin_bindings_tenant_id_install_id_server_source_nam_key | UNIQUE      | UNIQUE (tenant_id, install_id, server, source_name)                                                                        |

## Indexes

| Name                                                            | Definition                                                                                                                                                                  |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| data_plugin_bindings_pkey                                       | CREATE UNIQUE INDEX data_plugin_bindings_pkey ON public.data_plugin_bindings USING btree (id)                                                                               |
| data_plugin_bindings_tenant_id_install_id_server_source_nam_key | CREATE UNIQUE INDEX data_plugin_bindings_tenant_id_install_id_server_source_nam_key ON public.data_plugin_bindings USING btree (tenant_id, install_id, server, source_name) |

## Triggers

| Name              | Definition                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| data_catalog_bump | CREATE TRIGGER data_catalog_bump AFTER INSERT OR DELETE OR UPDATE ON public.data_plugin_bindings FOR EACH ROW EXECUTE FUNCTION data_catalog_bump() |

## Relations

![er](public.data_plugin_bindings.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
