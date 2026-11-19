# public.tenant_data_keys

## Description

租户数据密钥（规格 020，ADR-0025）：columns 系列以 guling-tenant-<id> 包装，handles 系列以 guling-handles-<id> 包装；只经 dek_insert 创建

## Columns

| Name                 | Type                     | Default | Nullable | Children                                                        | Parents                             | Comment                                                                           |
| -------------------- | ------------------------ | ------- | -------- | --------------------------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------- |
| tenant_id            | uuid                     |         | false    | [public.tenant_data_key_wraps](public.tenant_data_key_wraps.md) | [public.tenants](public.tenants.md) | L1 加密:否 所属租户                                                                      |
| purpose              | text                     |         | false    | [public.tenant_data_key_wraps](public.tenant_data_key_wraps.md) |                                     | L1 加密:否 系列：columns（R12 业务列）/ handles（句柄映射，只有 data-plane 可见）                       |
| version              | integer                  |         | false    | [public.tenant_data_key_wraps](public.tenant_data_key_wraps.md) |                                     | L1 加密:否 系列内版本（从 1 连续；插入更高版本即退役旧版本）                                                |
| alg                  | smallint                 |         | false    |                                                                 |                                     | L1 加密:否 列密文算法：1 = AES-256-GCM；2 = 国密（步骤 4.3c 预留）                                  |
| wrapped              | text                     |         | false    |                                                                 |                                     | L1 加密:是 以对应系列的租户 KEK 包装的 DEK（Transit vault:v<N>: 格式）                              |
| kek_version          | integer                  |         | false    |                                                                 |                                     | L1 加密:否 包装所用的 KEK 版本（重新包装时只增）                                                     |
| verified_kek_version | integer                  |         | true     |                                                                 |                                     | L1 加密:否 服务以该 KEK 版本解包并核对 KCV 后记录的版本（退役旧 KEK 版本的前提）                                |
| kcv                  | bytea                    |         | false    |                                                                 |                                     | L1 加密:否 密钥校验值（HKDF 派生的完整 32 字节，记入检查点 v2）                                          |
| reserved             | bigint                   | 0       | false    |                                                                 |                                     | L1 加密:否 已预留的加密次数（只增，上限 2^30；只经 dek_reserve）                                       |
| created_at           | timestamp with time zone |         | false    |                                                                 |                                     | L1 加密:否 创建时间（触发器强制 now()）                                                         |
| not_after            | timestamp with time zone |         | false    |                                                                 |                                     | L1 加密:否 加密截止时间（创建时间 + 90 天，之后只用于解密）                                               |
| retired_at           | timestamp with time zone |         | true     |                                                                 |                                     | L1 加密:否 退役时间（插入更高版本或 ops_dek_retire_current 时设置）                                  |

## Constraints

| Name                               | Type        | Definition                                                                                                                                                                                                                          |
| ---------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| tenant_data_keys_alg_check         | CHECK       | CHECK ((alg = ANY (ARRAY[1, 2])))                                                                                                                                                                                                   |
| tenant_data_keys_kcv_check         | CHECK       | CHECK ((octet_length(kcv) = 32))                                                                                                                                                                                                    |
| tenant_data_keys_kek_version_check | CHECK       | CHECK ((kek_version > 0))                                                                                                                                                                                                           |
| tenant_data_keys_purpose_check     | CHECK       | CHECK ((purpose = ANY (ARRAY['columns'::text, 'handles'::text])))                                                                                                                                                                   |
| tenant_data_keys_reserved_check    | CHECK       | CHECK (((reserved >= 0) AND (reserved <= 1073741824)))                                                                                                                                                                              |
| tenant_data_keys_version_check     | CHECK       | CHECK ((version > 0))                                                                                                                                                                                                               |
| tenant_data_keys_wrapped           | CHECK       | CHECK ((((octet_length(wrapped) >= 1) AND (octet_length(wrapped) <= 1024)) AND (wrapped ~ '^vault:v[1-9][0-9]{0,5}:[A-Za-z0-9+/]+={0,2}$'::text) AND ((alg <> 1) OR (wrapped ~ (('^vault:v'::text || kek_version) || ':'::text))))) |
| tenant_data_keys_tenant_id_fkey    | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                                                                                                                                                                                      |
| tenant_data_keys_pkey              | PRIMARY KEY | PRIMARY KEY (tenant_id, purpose, version)                                                                                                                                                                                           |

## Indexes

| Name                  | Definition                                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| tenant_data_keys_pkey | CREATE UNIQUE INDEX tenant_data_keys_pkey ON public.tenant_data_keys USING btree (tenant_id, purpose, version) |

## Triggers

| Name                           | Definition                                                                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| tenant_data_keys_before_insert | CREATE TRIGGER tenant_data_keys_before_insert BEFORE INSERT ON public.tenant_data_keys FOR EACH ROW EXECUTE FUNCTION tenant_data_keys_before_insert() |
| tenant_data_keys_after_insert  | CREATE TRIGGER tenant_data_keys_after_insert AFTER INSERT ON public.tenant_data_keys FOR EACH ROW EXECUTE FUNCTION tenant_data_keys_after_insert()    |
| tenant_data_keys_no_truncate   | CREATE TRIGGER tenant_data_keys_no_truncate BEFORE TRUNCATE ON public.tenant_data_keys FOR EACH STATEMENT EXECUTE FUNCTION tenant_data_keys_guard()   |
| tenant_data_keys_guard         | CREATE TRIGGER tenant_data_keys_guard BEFORE DELETE OR UPDATE ON public.tenant_data_keys FOR EACH ROW EXECUTE FUNCTION tenant_data_keys_guard()       |

## Relations

![er](public.tenant_data_keys.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
