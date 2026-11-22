# public.kernel_credentials

## Description

## Columns

| Name              | Type                     | Default                      | Nullable | Children | Parents                                                                                                     | Comment                                                                                                         |
| ----------------- | ------------------------ | ---------------------------- | -------- | -------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| credential_hash   | text                     |                              | false    |          |                                                                                                             | L3 加密:否 会话凭据的哈希（gls_：SHA-256；gls2_：SM3，按前缀选择；凭据本身不存储）                                                           |
| tenant_id         | uuid                     |                              | false    |          | [public.members](public.members.md) [public.spaces](public.spaces.md) [public.sessions](public.sessions.md) | L1 加密:否 所属租户                                                                                                    |
| member_id         | uuid                     |                              | false    |          | [public.members](public.members.md)                                                                         | L1 加密:否 会话所属成员                                                                                                  |
| space_id          | uuid                     |                              | false    |          | [public.spaces](public.spaces.md)                                                                           | L1 加密:否 会话所在空间                                                                                                  |
| session_id        | uuid                     |                              | false    |          | [public.sessions](public.sessions.md)                                                                       | L1 加密:否 古灵会话标识                                                                                                  |
| instance_id       | text                     |                              | false    |          |                                                                                                             | L1 加密:否 运行该会话的内核实例                                                                                              |
| parent_session_id | uuid                     |                              | true     |          |                                                                                                             | L1 加密:否 执行者会话的父会话（ADR-0012）                                                                                     |
| created_at        | timestamp with time zone | now()                        | false    |          |                                                                                                             | L1 加密:否 签发时间                                                                                                    |
| revoked_at        | timestamp with time zone |                              | true     |          |                                                                                                             | L1 加密:否 吊销时间（会话关闭、轮换、成员停用）                                                                                      |
| expires_at        | timestamp with time zone | (now() + '7 days'::interval) | false    |          |                                                                                                             | L1 加密:否 最长有效期（默认 7 天）；到期须新建会话或经轮换签发                                                                             |
| hash_alg          | text                     | 'sha256'::text               | false    |          |                                                                                                             | L1 加密:否 credential_hash 的算法：sha256（gls_）/ sm3（gls2_）；插入时须与平台套件一致（规格 021 安全复审 M2）                                |

## Constraints

| Name                                        | Type        | Definition                                                                       |
| ------------------------------------------- | ----------- | -------------------------------------------------------------------------------- |
| kernel_credentials_hash_alg_check           | CHECK       | CHECK ((hash_alg = ANY (ARRAY['sha256'::text, 'sm3'::text])))                    |
| kernel_credentials_tenant_id_member_id_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id)             |
| kernel_credentials_tenant_id_space_id_fkey  | FOREIGN KEY | FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id)               |
| kernel_credentials_pkey                     | PRIMARY KEY | PRIMARY KEY (credential_hash)                                                    |
| kernel_credentials_session_fk               | FOREIGN KEY | FOREIGN KEY (tenant_id, session_id) REFERENCES sessions(tenant_id, id) NOT VALID |

## Indexes

| Name                       | Definition                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| kernel_credentials_pkey    | CREATE UNIQUE INDEX kernel_credentials_pkey ON public.kernel_credentials USING btree (credential_hash)   |
| kernel_credentials_member  | CREATE INDEX kernel_credentials_member ON public.kernel_credentials USING btree (tenant_id, member_id)   |
| kernel_credentials_session | CREATE INDEX kernel_credentials_session ON public.kernel_credentials USING btree (tenant_id, session_id) |

## Triggers

| Name                                  | Definition                                                                                                                                                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| kernel_credentials_hash_alg           | CREATE TRIGGER kernel_credentials_hash_alg BEFORE INSERT OR UPDATE OF hash_alg ON public.kernel_credentials FOR EACH ROW EXECUTE FUNCTION credential_hash_alg_check()                                                         |
| kernel_credentials_executor_placement | CREATE TRIGGER kernel_credentials_executor_placement BEFORE INSERT OR UPDATE OF instance_id, parent_session_id, session_id ON public.kernel_credentials FOR EACH ROW EXECUTE FUNCTION kernel_credentials_executor_placement() |

## Relations

![er](public.kernel_credentials.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
