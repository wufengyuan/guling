# public.authoring_trials

## Description

## Columns

| Name                | Type                     | Default | Nullable | Children | Parents                                                                                                                                                                                                                               | Comment                                                                                   |
| ------------------- | ------------------------ | ------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| id                  | uuid                     |         | false    |          |                                                                                                                                                                                                                                       | L1 加密:否 试用项标识                                                                             |
| tenant_id           | uuid                     |         | false    |          | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.kernel_instances](public.kernel_instances.md) [public.market_versions](public.market_versions.md) [public.authoring_drafts](public.authoring_drafts.md) | L1 加密:否 所属租户                                                                              |
| member_id           | uuid                     |         | false    |          | [public.members](public.members.md) [public.authoring_drafts](public.authoring_drafts.md)                                                                                                                                             | L1 加密:否 创作实例所属成员                                                                          |
| space_id            | uuid                     |         | false    |          | [public.spaces](public.spaces.md)                                                                                                                                                                                                     | L1 加密:否 所在空间                                                                              |
| instance_id         | text                     |         | false    |          | [public.kernel_instances](public.kernel_instances.md)                                                                                                                                                                                 | L1 加密:否 创作实例（删除实例级联删除试用项）                                                                 |
| origin              | text                     |         | false    |          |                                                                                                                                                                                                                                       | L1 加密:否 draft（本人草稿）/ review（作为审核人试用的待审版本）                                                 |
| draft_id            | uuid                     |         | true     |          | [public.authoring_drafts](public.authoring_drafts.md)                                                                                                                                                                                 | L1 加密:否 草稿（origin = draft）                                                                |
| version_id          | uuid                     |         | true     |          | [public.market_versions](public.market_versions.md)                                                                                                                                                                                   | L1 加密:否 待审的租户市场版本（origin = review）                                                        |
| root_name           | text                     |         | false    |          |                                                                                                                                                                                                                                       | L1 加密:否 根包名（同一根包名在试用集中至多一项）                                                               |
| archive_sha256      | bytea                    |         | false    |          |                                                                                                                                                                                                                                       | L1 加密:否 归档 SHA-256                                                                        |
| created_at          | timestamp with time zone | now()   | false    |          |                                                                                                                                                                                                                                       | L1 加密:否 加入时间                                                                              |
| platform_version_id | uuid                     |         | true     |          | [public.platform_plugin_versions](public.platform_plugin_versions.md)                                                                                                                                                                 | L1 加密:否 待审的平台市场版本（origin = review 且来源为平台；与 version_id 恰有一个非空）                             |

## Constraints

| Name                                                 | Type        | Definition                                                                                                               |
| ---------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| authoring_trials_archive_sha256_check                | CHECK       | CHECK ((octet_length(archive_sha256) = 32))                                                                              |
| authoring_trials_origin_check                        | CHECK       | CHECK ((origin = ANY (ARRAY['draft'::text, 'review'::text])))                                                            |
| authoring_trials_origin_draft                        | CHECK       | CHECK (((origin = 'draft'::text) = ((draft_id IS NOT NULL) AND (version_id IS NULL) AND (platform_version_id IS NULL)))) |
| authoring_trials_origin_review                       | CHECK       | CHECK (((origin = 'review'::text) = ((draft_id IS NULL) AND (num_nonnulls(version_id, platform_version_id) = 1))))       |
| authoring_trials_root_name_check                     | CHECK       | CHECK (((char_length(root_name) >= 1) AND (char_length(root_name) <= 214)))                                              |
| authoring_trials_tenant_id_member_id_fkey            | FOREIGN KEY | FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)                                                     |
| authoring_trials_tenant_id_space_id_fkey             | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                                       |
| authoring_trials_tenant_id_instance_id_fkey          | FOREIGN KEY | FOREIGN KEY (tenant_id, instance_id) REFERENCES kernel_instances(tenant_id, id) ON DELETE CASCADE                        |
| authoring_trials_platform_version_id_fkey            | FOREIGN KEY | FOREIGN KEY (platform_version_id) REFERENCES platform_plugin_versions(id)                                                |
| authoring_trials_tenant_id_version_id_fkey           | FOREIGN KEY | FOREIGN KEY (tenant_id, version_id) REFERENCES market_versions(tenant_id, id)                                            |
| authoring_trials_tenant_id_member_id_draft_id_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, member_id, draft_id) REFERENCES authoring_drafts(tenant_id, member_id, id) ON DELETE CASCADE     |
| authoring_trials_pkey                                | PRIMARY KEY | PRIMARY KEY (id)                                                                                                         |
| authoring_trials_tenant_id_instance_id_root_name_key | UNIQUE      | UNIQUE (tenant_id, instance_id, root_name)                                                                               |

## Indexes

| Name                                                 | Definition                                                                                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| authoring_trials_pkey                                | CREATE UNIQUE INDEX authoring_trials_pkey ON public.authoring_trials USING btree (id)                                                               |
| authoring_trials_tenant_id_instance_id_root_name_key | CREATE UNIQUE INDEX authoring_trials_tenant_id_instance_id_root_name_key ON public.authoring_trials USING btree (tenant_id, instance_id, root_name) |
| authoring_trials_platform_version                    | CREATE INDEX authoring_trials_platform_version ON public.authoring_trials USING btree (platform_version_id) WHERE (platform_version_id IS NOT NULL) |

## Triggers

| Name                   | Definition                                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| authoring_trials_guard | CREATE TRIGGER authoring_trials_guard BEFORE INSERT OR UPDATE ON public.authoring_trials FOR EACH ROW EXECUTE FUNCTION authoring_trials_guard() |

## Relations

![er](public.authoring_trials.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
