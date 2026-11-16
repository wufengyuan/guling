# public.presets

## Description

## Columns

| Name                   | Type                     | Default           | Nullable | Children                                                                                              | Parents                                                                                                                     | Comment                                                                   |
| ---------------------- | ------------------------ | ----------------- | -------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| id                     | uuid                     | gen_random_uuid() | false    | [public.preset_revisions](public.preset_revisions.md) [public.preset_drafts](public.preset_drafts.md) | [public.preset_revisions](public.preset_revisions.md)                                                                       | L1 加密:否 preset 标识                                                         |
| tenant_id              | uuid                     |                   | false    | [public.preset_revisions](public.preset_revisions.md) [public.preset_drafts](public.preset_drafts.md) | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.preset_revisions](public.preset_revisions.md) | L1 加密:否 所属租户                                                              |
| space_id               | uuid                     |                   | false    | [public.preset_revisions](public.preset_revisions.md) [public.preset_drafts](public.preset_drafts.md) | [public.spaces](public.spaces.md)                                                                                           | L1 加密:否 所属空间（preset 只在本空间可用）                                              |
| name                   | text                     |                   | false    |                                                                                                       |                                                                                                                             | L1 加密:否 名称（空间内唯一，批准时占用；不得为 default）                                       |
| status                 | text                     | 'active'::text    | false    |                                                                                                       |                                                                                                                             | L1 加密:否 active / retired（停用后不能重新启用）                                       |
| current_revision_id    | uuid                     |                   | false    |                                                                                                       | [public.preset_revisions](public.preset_revisions.md)                                                                       | L1 加密:否 当前发布版本                                                            |
| end_sessions_requested | boolean                  | false             | false    |                                                                                                       |                                                                                                                             | L1 加密:否 停用时要求结束使用中的会话（只能由假变真，清扫器据此兜底关闭）                                   |
| created_at             | timestamp with time zone | now()             | false    |                                                                                                       |                                                                                                                             | L1 加密:否 首次发布时间                                                            |
| updated_at             | timestamp with time zone | now()             | false    |                                                                                                       |                                                                                                                             | L1 加密:否 最近更新时间                                                            |
| retired_at             | timestamp with time zone |                   | true     |                                                                                                       |                                                                                                                             | L1 加密:否 停用时间                                                              |
| retired_by             | uuid                     |                   | true     |                                                                                                       | [public.members](public.members.md)                                                                                         | L1 加密:否 停用人                                                               |
| retire_reason          | text                     |                   | true     |                                                                                                       |                                                                                                                             | L1 加密:否 停用原因（经文本检查，不得含标识）                                                 |

## Constraints

| Name                                | Type        | Definition                                                                                                                           |
| ----------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| presets_check                       | CHECK       | CHECK (((NOT end_sessions_requested) OR (status = 'retired'::text)))                                                                 |
| presets_check1                      | CHECK       | CHECK (((status = 'retired'::text) = (retired_at IS NOT NULL)))                                                                      |
| presets_name_check                  | CHECK       | CHECK (((name ~ '^[a-z0-9][a-z0-9_-]{0,47}$'::text) AND (name <> 'default'::text)))                                                  |
| presets_retire_reason_check         | CHECK       | CHECK (((char_length(retire_reason) >= 1) AND (char_length(retire_reason) <= 200)))                                                  |
| presets_status_check                | CHECK       | CHECK ((status = ANY (ARRAY['active'::text, 'retired'::text])))                                                                      |
| presets_tenant_id_retired_by_fkey   | FOREIGN KEY | FOREIGN KEY (tenant_id, retired_by) REFERENCES members(tenant_id, id)                                                                |
| presets_tenant_id_space_id_fkey     | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)                                                                   |
| presets_pkey                        | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                     |
| presets_tenant_id_id_key            | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                               |
| presets_tenant_id_space_id_id_key   | UNIQUE      | UNIQUE (tenant_id, space_id, id)                                                                                                     |
| presets_tenant_id_space_id_name_key | UNIQUE      | UNIQUE (tenant_id, space_id, name)                                                                                                   |
| presets_current_revision_fk         | FOREIGN KEY | FOREIGN KEY (tenant_id, id, current_revision_id) REFERENCES preset_revisions(tenant_id, preset_id, id) DEFERRABLE INITIALLY DEFERRED |

## Indexes

| Name                                | Definition                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| presets_pkey                        | CREATE UNIQUE INDEX presets_pkey ON public.presets USING btree (id)                                               |
| presets_tenant_id_id_key            | CREATE UNIQUE INDEX presets_tenant_id_id_key ON public.presets USING btree (tenant_id, id)                        |
| presets_tenant_id_space_id_id_key   | CREATE UNIQUE INDEX presets_tenant_id_space_id_id_key ON public.presets USING btree (tenant_id, space_id, id)     |
| presets_tenant_id_space_id_name_key | CREATE UNIQUE INDEX presets_tenant_id_space_id_name_key ON public.presets USING btree (tenant_id, space_id, name) |
| presets_space                       | CREATE INDEX presets_space ON public.presets USING btree (tenant_id, space_id, status)                            |

## Triggers

| Name          | Definition                                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| presets_guard | CREATE TRIGGER presets_guard BEFORE UPDATE ON public.presets FOR EACH ROW EXECUTE FUNCTION presets_guard() |

## Relations

![er](public.presets.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
