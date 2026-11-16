# public.preset_revisions

## Description

## Columns

| Name                  | Type                     | Default           | Nullable | Children                                                                                                                  | Parents                                                                                                   | Comment                                                                               |
| --------------------- | ------------------------ | ----------------- | -------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| id                    | uuid                     | gen_random_uuid() | false    | [public.sessions](public.sessions.md) [public.presets](public.presets.md) [public.preset_drafts](public.preset_drafts.md) |                                                                                                           | L1 加密:否 版本标识                                                                          |
| tenant_id             | uuid                     |                   | false    | [public.sessions](public.sessions.md) [public.presets](public.presets.md) [public.preset_drafts](public.preset_drafts.md) | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.presets](public.presets.md) | L1 加密:否 所属租户                                                                          |
| space_id              | uuid                     |                   | false    | [public.sessions](public.sessions.md)                                                                                     | [public.spaces](public.spaces.md) [public.presets](public.presets.md)                                     | L1 加密:否 所属空间                                                                          |
| preset_id             | uuid                     |                   | false    | [public.presets](public.presets.md)                                                                                       | [public.presets](public.presets.md)                                                                       | L1 加密:否 所属 preset                                                                     |
| revision              | integer                  |                   | false    |                                                                                                                           |                                                                                                           | L1 加密:否 版本号（该 preset 内递增）                                                             |
| title                 | text                     |                   | false    |                                                                                                                           |                                                                                                           | L1 加密:否 标题（经指令通道检查，渲染进 AGENTS.md）                                                     |
| description           | text                     |                   | false    |                                                                                                                           |                                                                                                           | L1 加密:否 描述（经指令通道检查）                                                                   |
| instructions          | text                     |                   | false    |                                                                                                                           |                                                                                                           | L1 加密:否 角色说明（经指令通道检查，渲染进 AGENTS.md 并发往模型；不是安全边界，R99）                                  |
| tools                 | text[]                   |                   | false    |                                                                                                                           |                                                                                                           | L1 加密:否 工具总线名（⊆ 发布时空间白名单并集；运行时再与成员角色白名单求交）                                            |
| routes                | jsonb                    |                   | false    |                                                                                                                           |                                                                                                           | L1 加密:否 编排 / 执行模型（目录虚拟名，按角色判定）                                                        |
| content_hash          | bytea                    |                   | false    |                                                                                                                           |                                                                                                           | L1 加密:否 内容杂凑（SHA-256，规范 JSON）                                                         |
| template_source       | jsonb                    |                   | true     |                                                                                                                           |                                                                                                           | L1 加密:否 说明模板来源（规格 033 产物，5.4 恢复后使用）                                                   |
| review_prompt_version | text                     |                   | true     |                                                                                                                           |                                                                                                           | L1 加密:否 监督复核提示词版本（4.4 恢复后使用）                                                          |
| authored_by           | uuid                     |                   | true     |                                                                                                                           | [public.members](public.members.md)                                                                       | L1 加密:否 作者（删除权恢复后可置空）                                                                 |
| approved_by           | uuid                     |                   | true     |                                                                                                                           | [public.members](public.members.md)                                                                       | L1 加密:否 审核人（不得为作者；删除权恢复后可置空）                                                          |
| approval_fallback     | boolean                  | false             | false    |                                                                                                                           |                                                                                                           | L1 加密:否 由租户管理员兜底审核（空间没有作者以外的在职负责人）                                                    |
| source_draft_id       | uuid                     |                   | true     |                                                                                                                           |                                                                                                           | L1 加密:否 来源草稿                                                                          |
| published_at          | timestamp with time zone | now()             | false    |                                                                                                                           |                                                                                                           | L1 加密:否 发布时间                                                                          |

## Constraints

| Name                                               | Type        | Definition                                                                               |
| -------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------- |
| preset_revisions_check                             | CHECK       | CHECK (((authored_by IS NULL) OR (approved_by IS NULL) OR (authored_by <> approved_by))) |
| preset_revisions_content_hash_check                | CHECK       | CHECK ((octet_length(content_hash) = 32))                                                |
| preset_revisions_description_check                 | CHECK       | CHECK ((char_length(description) <= 200))                                                |
| preset_revisions_instructions_check                | CHECK       | CHECK ((octet_length(instructions) <= 8192))                                             |
| preset_revisions_revision_check                    | CHECK       | CHECK ((revision > 0))                                                                   |
| preset_revisions_routes_check                      | CHECK       | CHECK ((jsonb_typeof(routes) = 'object'::text))                                          |
| preset_revisions_title_check                       | CHECK       | CHECK (((char_length(title) >= 1) AND (char_length(title) <= 40)))                       |
| preset_revisions_tools_check                       | CHECK       | CHECK ((cardinality(tools) <= 64))                                                       |
| preset_revisions_tenant_id_approved_by_fkey        | FOREIGN KEY | FOREIGN KEY (tenant_id, approved_by) REFERENCES members(tenant_id, id)                   |
| preset_revisions_tenant_id_authored_by_fkey        | FOREIGN KEY | FOREIGN KEY (tenant_id, authored_by) REFERENCES members(tenant_id, id)                   |
| preset_revisions_tenant_id_space_id_fkey           | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                       |
| preset_revisions_tenant_id_space_id_preset_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id, preset_id) REFERENCES presets(tenant_id, space_id, id) |
| preset_revisions_pkey                              | PRIMARY KEY | PRIMARY KEY (id)                                                                         |
| preset_revisions_tenant_id_id_key                  | UNIQUE      | UNIQUE (tenant_id, id)                                                                   |
| preset_revisions_tenant_id_preset_id_id_key        | UNIQUE      | UNIQUE (tenant_id, preset_id, id)                                                        |
| preset_revisions_tenant_id_space_id_id_key         | UNIQUE      | UNIQUE (tenant_id, space_id, id)                                                         |
| preset_revisions_preset_id_revision_key            | UNIQUE      | UNIQUE (preset_id, revision)                                                             |

## Indexes

| Name                                        | Definition                                                                                                                        |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| preset_revisions_pkey                       | CREATE UNIQUE INDEX preset_revisions_pkey ON public.preset_revisions USING btree (id)                                             |
| preset_revisions_tenant_id_id_key           | CREATE UNIQUE INDEX preset_revisions_tenant_id_id_key ON public.preset_revisions USING btree (tenant_id, id)                      |
| preset_revisions_tenant_id_preset_id_id_key | CREATE UNIQUE INDEX preset_revisions_tenant_id_preset_id_id_key ON public.preset_revisions USING btree (tenant_id, preset_id, id) |
| preset_revisions_tenant_id_space_id_id_key  | CREATE UNIQUE INDEX preset_revisions_tenant_id_space_id_id_key ON public.preset_revisions USING btree (tenant_id, space_id, id)   |
| preset_revisions_preset_id_revision_key     | CREATE UNIQUE INDEX preset_revisions_preset_id_revision_key ON public.preset_revisions USING btree (preset_id, revision)          |

## Triggers

| Name                       | Definition                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| preset_revisions_immutable | CREATE TRIGGER preset_revisions_immutable BEFORE DELETE OR UPDATE ON public.preset_revisions FOR EACH ROW EXECUTE FUNCTION preset_revisions_immutable() |

## Relations

![er](public.preset_revisions.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
