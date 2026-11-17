# public.plugin_runner_assignments

## Description

## Columns

| Name                | Type                     | Default         | Nullable | Children | Parents                                                                                                                                                                     | Comment                                                                    |
| ------------------- | ------------------------ | --------------- | -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| runner_id           | text                     |                 | false    |          |                                                                                                                                                                             | L1 加密:否 运行容器 id（如 plugin-runner-t1；配置 PLUGIN_RUNNERS 中的 id）                |
| tenant_id           | uuid                     |                 | false    |          | [public.members](public.members.md) [public.plugins](public.plugins.md) [public.plugin_versions](public.plugin_versions.md) [public.plugin_drafts](public.plugin_drafts.md) | L1 加密:否 固定的租户（换租户须先回收并由监督进程确认）                                             |
| class               | text                     |                 | false    |          |                                                                                                                                                                             | L1 加密:否 运行容器类别：trial / production                                          |
| plugin_id           | uuid                     |                 | false    |          | [public.plugins](public.plugins.md) [public.plugin_versions](public.plugin_versions.md) [public.plugin_drafts](public.plugin_drafts.md)                                     | L1 加密:否 加载的插件                                                              |
| draft_id            | uuid                     |                 | true     |          | [public.plugin_drafts](public.plugin_drafts.md)                                                                                                                             | L1 加密:否 试跑：加载的草稿                                                           |
| version_id          | uuid                     |                 | true     |          | [public.plugin_versions](public.plugin_versions.md)                                                                                                                         | L1 加密:否 生产：加载的发布版本                                                         |
| author_id           | uuid                     |                 | true     |          | [public.members](public.members.md)                                                                                                                                         | L1 加密:否 试跑：草稿作者（不同作者从不共用运行容器）                                              |
| bundle_hash         | bytea                    |                 | false    |          |                                                                                                                                                                             | L1 加密:否 加载的源码包杂凑（令牌 bundle 声明）                                             |
| runner_instance     | text                     |                 | true     |          |                                                                                                                                                                             | L1 加密:否 加载前监督进程观察到的实例标识（运行容器 cgroup inode）                                 |
| status              | text                     | 'loading'::text | false    |          |                                                                                                                                                                             | L1 加密:否 loading / ready / restarted / evicting                             |
| reloads             | integer                  | 0               | false    |          |                                                                                                                                                                             | L1 加密:否 生产：窗口内重新加载次数（10 分钟内 ≥ 3 次即暂停插件）                                    |
| reload_window_start | timestamp with time zone |                 | true     |          |                                                                                                                                                                             | L1 加密:否 生产：重新加载计数窗口的起点                                                     |
| assigned_at         | timestamp with time zone | now()           | false    |          |                                                                                                                                                                             | L1 加密:否 分配时间                                                               |
| last_used_at        | timestamp with time zone | now()           | false    |          |                                                                                                                                                                             | L1 加密:否 最近使用时间（试跑空闲回收）                                                     |

## Constraints

| Name                                                          | Type        | Definition                                                                                                                                         |
| ------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| plugin_runner_assignments_bundle_hash_check                   | CHECK       | CHECK ((octet_length(bundle_hash) = 32))                                                                                                           |
| plugin_runner_assignments_check                               | CHECK       | CHECK ((((class = 'trial'::text) AND (version_id IS NULL)) OR ((class = 'production'::text) AND (draft_id IS NULL) AND (version_id IS NOT NULL)))) |
| plugin_runner_assignments_class_check                         | CHECK       | CHECK ((class = ANY (ARRAY['trial'::text, 'production'::text])))                                                                                   |
| plugin_runner_assignments_reloads_check                       | CHECK       | CHECK ((reloads >= 0))                                                                                                                             |
| plugin_runner_assignments_runner_id_check                     | CHECK       | CHECK ((runner_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'::text))                                                                                            |
| plugin_runner_assignments_runner_instance_check               | CHECK       | CHECK (((char_length(runner_instance) >= 1) AND (char_length(runner_instance) <= 64)))                                                             |
| plugin_runner_assignments_status_check                        | CHECK       | CHECK ((status = ANY (ARRAY['loading'::text, 'ready'::text, 'restarted'::text, 'evicting'::text])))                                                |
| plugin_runner_assignments_tenant_id_author_id_fkey            | FOREIGN KEY | FOREIGN KEY (tenant_id, author_id) REFERENCES members(tenant_id, id)                                                                               |
| plugin_runner_assignments_tenant_id_plugin_id_fkey            | FOREIGN KEY | FOREIGN KEY (tenant_id, plugin_id) REFERENCES plugins(tenant_id, id)                                                                               |
| plugin_runner_assignments_tenant_id_plugin_id_version_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, plugin_id, version_id) REFERENCES plugin_versions(tenant_id, plugin_id, id)                                                |
| plugin_runner_assignments_tenant_id_plugin_id_draft_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, plugin_id, draft_id) REFERENCES plugin_drafts(tenant_id, plugin_id, id) ON DELETE SET NULL (draft_id)                      |
| plugin_runner_assignments_pkey                                | PRIMARY KEY | PRIMARY KEY (runner_id)                                                                                                                            |

## Indexes

| Name                             | Definition                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| plugin_runner_assignments_pkey   | CREATE UNIQUE INDEX plugin_runner_assignments_pkey ON public.plugin_runner_assignments USING btree (runner_id)       |
| plugin_runner_assignments_plugin | CREATE INDEX plugin_runner_assignments_plugin ON public.plugin_runner_assignments USING btree (tenant_id, plugin_id) |

## Triggers

| Name                            | Definition                                                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| plugin_runner_assignments_guard | CREATE TRIGGER plugin_runner_assignments_guard BEFORE UPDATE ON public.plugin_runner_assignments FOR EACH ROW EXECUTE FUNCTION plugin_runner_assignments_guard() |

## Relations

![er](public.plugin_runner_assignments.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
