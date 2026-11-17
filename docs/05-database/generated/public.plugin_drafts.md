# public.plugin_drafts

## Description

## Columns

| Name                | Type                     | Default           | Nullable | Children                                                                | Parents                                                                 | Comment                                                                             |
| ------------------- | ------------------------ | ----------------- | -------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| id                  | uuid                     | gen_random_uuid() | false    | [public.plugin_runner_assignments](public.plugin_runner_assignments.md) |                                                                         | L1 加密:否 草稿标识                                                                        |
| tenant_id           | uuid                     |                   | false    | [public.plugin_runner_assignments](public.plugin_runner_assignments.md) | [public.members](public.members.md) [public.plugins](public.plugins.md) | L1 加密:否 所属租户                                                                        |
| plugin_id           | uuid                     |                   | false    | [public.plugin_runner_assignments](public.plugin_runner_assignments.md) | [public.plugins](public.plugins.md)                                     | L1 加密:否 所属插件（每个插件一个草稿）                                                              |
| author_id           | uuid                     |                   | false    |                                                                         | [public.members](public.members.md)                                     | L1 加密:否 作者（草稿只对作者可读写；提交后审核人可读）                                                      |
| bundle              | jsonb                    |                   | true     |                                                                         |                                                                         | L1 加密:否 当前源码包（只含 .ts 源码与合成或参考数据，R97；上传前为空）                                          |
| bundle_hash         | bytea                    |                   | true     |                                                                         |                                                                         | L1 加密:否 当前源码包杂凑（SHA-256，规范 JSON）                                                    |
| state               | text                     | 'editing'::text   | false    |                                                                         |                                                                         | L1 加密:否 editing / submitted（批准、退回、撤回后回到 editing）                                    |
| check_status        | text                     | 'unchecked'::text | false    |                                                                         |                                                                         | L1 加密:否 unchecked / checking / passed / failed（上传新源码包即重置为 unchecked）                |
| checked_bundle_hash | bytea                    |                   | true     |                                                                         |                                                                         | L1 加密:否 检查所针对的源码包杂凑（与当前杂凑不同即失效）                                                     |
| check_manifest      | jsonb                    |                   | true     |                                                                         |                                                                         | L1 加密:否 检查时得到的工具清单                                                                  |
| check_manifest_hash | bytea                    |                   | true     |                                                                         |                                                                         | L1 加密:否 检查时得到的清单杂凑                                                                  |
| check_problems      | jsonb                    |                   | true     |                                                                         |                                                                         | L1 加密:否 检查问题（固定代码与中文原因，不含插件输出）                                                      |
| check_advisories    | jsonb                    |                   | true     |                                                                         |                                                                         | L1 加密:否 提示项（文件与行位置）                                                                 |
| checked_at          | timestamp with time zone |                   | true     |                                                                         |                                                                         | L1 加密:否 检查时间                                                                        |
| submitted_at        | timestamp with time zone |                   | true     |                                                                         |                                                                         | L1 加密:否 提交时间                                                                        |
| synthetic_only      | boolean                  | false             | false    |                                                                         |                                                                         | L1 加密:否 作者声明只含合成或参考数据（提交时须为真）                                                       |
| review_note         | text                     |                   | true     |                                                                         |                                                                         | L1 加密:否 退回意见（只对作者与审核人可见）                                                            |
| updated_at          | timestamp with time zone | now()             | false    |                                                                         |                                                                         | L1 加密:否 最近修改时间                                                                      |

## Constraints

| Name                                     | Type        | Definition                                                                                                                                                                            |
| ---------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| plugin_drafts_bundle_check               | CHECK       | CHECK (((jsonb_typeof(bundle) = 'object'::text) AND (octet_length((bundle)::text) <= 1572864)))                                                                                       |
| plugin_drafts_bundle_hash_check          | CHECK       | CHECK ((octet_length(bundle_hash) = 32))                                                                                                                                              |
| plugin_drafts_check                      | CHECK       | CHECK (((bundle IS NULL) = (bundle_hash IS NULL)))                                                                                                                                    |
| plugin_drafts_check1                     | CHECK       | CHECK (((check_status <> 'passed'::text) OR ((checked_bundle_hash IS NOT NULL) AND (check_manifest IS NOT NULL) AND (check_manifest_hash IS NOT NULL) AND (checked_at IS NOT NULL)))) |
| plugin_drafts_check2                     | CHECK       | CHECK (((state <> 'submitted'::text) OR ((check_status = 'passed'::text) AND (checked_bundle_hash = bundle_hash) AND (submitted_at IS NOT NULL) AND synthetic_only)))                 |
| plugin_drafts_check_advisories_check     | CHECK       | CHECK ((jsonb_typeof(check_advisories) = 'array'::text))                                                                                                                              |
| plugin_drafts_check_manifest_check       | CHECK       | CHECK ((jsonb_typeof(check_manifest) = 'array'::text))                                                                                                                                |
| plugin_drafts_check_manifest_hash_check  | CHECK       | CHECK ((octet_length(check_manifest_hash) = 32))                                                                                                                                      |
| plugin_drafts_check_problems_check       | CHECK       | CHECK ((jsonb_typeof(check_problems) = 'array'::text))                                                                                                                                |
| plugin_drafts_check_status_check         | CHECK       | CHECK ((check_status = ANY (ARRAY['unchecked'::text, 'checking'::text, 'passed'::text, 'failed'::text])))                                                                             |
| plugin_drafts_checked_bundle_hash_check  | CHECK       | CHECK ((octet_length(checked_bundle_hash) = 32))                                                                                                                                      |
| plugin_drafts_review_note_check          | CHECK       | CHECK (((char_length(review_note) >= 1) AND (char_length(review_note) <= 500)))                                                                                                       |
| plugin_drafts_state_check                | CHECK       | CHECK ((state = ANY (ARRAY['editing'::text, 'submitted'::text])))                                                                                                                     |
| plugin_drafts_tenant_id_author_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, author_id) REFERENCES members(tenant_id, id)                                                                                                                  |
| plugin_drafts_tenant_id_plugin_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, plugin_id) REFERENCES plugins(tenant_id, id) ON DELETE CASCADE                                                                                                |
| plugin_drafts_pkey                       | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                                                                      |
| plugin_drafts_plugin_id_key              | UNIQUE      | UNIQUE (plugin_id)                                                                                                                                                                    |
| plugin_drafts_tenant_id_id_key           | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                                                                                |
| plugin_drafts_tenant_id_plugin_id_id_key | UNIQUE      | UNIQUE (tenant_id, plugin_id, id)                                                                                                                                                     |

## Indexes

| Name                                     | Definition                                                                                                                  |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| plugin_drafts_pkey                       | CREATE UNIQUE INDEX plugin_drafts_pkey ON public.plugin_drafts USING btree (id)                                             |
| plugin_drafts_plugin_id_key              | CREATE UNIQUE INDEX plugin_drafts_plugin_id_key ON public.plugin_drafts USING btree (plugin_id)                             |
| plugin_drafts_tenant_id_id_key           | CREATE UNIQUE INDEX plugin_drafts_tenant_id_id_key ON public.plugin_drafts USING btree (tenant_id, id)                      |
| plugin_drafts_tenant_id_plugin_id_id_key | CREATE UNIQUE INDEX plugin_drafts_tenant_id_plugin_id_id_key ON public.plugin_drafts USING btree (tenant_id, plugin_id, id) |
| plugin_drafts_author                     | CREATE INDEX plugin_drafts_author ON public.plugin_drafts USING btree (tenant_id, author_id)                                |
| plugin_drafts_review                     | CREATE INDEX plugin_drafts_review ON public.plugin_drafts USING btree (tenant_id, state)                                    |

## Triggers

| Name                | Definition                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| plugin_drafts_guard | CREATE TRIGGER plugin_drafts_guard BEFORE UPDATE ON public.plugin_drafts FOR EACH ROW EXECUTE FUNCTION plugin_drafts_guard() |

## Relations

![er](public.plugin_drafts.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
