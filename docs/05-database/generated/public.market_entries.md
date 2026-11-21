# public.market_entries

## Description

## Columns

| Name             | Type                     | Default        | Nullable | Children                                            | Parents                                                                 | Comment                                                                                                     |
| ---------------- | ------------------------ | -------------- | -------- | --------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| id               | uuid                     |                | false    | [public.market_versions](public.market_versions.md) |                                                                         | L1 加密:否 条目标识                                                                                                |
| tenant_id        | uuid                     |                | false    | [public.market_versions](public.market_versions.md) | [public.tenants](public.tenants.md) [public.members](public.members.md) | L1 加密:否 所属租户                                                                                                |
| package_name     | text                     |                | false    |                                                     |                                                                         | L1 加密:否 根包名（npm 包名）                                                                                         |
| title            | text                     |                | false    |                                                     |                                                                         | L1 加密:否 标题（写入前经敏感数据检测）                                                                                      |
| description      | text                     | ''::text       | false    |                                                     |                                                                         | L1 加密:否 说明（写入前经敏感数据检测）                                                                                      |
| categories       | text[]                   | '{}'::text[]   | false    |                                                     |                                                                         | L1 加密:否 分类（≤ 8）                                                                                             |
| labels           | text[]                   | '{}'::text[]   | false    |                                                     |                                                                         | L1 加密:否 标签（≤ 16）                                                                                            |
| kind             | text                     | 'dsh'::text    | false    |                                                     |                                                                         | L1 加密:否 条目类别：dsh / data（数据插件，规格 044）；创建后不可修改                                                                |
| created_by       | uuid                     |                | false    |                                                     | [public.members](public.members.md)                                     | L1 加密:否 建立者                                                                                                 |
| created_at       | timestamp with time zone | now()          | false    |                                                     |                                                                         | L1 加密:否 建立时间                                                                                                |
| status           | text                     | 'active'::text | false    |                                                     |                                                                         | L1 加密:否 active / retired                                                                                    |
| author_member_id | uuid                     |                | true     |                                                     | [public.members](public.members.md)                                     | L1 加密:否 对话创作的作者（只在创作提交的成员事务中写入，之后不可修改；作者只能向本人创作的条目提交新版本）                                                    |

## Constraints

| Name                                      | Type        | Definition                                                                                                               |
| ----------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| market_entries_categories_check           | CHECK       | CHECK ((cardinality(categories) <= 8))                                                                                   |
| market_entries_description_check          | CHECK       | CHECK ((char_length(description) <= 300))                                                                                |
| market_entries_kind_check                 | CHECK       | CHECK ((kind = ANY (ARRAY['dsh'::text, 'data'::text])))                                                                  |
| market_entries_labels_check               | CHECK       | CHECK ((cardinality(labels) <= 16))                                                                                      |
| market_entries_package_name_check         | CHECK       | CHECK (((package_name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$'::text) AND (length(package_name) <= 214))) |
| market_entries_status_check               | CHECK       | CHECK ((status = ANY (ARRAY['active'::text, 'retired'::text])))                                                          |
| market_entries_title_check                | CHECK       | CHECK (((char_length(title) >= 1) AND (char_length(title) <= 60)))                                                       |
| market_entries_tenant_id_fkey             | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                                                                           |
| market_entries_author_fk                  | FOREIGN KEY | FOREIGN KEY (tenant_id, author_member_id) REFERENCES members(tenant_id, id)                                              |
| market_entries_tenant_id_created_by_fkey  | FOREIGN KEY | FOREIGN KEY (tenant_id, created_by) REFERENCES members(tenant_id, id)                                                    |
| market_entries_pkey                       | PRIMARY KEY | PRIMARY KEY (id)                                                                                                         |
| market_entries_tenant_id_id_key           | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                   |
| market_entries_tenant_id_package_name_key | UNIQUE      | UNIQUE (tenant_id, package_name)                                                                                         |

## Indexes

| Name                                      | Definition                                                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| market_entries_pkey                       | CREATE UNIQUE INDEX market_entries_pkey ON public.market_entries USING btree (id)                                            |
| market_entries_tenant_id_id_key           | CREATE UNIQUE INDEX market_entries_tenant_id_id_key ON public.market_entries USING btree (tenant_id, id)                     |
| market_entries_tenant_id_package_name_key | CREATE UNIQUE INDEX market_entries_tenant_id_package_name_key ON public.market_entries USING btree (tenant_id, package_name) |

## Triggers

| Name                        | Definition                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| market_entries_author_guard | CREATE TRIGGER market_entries_author_guard BEFORE INSERT OR UPDATE ON public.market_entries FOR EACH ROW EXECUTE FUNCTION market_entries_author_guard() |
| market_entry_kind_immutable | CREATE TRIGGER market_entry_kind_immutable BEFORE UPDATE OF kind ON public.market_entries FOR EACH ROW EXECUTE FUNCTION market_entry_kind_immutable()   |

## Relations

![er](public.market_entries.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
