# public.model_catalog

## Description

## Columns

| Name          | Type                     | Default | Nullable | Children | Parents                                                                 | Comment                                                           |
| ------------- | ------------------------ | ------- | -------- | -------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------- |
| tenant_id     | uuid                     |         | false    |          | [public.tenants](public.tenants.md) [public.members](public.members.md) | L1 加密:否 所属租户                                                      |
| name          | text                     |         | false    |          |                                                                         | L1 加密:否 虚拟模型名（空间模型路由引用它）                                          |
| backend       | text                     |         | false    |          |                                                                         | L1 加密:否 后端：sim / ollama / deepseek / openai-compatible            |
| backend_model | text                     |         | false    |          |                                                                         | L1 加密:否 后端的模型名                                                    |
| egress        | boolean                  |         | false    |          |                                                                         | L1 加密:否 是否出域（出域请求经模型网关的 EgressGuard，步骤 3.4）                       |
| key_ref       | text                     |         | true     |          |                                                                         | L1 加密:否 密钥引用（OpenBao 路径，不是密钥本身）                                   |
| updated_by    | uuid                     |         | false    |          | [public.members](public.members.md)                                     | L1 加密:否 最后修改人                                                     |
| updated_at    | timestamp with time zone | now()   | false    |          |                                                                         | L1 加密:否 最后修改时间                                                    |

## Constraints

| Name                                    | Type        | Definition                                                                                                                                                                          |
| --------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| key_ref_is_path                         | CHECK       | CHECK (((key_ref ~ '^openbao:(?:[A-Za-z0-9_-]{1,64}/){0,7}[A-Za-z0-9_-]{1,64}$'::text) AND (key_ref !~* '^openbao:(?:[^/]*/)*(?:sk-|sk_|ak-|akia|ghp_|gho_|xox[abp]-|eyj)'::text))) |
| model_catalog_backend_check             | CHECK       | CHECK ((backend = ANY (ARRAY['sim'::text, 'ollama'::text, 'deepseek'::text, 'openai-compatible'::text])))                                                                           |
| model_catalog_backend_model_check       | CHECK       | CHECK (((length(backend_model) >= 1) AND (length(backend_model) <= 128)))                                                                                                           |
| model_catalog_check                     | CHECK       | CHECK (((backend <> ALL (ARRAY['sim'::text, 'ollama'::text])) OR (NOT egress)))                                                                                                     |
| model_catalog_check1                    | CHECK       | CHECK (((backend <> 'deepseek'::text) OR egress))                                                                                                                                   |
| model_catalog_name_check                | CHECK       | CHECK ((name ~ '^[a-z0-9][a-z0-9._-]{1,63}$'::text))                                                                                                                                |
| model_catalog_tenant_id_fkey            | FOREIGN KEY | FOREIGN KEY (tenant_id) REFERENCES tenants(id)                                                                                                                                      |
| model_catalog_tenant_id_updated_by_fkey | FOREIGN KEY | FOREIGN KEY (tenant_id, updated_by) REFERENCES members(tenant_id, id)                                                                                                               |
| model_catalog_pkey                      | PRIMARY KEY | PRIMARY KEY (tenant_id, name)                                                                                                                                                       |

## Indexes

| Name               | Definition                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------------- |
| model_catalog_pkey | CREATE UNIQUE INDEX model_catalog_pkey ON public.model_catalog USING btree (tenant_id, name) |

## Relations

![er](public.model_catalog.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
