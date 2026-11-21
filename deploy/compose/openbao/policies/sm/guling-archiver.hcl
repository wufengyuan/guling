# sm 策略集（规格 021 AC12）：crypto:switch-sm 的 OpenBao 阶段与 GULING_CRYPTO=sm 的新数据卷应用。相对 intl 策略集只做删减：
# 收回 transit/sign/guling-audit-checkpoint；保留公钥读取（旧检查点永久可验证）。
# 由 tools/stack 的测试核对"只做删减"（openbao-policies.test.ts）。
# guling-archiver（规格 019 AC3）
# Common to the four service policies only (never guling-ops): token self-service, and explicit denials.
path "auth/token/renew-self" { capabilities = ["update"] }
path "auth/token/lookup-self" { capabilities = ["read"] }
path "sys/*" { capabilities = ["deny"] }
path "auth/approle/*" { capabilities = ["deny"] }
path "auth/token/create*" { capabilities = ["deny"] }
path "auth/token/revoke*" { capabilities = ["deny"] }
path "auth/token/roles/*" { capabilities = ["deny"] }
path "auth/token/accessors*" { capabilities = ["deny"] }
path "auth/token/lookup" { capabilities = ["deny"] }
path "auth/token/lookup-accessor" { capabilities = ["deny"] }
path "platform/destroy/*" { capabilities = ["deny"] }
path "platform/delete/*" { capabilities = ["deny"] }
path "platform/metadata/*" { capabilities = ["deny"] }
path "platform/undelete/*" { capabilities = ["deny"] }
path "platform/config" { capabilities = ["deny"] }
path "kv/destroy/*" { capabilities = ["deny"] }
path "kv/delete/*" { capabilities = ["deny"] }
path "kv/metadata/*" { capabilities = ["deny"] }
path "kv/undelete/*" { capabilities = ["deny"] }
path "kv/config" { capabilities = ["deny"] }
path "transit/keys/+/config" { capabilities = ["deny"] }
path "transit/keys/+/trim" { capabilities = ["deny"] }
path "transit/keys/+/rotate" { capabilities = ["deny"] }
path "transit/keys/+/import" { capabilities = ["deny"] }
path "transit/keys/+/import_version" { capabilities = ["deny"] }
path "transit/backup/*" { capabilities = ["deny"] }
path "transit/restore/*" { capabilities = ["deny"] }
path "transit/restore" { capabilities = ["deny"] }
path "transit/export/*" { capabilities = ["deny"] }
path "transit/wrapping_key" { capabilities = ["deny"] }
path "database/rotate-*" { capabilities = ["deny"] }
path "database/config/*" { capabilities = ["deny"] }
path "database/static-roles/*" { capabilities = ["deny"] }
path "database/roles/*" { capabilities = ["deny"] }
path "database/creds/*" { capabilities = ["deny"] }

path "platform/data/archiver/*" { capabilities = ["read"] }
path "transit/keys/guling-audit-checkpoint" { capabilities = ["read"] }
path "database/static-creds/guling-archiver" { capabilities = ["read"] }
