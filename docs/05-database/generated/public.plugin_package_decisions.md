# public.plugin_package_decisions

## Description

## Columns

| Name                 | Type                     | Default | Nullable | Children | Parents | Comment                                                                       |
| -------------------- | ------------------------ | ------- | -------- | -------- | ------- | ----------------------------------------------------------------------------- |
| id                   | uuid                     |         | false    |          |         | L1 加密:否 决定标识                                                                  |
| kind                 | text                     |         | false    |          |         | L1 加密:否 决定类别                                                                  |
| name                 | text                     |         | false    |          |         | L1 加密:否 包名                                                                    |
| version              | text                     |         | false    |          |         | L1 加密:否 包版本                                                                   |
| integrity            | text                     |         | false    |          |         | L1 加密:否 完整性值                                                                  |
| detail               | jsonb                    |         | false    |          |         | L1 加密:否 豁免：命中清单（位置、规则、次数）；漏洞：编号与级别；构建：脚本键                                     |
| detail_sha256        | bytea                    |         | false    |          |         | L1 加密:否 detail 规范 JSON 的 SHA-256                                              |
| reason               | text                     |         | false    |          |         | L2 加密:否 理由（写入前经敏感数据检测）                                                        |
| compensating_control | text                     |         | true     |          |         | L2 加密:否 补偿控制（漏洞接受必填，写入前经敏感数据检测）                                               |
| severity             | text                     |         | true     |          |         | L1 加密:否 漏洞级别（漏洞接受必填）                                                          |
| expires_at           | timestamp with time zone |         | true     |          |         | L1 加密:否 到期时间（漏洞接受必填，≤ 决定时间 + 90 天）                                            |
| decided_by           | uuid                     |         | false    |          |         | L1 加密:否 决定人（平台管理员）                                                            |
| decided_at           | timestamp with time zone | now()   | false    |          |         | L1 加密:否 决定时间                                                                  |
| second_approver      | uuid                     |         | true     |          |         | L1 加密:否 第二确认人（严重漏洞必填，不得等于决定人）                                                 |
| second_approved_at   | timestamp with time zone |         | true     |          |         | L1 加密:否 第二确认时间                                                                |
| revoked_by           | uuid                     |         | true     |          |         | L1 加密:否 撤销人                                                                   |
| revoked_at           | timestamp with time zone |         | true     |          |         | L1 加密:否 撤销时间                                                                  |
| lapsed_at            | timestamp with time zone |         | true     |          |         | L1 加密:否 过期处理时间（定时任务暂停依赖它的版本后写入）                                               |

## Constraints

| Name                                                | Type        | Definition                                                                                                                                                                                         |
| --------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| plugin_package_decisions_check                      | CHECK       | CHECK (((kind <> 'vuln-acceptance'::text) OR ((compensating_control IS NOT NULL) AND (expires_at IS NOT NULL) AND (severity IS NOT NULL) AND (expires_at <= (decided_at + '90 days'::interval))))) |
| plugin_package_decisions_check1                     | CHECK       | CHECK (((second_approver IS NULL) OR (second_approver <> decided_by)))                                                                                                                             |
| plugin_package_decisions_check2                     | CHECK       | CHECK (((second_approver IS NULL) = (second_approved_at IS NULL)))                                                                                                                                 |
| plugin_package_decisions_compensating_control_check | CHECK       | CHECK (((char_length(compensating_control) >= 1) AND (char_length(compensating_control) <= 500)))                                                                                                  |
| plugin_package_decisions_detail_check               | CHECK       | CHECK (((jsonb_typeof(detail) = 'object'::text) AND (octet_length((detail)::text) <= 1048576)))                                                                                                    |
| plugin_package_decisions_detail_sha256_check        | CHECK       | CHECK ((octet_length(detail_sha256) = 32))                                                                                                                                                         |
| plugin_package_decisions_integrity_check            | CHECK       | CHECK ((integrity ~ '^sha512-[A-Za-z0-9+/]{86}==$'::text))                                                                                                                                         |
| plugin_package_decisions_kind_check                 | CHECK       | CHECK ((kind = ANY (ARRAY['sensitive-exemption'::text, 'vuln-acceptance'::text, 'build-approval'::text])))                                                                                         |
| plugin_package_decisions_name_check                 | CHECK       | CHECK (((name ~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$'::text) AND (length(name) <= 214)))                                                                                           |
| plugin_package_decisions_reason_check               | CHECK       | CHECK (((char_length(reason) >= 1) AND (char_length(reason) <= 500)))                                                                                                                              |
| plugin_package_decisions_severity_check             | CHECK       | CHECK ((severity = ANY (ARRAY['LOW'::text, 'MEDIUM'::text, 'HIGH'::text, 'CRITICAL'::text, 'UNKNOWN'::text])))                                                                                     |
| plugin_package_decisions_version_check              | CHECK       | CHECK ((version ~ '^[0-9A-Za-z.+-]{1,64}$'::text))                                                                                                                                                 |
| plugin_package_decisions_pkey                       | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                                                                                   |

## Indexes

| Name                          | Definition                                                                                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| plugin_package_decisions_pkey | CREATE UNIQUE INDEX plugin_package_decisions_pkey ON public.plugin_package_decisions USING btree (id)                                                                       |
| plugin_package_decisions_live | CREATE UNIQUE INDEX plugin_package_decisions_live ON public.plugin_package_decisions USING btree (kind, name, version, integrity, detail_sha256) WHERE (revoked_at IS NULL) |

## Relations

![er](public.plugin_package_decisions.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
