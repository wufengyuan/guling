# public.data_sources

## Description

## Columns

| Name               | Type                     | Default        | Nullable | Children                                                      | Parents                                                                 | Comment                                                            |
| ------------------ | ------------------------ | -------------- | -------- | ------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------ |
| id                 | uuid                     |                | false    | [public.data_plugin_bindings](public.data_plugin_bindings.md) |                                                                         | L1 加密:否 数据源标识                                                      |
| tenant_id          | uuid                     |                | false    | [public.data_plugin_bindings](public.data_plugin_bindings.md) | [public.tenants](public.tenants.md) [public.members](public.members.md) | L1 加密:否 所属租户                                                       |
| name               | text                     |                | false    |                                                               |                                                                         | L1 加密:否 名称（≤ 40）                                                   |
| protocol           | text                     |                | false    |                                                               |                                                                         | L1 加密:否 协议（只作显示；中继按 TCP 转发）                                        |
| hostname           | text                     |                | false    |                                                               |                                                                         | L1 加密:否 登记的主机名（域内基础设施地址，不是个人信息）                                    |
| port               | integer                  |                | false    |                                                               |                                                                         | L1 加密:否 登记端口                                                       |
| state              | text                     | 'active'::text | false    |                                                               |                                                                         | L1 加密:否 active / disabled                                          |
| disabled_reason    | text                     |                | true     |                                                               |                                                                         | L2 加密:否 停用原因（管理员填写的自由文本；规格 021 T025 改标 L2）                         |
| pinned             | inet[]                   |                | false    |                                                               |                                                                         | L1 加密:否 钉住的地址（登记与刷新时只经 DNS 解析）                                     |
| pinned_at          | timestamp with time zone | now()          | false    |                                                               |                                                                         | L1 加密:否 最近钉住时间                                                     |
| allowlist_entry_id | uuid                     |                | true     |                                                               |                                                                         | L1 加密:否 覆盖它的允许清单条目                                                 |
| created_by         | uuid                     |                | false    |                                                               | [public.members](public.members.md)                                     | L1 加密:否 登记者（租户管理员）                                                 |
| created_at         | timestamp with time zone | now()          | false    |                                                               |                                                                         | L1 加密:否 登记时间                                                       |
| updated_at         | timestamp with time zone | now()          | false    |                                                               |                                                                         | L1 加密:否 最近更新时间                                                     |

## Constraints

| Name                                     | Type        | Definition                                                                                                                                                   |
| ---------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| data_sources_check                       | CHECK       | CHECK (((state = 'disabled'::text) = (disabled_reason IS NOT NULL)))                                                                                         |
| data_sources_disabled_reason_check       | CHECK       | CHECK ((disabled_reason = ANY (ARRAY['always-denied'::text, 'outside-allowlist'::text, 'resolve-failed'::text, 'mixed'::text, 'allowlist-removed'::text])))  |
| data_sources_hostname_check              | CHECK       | CHECK ((((length(hostname) >= 3) AND (length(hostname) <= 253)) AND (hostname ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'::text))) |
| data_sources_name_check                  | CHECK       | CHECK (((char_length(name) >= 1) AND (char_length(name) <= 40)))                                                                                             |
| data_sources_pinned_check                | CHECK       | CHECK (((cardinality(pinned) >= 1) AND (cardinality(pinned) <= 32)))                                                                                         |
| data_sources_port_check                  | CHECK       | CHECK (((port >= 1) AND (port <= 65535)))                                                                                                                    |
| data_sources_protocol_check              | CHECK       | CHECK ((protocol = ANY (ARRAY['postgresql'::text, 'https'::text, 'tls'::text])))                                                                             |
| data_sources_state_check                 | CHECK       | CHECK ((state = ANY (ARRAY['active'::text, 'disabled'::text])))                                                                                              |
| data_sources_tenant_id_fkey              | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                                                                                                               |
| data_sources_tenant_id_created_by_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, created_by) REFERENCES members(tenant_id, id)                                                                                        |
| data_sources_pkey                        | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                                             |
| data_sources_tenant_id_id_key            | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                                                       |
| data_sources_tenant_id_name_key          | UNIQUE      | UNIQUE (tenant_id, name)                                                                                                                                     |
| data_sources_tenant_id_hostname_port_key | UNIQUE      | UNIQUE (tenant_id, hostname, port)                                                                                                                           |

## Indexes

| Name                                     | Definition                                                                                                                  |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| data_sources_pkey                        | CREATE UNIQUE INDEX data_sources_pkey ON public.data_sources USING btree (id)                                               |
| data_sources_tenant_id_id_key            | CREATE UNIQUE INDEX data_sources_tenant_id_id_key ON public.data_sources USING btree (tenant_id, id)                        |
| data_sources_tenant_id_name_key          | CREATE UNIQUE INDEX data_sources_tenant_id_name_key ON public.data_sources USING btree (tenant_id, name)                    |
| data_sources_tenant_id_hostname_port_key | CREATE UNIQUE INDEX data_sources_tenant_id_hostname_port_key ON public.data_sources USING btree (tenant_id, hostname, port) |

## Relations

![er](public.data_sources.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
