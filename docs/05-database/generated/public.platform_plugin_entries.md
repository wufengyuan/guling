# public.platform_plugin_entries

## Description

## Columns

| Name         | Type                     | Default        | Nullable | Children                                                              | Parents | Comment                                                               |
| ------------ | ------------------------ | -------------- | -------- | --------------------------------------------------------------------- | ------- | --------------------------------------------------------------------- |
| id           | uuid                     |                | false    | [public.platform_plugin_versions](public.platform_plugin_versions.md) |         | L1 加密:否 条目标识                                                          |
| package_name | text                     |                | false    |                                                                       |         | L1 加密:否 根包名（npm 包名）                                                   |
| title        | text                     |                | false    |                                                                       |         | L1 加密:否 标题（写入前经敏感数据检测）                                                |
| description  | text                     | ''::text       | false    |                                                                       |         | L1 加密:否 说明（写入前经敏感数据检测）                                                |
| categories   | text[]                   | '{}'::text[]   | false    |                                                                       |         | L1 加密:否 分类（≤ 8）                                                       |
| labels       | text[]                   | '{}'::text[]   | false    |                                                                       |         | L1 加密:否 标签（≤ 16）                                                      |
| kind         | text                     | 'dsh'::text    | false    |                                                                       |         | L1 加密:否 条目类别：dsh / data（数据插件，规格 044）；创建后不可修改                          |
| author_label | text                     |                | false    |                                                                       |         | L1 加密:否 作者标注（晋升且中性标注时为"租户提交"）                                         |
| source       | text                     |                | false    |                                                                       |         | L1 加密:否 来源：guling（平台导入）/ promotion（租户晋升）                              |
| created_by   | uuid                     |                | false    |                                                                       |         | L1 加密:否 建立者                                                           |
| created_at   | timestamp with time zone | now()          | false    |                                                                       |         | L1 加密:否 建立时间                                                          |
| status       | text                     | 'active'::text | false    |                                                                       |         | L1 加密:否 active / retired                                              |

## Constraints

| Name                                       | Type        | Definition                                                                                                               |
| ------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| platform_plugin_entries_author_label_check | CHECK       | CHECK (((char_length(author_label) >= 1) AND (char_length(author_label) <= 80)))                                         |
| platform_plugin_entries_categories_check   | CHECK       | CHECK ((cardinality(categories) <= 8))                                                                                   |
| platform_plugin_entries_description_check  | CHECK       | CHECK ((char_length(description) <= 300))                                                                                |
| platform_plugin_entries_kind_check         | CHECK       | CHECK ((kind = ANY (ARRAY['dsh'::text, 'data'::text])))                                                                  |
| platform_plugin_entries_labels_check       | CHECK       | CHECK ((cardinality(labels) <= 16))                                                                                      |
| platform_plugin_entries_package_name_check | CHECK       | CHECK (((package_name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$'::text) AND (length(package_name) <= 214))) |
| platform_plugin_entries_source_check       | CHECK       | CHECK ((source = ANY (ARRAY['guling'::text, 'promotion'::text])))                                                        |
| platform_plugin_entries_status_check       | CHECK       | CHECK ((status = ANY (ARRAY['active'::text, 'retired'::text])))                                                          |
| platform_plugin_entries_title_check        | CHECK       | CHECK (((char_length(title) >= 1) AND (char_length(title) <= 60)))                                                       |
| platform_plugin_entries_pkey               | PRIMARY KEY | PRIMARY KEY (id)                                                                                                         |
| platform_plugin_entries_package_name_key   | UNIQUE      | UNIQUE (package_name)                                                                                                    |

## Indexes

| Name                                     | Definition                                                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| platform_plugin_entries_pkey             | CREATE UNIQUE INDEX platform_plugin_entries_pkey ON public.platform_plugin_entries USING btree (id)                       |
| platform_plugin_entries_package_name_key | CREATE UNIQUE INDEX platform_plugin_entries_package_name_key ON public.platform_plugin_entries USING btree (package_name) |

## Triggers

| Name                        | Definition                                                                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| market_entry_kind_immutable | CREATE TRIGGER market_entry_kind_immutable BEFORE UPDATE OF kind ON public.platform_plugin_entries FOR EACH ROW EXECUTE FUNCTION market_entry_kind_immutable() |

## Relations

![er](public.platform_plugin_entries.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
