# public.data_plugin_space_roles

## Description

## Columns

| Name          | Type                     | Default | Nullable | Children | Parents                                                                                                                   | Comment                                                                    |
| ------------- | ------------------------ | ------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| tenant_id     | uuid                     |         | false    |          | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.plugin_installs](public.plugin_installs.md) | L1 加密:否 所属租户                                                               |
| install_id    | uuid                     |         | false    |          | [public.plugin_installs](public.plugin_installs.md)                                                                       | L1 加密:否 数据插件安装                                                             |
| space_id      | uuid                     |         | false    |          | [public.spaces](public.spaces.md)                                                                                         | L1 加密:否 空间                                                                 |
| ceiling_roles | text[]                   |         | true     |          |                                                                                                                           | L1 加密:否 租户管理员设定的角色上限（null 不限，空数组拒绝全部角色）                                    |
| roles         | text[]                   |         | true     |          |                                                                                                                           | L1 加密:否 空间负责人在上限内的收窄（null 不限；上限非 null 时须为其子集）                              |
| updated_by    | uuid                     |         | false    |          | [public.members](public.members.md)                                                                                       | L1 加密:否 最近更新者                                                              |
| updated_at    | timestamp with time zone | now()   | false    |          |                                                                                                                           | L1 加密:否 最近更新时间                                                             |

## Constraints

| Name                                              | Type        | Definition                                                                                                                        |
| ------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------- |
| data_plugin_space_roles_ceiling_roles_check       | CHECK       | CHECK (((ceiling_roles IS NULL) OR ((cardinality(ceiling_roles) <= 16) AND (array_position(ceiling_roles, NULL::text) IS NULL)))) |
| data_plugin_space_roles_roles_check               | CHECK       | CHECK (((roles IS NULL) OR ((cardinality(roles) <= 16) AND (array_position(roles, NULL::text) IS NULL))))                         |
| data_plugin_space_roles_tenant_id_updated_by_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, updated_by) REFERENCES members(tenant_id, id)                                                             |
| data_plugin_space_roles_tenant_id_space_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                                                |
| data_plugin_space_roles_tenant_id_install_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, install_id) REFERENCES plugin_installs(tenant_id, id) ON DELETE CASCADE                                   |
| data_plugin_space_roles_pkey                      | PRIMARY KEY | PRIMARY KEY (tenant_id, install_id, space_id)                                                                                     |

## Indexes

| Name                         | Definition                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| data_plugin_space_roles_pkey | CREATE UNIQUE INDEX data_plugin_space_roles_pkey ON public.data_plugin_space_roles USING btree (tenant_id, install_id, space_id) |

## Triggers

| Name                          | Definition                                                                                                                                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| data_plugin_space_roles_guard | CREATE TRIGGER data_plugin_space_roles_guard BEFORE INSERT OR UPDATE ON public.data_plugin_space_roles FOR EACH ROW EXECUTE FUNCTION data_plugin_space_roles_guard() |

## Relations

![er](public.data_plugin_space_roles.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
