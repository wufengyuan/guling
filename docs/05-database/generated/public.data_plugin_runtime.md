# public.data_plugin_runtime

## Description

## Columns

| Name              | Type                       | Default                          | Nullable | Children | Parents                                             | Comment                                                                                                                                         |
| ----------------- | -------------------------- | -------------------------------- | -------- | -------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| tenant_id         | uuid                       |                                  | false    |          | [public.plugin_installs](public.plugin_installs.md) | L1 加密:否 所属租户                                                                                                                                    |
| sandbox_key       | text                       |                                  | false    |          |                                                     | L1 加密:否 数据沙箱键（由安装、杂凑与服务器确定性推出）                                                                                                                  |
| install_id        | uuid                       |                                  | false    |          | [public.plugin_installs](public.plugin_installs.md) | L1 加密:否 安装                                                                                                                                      |
| archive_sha256    | bytea                      |                                  | false    |          |                                                     | L1 加密:否 归档杂凑                                                                                                                                    |
| server            | text                       |                                  | false    |          |                                                     | L1 加密:否 服务器名                                                                                                                                    |
| runner_id         | text                       |                                  | false    |          |                                                     | L1 加密:否 运行它的数据插件运行器                                                                                                                             |
| state             | text                       | 'starting'::text                 | false    |          |                                                     | L1 加密:否 编排状态                                                                                                                                    |
| failures          | integer                    | 0                                | false    |          |                                                     | L1 加密:否 连续失败次数                                                                                                                                  |
| failure_times     | timestamp with time zone[] | '{}'::timestamp with time zone[] | false    |          |                                                     | L1 加密:否 最近失败时间（10 分钟窗口内 5 次即停用）                                                                                                                 |
| next_attempt_at   | timestamp with time zone   |                                  | true     |          |                                                     | L1 加密:否 下一次重启的时间（退避）                                                                                                                            |
| last_failure_code | text                       |                                  | true     |          |                                                     | L1 加密:否 最近失败的原因码                                                                                                                                |
| disabled_reason   | text                       |                                  | true     |          |                                                     | L1 加密:否 停用原因                                                                                                                                    |
| credential_leaks  | integer                    | 0                                | false    |          |                                                     | L1 加密:否 凭据回显次数                                                                                                                                  |
| leaked_refs       | text[]                     | '{}'::text[]                     | false    |          |                                                     | L1 加密:否 因凭据回显停用时的凭据引用（不是凭据；重新启动须全部轮换）                                                                                                           |
| spec_sha256       | bytea                      |                                  | true     |          |                                                     | L1 加密:否 最近下发的沙箱规格摘要（绑定、钉住或声明公钥变化即不同）                                                                                                            |
| retire_after      | timestamp with time zone   |                                  | true     |          |                                                     | L1 加密:否 旧版本沙箱的排空期满时间                                                                                                                            |
| leak_reported_at  | timestamp with time zone   |                                  | true     |          |                                                     | L1 加密:否 数据平面报告凭据回显的时间（只经 data_report_credential_leak 写入；非空时挂载被拒，直到 server 停用并在重新启动时清除；安全审查 L5）                                                  |
| updated_at        | timestamp with time zone   | now()                            | false    |          |                                                     | L1 加密:否 最近更新时间                                                                                                                                  |
| tier              | text                       | 'personal'::text                 | false    |          |                                                     | L1 加密:否 沙箱层级（personal：为个人实例会话服务；executor：只为执行者会话服务；规格 024 AC28，纵深防御）                                                                            |

## Constraints

| Name                                          | Type        | Definition                                                                                                                                              |
| --------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| data_plugin_runtime_archive_sha256_check      | CHECK       | CHECK ((octet_length(archive_sha256) = 32))                                                                                                             |
| data_plugin_runtime_check                     | CHECK       | CHECK (((state = 'disabled'::text) = (disabled_reason IS NOT NULL)))                                                                                    |
| data_plugin_runtime_credential_leaks_check    | CHECK       | CHECK ((credential_leaks >= 0))                                                                                                                         |
| data_plugin_runtime_disabled_reason_check     | CHECK       | CHECK ((disabled_reason = ANY (ARRAY['crash-loop'::text, 'credential-leak'::text, 'revoked'::text, 'source-disabled'::text])))                          |
| data_plugin_runtime_failure_times_check       | CHECK       | CHECK ((cardinality(failure_times) <= 16))                                                                                                              |
| data_plugin_runtime_failures_check            | CHECK       | CHECK ((failures >= 0))                                                                                                                                 |
| data_plugin_runtime_last_failure_code_check   | CHECK       | CHECK (((last_failure_code IS NULL) OR (last_failure_code ~ '^[a-z0-9-]{1,40}$'::text)))                                                                |
| data_plugin_runtime_leaked_refs_check         | CHECK       | CHECK ((cardinality(leaked_refs) <= 16))                                                                                                                |
| data_plugin_runtime_runner_id_check           | CHECK       | CHECK ((runner_id ~ '^[a-z0-9][a-z0-9-]{1,62}$'::text))                                                                                                 |
| data_plugin_runtime_sandbox_key_check         | CHECK       | CHECK ((sandbox_key ~ '^sb-[a-z2-7]{20}$'::text))                                                                                                       |
| data_plugin_runtime_server_check              | CHECK       | CHECK ((server ~ '^[a-z][a-z0-9_-]{0,31}$'::text))                                                                                                      |
| data_plugin_runtime_spec_sha256_check         | CHECK       | CHECK ((octet_length(spec_sha256) = 32))                                                                                                                |
| data_plugin_runtime_state_check               | CHECK       | CHECK ((state = ANY (ARRAY['installing'::text, 'starting'::text, 'ready'::text, 'exited'::text, 'draining'::text, 'stopped'::text, 'disabled'::text]))) |
| data_plugin_runtime_tier_check                | CHECK       | CHECK ((tier = ANY (ARRAY['personal'::text, 'executor'::text])))                                                                                        |
| data_plugin_runtime_tenant_id_install_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, install_id) REFERENCES plugin_installs(tenant_id, id) ON DELETE CASCADE                                                         |
| data_plugin_runtime_pkey                      | PRIMARY KEY | PRIMARY KEY (tenant_id, sandbox_key)                                                                                                                    |
| data_plugin_runtime_server_tier_key           | UNIQUE      | UNIQUE (tenant_id, install_id, archive_sha256, server, tier)                                                                                            |

## Indexes

| Name                                | Definition                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| data_plugin_runtime_pkey            | CREATE UNIQUE INDEX data_plugin_runtime_pkey ON public.data_plugin_runtime USING btree (tenant_id, sandbox_key)                                         |
| data_plugin_runtime_server_tier_key | CREATE UNIQUE INDEX data_plugin_runtime_server_tier_key ON public.data_plugin_runtime USING btree (tenant_id, install_id, archive_sha256, server, tier) |

## Relations

![er](public.data_plugin_runtime.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
