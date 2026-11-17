# public.plugins

## Description

## Columns

| Name               | Type                     | Default           | Nullable | Children                                                                                                                                                                    | Parents                                                                                                                   | Comment                                                                  |
| ------------------ | ------------------------ | ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| id                 | uuid                     | gen_random_uuid() | false    | [public.plugin_versions](public.plugin_versions.md) [public.plugin_drafts](public.plugin_drafts.md) [public.plugin_runner_assignments](public.plugin_runner_assignments.md) | [public.plugin_versions](public.plugin_versions.md)                                                                       | L1 加密:否 插件标识（运行容器令牌的 aud）                                                |
| tenant_id          | uuid                     |                   | false    | [public.plugin_versions](public.plugin_versions.md) [public.plugin_drafts](public.plugin_drafts.md) [public.plugin_runner_assignments](public.plugin_runner_assignments.md) | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.plugin_versions](public.plugin_versions.md) | L1 加密:否 所属租户                                                             |
| space_id           | uuid                     |                   | false    |                                                                                                                                                                             | [public.spaces](public.spaces.md)                                                                                         | L1 加密:否 所属空间（已发布插件只在本空间可见）                                               |
| name               | text                     |                   | false    |                                                                                                                                                                             |                                                                                                                           | L1 加密:否 名称 p-<slug>（租户内唯一，新建时占用）                                         |
| title              | text                     |                   | false    |                                                                                                                                                                             |                                                                                                                           | L1 加密:否 标题                                                               |
| description        | text                     | ''::text          | false    |                                                                                                                                                                             |                                                                                                                           | L1 加密:否 描述                                                               |
| author_id          | uuid                     |                   | true     |                                                                                                                                                                             | [public.members](public.members.md)                                                                                       | L1 加密:否 作者（删除权恢复后可置空）                                                    |
| status             | text                     | 'active'::text    | false    |                                                                                                                                                                             |                                                                                                                           | L1 加密:否 active / suspended（生产重载过多，自动暂停）/ retired（停用）                     |
| current_version_id | uuid                     |                   | true     |                                                                                                                                                                             | [public.plugin_versions](public.plugin_versions.md)                                                                       | L1 加密:否 当前发布版本（从未发布为空）                                                   |
| suspended_reason   | text                     |                   | true     |                                                                                                                                                                             |                                                                                                                           | L1 加密:否 暂停原因（固定代码，如 reload-limit；只在 suspended 时）                         |
| created_at         | timestamp with time zone | now()             | false    |                                                                                                                                                                             |                                                                                                                           | L1 加密:否 创建时间                                                             |
| updated_at         | timestamp with time zone | now()             | false    |                                                                                                                                                                             |                                                                                                                           | L1 加密:否 最近更新时间                                                           |

## Constraints

| Name                              | Type        | Definition                                                                                           |
| --------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------- |
| plugins_check                     | CHECK       | CHECK (((status = 'suspended'::text) OR (suspended_reason IS NULL)))                                 |
| plugins_description_check         | CHECK       | CHECK ((char_length(description) <= 200))                                                            |
| plugins_name_check                | CHECK       | CHECK ((name ~ '^p-[a-z][a-z0-9-]{1,28}$'::text))                                                    |
| plugins_status_check              | CHECK       | CHECK ((status = ANY (ARRAY['active'::text, 'suspended'::text, 'retired'::text])))                   |
| plugins_suspended_reason_check    | CHECK       | CHECK (((char_length(suspended_reason) >= 1) AND (char_length(suspended_reason) <= 64)))             |
| plugins_title_check               | CHECK       | CHECK (((char_length(title) >= 1) AND (char_length(title) <= 40)))                                   |
| plugins_tenant_id_author_id_fkey  | FOREIGN KEY | FOREIGN KEY (tenant_id, author_id) REFERENCES members(tenant_id, id)                                 |
| plugins_tenant_id_space_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                   |
| plugins_pkey                      | PRIMARY KEY | PRIMARY KEY (id)                                                                                     |
| plugins_tenant_id_id_key          | UNIQUE      | UNIQUE (tenant_id, id)                                                                               |
| plugins_tenant_id_space_id_id_key | UNIQUE      | UNIQUE (tenant_id, space_id, id)                                                                     |
| plugins_tenant_id_name_key        | UNIQUE      | UNIQUE (tenant_id, name)                                                                             |
| plugins_current_version_fk        | FOREIGN KEY | FOREIGN KEY (tenant_id, id, current_version_id) REFERENCES plugin_versions(tenant_id, plugin_id, id) |

## Indexes

| Name                              | Definition                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| plugins_pkey                      | CREATE UNIQUE INDEX plugins_pkey ON public.plugins USING btree (id)                                           |
| plugins_tenant_id_id_key          | CREATE UNIQUE INDEX plugins_tenant_id_id_key ON public.plugins USING btree (tenant_id, id)                    |
| plugins_tenant_id_space_id_id_key | CREATE UNIQUE INDEX plugins_tenant_id_space_id_id_key ON public.plugins USING btree (tenant_id, space_id, id) |
| plugins_tenant_id_name_key        | CREATE UNIQUE INDEX plugins_tenant_id_name_key ON public.plugins USING btree (tenant_id, name)                |
| plugins_space                     | CREATE INDEX plugins_space ON public.plugins USING btree (tenant_id, space_id, status)                        |

## Triggers

| Name          | Definition                                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| plugins_guard | CREATE TRIGGER plugins_guard BEFORE UPDATE ON public.plugins FOR EACH ROW EXECUTE FUNCTION plugins_guard() |

## Relations

![er](public.plugins.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
