# public.preset_drafts

## Description

## Columns

| Name                  | Type                     | Default           | Nullable | Children                              | Parents                                                                                                                                                         | Comment                                                 |
| --------------------- | ------------------------ | ----------------- | -------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| id                    | uuid                     | gen_random_uuid() | false    | [public.sessions](public.sessions.md) |                                                                                                                                                                 | L1 加密:否 草稿标识                                            |
| tenant_id             | uuid                     |                   | false    | [public.sessions](public.sessions.md) | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.presets](public.presets.md) [public.preset_revisions](public.preset_revisions.md) | L1 加密:否 所属租户                                            |
| space_id              | uuid                     |                   | false    |                                       | [public.spaces](public.spaces.md) [public.presets](public.presets.md)                                                                                           | L1 加密:否 所属空间                                            |
| author_id             | uuid                     |                   | false    |                                       | [public.members](public.members.md)                                                                                                                             | L1 加密:否 作者（草稿只对作者可见可选）                                  |
| preset_id             | uuid                     |                   | true     |                                       | [public.presets](public.presets.md)                                                                                                                             | L1 加密:否 修订的已发布 preset（新 preset 为空）                      |
| name                  | text                     |                   | true     |                                       |                                                                                                                                                                 | L1 加密:否 新 preset 的名称（不占用，批准时查重）                         |
| title                 | text                     |                   | false    |                                       |                                                                                                                                                                 | L1 加密:否 标题（经指令通道检查）                                     |
| description           | text                     |                   | false    |                                       |                                                                                                                                                                 | L1 加密:否 描述（经指令通道检查）                                     |
| instructions          | text                     |                   | false    |                                       |                                                                                                                                                                 | L1 加密:否 角色说明（经指令通道检查；不得含标识与句柄）                          |
| tools                 | text[]                   |                   | false    |                                       |                                                                                                                                                                 | L1 加密:否 工具总线名                                           |
| routes                | jsonb                    |                   | false    |                                       |                                                                                                                                                                 | L1 加密:否 编排 / 执行模型                                       |
| content_hash          | bytea                    |                   | false    |                                       |                                                                                                                                                                 | L1 加密:否 当前内容杂凑                                          |
| template_source       | jsonb                    |                   | true     |                                       |                                                                                                                                                                 | L1 加密:否 说明模板来源（5.4 恢复后使用）                               |
| status                | text                     | 'editing'::text   | false    |                                       |                                                                                                                                                                 | L1 加密:否 editing / submitted / published                 |
| submitted_hash        | bytea                    |                   | true     |                                       |                                                                                                                                                                 | L1 加密:否 提交时的内容杂凑（批准须一致）                                 |
| review_prompt_version | text                     |                   | true     |                                       |                                                                                                                                                                 | L1 加密:否 监督复核提示词版本（4.4 恢复后使用）                            |
| review_note           | text                     |                   | true     |                                       |                                                                                                                                                                 | L1 加密:否 退回意见（经文本检查；只对作者与审核人可见）                          |
| reviewed_by           | uuid                     |                   | true     |                                       | [public.members](public.members.md)                                                                                                                             | L1 加密:否 最近审核人                                           |
| published_revision_id | uuid                     |                   | true     |                                       | [public.preset_revisions](public.preset_revisions.md)                                                                                                           | L1 加密:否 批准后产生的版本                                        |
| created_at            | timestamp with time zone | now()             | false    |                                       |                                                                                                                                                                 | L1 加密:否 创建时间                                            |
| updated_at            | timestamp with time zone | now()             | false    |                                       |                                                                                                                                                                 | L1 加密:否 最近修改时间                                          |
| submitted_at          | timestamp with time zone |                   | true     |                                       |                                                                                                                                                                 | L1 加密:否 提交时间                                            |

## Constraints

| Name                                               | Type        | Definition                                                                                                                           |
| -------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| preset_drafts_check                                | CHECK       | CHECK (((preset_id IS NULL) OR (name IS NULL)))                                                                                      |
| preset_drafts_check1                               | CHECK       | CHECK (((status = 'submitted'::text) = (submitted_hash IS NOT NULL)))                                                                |
| preset_drafts_content_hash_check                   | CHECK       | CHECK ((octet_length(content_hash) = 32))                                                                                            |
| preset_drafts_description_check                    | CHECK       | CHECK ((char_length(description) <= 200))                                                                                            |
| preset_drafts_instructions_check                   | CHECK       | CHECK ((octet_length(instructions) <= 8192))                                                                                         |
| preset_drafts_name_check                           | CHECK       | CHECK (((name ~ '^[a-z0-9][a-z0-9_-]{0,47}$'::text) AND (name <> 'default'::text)))                                                  |
| preset_drafts_review_note_check                    | CHECK       | CHECK (((char_length(review_note) >= 1) AND (char_length(review_note) <= 500)))                                                      |
| preset_drafts_routes_check                         | CHECK       | CHECK ((jsonb_typeof(routes) = 'object'::text))                                                                                      |
| preset_drafts_status_check                         | CHECK       | CHECK ((status = ANY (ARRAY['editing'::text, 'submitted'::text, 'published'::text])))                                                |
| preset_drafts_submitted_hash_check                 | CHECK       | CHECK ((octet_length(submitted_hash) = 32))                                                                                          |
| preset_drafts_title_check                          | CHECK       | CHECK (((char_length(title) >= 1) AND (char_length(title) <= 40)))                                                                   |
| preset_drafts_tools_check                          | CHECK       | CHECK ((cardinality(tools) <= 64))                                                                                                   |
| preset_drafts_tenant_id_author_id_fkey             | FOREIGN KEY | FOREIGN KEY (tenant_id, author_id) REFERENCES members(tenant_id, id)                                                                 |
| preset_drafts_tenant_id_reviewed_by_fkey           | FOREIGN KEY | FOREIGN KEY (tenant_id, reviewed_by) REFERENCES members(tenant_id, id)                                                               |
| preset_drafts_tenant_id_space_id_fkey              | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                                                   |
| preset_drafts_tenant_id_space_id_preset_id_fkey    | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id, preset_id) REFERENCES presets(tenant_id, space_id, id) ON DELETE SET NULL (preset_id)              |
| preset_drafts_tenant_id_published_revision_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, published_revision_id) REFERENCES preset_revisions(tenant_id, id) ON DELETE SET NULL (published_revision_id) |
| preset_drafts_pkey                                 | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                     |
| preset_drafts_tenant_id_id_key                     | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                               |

## Indexes

| Name                           | Definition                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| preset_drafts_pkey             | CREATE UNIQUE INDEX preset_drafts_pkey ON public.preset_drafts USING btree (id)                        |
| preset_drafts_tenant_id_id_key | CREATE UNIQUE INDEX preset_drafts_tenant_id_id_key ON public.preset_drafts USING btree (tenant_id, id) |
| preset_drafts_author           | CREATE INDEX preset_drafts_author ON public.preset_drafts USING btree (tenant_id, author_id, space_id) |
| preset_drafts_review           | CREATE INDEX preset_drafts_review ON public.preset_drafts USING btree (tenant_id, space_id, status)    |

## Triggers

| Name                | Definition                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| preset_drafts_guard | CREATE TRIGGER preset_drafts_guard BEFORE UPDATE ON public.preset_drafts FOR EACH ROW EXECUTE FUNCTION preset_drafts_guard() |

## Relations

![er](public.preset_drafts.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
