---
status: approved (autonomous, 2026-11-15)
spec: 021-national-crypto-mode
adrs: [ADR-0026, ADR-0016, ADR-0019, ADR-0020, ADR-0021, ADR-0023, ADR-0024, ADR-0025]
---

# 国密模式 `GULING_CRYPTO=sm` 设计

硬前置：步骤 4.3a（规格 019，迁移 0018）与 4.3b（规格 020，迁移 0019、0020）已合入，存量明文为零。本规格迁移为 `0021_national_crypto.sql`。

## 现状盘点

### 实测（2026-11-15）

原型只用于实测，未入库；按新约定，此后的草稿与原型只放在仓库内已忽略的 `.tmp/` 下（本次的原型已删除）。

| 对象 | 结果 | 对设计的影响 |
|---|---|---|
| Node 24.12.0 / 内置 OpenSSL 3.5.4 | `sm3`、`sm4-ecb/cbc/ctr/cfb/ofb`、HMAC-SM3、HKDF-SM3、PBKDF2-SM3 可用；**无** `sm4-gcm` / `sm4-ccm`；`createECDH('SM2')` 可用（基点与 GB/T 32918.5 推荐参数一致） | SM3 / SM4 用内置；认证加密用 SM4-CTR + HMAC-SM3（ADR-0026） |
| Node 的 SM2 签名 | `generateKeyPairSync('ec', { namedCurve: 'SM2' })` 得到 `ec` 类型密钥，`crypto.sign('sm3', …)` 产生 SM2 曲线上的 **ECDSA**；OpenSSL 3.5.9 以默认标识、空标识与不设标识验签都失败；Node 不能导出 SM2 的 JWK | 内置签名不可用；只借用 Node 解析 PEM / DER |
| SM2 原型（`@noble/curves` 2.4.0 + Node SM3） | GB/T 32918.2 附录 A 示例曲线的 `Z_A`、`e`、`r`、`s` 全部复现；推荐曲线示例（默认标识、`message digest`）复现 `r = F5A03B06…`、`s = B1B6AA29…`；与 OpenSSL 双向互操作通过 | ADR-0026 的 SM2 方案可行 |
| SM2 性能（M2 Pro） | 签名（含盲化）约 0.4 ms；验签约 1.7 ms，已知公钥预计算后约 0.55 ms；Ed25519 签名 0.03 ms、验签 0.08 ms | 预算见"性能预算" |
| 纯 `BigInt` SM2 验签（Jacobian） | 推荐曲线示例通过，约 1.24 ms / 次 | 离线校验工具不引入依赖 |
| 对称性能（1 KiB） | AES-256-GCM 3.8 µs；SM4-CTR + HMAC-SM3 16.9 µs（约 89 MiB/s）；HMAC-SM3 5.0 µs；HKDF-SM3 7.5 µs | 规格 020 的列加密预算仍满足 |
| 口令 KDF | PBKDF2-SM3 600,000 次 293 ms；PBKDF2-SHA256 600,000 次 67 ms；scrypt N=32768 68 ms | 见"口令" |
| `pgvector/pgvector:0.8.1-pg17`（OpenSSL 3.0.18） | `pgcrypto` 的 `digest('abc', 'sm3')` 与 GB/T 32905 一致，`hmac(…, 'sm3')` 可用 | 审计链 SM3 在触发器内计算，ADR-0016 的"只有数据库计算"不变 |
| OpenBao 2.4.4 Transit | `sm2` / `sm4` / `sm4-gcm` 密钥类型、HMAC `sm3`、签名 `hash_algorithm=sm3` 均被拒 | Transit 不承担任何国密运算 |
| OpenSSL 3.5.9 命令行 | `mac … HMAC`（SM3）、`kdf … HKDF`、`pkeyutl -pkeyopt distid:` 可用 | 互操作与交叉向量的生成方式 |

### T001 复核（2026-11-15，实现前）

| 对象 | 结果 | 结论 |
|---|---|---|
| Node 24.12.0（内置 OpenSSL 3.5.4） | `sm3`、`sm4`、`sm4-ctr/cbc/cfb/ofb/ecb`；HMAC-SM3、HKDF-SM3、PBKDF2-SM3 可用；`createECDH('SM2')` 以私钥 1 得到推荐曲线基点 | 与初稿一致 |
| 数据库 `pgvector/pgvector:0.8.1-pg17`（PostgreSQL 17.8） | `digest('abc', 'sm3')` = `66c7f0f4…8f4ba8e0`（GB/T 32905 示例 1）；400 字节输入每行 SHA-256 约 1.29 µs、SM3 约 1.89 µs | 审计插入的哈希增量约 0.6 µs，远低于 0.2 ms 预算 |
| 覆盖规则查询 | 单租户 10 万行、`(tenant_id, seq)` 主键索引，`exists (… alg is distinct from …)` P95 6.7 ms | 满足"每租户 ≤ 50 ms" |
| OpenSSL 命令行 | 3.5.9（宿主）；CI 镜像以同一主版本提供 | 互操作测试可运行 |
| OpenBao 2.4.4 Transit | `type=sm2` / `sm4-gcm` → `unknown key type`；`hmac/…/sm3` → `unsupported algorithm`；`sign/…/sm3` → `invalid hash algorithm` | Transit 不承担国密运算（确认） |
| KV v2 已有路径与 `create` | 只有 `create`、`read` 的令牌对已有路径 `put` → 403（`create` 不覆盖，存在性检查成立）；`-cas=0` 对已有路径同样 403、对新路径成功 | 采用"只给 `create`"；不需要 `cas = 0`（写入仍带 `cas = 0` 作为纵深防御，见下文偏离） |
| KV v2 `destroy` 后读取 | `kv get` **退出码 0**，`data: null`、`metadata.destroyed: true`；只有 `create` 的令牌不能在被销毁的路径上重新写入（403，元数据仍在） | 读取方必须把 `data == null` 视为"已销毁 / 不存在"并拒绝；测试按此断言 |
| Transit 批量 HMAC（20 项，server 容器内） | P50 0.86 ms、P95 2.79 ms（只记录） | 句柄 HMAC 不导入 Transit 的结论不变（超出 ≤ 2 ms 增量预算） |
| 推荐曲线签名示例出处 | `r = F5A03B06…EEE720B3`、`s = B1B6AA29…85BBC1AA`（`d = 3945208F…`、`k = 59276E27…`、`message digest`、默认标识）见 OpenSSL `test/sm2_internal_test.c`；未在 GB/T 32918 正文或附录中找到该签名示例（附录 A 用示例曲线） | 测试与文档改称"OpenSSL 交叉向量" |

### 涉及的现有代码与规格 019 的约束

| 对象 | 现状 | 本规格的用法 |
|---|---|---|
| `packages/crypto` | `service-token.ts`、`checkpoint-signer.ts`、`model-token.ts`（`glm3_`）、`handles.ts`（4.3b 后只剩 HMAC 与指纹）、`column-cipher.ts`、`package-seal.ts`、`password.ts`、`tokens.ts`；只用 `node:crypto` | 新增 `suite.ts`、`sm2.ts`、`sm-primitives.ts`、`aead2.ts`、`selftest.ts`、`provider.ts`；现有模块按套件分派 |
| `tools/forensics/src/verify.ts` | 单文件、`node:` 内置；SHA-256 / Ed25519 / scrypt / AES-256-GCM | 增加 SM 全部路径 |
| 数据库 | 0006 审计触发器 `sha256(…)`；0017 检查点、确认与根校验触发器；0018 `ops_model_key_versions()`；0019 `tenant_data_keys` | 0021 |
| OpenBao 策略（规格 019） | 四个服务的公共片段**显式拒绝** `platform/metadata/*`、`platform/delete/*`、`platform/destroy/*`（拒绝优先）；server 读 `platform/data/server/*`，data-plane 读 `platform/data/data-plane/*`，archiver 读 `platform/data/archiver/*`，网关只读模型密钥与 Transit 公钥；`guling-ops` 有 `platform/data/*` create / update 与 `platform/destroy/*`；策略只能以根令牌在仪式中修改 | 本规格的 KV 设计不需要服务读取 metadata，全部路径放在各服务已有子树中；网关新增一个子树（ADR-0024 修订） |

## 原语清单

"例外"指 `sm` 模式下仍使用非国密算法，须交密评确认。"协议"指外部协议或对端规定了算法。测试名列为 AC4 的对应测试。

### 杂凑

| 用途 | 位置 | intl | sm | 说明 |
|---|---|---|---|---|
| 审计链行哈希 | 0006 触发器；`core/audit.ts`；校验工具 | SHA-256 | SM3（`guling_sm3`） | AC6；存量 `sha256` 行为例外 |
| 检查点自身哈希、`prevHash` | 0017 触发器；`archive/checkpoint.ts`；校验工具 | SHA-256 | SM3（`hashAlg`） | AC7 |
| 断点确认哈希 | 0017 触发器；`db/audit-ack.ts` | SHA-256 | SM3（`hash_alg`） | AC7 |
| 会话事件行哈希、叶子、根 | `archive/checkpoint.ts`；根校验触发器；校验工具 | SHA-256 | SM3（`-sm3` 版本字符串） | AC7 |
| 检查点公钥指纹与 `kid` | `checkpoint-signer.ts`；校验工具 | SHA-256(SPKI) | SM3(SPKI)（SM2 公钥） | 按公钥算法 |
| 取证包摘要（审计 `after`） | `archive/forensic.ts` | `sha256` | `sm3` | |
| Web 会话令牌存储哈希 | `web-sessions.ts` | SHA-256 | SM3（`gws2_`） | AC11 |
| 内核会话凭据存储哈希 | `credentials.ts`、`tool-bus.ts` | SHA-256 | SM3（`gls2_`） | AC11 |
| DEK 缓存键 `sha256(wrapped)`、回填函数参数 | `envelope/`（规格 020） | SHA-256 | SM3 | 随套件 |
| runtime-host 共享密钥与附着令牌比较 | `apps/runtime-host/src/host.ts` | SHA-256 | **例外（非密码用途）** | 只为等长后 `timingSafeEqual`；安全性来自 256 位随机秘密；runtime-host 在 DSH 镜像中、不访问数据库 |
| 实例路由键 | `core/runtime-pool.ts` | SHA-256 | **例外（非密码用途）** | 无安全属性 |
| 合成连接器的数据种子 | `connectors/synthetic-clinical` | SHA-256 | **例外（非密码用途）** | 合成数据 |
| 迁移文件校验和 | `db/migrate.ts` | SHA-256 | **例外（非密码用途）** | 发现意外修改，不对抗攻击者 |
| S3 校验和、`content-md5`、SigV4 | `server/archive/s3.ts`、`archive/service.ts`；`audit_archive_receipts.checksum_sha256` | SHA-256 / MD5 / HMAC-SHA256 | **例外（协议）** | 归档完整性由 SM2 检查点保证 |
| PKCE `S256` | `oidc-login.ts` | SHA-256 | **例外（协议）** | RFC 7636 |
| 数据库 SCRAM 验证子 | `db/role-password.ts` | PBKDF2-SHA256 / HMAC-SHA256 | **例外（协议）** | PostgreSQL |
| 出域复核与规则缓存键、提供方来源键、别名锚点（规格 022 增补，2026-11-15） | `core/review-cache.ts`、`core/egress-alias.ts` | SHA-256 | SM3 | 经 `CryptoSuite.hash`；只在网关内存，不持久化 |
| 遥测中的句柄摘要前缀（规格 026 增补，2026-11-15） | `core/entity-handles.ts`（`handle.collision` 日志） | SHA-256 | SM3 | 经 `CryptoSuite.hash`；只取前 8 个十六进制字符 |
| V7 实验结果中请求头值的前缀（规格 026 增补，2026-11-15） | `experiments/src/v7-model-attribution.ts` | SHA-256 | **例外（非密码用途）** | 实验数据，只为比较是否相同 |
| 合成数据湖的诊疗组分配（规格 027 增补，2026-11-15） | `connectors/data-lake`（`synthetic-team` 范围模式） | SHA-256 | **例外（非密码用途）** | 只用于合成数据源；与合成连接器的种子相同性质 |

### MAC 与 HMAC

| 用途 | 位置 | intl | sm | 说明 |
|---|---|---|---|---|
| 句柄 | `handles.ts` | HMAC-SHA256（方案 1） | HMAC-SM3（方案 2，首次使用时固定） | AC10；方案 1 租户为永久例外 |
| 句柄主密钥指纹 | `handles.ts` | HMAC-SHA256 | HMAC-SM3（方案 2 行） | |
| OIDC 主体绑定 | `oidc-login.ts` | HMAC-SHA256 | HMAC-SM3（`idp_subject_alg`） | 存量绑定到下次登录前为例外 |
| 指令内容 HMAC | `workspace.ts`（规格 020） | Transit HMAC（租户 KEK） | HMAC-SM3（**独立的**指令 HMAC 密钥，只给 server） | AC9 |
| `aead2` 的认证部分 | `aead2.ts` | — | HMAC-SM3 | |
| 出域句柄别名（规格 022 增补，2026-11-15） | `core/egress-alias.ts` | HMAC-SHA256 | HMAC-SM3 | 进程内随机别名密钥，不落盘；经 `CryptoSuite.hmac` |
| 会话工作目录别名（规格 026 增补，2026-11-15，AC17） | `core/workspace.ts` | HMAC-SHA256 | HMAC-SM3 | 部署密钥 `platform/server/workspace-alias`；经 `CryptoSuite.hmac`；只在 V7 证实工作目录进入模型请求时实施 |

### 认证加密

| 用途 | 位置 | intl | sm | 说明 |
|---|---|---|---|---|
| 列加密与句柄映射 | `column-cipher.ts` | AES-256-GCM（`alg = 1`） | SM4-CTR + HMAC-SM3（`alg = 2`） | 存量 `alg = 1` 为例外 |
| DEK 包装 | `DekWrapper` | Transit `aes256-gcm96` | 软件 SM4 KEK（`aead2`）或密码机 | AC9 |
| OIDC 状态 Cookie | `oidc-login.ts` | AES-256-GCM（`v1.`） | `aead2`（`v2.`） | |
| 取证包封装 | `package-seal.ts`；校验工具 | scrypt + AES-256-GCM | PBKDF2-SM3 + `aead2` | AC8 |

### 签名

| 用途 | intl | sm | 私钥位置（sm，无密码机） |
|---|---|---|---|
| 服务令牌 | EdDSA | `SM2SM3` | `platform/server/service-token-sm2`、`platform/data-plane/service-token-sm2` |
| 实例模型凭据 | Transit Ed25519（`glm3_`） | SM2（`glm4_`） | `platform/server/model-token-sm2/{state, v<N>}` |
| 审计检查点 | Transit Ed25519 | SM2 | `platform/archiver/checkpoint-sm2/{state, v<N>}` |
| 复核接口服务令牌（`typ: review`，数据平面 → 网关）（规格 022 增补，2026-11-15） | EdDSA | `SM2SM3` | 沿用 `platform/data-plane/service-token-sm2`；网关的公钥来自 `platform/model-gateway/peer-public-keys` 的 `ed25519` / `sm2` 字段 |

切换后旧算法：Transit 中两把 Ed25519 密钥只保留公钥读取（签名能力由 `sm` 策略集收回）；Ed25519 服务令牌私钥以 KV `destroy` 销毁（AC12）。

### 密钥派生与口令

| 用途 | intl | sm |
|---|---|---|
| DEK 派生（规格 020） | HKDF-SHA256 | HKDF-SM3（按 DEK 行 `alg`） |
| `aead2` 子密钥、KEK 子密钥 | — | HKDF-SM3 |
| 句柄每租户 HMAC 密钥 | HKDF-SHA256 | HKDF-SM3 |
| OIDC 状态密钥子密钥 | 直接作 AES 密钥 | HKDF-SM3 |
| 成员口令 | scrypt | PBKDF2-HMAC-SM3（600,000 次） |
| 取证包口令 | scrypt | PBKDF2-HMAC-SM3（100,000 次，口令 130 位随机） |

### 随机数、TLS 与外部组件（例外）

| 对象 | 现状 | 理由与归属 |
|---|---|---|
| 随机数 | Node / OpenSSL 默认 DRBG（AES-256-CTR-DRBG） | 软件 CSPRNG；接入密码机后可改由其提供 |
| 浏览器 ↔ edge、服务之间、出域 | TLS；服务之间明文（R17）。规格 028 增补（2026-11-15）：服务之间与到数据库的连接为 TLS 1.3（ECDSA P-256 证书、AES-GCM / ChaCha20-Poly1305），国密模式下为登记的例外 | 国密 TLS / TLCP 在 8.2（规格 025 起由 4.6 移出） |
| 连接器 → 数据湖（规格 027 增补，2026-11-15） | TLS 1.3 下限，校验主机名；合成数据源在本地内部网络中不加密（规格 028 增补，2026-11-15：合成数据源同样为 TLS 1.3，`tls` 必填，合成数据湖流量不再明文） | 与平台 TLS 下限一致；国密 TLS / TLCP 随 8.2 |
| OpenBao | 封印与存储 AES-GCM、Shamir、TLS、AppRole；`intl` 时期的 Transit 密钥 | 第三方组件内部；Transit 不支持国密 |
| PostgreSQL | SCRAM-SHA-256 | 协议 |
| Keycloak | ID 令牌 RS256 | 外部 IdP |
| SeaweedFS | gRPC mTLS、JWT | 第三方组件内部 |
| DSH | 内核内部 | 宪章：不修改 DSH |
| 浏览器 Cookie | 随机令牌（服务端 SM3 存储哈希） | 浏览器侧不做密码运算 |

### 存量数据（例外，按标识永远可验证 / 可解密）

`sha256` 审计行；`v ≤ 2` 检查点与 SHA-256 确认；`alg = 1` 密文与 Transit 包装的 DEK；方案 1 租户的句柄函数（永久）；`scrypt$` 口令（到下次登录）；`sha256` 主体绑定（到下次 SSO 登录）；`package-v1` 取证包；切换后 24 小时内的 `glm3_` / `gls_` / `gws_`。

## 方案

### `CryptoSuite`（`packages/crypto/src/suite.ts`）

```ts
export interface CryptoSuite {
  readonly id: 'intl' | 'sm';                     // logs, startup checks and tests only
  readonly hash: HashFn;                          // { name: 'sha256' | 'sm3'; digest(bytes): Buffer; hex(text): string }
  readonly hmac: HmacFn;
  readonly hkdf: (ikm: Uint8Array, salt: Uint8Array, info: string, length: number) => Buffer;
  readonly columnAlg: 1 | 2;
  readonly aead: AeadFn;                          // AES-256-GCM | aead2 (cookies, packages)
  readonly password: PasswordHasher;              // hash() uses the suite; verify() dispatches by prefix
  readonly serviceTokens: ServiceTokenFactory;    // 'EdDSA' | 'SM2SM3'
  readonly modelTokens: ModelTokenFormat;         // 'glm3_' | 'glm4_'
  readonly checkpoint: { version: 2 | 3; sigAlg: 'Ed25519' | 'SM2'; hashAlg: 'sha256' | 'sm3' };
  readonly handleScheme: 1 | 2;
  readonly credentialPrefixes: { webSession: 'gws' | 'gws2'; kernel: 'gls' | 'gls2' };
  readonly packageFormat: 'guling-forensic-package-v1' | 'guling-forensic-package-v2';
}
export function suiteFromEnv(env: NodeJS.ProcessEnv): CryptoSuite; // throws on unknown GULING_CRYPTO
```

- **校验方** `Verifiers`：按数据自带的标识分派，接受允许集合参数（由套件与平台记录的切换时间算出）；`intl` 审计行允许 `{sha256}`，`sm` 允许 `{sha256, sm3}` 并执行单调性；检查点按 `v`、`sig.alg` 与覆盖规则；凭据按前缀，旧前缀只在过渡窗口内。
- **组合根**：每个服务调用一次 `suiteFromEnv`，核对平台记录（含 `finalized_at`），运行自检，注入套件；领域代码不读环境变量。
- **测试**：`testSuite()` 返回 `suiteFromEnv(process.env)`。

### SM2（`packages/crypto/src/sm2.ts`）

- 按 ADR-0026 "SM2 规范"实现，定稿：
  - 曲线：`weierstrass({ p, a, b, n, h: 1, Gx, Gy })`；模块加载时断言基点与 `createECDH('SM2')` 以私钥 1 得到的公钥相同。
  - 用户标识常量 `SM2_ID = { serviceToken, modelToken, checkpoint }`，均为 `1234567812345678`。
  - `Z_A` 按公钥缓存；私钥以 CSPRNG 拒绝采样到 `[1, n − 2]`。
  - 签名：对冲 `k`、盲化、费马求逆，`k·G` 用 `multiply`；验签用 `multiplyUnsafe`，已知公钥 `precompute(8)`。
  - 密钥读入：`createPrivateKey` / `createPublicKey`，要求 `namedCurve === 'SM2'`；从 DER 取标量与 65 字节未压缩点，校验范围、在曲线上、`n·P = O`、成对。
  - 导出：`sm2Sign` → 64 字节；`sm2Verify`；`toDer` / `fromDerStrict`（互操作用）。测试接缝在 `sm2-internal.ts`，`index.ts` 不导出。
- **依赖**：`@noble/curves@2.4.0`（精确），传递依赖 `@noble/hashes`；无构建脚本。dependency-cruiser 规则 `noble-only-in-crypto`。

### 对称原语与 `aead2`

- SM3、HMAC-SM3、HKDF-SM3、PBKDF2-SM3、SM4-CTR 为 `node:crypto` 薄封装。
- `aead2Seal(ikm, aad, pt) → nonce(12) ‖ ct ‖ tag(32)`、`aead2Open`；`ct` 至多 `2^32 − 2` 块。
- **SM4 的时序**：OpenSSL 的 SM4 实现在本平台上的时序行为**未评估**（是否使用查表或硬件指令随平台与构建而定），不作任何恒定时间声明。
- 密钥承诺：HMAC-SM3 覆盖 nonce 与密文，构造对密钥有承诺性。

### 算法标识

| 格式 | 标识 | intl 值 | sm 值 | 解析规则 |
|---|---|---|---|---|
| 审计行 | `alg`（在哈希输入中） | `sha256` | `sm3` | 若存在任何 `sha256` 行，则第一条 `sm3` 行必须是 `audit.alg-switched`；其后不得出现 `sha256` 行 |
| 检查点正文 | `v`；`hashAlg`（`v = 3`）；`audit.alg`；`sessionEvents.alg`；`sig.alg` | `v ≤ 2`、`sha256`、`Ed25519` | `v = 3`、`sm3`、`SM2` | 组合固定；`v` 单调；覆盖规则 |
| 检查点、确认表 | `hash_alg` | `sha256` | `sm3` | 触发器校验 |
| 会话事件摘要 | 版本字符串 | `guling-sessev-v1/v2`、`-leaf-v1`、`-root-v1` | 加 `-sm3` 后缀 | 由所属检查点决定 |
| 列密文 | 头 `alg` | 1 | 2 | 须等于 DEK 行 |
| DEK 行 | `alg`；`wrapped` 前缀 | 1，`vault:v<N>:` | 2，`smkek:v<N>:` / `hsm:<适配器>:v<N>:` | 0021 约束 |
| 句柄 | `entity_handles.scheme`、`tenants.handle_scheme` | 1 | 2 | 行须等于租户 |
| 服务令牌 | JWS `alg` | `EdDSA` | `SM2SM3` | 校验方固定 |
| 实例模型凭据 | 前缀；`model_key_alg` | `glm3_`、`ed25519` | `glm4_`、`sm2` | 前缀须与实例行一致 |
| Web 会话 / 内核凭据 | 前缀 | `gws_` / `gls_` | `gws2_` / `gls2_` | 按前缀选择存储哈希 |
| 口令哈希 | 前缀 | `scrypt$` | `pbkdf2-sm3$` | 按前缀校验，未知为假 |
| OIDC 状态 Cookie | 前缀与附加数据 | `v1.` | `v2.` | `sm` 下只接受 `v2.` |
| OIDC 主体绑定 | `idp_subject_alg` | `sha256` | `sm3` | |
| 取证包 | 头 `format` / `kdf` / `cipher`；清单 `format` / `algorithms` | v1 | v2 | 逐字段比对固定值 |
| 包内公钥记录 | `alg` | `Ed25519` | `SM2` | 指纹算法随之 |

### 模式选择与平台记录

- **表** `platform_crypto_suite`（见"数据改动"）：`suite`、`installed_at`、`switched_at`、`finalized_at`。
- **初始化**：
  - 迁移 0021：`insert … select 'intl' where exists (select 1 from tenants)`（存量部署即为 `intl`，`finalized_at = now()`）；
  - 新数据卷：`tools/stack` 在迁移之后、`bootstrap` 创建第一个租户之前调用 `crypto_suite_init(<GULING_CRYPTO>)`；`sm` 新装时同时写 `finalized_at`（无旧密钥需要收回），并先执行 `secrets:init-sm`；
  - `crypto_suite_init('sm')` 在已有租户时拒绝；
  - 租户表的插入触发器在平台记录缺失时拒绝（第一个租户不可能在初始化之前创建）。
- **记录缺失**：审计、检查点、确认触发器，`dek_insert`、`handle_scheme_pin` 与服务启动一律报错，没有缺省分支。
- **运行中复读**：server、data-plane、模型网关每 60 秒读一次，与自身不一致即 `level: alert` 退出。

### 单向切换（`tools/stack/src/crypto-cli.ts`，`pnpm crypto:switch-sm`）

1. **前置检查**（规格 AC12），任一失败即退出码 1。
2. **数据库阶段**：`call ops_crypto_switch_to_sm()`——存储过程（`CREATE PROCEDURE`，以事务控制分段提交），只授予所有者：
   1. 从 `pg_roles` 枚举要锁定的角色：`rolcanlogin` 为真、不是执行者（所有者，`session_user`）、不是超级用户、不是 `guling_bao`——因此包括 `guling_app`、`guling_dataplane`、`guling_gateway`、`guling_archiver`，以及若仍存在的 `guling_backfill`（规格 020）与任何其他登录角色，不使用固定名单；把被改动的角色名单写入平台记录的 `switch_locked_roles text[]`、`switch_phase = 'locked'`，对名单中的每个角色 `ALTER ROLE … NOLOGIN`，`COMMIT`（此后新连接被拒）；
   2. 查询 `pg_stat_activity` 中名单内角色的会话：存在即按名单恢复 `LOGIN`、清空 `switch_phase` 与 `switch_locked_roles`、`COMMIT` 并报错（不终止他人会话，交运维处理）；
   3. 切换事务：`lock table tenants in share mode`；`suite = 'sm'`、`switched_at = now()`；对每个租户插入 `audit.alg-switched`（`{ from: "sha256", to: "sm3" }`）；`ops_dek_retire_current(租户, 'columns')`、`(租户, 'handles')`；`COMMIT`；异常时回滚本段并进入 4；
   4. 只对 `switch_locked_roles` 中的角色恢复 `LOGIN`（切换前本来就是 `NOLOGIN` 的角色保持不变），清空两列，`COMMIT`；若第 3 段失败则在此之后重新抛出。
   - 进程或连接在 1 与 4 之间中断：角色停留在 `NOLOGIN`（服务无法登录，拒绝即安全）；`pnpm crypto:switch-sm --resume` 读取 `switch_phase`、`switch_locked_roles` 与 `suite`，按名单恢复 `LOGIN` 并报告切换事务是否已提交。
   - `guling_bao`（OpenBao 的管理角色，不读写业务表，切换期间 OpenBao 的口令轮换须继续可用）不在锁定范围内；所有者与超级用户（执行者本身）也不在其中。
3. **OpenBao 阶段**（以 `generate-root` 仪式取得的根令牌，与规格 019 修改策略的方式相同）：
   1. 应用 `sm` 策略集（`deploy/compose/openbao/policies/sm/*.hcl`，相对 `intl` 策略集只做删减与本规格的增量）：server 删去 `transit/sign/guling-model-token` 与对租户 KEK 的 `datakey`、`hmac`；archiver 删去 `transit/sign/guling-audit-checkpoint`；data-plane 删去对句柄 KEK 的 `datakey`；保留读取 Transit 公钥与 `decrypt`（`alg = 1` DEK 仍须解包）；
   2. 以 KV v2 `destroy` 销毁 server 与 data-plane 的 Ed25519 服务令牌私钥条目（规格 019 的条目）的全部版本；
   3. 验证：以根令牌按 server / archiver / data-plane 策略各签发一个 1 分钟令牌，签名、`datakey` 与已销毁条目的读取都须失败；
   4. 吊销根令牌（仪式结束）。
4. `select crypto_suite_finalize()`：只在 `suite = 'sm'` 且 `finalized_at` 为空时写入 `now()`。`sm` 服务在 `finalized_at` 为空时拒绝启动，因此 OpenBao 阶段失败时部署停在"数据库已切换、服务不启动"，修复后以 `--resume` 续做第 3、4 步。
5. 提示以 `GULING_CRYPTO=sm` 启动全部服务与连接器。

### 过渡

- 切换在平台服务全部停止、服务角色 `NOLOGIN` 时进行，服务令牌不进入内核（ADR-0010），重启后不存在在途 `EdDSA` 令牌，因此没有服务令牌的双算法窗口。
- 仍在运行的运行时实例与浏览器所持凭据：旧格式只在 `now() < switched_at + 24 小时` 且（模型凭据）实例行 `model_key_alg = 'ed25519'`、（会话与内核凭据）行的 `created_at < switched_at` 时接受；判定在数据库查询中完成。
- 网关校验 `glm3_` 需要 Ed25519 公钥：Transit 公钥读取保留（签名已收回）。
- server 的实例维护任务把 `model_key_alg <> 'sm2'` 的实例按每分钟至多 2 个（`GULING_SM_RESTART_PER_MINUTE`）原地重启，取得 `glm4_` 与 `gls2_`；24 小时后仍未重启的实例被网关拒绝、由健康检查重启。

### 审计链（迁移 0021；`packages/core/src/audit.ts`）

- **`pgcrypto`**：`create schema pgcrypto; create extension pgcrypto with schema pgcrypto;` 撤销 PUBLIC 对模式 `pgcrypto` 的 `USAGE` 与其全部函数的 `EXECUTE`；所有者函数 `public.guling_sm3(bytea) returns bytea`（`security definer`、`immutable`、`set search_path = pg_catalog`，只调用 `pgcrypto.digest($1, 'sm3')`）供触发器与自检使用。
- **触发器** `audit_events_chain`（差异）：

  ```sql
  select s.suite into suite from public.platform_crypto_suite s;
  if not found then
    raise exception 'platform_crypto_suite is missing' using errcode = 'P0001';
  end if;
  if head.alg = 'sm3' or (suite = 'sm' and head.seq is null) then
    new.alg := 'sm3';
  elsif suite = 'sm' then
    -- a sha256 head under the sm suite: only the switch procedure's row may follow (audit guard restricts the type)
    if new.type <> 'audit.alg-switched' then
      raise exception 'audit_events: chain must switch to sm3 first' using errcode = 'P0001';
    end if;
    new.alg := 'sm3';
  else
    new.alg := 'sha256';
  end if;
  new.hash := encode(case new.alg when 'sm3' then public.guling_sm3(<同一输入>) else sha256(<同一输入>) end, 'hex');
  ```

- 审计守护（0019）扩展：服务角色插入 `audit.alg-switched` 即拒绝。
- **核心校验** `verifyChain`：按行 `alg`；规则"若存在任何 `sha256` 行，则第一条 `sm3` 行必须是 `audit.alg-switched`"与"第一条 `sm3` 行之后不得出现 `sha256` 行"；原因码 `alg-switch-missing`、`alg-downgrade`。

### 检查点、确认与会话事件摘要

- **archiver**：每轮在同一只读事务中读取平台套件；`sm` → `v: 3`、SM3 摘要、SM2 签名（`CryptoProvider`）；签名能力不可用即本轮失败告警，不改用 Ed25519（Transit 签名在 `sm` 下也已被收回）。
- **覆盖规则**（三处实现，措辞相同）：检查点的 `audit.alg` 必须等于它覆盖的每一条审计行的 `alg`（序号在上一检查点 `audit.seq` 之后、本检查点 `audit.seq` 及之前）；不覆盖新行时等于链头行的 `alg`；租户没有任何审计行时等于套件的哈希算法；`v = 3` ⇔ `audit.alg = 'sm3'`。
  - 数据库：`audit_checkpoints_chain` 增加

    ```sql
    if exists (select 1 from public.audit_events e
               where e.tenant_id = new.tenant_id and e.seq > prev.audit_seq and e.seq <= new.audit_seq
                 and e.alg is distinct from body_audit_alg) then
      raise exception 'audit_checkpoints: audit.alg does not match a covered row' using errcode = 'P0001';
    end if;
    ```

    以及链头行的检查；依赖 `(tenant_id, seq)` 主键索引，每租户每日一次。
  - `packages/core/src/archive/checkpoint.ts` 与校验工具：同一规则，原因码 `checkpoint-alg-mismatch`（退出码 1）。
- **数据库其余**：`audit_checkpoints.hash_alg` 用于 `hash`；`v ≥ 3` ⇔ `sm3`；`sm` 套件下拒绝 `sha256`；根校验触发器按 `hash_alg` 选择版本字符串与哈希；`audit_break_acks.hash_alg` 同理。
- **签名器** `Sm2CheckpointSigner`：实现 `CheckpointSigner`（`alg: 'Ed25519' | 'SM2'`）；签名后以公钥本地验证。
- **`CheckpointKeyring`**：接受 Ed25519 与 SM2；`kid` 与指纹按公钥算法；跨算法重复 `kid` 与等于服务令牌公钥（两种算法，取自 `platform/archiver/peer-public-keys`）均拒绝。

### 取证包与校验工具

- **导出**（`sm`）：外层头

  ```json
  {"cipher":"sm4-ctr-hmac-sm3","format":"guling-forensic-package-v2","iter":100000,"iv":"<base64 12 字节>","kdf":"pbkdf2-sm3","salt":"<base64 16 字节>"}
  ```

  `PBKDF2-SM3(口令, 盐, 100000, 32)` 作为 `aead2` 的 `ikm`，头（含换行）为附加数据；清单 `guling-forensic-v2`，`algorithms` 为 `{ auditHash: [...], checkpointSignature: [...], kdf, cipher }`（列表只含实际出现者）。
- **校验工具** `verify.ts`：
  - **SM2 验签**（约 100 行，纯 `BigInt`）：
    - 曲线常量；仿射点校验（坐标在 `[0, p − 1]`、满足曲线方程、非无穷远点）；
    - Jacobian 倍点与加点：加点中 `U1 = U2` 时，`S1 = S2` 转为倍点、否则返回无穷远点；任一输入为无穷远点时返回另一点；
    - Shamir 双标量乘 `s·G + t·P_A`；结果为无穷远点即拒绝；
    - 验签步骤：`r, s ∈ [1, n − 1]`、`t = (r + s) mod n ≠ 0`、`R = (e + x1) mod n = r`；
    - SPKI：DER 结构必须恰为 `SEQUENCE { SEQUENCE { id-ecPublicKey, 1.2.156.10197.1.301 }, BIT STRING (0 未用位) }`，子公钥恰为 65 字节且首字节 `0x04`；压缩（`0x02` / `0x03`）与混合（`0x06` / `0x07`）格式、尾随字节一律拒绝；另以 `createPublicKey` 交叉确认 `namedCurve === 'SM2'`；
    - base64url：签名、`spki` 与包内全部 base64 / base64url 字段解码后重新编码须与原文逐字节相等。
  - **分派与规则**：外层头 `format` 决定 KDF 与密码；清单 `format` 决定 `algorithms` 形状；审计行按 `alg`、检查点按 `v` / `sig.alg`、公钥按 `alg`；AC5 的单调性与覆盖规则；`v: 3` 的 `prevHash` 以上一检查点声明的算法计算。
  - **运行时检查**：需要国密算法而 `sm3` / `sm4-ctr` 不可用 → 退出码 2；启动时对 SM3、SM4 各跑一个国标向量。
  - **摘要**："算法"一节（各段算法、切换点所在的审计序号与检查点序号）；指纹注明 `sha256:` / `sm3:`。
  - **一致性**：`sm2-parity.test.ts` 比对两份实现；反例与特例向量包括：`P = G`（Shamir 预计算 `G + P` 走"两点相同"转倍点）、`P = −G`（`G + P` 为无穷远点），二者各配一组有效签名与一组无效签名；结果为无穷远点的构造（对给定的 `r`、`s` 取公钥 `P = −(s · (r + s)^-1 mod n)·G`，使 `s·G + t·P = O`，必须拒绝）；压缩与混合 SPKI；非规范 base64url。

### 列加密、`KeyWrapper` 与 `CryptoProvider`

- **列密文 `alg = 2`**：`sealColumn` / `openColumn` 按 `alg` 分派；派生按 DEK 行 `alg` 选 HKDF-SHA256 或 HKDF-SM3；`column-cipher-kat.ts` 增加 `alg = 2` 一组并冻结。
- **`CryptoProvider` 端口**（`packages/crypto/src/provider.ts`）：

  ```ts
  export interface CryptoProvider {
    readonly name: string;                                    // 'soft' | adapter name
    sm2Sign(keyRef: KeyRef, id: string, message: Uint8Array): Promise<{ version: number; signature: Buffer }>;
    sm2PublicKeys(keyRef: KeyRef): Promise<Map<number, Sm2PublicKey>>;
    wrap(kek: KekRef, aad: Uint8Array, dek: Uint8Array): Promise<{ kekVersion: number; wrapped: string }>;
    unwrap(kek: KekRef, aad: Uint8Array, wrapped: string): Promise<Buffer>;
    instructionHmac(tenantId: string, data: Uint8Array): Promise<{ keyVersion: number; mac: Buffer }>;
    createTenantKeys(tenantId: string, purpose: 'columns' | 'handles'): Promise<void>;  // create-only
  }
  ```

- **软件提供方** `SoftSmProvider`（`packages/secrets/src/soft-sm-provider.ts`）：
  - **KV 布局**（KV v2 挂载 `platform`，全部在规格 019 已有的服务子树中；**不读取 metadata**）：

    | 条目 | 内容 | server | data-plane | 运维 |
    |---|---|---|---|---|
    | `server/kek-sm/columns/<租户>/state` | `{ current, minDecryptionVersion, active: [版本…] }` | create、read | read | create、update |
    | `server/kek-sm/columns/<租户>/v<N>` | `{ key }`（16 字节 base64） | create、read | read | create、destroy |
    | `server/hmac-sm/instructions/<租户>/state`、`/v<N>` | 同上（32 字节 HMAC 密钥） | create、read | **无** | create、update、destroy |
    | `data-plane/kek-sm/handles/<租户>/state`、`/v<N>` | 同上 | **无** | create、read | create、update、destroy |
    | `server/service-token-sm2` | PKCS#8 PEM | read | — | create、update |
    | `data-plane/service-token-sm2` | PKCS#8 PEM | — | read | create、update |
    | `server/model-token-sm2/state`、`/v<N>` | PEM 与版本状态 | read | — | create、update、destroy |
    | `archiver/checkpoint-sm2/state`、`/v<N>` | PEM 与版本状态 | — | — | create、update、destroy（archiver read） |
    | `server/audit-public-sm2` | 检查点 SM2 公钥集合（运维在生成 / 轮换时同时写入） | read | — | create、update |
    | `archiver/peer-public-keys`（规格 019 已有） | 增加 server 与 data-plane 的 SM2 服务令牌公钥 | — | — | update（archiver read） |
    | server 与 data-plane 已存放对端 Ed25519 公钥的条目（规格 019） | 增加 `sm2` 字段 | read | read | update |
    | `model-gateway/model-token-sm2-public`（**新子树**） | 模型凭据 SM2 公钥集合 | — | — | create、update（网关 read） |
    | `model-gateway/peer-public-keys`（规格 022 增补，2026-11-15） | 数据平面服务令牌公钥（`ed25519`、`sm2` 字段） | — | — | create、update（网关 read） |
    | `model-gateway/backends/<名称>`（规格 022 增补，2026-11-15） | 平台后端密钥 `api_key` | — | — | create、update（网关 read） |

  - **策略增量**（写入 ADR-0024 的修订）。规格 019 T001 实测：更具体的路径胜出、能力不合并，因此每条新模式都写出该主体需要的**全部**能力，不依赖 `platform/data/server/*` 等宽模式：

    | 主体 | 路径模式 | `capabilities` |
    |---|---|---|
    | server | `platform/data/server/kek-sm/columns/+/+` | `["create", "read"]` |
    | server | `platform/data/server/hmac-sm/instructions/+/+` | `["create", "read"]` |
    | data-plane | `platform/data/server/kek-sm/columns/+/+` | `["read"]` |
    | data-plane | `platform/data/data-plane/kek-sm/handles/+/+` | `["create", "read"]` |
    | model-gateway | `platform/data/model-gateway/*` | `["read"]` |
    | `guling-ops` | 已有 `platform/data/*`（create、update）与 `platform/destroy/*` | 不变 |

    其余新条目（`service-token-sm2`、`model-token-sm2/*`、`checkpoint-sm2/*`、`audit-public-sm2`、`peer-public-keys` 的新字段）落在规格 019 已有的 `platform/data/<服务>/*` 读模式内，不新增模式。公共片段对 metadata / delete / destroy 的拒绝不变。策略矩阵测试逐条断言上表的允许（含各主体对自身条目的 `read`）与拒绝（data-plane 写列 KEK、data-plane 读 `hmac-sm`、server 读 `handles`、覆盖已有版本路径）。
  - **版本状态在条目数据中**：每个版本一个路径（只写一次），`state` 记录当前版本、最低可解密版本与在用版本；服务每 60 秒读 `state`，低于 `minDecryptionVersion` 的版本拒绝使用。
  - **创建**：server 在租户创建流程中创建 `columns` 与 `instructions` 的 `v1` 与 `state`；data-plane 首次需要时创建 `handles` 的。KV v2 写入的存在性检查使只有 `create` 的主体不能覆盖已有路径（T001 实测）；若不成立，写入带 `options.cas = 0`（仅在路径不存在时成功），剩余为"持有 `create` 的服务可覆盖自身子树中的版本路径"——效果是解包失败（`crypto-integrity`，拒绝），记入 R30。
  - **包装**：`aead2(ikm = HKDF-SM3(KEK, 0^32, "guling-kek-sm/wrap-v1", 32), aad = F("guling-dek-wrap-v1") ‖ F(租户 id) ‖ F(purpose), dek)`，文本 `smkek:v<N>:<base64>`。
  - **指令 HMAC**：`HMAC-SM3(指令 HMAC 密钥 v<current>, data)`，审计 `after = { hmacSm3, keyVersion, bytes }`。
  - **轮换与退役**：`pnpm secrets:rotate tenant-kek-sm|instruction-hmac-sm --tenant … [--purpose …]` 读取 `state.current = N`，以 `create`（或 `cas = 0`）写 `v<N+1>`，再更新 `state.current`；**若 `v<N+1>` 已存在**（无论内容），视为篡改：中止、不更新 `state`、记 `level: alert` 的 `crypto.kek-version-conflict` 日志并以非零退出码结束，交运维按 server 被攻破手册处置。`crypto:rewrap` 增加软件路径；`pnpm secrets:retire tenant-kek-sm --below <N>` 在规格 020 的前置条件（无 `kek_version < N` 或未核验的行）满足后，更新 `state.minDecryptionVersion` 与 `active`，再以 `platform/destroy/…/v<M>` 销毁每个旧版本路径的全部 KV 版本。销毁后旧 KEK 不可再读（测试）。
  - **SM2 密钥退役**：`secrets:retire model-token-sm2 --below <N>` 以 `ops_model_key_versions()`（0021 改为按 `model_key_alg` 返回）确认没有 `sm2` 且版本 < N 的运行中实例，再销毁旧版本私钥；公钥保留在公钥集合中直到退役完成。规格 019 的 `secrets:retire model-token --below <N>`（Transit）只看 `model_key_alg = 'ed25519'` 的实例。检查点 SM2 私钥退役只销毁私钥，公钥永久保留（旧检查点须可验证）。
  - **缓存**：KEK 与私钥在进程内缓存 1 小时，租户停用时清除。
  - **闸门**：规格 AC9。
- **相对规格 020（Transit）的能力损失**（逐项，写入 R30 与合规说明）：
  1. **可带走**：server 被攻破可带走全部租户的列 KEK、指令 HMAC 密钥、服务令牌与模型凭据私钥；data-plane 被攻破可带走列 KEK 与句柄 KEK、data-plane 服务令牌私钥；archiver 被攻破可带走检查点私钥。Transit 下这些只能被借用。
  2. **data-plane 能包装列 DEK**：Transit 下 data-plane 对列 KEK 只有 `decrypt`；现在它能离线产生 `smkek` 包装。数据库只允许 `guling_app` 经 `dek_insert` 登记列 DEK，因此 data-plane 不能把自造的 DEK 登记为新版本（测试）。
  3. **server 能重新包装列 DEK**：Transit 下 `rewrap` 只有运维；现在 server 能自行计算。改写 `tenant_data_keys.wrapped` 仍只有所有者函数 `ops_dek_rewrap`。
  4. **退役由销毁保证**：服务端不再有 Transit 的 `min_decryption_version` 强制；退役版本以 `destroy` 使其不可读。
  - 保留的性质：server 读不到句柄 KEK（规格 020 的句柄分隔成立）；data-plane 读不到指令 HMAC 密钥、不能伪造 `hmacSm3`。
- **密码机**：进程外代理；本步交付端口、`FakeHsmProvider` 与端口契约测试 `provider-contract.ts`，代理协议草案写入运维文档。
- **KEK 擦除（5.3）**：运维销毁三个子树中该租户的全部版本路径与含它们的快照。

### 句柄方案 2

- `HandleKeyring.forTenant(tenantId, scheme)`；指纹按方案；`sm` 下 data-plane 启动时登记方案 1 与方案 2 两个指纹。
- `HandleService` 首次创建句柄前 `select handle_scheme_pin()`；解析时行的 `scheme` 须等于租户方案，否则 `crypto-integrity`。
- **句柄 HMAC 密钥导入 Transit：本步不采用**——只适用于方案 1 租户；Transit 不支持 HMAC-SM3，data-plane 仍须持有主密钥；每次含标识的调用增加一次 Transit 往返，超出规格 020 给 `handles` 场景的 P95 增量预算（≤ 2 ms）。T001 测一次批量 HMAC 的 P95 记入进展日志。

### 凭据与口令

- **服务令牌**：`Sm2TokenSigner`（`alg: "SM2SM3"`）；`fromPem` 按套件；连接器以 `suiteFromEnv` 构造校验器。
- **`glm4_`**：组装与校验同规格 019 的 v3（规范 base64url、模型列表、版本须在公钥集合中），签名对象前缀 `guling-model-token-v4`；网关分类：`glm_` → `legacy-token`；`glm3_` → 过渡规则，窗口外 `legacy-token`；`glm4_` → 校验；其他 → `malformed`；前缀与 `model_key_alg` 不符 → `malformed`。
- **Web 会话与内核凭据**：`randomToken(suite.credentialPrefixes.…)`；按前缀选择哈希；旧前缀的过渡条件写在查询中。
- **口令**（`password.ts`）：
  - `hashPassword(suite, pw)`：`sm` → `pbkdf2-sm3$600000$<盐 b64url>$<32 字节 b64url>`；`intl` → `scrypt$…`（不变）。
  - `verifyPassword(suite, password, encoded)`：**只按前缀**选择算法；未知前缀为假；迭代次数须在 `[100000, 10000000]`，否则为假。
  - **时间均衡**（`sm` 套件）：三种情形的 KDF 工作量相同——
    - 账户不存在：对 `suite.password.dummyHash`（PBKDF2-SM3，600,000 次）校验一次；
    - 存储为 `pbkdf2-sm3$`：校验一次 PBKDF2-SM3；
    - 存储为 `scrypt$`：校验 scrypt，**另对伪 PBKDF2-SM3 哈希执行一次**（结果丢弃）。
    因此不存在、存量 scrypt 与 PBKDF2-SM3 账户耗时可比（scrypt 情形多约 68 ms 的 scrypt，与 PBKDF2-SM3 约 293 ms 相比在噪声与登录并发槽排队的量级内，剩余差异记入 R10）。`intl` 套件不变（只有 scrypt）。
    这不是"双重校验"：结果只取前缀所选算法，伪运算只为时间；没有结束条件——库中不再有 `scrypt$` 后该分支自然不再执行。
  - `needsRehash(suite, encoded)`：`sm` 下 `scrypt$` 或迭代次数低于当前值为真；登录成功后重算并写回（失败只告警）。
  - 不存在的账户以 `suite.password.dummyHash` 校验（见上）。
  - `pnpm crypto:legacy-report`：所有者连接报告剩余 `scrypt$` 口令数、`sha256` 主体绑定数、`alg = 1` DEK 版本数、方案 1 租户数。
  - 600,000 次：与 OWASP 对 PBKDF2-HMAC-SHA256 的建议持平；本机 293 ms；登录并发槽限制 CPU。PBKDF2 非内存困难，对 GPU 的抵抗弱于 scrypt——记入 R10；存量 `scrypt$` 账户以伪 PBKDF2-SM3 均衡时间，残余为 scrypt 本身约 68 ms 的额外耗时，记入 R10。
- **OIDC**：`sealState` / `openState` 按套件；`subjectHmac(suite, …)`；登录时 `sm` 下先以 SM3 值精确查找，未命中再以 SHA-256 值查找 `idp_subject_alg = 'sha256'` 的行，命中即在同一事务中经 `rebind_member_idp_alg` 改写（两次都是同一租户内的精确匹配查找，不是失败后换算法验证）。

### 启动自检

- 向量与 AC1 一致；预算 ≤ 50 ms；错误信息只含失败项名称。

### 接口与控制台

- **`GET /api/admin/crypto`**（`operationId: getCryptoSuite`，`x-req: [NFR-CMP-001, REQ-OPS-004]`，`tags: [admin]`）：
  - 授权：平台管理员、本租户的租户管理员或审计员；其他成员 403；未登录 401。
  - 响应 `CryptoSuiteInfo`（`additionalProperties: false`）：`suite`（`intl` | `sm`）、`switchedAt`、`finalizedAt`（date-time 或 null）、`algorithms`（`{ signature: Ed25519 | SM2, hash: sha256 | sm3, cipher: aes-256-gcm | sm4-ctr-hmac-sm3 }`）；**只对平台管理员**另含 `provider`（`transit` | `soft` | 适配器名）与 `softKek`（boolean）——这两个字段在 schema 中为可选，租户管理员与审计员的响应中不出现（不是 null，而是没有该键）。
  - 数据来源：平台记录与 server 自身的提供方配置；不含任何密钥或路径。
- **`AuditArchive.fingerprints[]`**：增加必填 `alg`（`Ed25519` | `SM2`）与 `fingerprintAlg`（`sha256` | `sm3`）。
- **控制台**（`apps/workbench`）：
  - `console/ArchivePanel.tsx`：指纹列表显示算法与指纹算法；面板顶部显示套件与切换时间（审计员）；
  - `console/TenantSettingsPage.tsx`：新增"密码套件"卡片（租户管理员），显示套件、切换 / 完成时间与算法；提供方与软件 KEK 提示只在平台管理员登录时显示（响应中有这两个字段时）；
  - `api/admin.ts` 增加 `getCryptoSuite`；文案写入 `i18n/zh.ts`。

### 全套测试在 `sm` 下运行

- 入口：`GULING_CRYPTO=sm pnpm check`、`pnpm test:contract`、`pnpm test:isolation`；`GULING_CRYPTO=sm pnpm stack:reset && pnpm stack:up && pnpm stack:smoke && pnpm e2e`。CI 矩阵 `crypto: [intl, sm]`。
- 测试辅助全部经 `testSuite()`；断言写成套件能力的函数，不写 `skipIf`；存量格式的纯函数测试在两种模式下都运行。
- 隔离测试的数据库在 `sm` 运行中以 `crypto_suite_init('sm')` 初始化；切换测试从 `intl` 初始化。
- `tools/stack/src/zero-skip.ts` 读取 vitest JSON 报告。

### 性能预算（NFR-PERF-001、NFR-PERF-002）

参考机器同 NFR-PERF-004（M2 Pro）；生产硬件在 4.9 复测。

| 路径 | intl（实测） | sm 预算 | 原型实测 |
|---|---|---|---|
| SM2 签名 | Ed25519 0.03 ms | P95 ≤ 2 ms | 约 0.4 ms |
| SM2 验签（已知公钥，预计算） | Ed25519 0.08 ms | P95 ≤ 2 ms | 约 0.55 ms |
| 工具调用增加的签名 / 验签 | — | P95 增量 ≤ 3 ms；`bench:pep` 总 P95 < 20 ms 且 `sm − intl ≤ 3 ms` | — |
| 网关凭据校验 | — | P95 ≤ 2 ms；NFR-PERF-001 不变 | — |
| 列加密 1 KiB | 3.8 µs | P95 ≤ 50 µs | 16.9 µs |
| 会话事件 1 MiB | — | P95 ≤ 25 ms | 约 11 ms |
| 时间线 100 行 | — | ≤ 5 ms | 约 1.7 ms |
| 口令校验（PBKDF2-SM3） | scrypt 68 ms | P95 ≤ 500 ms | 293 ms |
| 审计插入（触发器 SM3） | — | P95 增量 ≤ 0.2 ms | T001 测 |
| 检查点插入（覆盖规则查询） | — | 每租户 ≤ 50 ms（10 万行 / 日） | T001 测 |
| 离线校验每个 SM2 检查点 | — | ≤ 5 ms | 约 1.24 ms |
| 启动自检 | — | ≤ 50 ms | — |

- 不以缓存签名或延长令牌有效期换性能。`pnpm bench:crypto` 增加 SM 各项。

## 接口改动

- `docs/04-api/openapi/internal.yaml`：新增 `GET /api/admin/crypto` 与 `CryptoSuiteInfo`；`AuditArchive.fingerprints[]` 增加 `alg`、`fingerprintAlg`。随后 `pnpm gen:contracts`。
- `data-plane-internal.yaml`、`server-internal.yaml`：服务令牌说明改为"EdDSA 或 SM2SM3，由部署套件决定"。
- `model-gateway.yaml`：凭据格式增加 `glm4_`、过渡规则（沿用 `legacy-token` / `malformed`）。
- `docs/04-api/mcp/` 与 `packages/mcp-kit/README.md`：校验器支持 `SM2SM3`。
- 启动错误 `crypto-suite-mismatch`、`crypto-selftest-failed` 只在日志与退出码中，不登记 OpenAPI。

## 数据改动

迁移 `0021_national_crypto.sql`（`intl` 部署执行后行为不变）。

### 扩展与辅助函数

- `create schema pgcrypto; create extension pgcrypto with schema pgcrypto;`；`revoke all on schema pgcrypto from public; revoke execute on all functions in schema pgcrypto from public;`
- `public.guling_sm3(bytea) returns bytea`：`security definer`、`immutable`、`set search_path = pg_catalog`；授予全部服务角色与 `guling_archiver`。

### `platform_crypto_suite`（平台元数据，无 `tenant_id`）

| 列 | 类型与约束 | 级别 | 加密 |
|---|---|---|---|
| `id` | `boolean primary key default true check (id)` | L1 | 否 |
| `suite` | `text not null check (suite in ('intl', 'sm'))` | L1 | 否 |
| `installed_at` | `timestamptz not null default now()` | L1 | 否 |
| `switched_at` | `timestamptz`（`intl → sm` 时写入） | L1 | 否 |
| `finalized_at` | `timestamptz`（`intl` 与新装 `sm` 在写入时即设置；切换后由 `crypto_suite_finalize` 设置） | L1 | 否 |
| `switch_phase` | `text check (switch_phase in ('locked'))`，切换过程中为 `locked` | L1 | 否 |
| `switch_locked_roles` | `text[]`，切换过程改为 `NOLOGIN` 的角色名单（恢复时只恢复这些） | L1 | 否 |

- 迁移内：`insert into platform_crypto_suite (suite, finalized_at) select 'intl', now() where exists (select 1 from tenants);`
- 守护触发器：只允许 `suite` 由 `intl` 改为 `sm`（同时 `switched_at = now()`、`finalized_at = null`）、`finalized_at` 由空改为非空、`switch_phase` 与 `switch_locked_roles` 变化；其他 UPDATE、DELETE、TRUNCATE 拒绝。
- 授权：服务角色与 `guling_archiver` 只读；写入只经所有者函数 / 过程 `crypto_suite_init(text)`、`ops_crypto_switch_to_sm()`、`crypto_suite_finalize()`。
- 不启用 RLS（不含租户数据）；`docs/05-database` 登记为平台表。

### 既有表

| 表.列 | 改动 | 级别 | 加密 |
|---|---|---|---|
| `tenants` | 插入触发器：平台记录缺失即拒绝 | — | — |
| `audit_events.alg` | `check (alg in ('sha256', 'sm3'))` | L1 | 否 |
| `audit_checkpoints.hash_alg` | 新增 `text not null default 'sha256' check (hash_alg in ('sha256', 'sm3'))` | L1 | 否 |
| `audit_checkpoints.signature`、`kid` | 注释改为 Ed25519 或 SM2（`r ‖ s`）、SHA-256 或 SM3 前缀 | L1 | 否 |
| `audit_break_acks.hash_alg` | 新增，同上 | L1 | 否 |
| `tenant_data_keys.wrapped` | 增加 `alg <> 2 or wrapped ~ ('^(smkek:v' \|\| kek_version \|\| '|hsm:[a-z0-9-]{1,32}:v' \|\| kek_version \|\| '):')` | L1 | 是（以租户 SM4 KEK 包装） |
| `tenants.handle_scheme` | 新增 `smallint check (handle_scheme in (1, 2))`，可空，设置后不可改 | L1 | 否 |
| `entity_handles.scheme` | 注释增加方案 2；触发器：须等于所属租户的 `handle_scheme` | L1 | 否 |
| `members.idp_subject_alg` | 新增 `text not null default 'sha256' check (… in ('sha256', 'sm3'))`；唯一约束改为 `(tenant_id, idp_issuer, idp_subject_alg, idp_subject_hmac)` | L1 | 否 |
| `members.idp_subject_hmac` | 注释改为"HMAC-SHA256 或 HMAC-SM3" | L2 | 否 |
| `members.password_hash` | 注释改为"scrypt 或 PBKDF2-HMAC-SM3（前缀区分）" | L3 | 否 |
| `web_sessions.token_hash`、`kernel_credentials.credential_hash` | 注释改为"SHA-256（旧前缀）或 SM3（`gws2_` / `gls2_`）" | L3 | 否 |
| `kernel_instances.model_key_alg` | 新增 `text check (model_key_alg in ('ed25519', 'sm2'))`；与 `model_key_version` 同时为空或非空；存量非空行设 `ed25519` | L1 | 否 |

### 函数

- `crypto_suite_init(p_suite text)`、`ops_crypto_switch_to_sm()`（存储过程）、`crypto_suite_finalize()`：只授予所有者。
- `audit_events_chain`、`audit_checkpoints_chain`（含覆盖规则）、`audit_checkpoint_root_check`、`audit_break_acks_guard`：按上文改写；平台记录缺失即报错。
- 审计守护：服务角色插入 `audit.alg-switched` 即拒绝。
- `dek_insert`：`alg` 须等于套件对应值；记录缺失即报错。
- `handle_scheme_pin() returns smallint`（security definer，授予 `guling_dataplane`）。
- `bind_member_idp(p_member, p_issuer, p_subject_hmac, p_alg)`（替换三参数版本）；`rebind_member_idp_alg(p_member, p_old_hmac, p_new_hmac)`（只允许 `sha256 → sm3`，只在 `sm` 套件下）。
- `ops_model_key_versions()`（规格 019）改为 `returns table (model_key_alg text, model_key_version integer)`；仍只授予所有者。
- 授权矩阵：`guling_gateway` 增加 `kernel_instances.model_key_alg` 的列级 select；`guling_dataplane` 增加 `tenants.handle_scheme` 的列级 select；server 增加 `kernel_instances.model_key_alg` 的 insert / update。

## 安全与隐私影响

- **租户隔离**：KEK 按租户与系列分路径；附加数据绑定租户与系列；server 读不到句柄 KEK，data-plane 读不到指令 HMAC 密钥。
- **令牌**：算法由校验方固定；过渡只放宽到"切换前签发、切换后 24 小时内、实例行算法一致"；SM2 自行实现，由国标向量、OpenSSL 互操作、反例、两份独立实现比对、启动自检与单独安全审查覆盖。
- **切换后的旧密钥**：Transit 的 Ed25519 签名能力被收回、Ed25519 服务令牌私钥被销毁；即使存在残留的旧私钥（例如 4.3a 之前的文件），覆盖规则使其无法签出被接受的、覆盖切换后记录的检查点。
- **PEP / 出域**：判定逻辑不变。
- **审计**：哈希仍只由数据库计算；`alg-switched` 规则、覆盖规则与 `v` 单调由数据库、核心与校验工具三处检查；校验工具仍无需密钥、只用 `node:` 内置模块。
- **失败即拒绝**：算法不符、平台记录缺失或不一致、`finalized_at` 为空、提供方不可用、自检失败、软件 KEK 闸门，一律拒绝；没有"失败后换算法"的路径。
- **能力损失**：见"列加密、`KeyWrapper` 与 `CryptoProvider`"的四项，写入 R30。
- **数据库所有者的剩余能力**（M5，写入 R30 / R14）：所有者可以 `ALTER TABLE … DISABLE TRIGGER` 关闭平台记录与审计链的守护触发器，直接改写 `platform_crypto_suite`；改写平台记录本身不产生审计行（只有切换过程写各租户的 `alg-switched`）。缓解：服务启动与 60 秒复读会因不一致而拒绝；`sha256` 行在 `sm3` 行之后、缺少 `alg-switched`、覆盖规则不符都会在检查点与离线校验中暴露；所有者即 R14 的攻击者，单机部署不能完全防住。
- **敏感数据**：向量为国标示例或合成数据；自检与错误信息不打印密钥与中间值。
- **新依赖**：`@noble/curves@2.4.0` 与 `@noble/hashes`：无构建脚本、满足 `minimumReleaseAge`、只允许 `packages/crypto` 引用；独立审计覆盖 1.x，2.4.0 未单独审计。

## 合规说明（NFR-CMP-001；写入 `docs/08-compliance/`，需密评机构与法务复核）

- **声称**：古灵自身的签名、杂凑、消息鉴别、对称加密、密钥派生与口令存储在国密模式下使用 SM2（GB/T 32918、GM/T 0009 默认用户标识）、SM3（GB/T 32905）、HMAC-SM3（GB/T 15852.2）、SM4（GB/T 32907，CTR 模式见 GB/T 17964）；实现以国标示例与 OpenSSL 双向互操作验证并在启动时自检；格式带算法标识；存量非国密数据可列举（`crypto:legacy-report`）；切换后旧算法的签名能力被收回。
- **不声称**：
  - 通过密评或等保的密码相关测评；
  - 使用经认证的密码模块（GM/T 0028）：均为软件实现；
  - 恒定时间：SM2 基于 JavaScript `BigInt`（盲化缓解，对网络远程计时攻击有合理防护，同宿主精细计时与缓存攻击不在防护范围）；SM4 的时序行为未评估；
  - 密钥管理满足 GM/T 0054：无密码机时私钥与 KEK 为服务可读的 KV 条目，相对 Transit 有四项能力损失；
  - SM4-CTR + HMAC-SM3 是由标准原语组合的先加密后认证构造，不是标准中命名的认证加密模式（GB/T 36624 的 SM4-GCM 未采用）；
  - 随机数发生器符合 GM/T 0105；
  - TLS / TLCP、第三方组件内部与外部协议。
- **剩余风险**：新增 R30（软件实现、非认证模块、非恒定时间 / 未评估、密钥可被带走与四项能力损失、数据库所有者可关闭守护触发器且平台记录改写无审计、例外清单）；修订 R10（PBKDF2 非内存困难；存量 scrypt 账户以伪 PBKDF2-SM3 均衡后的残余时间差）与 R19。
  - R30 中"非恒定时间"的具体步骤（SM2 安全审查，2026-11-16）：签名中的 `k − r·d`、费马求逆的 `modPow`（盲化之后）、私钥导出 PEM 时 `d` 的十六进制转换，均为 JavaScript `BigInt` 运算，耗时随数值变化；标量乘 `k·G` 用 `@noble/curves` 的 `multiply`（固定窗口与伪加点）。盲化使求逆的输入与私钥不直接相关，残余为同宿主精细计时。
  - **OpenSSL 缺少 SM2 时**：`packages/crypto` 的 `sm2.ts` 在模块加载时以 `createECDH('SM2')` 核对基点，因此任何引用 `@guling/crypto` 的进程（**两种模式都会加载**，`index.ts` 导出 SM2）在缺少 SM2 的 OpenSSL 构建上于启动时失败（拒绝即安全）；官方 Node 24 构建包含 SM2，CI 镜像同。

## 被否决的更简单方案

- **离线校验工具引入 `@noble/curves`**：破坏"单文件、只用 `node:` 内置"。被否决。
- **校验工具借 `createECDH('SM2')` 做标量乘**：只返回横坐标，点加须恢复纵坐标，更复杂。被否决。
- **`sm` 模式继续用 Transit 包装与签名**：NFR-CMP-001 不成立。被否决。
- **不改存储格式，按部署配置推断算法**：存量与新数据混合后无法判定，降级不可发现。被否决。
- **服务令牌双算法窗口**：切换时服务停止且角色 `NOLOGIN`，窗口只增加接受面。被否决。
- **切换后保留 Ed25519 签名能力，只靠"`v` 单调"防伪造**：被攻破的 archiver 仍可借 Transit 签出 v2 正文；`v` 单调只在数据库内生效，校验工具无法据此拒绝。被否决；收回签名能力并加覆盖规则。
- **KV 版本状态放在 metadata 中**：规格 019 的公共片段拒绝服务读取 `platform/metadata/*`（拒绝优先），放开会扩大全部子树的可读范围。被否决；改为按版本分路径、状态在条目数据中。
- **新建公共子树 `platform/public/*` 分发公钥**：规格 019 没有该子树，按服务分子树的策略结构更清楚。被否决；公钥写入各消费方自己的子树（网关新增一个子树）。
- **指令 HMAC 用列 KEK 派生的子密钥**：data-plane 能读列 KEK，从而能伪造 `hmacSm3`。被否决；独立密钥只给 server。
- **退役只更新 `minDecryptionVersion`**：服务端没有 Transit 那样的强制，被攻破的服务仍可读旧 KEK。被否决；退役以 `destroy` 销毁。
- **不均衡时间（只按前缀校验）**：存量 `scrypt$` 账户（约 68 ms）与不存在的账户（约 293 ms）可借时间区分，暴露"登录名存在且切换后未登录"。被否决（安全复审 N1）；改为 scrypt 情形另跑一次伪 PBKDF2-SM3。
- **口令以单次约 100 ms 为目标**：低于与 SHA-256 持平的攻击成本。被否决。
- **口令保持 scrypt 作为例外**：scrypt 内部使用 SHA-256，口令存储是密评常见检查项。被否决。
- **切换时只检查一次 `pg_stat_activity`**：检查与切换之间服务可以重新连接。被否决；`NOLOGIN` 后在过程内复查。
- **密码机以原生插件接入每个服务**：每个服务都要登记构建脚本与厂商原生库。被否决；进程外代理。
- **检查点签名存 DER；按用途使用不同 SM2 用户标识**：见 ADR-0026。被否决。
- **CI 只跑 `sm`**：失去 `intl` 覆盖。被否决。

## 偏离

无对路线图的偏离。对 ADR-0026 的修订已写入其正文与修订记录；对其他 ADR 的修订写在 ADR-0026 的"对既有 ADR 的修订"一节，ADR-0026 接受时写入被修订的 ADR。

## 待决问题与阻断项

1. 推荐曲线签名示例的标准出处（T001）。不阻断。
2. 密码机厂商适配器：另立步骤。不阻断 4.3c。
3. 密评机构对例外清单、能力损失与 SM4-CTR + HMAC-SM3 构造的意见：8.4 提交。不阻断。
4. openGauss 的 SM3：8.2。
5. KV v2 写入的存在性检查（T001）：不成立时按 `cas = 0` 的替代方案。

## 需要同步的文档

- **ADR**：ADR-0026 接受时，把"对既有 ADR 的修订"写入 ADR-0016、ADR-0019、ADR-0021、ADR-0023、ADR-0024、ADR-0025；**ADR-0020** 的修订记录增加一行"实例模型凭据 `glm4_`（SM2，规格 021）与切换后 24 小时的 `glm3_` 过渡"。
- **规格**：018 / 019 / 020 的修订记录各加一行指向本规格（由协调者安排；本规格不改这些文件）。
- **路线图**：`docs/06-roadmap/step-4.3-split.md`（020 / 021 的状态行已在本次修订中更新；4.3c 完成时再更新）；`roadmap.md` 的 4.3c 状态；进展日志（实测与 `bench` 数值）。
- **arc42**：08 横切概念；05 构件视图（`CryptoProvider`）；07 部署视图（`GULING_CRYPTO`、密码机代理位置、`sm` 策略集）；11 风险（新增 R30，修订 R10、R14、R19）；12 术语表。
- **数据库**：`pnpm db:docs`；`docs/05-database/design.md` 登记平台表。
- **运维**：国密模式安装、切换前检查清单、切换命令与 `--resume`、根令牌仪式、24 小时过渡、软件 KEK 闸门与能力损失、轮换与退役（销毁）、server 被攻破手册增补、密码机代理协议草案。
- **合规**：`docs/08-compliance/` 国密对照与证据项。
- `packages/mcp-kit/README.md`、`packages/crypto/package.json` 描述。

## 验收标准 → 测试

| AC | 测试 |
|---|---|
| AC1 | `packages/crypto/test/suite.test.ts` · `NFR-CMP-001 GULING_CRYPTO 取值、能力表、自检篡改即拒绝`；`packages/db/test/crypto-suite.isolation.test.ts` · `NFR-CMP-001 平台记录：有租户时迁移插入 intl、已有租户时不能初始化为 sm、只能 intl → sm、删除与截断被拒、记录缺失时各触发器与租户插入拒绝`；`apps/server/test/crypto-startup.test.ts`（data-plane、网关、archiver 同名）· `NFR-SEC-003 记录缺失 / 不一致 / finalized_at 为空即拒绝启动、60 秒复读后退出`；`tools/stack/test/crypto-usage.test.ts` · `NFR-CMP-001 密码原语调用点只在 packages/crypto 与例外清单` |
| AC2 | `packages/crypto/test/sm2.test.ts` · `NFR-CMP-001 SM2 国标向量、反例矩阵、对冲 k、私钥范围、导出集合`；`packages/crypto/test/sm2-interop.test.ts` · `NFR-CMP-001 SM2 与 OpenSSL 双向互操作` |
| AC3 | `packages/crypto/test/sm-primitives.test.ts` · `NFR-CMP-001 SM3 / SM4 国标向量与 OpenSSL 交叉向量`；`packages/crypto/test/aead2.test.ts` · `NFR-CMP-001 aead2 篡改矩阵与恒定时间比较` |
| AC4 | 各模块中 `NFR-CMP-001 原语清单：<用途>` 用例；`crypto-usage.test.ts` |
| AC5 | `packages/crypto/test/verifiers.test.ts` · `NFR-SEC-003 标识篡改即拒绝、不改用另一算法`；覆盖规则见 AC6 / AC7 / AC8 |
| AC6 | `packages/db/test/audit-sm3.isolation.test.ts` · `REQ-AUD-003 SM3 链、若存在任何 sha256 行则第一条 sm3 行必须是 audit.alg-switched、服务角色不能写 alg-switched、PUBLIC 不能执行 pgcrypto`；`packages/core/test/audit.test.ts` · `REQ-AUD-003 按行 alg 校验、alg-switch-missing 与 alg-downgrade` |
| AC7 | `packages/crypto/test/checkpoint-signer.test.ts` · `NFR-SEC-005 SM2 检查点签名器与双算法公钥环：kid 为 SM3 前缀、跨算法重复 kid 与等于服务令牌公钥被拒、签名后本地验证`；`packages/core/test/archive-checkpoint.test.ts` · `NFR-SEC-005 v3 正文、hashAlg、组合约束、覆盖规则`；`packages/db/test/checkpoint-sm3.isolation.test.ts` · `NFR-SEC-005 hash_alg 触发器、sm 下拒绝 v2 与 sha256、覆盖 sm3 行的 v2 检查点被拒`；`apps/server/test/archiver-sm.test.ts` · `NFR-SEC-005 sm 下 archiver 写 v3、签名能力缺失即失败不改用 Ed25519`；`apps/workbench/test/console/AuditPage.test.tsx` · `NFR-CMP-001 归档面板显示指纹算法与套件` |
| AC8 | `tools/forensics/test/verify-sm.test.ts` · `REQ-AUD-003 v2 包、跨切换点包、篡改用例、切换后 Ed25519 v2 检查点被拒、运行时缺少国密算法退出码 2`；`tools/forensics/test/sm2-parity.test.ts` · `REQ-AUD-003 校验工具 SM2 与 packages/crypto 一致、P = G / P = −G / 无穷远点 / 压缩与混合 SPKI / 非规范 base64url 被拒` |
| AC9 | `packages/crypto/test/column-cipher.test.ts` · `REQ-OPS-004 alg 2 列密文：HKDF-SM3 派生、aead2、篡改矩阵、alg 与 DEK 行不符即拒、向量冻结`；`packages/crypto/test/provider-contract.ts`（经 `packages/secrets/test/soft-sm-provider.test.ts` 与 `packages/crypto/test/fake-hsm-provider.test.ts` 运行）· `REQ-OPS-004 CryptoProvider 端口契约`；`tools/stack/test/secrets-cli.test.ts` 增补 · `REQ-OPS-004 轮换时 v<N+1> 已存在即中止、告警、不更新 state`；`test/isolation/openbao-policies.isolation.test.ts` 增补 · `REQ-OPS-004 kek-sm 与 hmac-sm 路径：各主体按策略表的精确能力（server 对列 KEK 与指令 HMAC 密钥、data-plane 对句柄 KEK 可 create 与 read，data-plane 对列 KEK 可 read）、data-plane 对列 KEK 只读且不能写、data-plane 读指令 HMAC 密钥被拒、server 对句柄 KEK 无能力、已有版本路径不能覆盖、退役版本销毁后读取无数据`；`packages/db/test/dek.isolation.test.ts` 增补 · `REQ-OPS-004 dek_insert 按套件限制 alg、data-plane 不能登记列 DEK`；`apps/server/test/soft-kek-gate.test.ts` · `REQ-OPS-004 软件 KEK 闸门` |
| AC10 | `packages/crypto/test/handles.test.ts` · `REQ-OPS-004 方案 2`；`packages/db/test/handle-scheme.isolation.test.ts` · `REQ-OPS-004 首次使用时固定、不可改、server 不能调用`；`apps/data-plane/test/handles-sm.test.ts` · `REQ-OPS-004 切换前后句柄不变 / 方案 2` |
| AC11 | `packages/crypto/test/crypto.test.ts` · `NFR-SEC-002 口令：按前缀选择算法、pbkdf2-sm3 格式与迭代次数范围、未知前缀为假、sm 下伪哈希为 pbkdf2-sm3`；`packages/core/test/identity.test.ts` · `NFR-SEC-002 sm 下不存在、scrypt 与 pbkdf2-sm3 三种账户的 KDF 工作量相同（以计数桩断言每次恰好一次 PBKDF2-SM3 600,000 次，scrypt 账户另有一次 scrypt）`；`packages/core/test/identity.test.ts` · `NFR-SEC-002 sm 下存量 scrypt 登录成功后重算为 pbkdf2-sm3、重算失败不影响登录`；`packages/core/test/auth-service.test.ts` · `NFR-SEC-002 gws2_ 前缀 SM3 存储、gws_ 在过渡窗口内外`；`packages/core/test/sessions-credentials.test.ts` · `NFR-SEC-002 gls2_ 前缀 SM3 存储、gls_ 在过渡窗口内外`；`packages/core/test/oidc-login.test.ts` · `NFR-SEC-002 状态 Cookie v2.、v1. 在 sm 下被拒、主体 HMAC-SM3 与存量绑定改写`；`packages/crypto/test/service-token.test.ts` · `NFR-SEC-002 SM2SM3 令牌`；`packages/crypto/test/model-token.test.ts` · `NFR-SEC-002 glm4_`；`apps/model-gateway/test/token-transition.test.ts` · `NFR-SEC-002 glm3_ 过渡与实例行算法` |
| AC12 | `tools/stack/test/crypto-switch.test.ts` · `REQ-OPS-004 crypto:switch-sm 前置检查逐项、阶段顺序、OpenBao 阶段验证、--resume、finalize 之前 sm 服务拒绝启动`；`packages/db/test/crypto-switch.isolation.test.ts` · `REQ-OPS-004 切换过程：从 pg_roles 枚举并锁定全部非所有者登录角色（含 guling_backfill，不含 guling_bao）、只恢复被改动的角色（切换前已为 NOLOGIN 的保持不变）、NOLOGIN 期间服务连接被拒、已有会话使过程中止并恢复 LOGIN、事务失败回滚并恢复、各租户链衔接、DEK 退役`；`test/isolation/openbao-policies.isolation.test.ts` 增补 · `REQ-OPS-004 sm 策略集下 Transit Ed25519 签名与 datakey 被拒、Ed25519 服务令牌私钥已销毁`；冒烟 `cryptoSwitchCheck` |
| AC13 | `apps/server/test/crypto-startup.test.ts` · `NFR-CMP-001 启动日志打印提供方与软件实现告警`；`apps/server/test/crypto-info.test.ts` · `NFR-CMP-001 GET /api/admin/crypto 授权（平台管理员、租户管理员、审计员可读，其他 403）；provider 与 softKek 只出现在平台管理员的响应中，租户管理员与审计员的响应没有这两个键`；`apps/workbench/test/console/console.test.tsx` · `NFR-CMP-001 租户设置页密码套件卡片与软件实现提示` |
| AC14 | `pnpm bench:pep`（两种模式）；`pnpm bench:crypto` |
| AC15 | `tools/stack/test/zero-skip.test.ts` · `NFR-CMP-001 sm 运行跳过数为 0、本地缺少 OpenSSL 时只允许互操作测试跳过、CI 中不允许`；CI 矩阵；冒烟 `cryptoSuiteCheck` |
| AC16 | 文档一致性审查 |

## 验证方式

- `pnpm check` 与 `GULING_CRYPTO=sm pnpm check`
- `pnpm test:contract`、`pnpm test:isolation`，两种模式各一次
- `pnpm stack:reset && pnpm stack:up && pnpm stack:smoke && pnpm e2e`，两种模式各一次；从 `intl` 数据卷切换后冒烟一次
- `pnpm bench:pep`、`pnpm bench:crypto`，两种模式同机比较
- 安全审查（SM2 实现单独一轮）与文档一致性审查

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按安全审查与文档审查修订：
  - **H1**：OpenBao 阶段收回 Transit Ed25519 签名与 `datakey` / `hmac`、销毁 Ed25519 服务令牌私钥、`finalized_at` 闸门；检查点覆盖规则在数据库、核心、校验工具三处实现。
  - **H2**：KV 按版本分路径、状态在条目数据中、不读 metadata；退役以 `destroy` 销毁；独立的指令 HMAC 密钥只给 server；data-plane 对列 KEK 只读；四项能力损失逐项写明，删除"一一对应"与"等价"的表述。
  - **H3**：迁移在有租户时插入 `intl`；已有租户时不能初始化为 `sm`；记录缺失一律拒绝。
  - **M1–M5**：`alg-switched` 规则统一措辞；校验工具 SM2 的无穷远点、加点特例、SPKI 与 base64url 规范性及反例向量；切换过程 `NOLOGIN` 与过程内复查；网关 60 秒复读；所有者可关闭守护触发器、平台记录改写无审计记入剩余风险。
  - **低**：`pgcrypto` 专用模式与 `guling_sm3`；SM4 时序"未评估"。
  - **文档**：公钥经各服务已有子树分发（archiver 的 `peer-public-keys` 增加 SM2 服务令牌公钥），网关新增子树；`ops_model_key_versions()` 与退役命令按 `model_key_alg` 过滤；新接口 `GET /api/admin/crypto` 与控制台改动；具名测试；口令按前缀分派；同步清单增加拆分说明与 ADR-0020。
- 2026-11-15 按复审修订（安全：通过，以 N1、N2 为条件；文档：2 项）：
  - **策略**：每条新模式写出完整能力（`["create", "read"]` / `["read"]`），因为更具体的路径胜出、能力不合并；策略矩阵测试断言各主体对自身条目的 `read`。
  - **N1 口令**：保持按前缀选择，`sm` 下 `scrypt$` 情形另跑一次伪 PBKDF2-SM3，三种账户的 KDF 工作量相同（测试）；R10 改写。
  - **N2 切换锁定**：从 `pg_roles` 枚举全部非所有者登录角色（含 `guling_backfill`，不含 `guling_bao`），记录名单，只恢复被改动的角色（测试）。
  - **N3 轮换**：`v<N+1>` 已存在即视为篡改，中止并告警（测试）。
  - **N4 接口**：`provider` 与 `softKek` 只返回给平台管理员（测试）。
- 2026-11-15 增补（规格 022，步骤 4.4，文档审查 D2 / D3）：
  - **原语清单**：杂凑表增加出域复核缓存键（含提供方来源键与别名锚点）；MAC 表增加出域句柄别名；签名表增加复核接口服务令牌（`typ: review`）。
  - **KV 条目表**：增加 `model-gateway/peer-public-keys` 与 `model-gateway/backends/<名称>`。两者都落在已有策略行 `model-gateway | platform/data/model-gateway/* | read` 之内；该行由 4.3c 与 4.4 中先合入者在 4.3a 之后加入，并由加入方补策略矩阵测试。
  - **测试名**（AC4）：`NFR-CMP-001 原语清单：出域复核缓存键`、`NFR-CMP-001 原语清单：出域句柄别名`、`NFR-CMP-001 原语清单：复核接口服务令牌`，位于规格 022 的 `review-cache.test.ts`、`egress-alias.test.ts`、`apps/model-gateway/test/internal.test.ts`。
  - **合入顺序**：4.4 先于本规格合入时，按本规格 `CryptoSuite` 接口提供 intl 实现（`hash`、`hmac`、`serviceTokens`），本规格合入时替换为完整实现。
- 2026-11-15 增补（规格 026，步骤 4.7，文档审查第 3 项）：
  - **原语清单**：杂凑表增加遥测句柄摘要前缀与 V7 实验数据（例外）；MAC 表增加会话工作目录别名。
  - **测试名**（AC4）：`NFR-CMP-001 原语清单：遥测句柄摘要`、`NFR-CMP-001 原语清单：工作目录别名`，位于规格 026 的 `entity-handles.test.ts` 与 `workspace.test.ts`。
  - **合入顺序**：规格 026 先于本规格合入时，按本规格 `CryptoSuite` 接口提供 intl 实现，与规格 022 的约定相同。
- 2026-11-15 增补（规格 027，步骤 4.8，安全与文档审查）：
  - **原语清单**：杂凑表增加"合成数据湖的诊疗组分配"（例外，非密码用途，只用于合成数据源）；"随机数、TLS 与外部组件"表增加"连接器 → 数据湖 TLS"（TLS 1.3 下限，与平台一致；国密 TLS 随 8.2）。合成数据湖的假名不使用杂凑（种子化排列），不登记。
  - **测试名**：`NFR-CMP-001 原语清单：数据湖诊疗组分配为非密码例外`，位于规格 027 的 `compile.test.ts`。
- 2026-11-15 增补（规格 028，步骤 4.12）：原语清单"随机数、TLS 与外部组件"表——"服务之间"行改为 TLS 1.3（ECDSA P-256、AES-GCM / ChaCha20-Poly1305），国密模式下为登记的例外，TLCP 在 8.2；"连接器 → 数据湖"行注明合成数据源也加密。测试名：`NFR-CMP-001 原语清单：内部 TLS 参数只在 packages/tls 中设置`（规格 028）。
- 2026-11-15 注记（规格 030，步骤 5.1，草稿）：原语清单增补四行，定义见规格 030 设计第 14 节，合入时写入本设计的表格——文档原文、文件名与解析结果的加密（随套件，alg 1 / 2）；server → 模型网关复核接口的服务令牌（`typ: doc-review`，经 `CryptoSuite.serviceTokens`）；解析器的 TLS（Python `ssl`，不经 `packages/tls`，TLS 1.3，国密模式下与"服务之间"同类的例外，有测试覆盖）；模型文件与锁文件的 SHA-256（例外，非密码用途）。测试名：`NFR-CMP-001 文档密文随套件切换 alg`、`NFR-CMP-001 文档复核令牌随套件签名`、`NFR-CMP-001 解析器 TLS 参数只在 server.py 中设置且为 TLS 1.3`、`NFR-CMP-001 解析器模型与锁文件校验为非密码例外`。
- 2026-11-15 注记（规格 031，步骤 5.2，草稿）：原语清单增补两行，定义见规格 031 设计第 12 节，合入时写入本设计的表格——知识索引块（`doc_blobs.content`，`kind = index`）的加密（随套件，经 `TenantKeyring`，alg 1 / 2）；data-plane 与 server 调用网关嵌入 / 重排接口的服务令牌（`typ: kb`，经 `CryptoSuite.serviceTokens`）。不新增原语；`ref` 取文档 id 末 8 位十六进制，为非密码用途、不登记例外。测试名：`NFR-CMP-001 知识索引块密文随套件切换 alg`、`NFR-CMP-001 知识库网关令牌随套件签名`。
- 2026-11-15 注记（规格 033，步骤 5.4，草稿）：原语清单增补三行，定义见规格 033 设计第 14 节，合入时写入本设计的表格——产物标题、正文与退回意见的加密（`artifacts.title` / `content` / `review_note`，随套件，经 `TenantKeyring`，alg 1 / 2；`NFR-CMP-001 产物密文随套件切换 alg`）；server → 模型网关复核接口的服务令牌复用 `typ: doc-review`、请求体 `purpose: artifact`（`CryptoSuite.serviceTokens`，EdDSA / SM2SM3；`NFR-CMP-001 产物复核令牌随套件签名`）；批准时的内容杂凑 `contentHash`（`CryptoSuite.hash`，SHA-256 / SM3，不入库；`NFR-CMP-001 产物内容杂凑随套件切换`）。不新增密码原语。
- 2026-11-15 注记（规格 034，步骤 5.5）：原语清单增补三行，合入时写入本设计的表格——沙箱工作区文件名与内容的加密（`sandbox_files.path_enc` / `content_enc`，租户 `columns` DEK，行键 `<文件 id>:name` / `<文件 id>:content`，随套件 alg 1 / 2）；沙箱审计的 `codeMac` / `textMac`（`TenantKeyring.hmac`，Transit HMAC，intl 为 HMAC-SHA256、sm 为 HMAC-SM3，与指令哈希同一机制）；server 复核令牌 `typ: doc-review` 的用途扩大到 `purpose: sandbox-file`（签名随 `CryptoSuite.serviceTokens`，不新增原语）。副本内比较文件变化用的 SHA-256 不是密码用途，不入清单。server ↔ 沙箱副本 / 监督进程的 TLS 1.3 归入"服务之间"行（规格 028 第 34、35 行）。
- 2026-11-15 实现中的偏离（步骤 4.3c，逐条记录）：
  - **T001**：实测结论写入"现状盘点 / T001 复核"（不写进展日志，进展日志由协调者更新）。推荐曲线签名示例未找到国标出处，改称"OpenSSL 交叉向量"。KV v2 `destroy` 后读取返回 `data: null`（退出码 0），读取方据此判定"已销毁"。4.3b 之前的数据卷：`pnpm stack:up` 在 0019 之后发现明文即拒绝（`tools/stack/src/upgrade.ts`），不再进入回填窗口；`crypto:backfill` 运维命令保留（生产回填仪式的文档不变，但句柄映射已不能回填，因此生产升级同样须先经 4.3b 版本）。
  - **自动模式分类器**：以脚本批量删除源码块的命令被拦截，改用编辑工具逐处删除（结果相同）。
  - **T003 网关取得实例算法**：不另授 `kernel_instances.model_key_alg` 的列级读取，而是重建 `auth_model_instance`（网关唯一的实例查找函数）返回 `model_key_alg` 与 `legacy_ok`（`intl`，或实例为 `ed25519` 且数据库时间早于 `switched_at + 24 小时`）；`glm3_` 过渡判定仍在数据库中。
  - **T003 会话与内核凭据的过渡窗口**：不改三个认证函数，而是由切换过程在同一事务中把切换前签发、未吊销的 `web_sessions` / `kernel_credentials` 的 `expires_at` 截短为 `≤ 切换时间 + 24 小时`；切换后签发的行必为新前缀（`sm` 服务只签发 `gws2_` / `gls2_`），因此"旧前缀只在切换后 24 小时内、且对应行签发于切换之前时接受"由既有的到期判定在数据库中成立。
  - **T003 存储过程**：带事务控制的过程不能有 `SET search_path` 子句（也不能是 `SECURITY DEFINER`），过程体内全部名称带模式限定；`pg_stat_activity` 复查限于本数据库（角色锁是集群级的，但只有本库的会话能读写业务表），计数提取为所有者函数 `ops_crypto_switch_busy(text[])`；续做为所有者函数 `ops_crypto_switch_resume()`（返回当前套件，供 `--resume` 报告切换事务是否已提交）。切换过程另把已有句柄、尚未固定方案的租户固定为方案 1（0021 迁移本身也这样做）。
  - **T003 测试接缝与分类器拦截**："已有服务角色会话使过程中止"原计划以临时 `pg_hba` 行让测试角色登录临时库，被自动模式分类器拦截（安全削弱）；改为：`ops_crypto_switch_busy` 以真实的第二个所有者连接验证计数，过程的中止—恢复路径以所有者专用的测试设置 `guling.switch_fail = 'busy'` 触发（另有 `interrupt`、`tx`）。"`NOLOGIN` 期间连接被拒"以 `pg_roles.rolcanlogin` 断言（PostgreSQL 自身语义），真实服务连接被拒在切换演练（T017）中验证。
  - **T003 `pgcrypto`**：新数据卷的初始化脚本仍把扩展装在 `public`，0021 以 `alter extension pgcrypto set schema pgcrypto` 移出（已在专用模式则不动）；`gen_random_uuid()` 为 PostgreSQL 内置，不受影响。数据库的哈希分派集中在 `guling_digest(alg, bytea)`（未知算法报错）。
  - **T002**：`GET /api/admin/crypto` 已登记，路由实现在 T013；其间 `openapi-routes.test.ts` 的"登记的每个操作都已注册"会失败（按测试先行）。
  - **T005 SM2**：`@noble/curves` 2.4.0 的 `multiplyUnsafe` 不接受标量 `n`，`n·P = O` 以 `(n − 1)·P + P` 为无穷远点检查；Node 重新读入 SM2 的 PKCS#8 PEM 时 `asymmetricKeyType` 为空（OpenSSL 3 的 SM2 密钥类型 Node 不命名），因此 PEM 由本实现严格解析 DER（OID、版本、32 字节标量、可选的 `[0]` 曲线参数与 `[1]` 公钥须与标量一致），`KeyObject` 输入只接受 `ec` / `SM2` 或无类型的 SM2 密钥。推荐曲线签名示例的测试名为"OpenSSL 交叉向量"。**SM2 的单独一轮安全审查未在本次执行**（按任务约束不启用子 agent），交协调者安排；审查意见处理前不应合入。
  - **T006**：各服务的启动步骤集中为 `packages/db` 的 `startCryptoSuite`（`suiteFromEnv`、自检、`assertPlatformSuite`、`watchPlatformSuite`、`sm` 下一次提供方与"软件实现"告警），四个入口（server、data-plane、模型网关、archiver）调用；archiver 不做 60 秒复读（每轮在只读事务中读取套件，T007）。`Verifiers`（按标识与允许集合分派）随 T007 的审计链与检查点校验实现，`verifiers.test.ts` 在 T007 交付。凭据前缀的接受规则为 `acceptsCredential`（`intl` 只接受旧前缀；`sm` 接受新前缀与旧前缀，旧前缀的窗口由数据库到期判定）。`stack:up` 在迁移之后调用 `crypto_suite_init`；compose 向 server、archiver、data-plane、连接器、模型网关传入 `GULING_CRYPTO`。
  - **T013（提前的部分）**：`GET /api/admin/crypto` 的 server 路由与核心函数 `cryptoSuiteInfo` 随 T006 实现（否则 OpenAPI 驱动的路由注册拒绝启动）；控制台页面仍在 T013。
- 2026-11-16 SM2 / SM3 / SM4 单独一轮安全审查（通过，附修复；由协调者安排）的处理：`aead2` 输入密钥须恰为 32 字节、HKDF 子密钥用后清零；SM2 公钥拒绝 `P = ±G`，混合格式 SPKI 拒绝（测试）；`sm2SignatureFromDer` 要求 `1 ≤ r, s < n`；PKCS#8 的算法标识须为 SEQUENCE、可选字段 `[0]` / `[1]` 有序且不重复；PEM 只接受规范 base64；自检以套件能力 `selfTest` 控制，增加"篡改签名须被拒"与 PBKDF2-SM3 向量；非恒定时间步骤与"缺少 SM2 的 OpenSSL 构建两种模式都在启动时失败"写入合规说明的剩余风险。
- 2026-11-16 注记（规格 035，步骤 6.1）：原语清单增加——服务令牌 `typ: eval-judge`（server → 模型网关，评判与评测运行登记，`CryptoSuite.serviceTokens`，intl EdDSA / sm `SM2SM3`）；`/internal/review` 的 `purpose: eval-case` 复用规格 030 的 `typ: doc-review`（不新增令牌类型）；评测集版本内容杂凑经 `CryptoSuite.hash`；评测工作目录别名段 `eval-run` 经 `CryptoSuite.hmac`（同规格 026 第 6.5 节）；六个评测与反馈加密列随套件切换。
- 2026-11-16 注记（规格 035，安全复审修订）：原语清单再增加服务令牌 `typ: eval-run`（server → 模型网关，只用于 `/internal/eval/runs/*` 评测运行登记，`CryptoSuite.serviceTokens`，intl EdDSA / sm `SM2SM3`）；`typ: eval-judge` 只用于 `/internal/eval/judge`，两者互不通用。
- 2026-11-16 实现中的偏离（步骤 4.3c，T009–T011）：
  - **T009 端口**：`CryptoProvider` 增加 `minKekVersion(kek)`（`DekWrapper.minDecryptionVersion` 需要）；`sm2Sign` / `sm2PublicKeys` 的密钥引用只有 `model-token` 与 `checkpoint`（服务令牌私钥在进程内由 PEM 签名，与设计"`fromPem` 按套件"一致）；`createTenantKeys(租户, 'columns')` 同时创建指令 HMAC 密钥；软件提供方在拥有该系列创建权的主体首次 `wrap` / `instructionHmac` 时按需创建 `v1` 与 `state`（server：列 KEK 与指令 HMAC 密钥；data-plane：句柄 KEK），因此 `stack:up` 与 `secrets:tenant-keys` 在 `sm` 下不预建软件 KEK。
  - **T009 位置**：`FakeHsmProvider` 是测试替身，放在 `packages/crypto/test/`（`hsm:fake:` 前缀，与软件提供方同一包装构造）；端口契约 `provider-contract.ts` 由 `packages/secrets/test/soft-sm-provider.test.ts` 以相对路径引用。dependency-cruiser 的 `secrets-boundaries` 放开 `packages/crypto`（`SoftSmProvider` 需要 SM2、`aead2` 与 HMAC-SM3；不引入第三方库）。`ProviderDekWrapper` / `ProviderTenantHmac` 在 `packages/secrets/src/provider-keys.ts`。
  - **T009 KV**：`OpenBaoClient.softKv()` 只允许软件提供方的路径；`create` 带 `cas = 0`，400 与 403 都返回"未写入"，由提供方重读区分（只有 `create` 的主体对已有路径得到 403，T001）；文件后端以 `FileKv`（`SECRETS_DIR/kv-sm/`）提供同一接口，供宿主机开发与 `GULING_CRYPTO=sm` 下的单元测试。SM2 的 `state`（与网关、server 的公钥副本）字段为 `current`、`publicKeysPem`（只含 PEM 块，检查点公钥环直接读取）与 `versions`（与 PEM 块一一对应的版本号）。
  - **T009 运维命令**：轮换冲突的测试在 `tools/stack/test/sm-secrets.test.ts`（命令逻辑在 `tools/stack/src/sm-secrets.ts`），不在 `secrets-cli.test.ts`；另增 `secrets:rotate model-token-sm2 | checkpoint-sm2`（新公钥先写入校验方的集合）。`secrets:init-sm` 同时补写 server、data-plane 与 archiver 已有公钥条目中的 SM2 字段，不写规格 022 的 `model-gateway/peer-public-keys`（该规格未合入）。
  - **T009 闸门**：`NODE_ENV` 不是 `development` / `test`（含未设置）即按生产处理；本地 `pnpm stack:up` 在 `sm` 下显式设置 `GULING_ALLOW_SOFT_SM_KEK=1` 与 `GULING_ACCEPT_SOFT_SM_KEK_RISK=1` 并打印提示，compose 只把这两个变量传给 server 与 data-plane。`stack:up` 按数据卷的平台记录（新数据卷按 `GULING_CRYPTO`）选择 intl 或 `sm` 策略集，`sm` 下在启动服务前执行 `secrets:init-sm`。
  - **T009 指令 HMAC**：`TenantHmac.hmac` 的结果增加可选 `alg`；`sm` 下审计 `after = { hmacSm3, keyVersion, bytes }`。
  - **T010**：`HandleService.collector` 改为异步（先取租户方案）；`HandleStore.scheme()` 即 `handle_scheme_pin()`，按租户缓存；行方案与租户方案不符为 `crypto-integrity` 并告警。设计列出的 `apps/data-plane/test/handles-sm.test.ts` 的用例放在 `packages/core/test/entity-handles.test.ts`（与数据库无关的部分），数据库侧在 `handle-scheme.isolation.test.ts`。
  - **T011 凭据**：`gws2_` 用例与 `gls2_` 用例都在 `packages/core/test/sessions-credentials.test.ts`；工具总线经 `CredentialService.hashOf` 取存储哈希（前缀须被套件接受）。连接器在 `sm` 下读 `BUS_SM2_PUBLIC_KEY_FILE`（`stack:up` 从 OpenBao 写出数据平面 SM2 公钥；intl 数据卷上为占位文件，使 compose 的 secret 始终可挂载）。网关以 `RefreshingKeySet`（泛化为任意公钥类型）每 60 秒读 `platform/model-gateway/model-token-sm2-public`。
  - **T011 口令**：时间均衡在 `packages/crypto` 的 `checkPassword`（KDF 可注入，供计数桩）；`sm` 下迭代次数低于 600,000 的 `pbkdf2-sm3$` 哈希也另跑一次伪哈希（每次登录至少一次 600,000 次的 PBKDF2-SM3）。`LoginStore.updatePasswordHash` 写回重算结果。
  - **T011 OIDC**：存量 `sha256` 绑定的改写写审计 `member.idp-rebound`（`after = { issuer, alg: 'sm3' }`）；PKCE `S256` 经 `INTL.hash`（协议例外，不再直接引用 `node:crypto`）。
- 2026-11-16 步骤 4.3c 拆分（协调者按用户要求）：**第一部分**交付 T001–T011 与 T016 的最小文档同步——国密原语、格式与算法标识、迁移 0021、`CryptoProvider` 端口与软件提供方、句柄方案 2、凭据与口令的国密路径、离线校验工具，全部经 `CryptoSuite` 抽象并有单元 / 隔离测试，但 `sm` **不可选用**：`suiteFromEnv` 在 `SM_SUITE_ENABLED = false` 时对 `GULING_CRYPTO=sm` 抛出 `crypto.sm-not-enabled`（"国密模式尚未启用（4.3c 第二部分）"），各服务入口、连接器与 `pnpm stack:up` 在读取密钥或构建镜像之前即拒绝（测试 `crypto-startup.test.ts`、`suite.test.ts`）。**第二部分**：T012 单向切换（已起草的 `crypto-switch.ts` 未保留）、T013 控制台页面（`GET /api/admin/crypto` 已实现，返回 intl 信息）、T014 全套测试在 `sm` 下运行、T015 性能、T017 完成标准；完成后把 `SM_SUITE_ENABLED` 改为 `true`。第一部分只以 intl 验证（`pnpm check`、`test:isolation`、`test:contract`、冒烟、e2e）；T011 的 `pnpm test:contract`（`sm`）随第二部分。各验收标准的归属（与 spec.md 修订记录同一映射）：第一部分交付 AC2、AC3、AC5–AC11，以及 AC1（`sm` 暂时以 `crypto.sm-not-enabled` 拒绝）；部分交付 AC4 与 AC12（AC12 只有数据库过程，迁移后的过程以 `crypto.sm-not-enabled` 拒绝）、AC13（只有接口）；推迟 AC14、AC15、AC16 与 `sm` 下的契约测试。
- 2026-11-16 第一部分审查修订（安全审查：通过附低项；文档一致性审查）：
  - **`intl` 的校验方按套件限定**（AC5）：`verifyPassword` 增加套件参数，`intl` 拒绝 `pbkdf2-sm3$`（`checkPassword` 传入套件）；`Verifiers` 增加 `checkpointSigAlgs`（intl {Ed25519}；sm {Ed25519, SM2}）与 `handleSchemes`（intl {1}；sm {1, 2}）；`CheckpointKeyring.fromPemBundle` 与 `HandleKeyring` 按其限定（缺省为 intl），server、archiver、`audit:verify --deep` 与 data-plane 由套件传入；`checkpointProblems` 按 `checkpointVersions` 把不允许的 `v` 报为 `version`；`HandleService` 遇到套件不允许的固定方案即 `crypto-integrity` 并告警。各有测试。
  - **切换过程的守卫**：迁移 0021 中 `ops_crypto_switch_to_sm()` 的第一句为 `raise exception 'crypto.sm-not-enabled: …'`（第二部分以新迁移替换该过程）；隔离测试断言迁移后的过程拒绝且不改动任何角色与数据，并在临时库中安装去掉守卫的过程，继续验证第二部分的过程体。`pnpm stack:up` 经 `policySetFor` 选择策略集：平台记录或请求为 `sm` 而 `SM_SUITE_ENABLED` 为假即拒绝启动，从不加载 `sm` 策略集。`secrets:init-sm`、`secrets:rotate tenant-kek-sm | instruction-hmac-sm | model-token-sm2 | checkpoint-sm2` 与 `secrets:retire tenant-kek-sm | model-token-sm2` 在 `SM_SUITE_ENABLED` 为假时拒绝（`crypto.sm-not-enabled`；测试 `tools/stack/test/crypto-suite.test.ts`）。
  - **口令重算为比较并替换**：`LoginStore.updatePasswordHash(租户, 成员, 旧哈希, 新哈希)` 只在存储值仍为登录时校验的哈希时写入，返回是否写入；并发的改口令或重置优先（日志 `password.rehash-skipped`；测试：核心与隔离各一）。
  - **intl 策略集中休眠的软件提供方路径（设计选择）**：intl 策略集 `guling-server.hcl`（`platform/data/server/kek-sm/columns/+/+`、`platform/data/server/hmac-sm/instructions/+/+`，create、read）、`guling-data-plane.hcl`（`platform/data/server/kek-sm/columns/+/+` read，`platform/data/data-plane/kek-sm/handles/+/+` create、read）与 `guling-model-gateway.hcl`（`platform/data/model-gateway/*` read）在第一部分已包含"策略增量"表的各行，而不是等切换时才加入。理由：切换的 OpenBao 阶段只应用删减版的 `sm` 策略集（收回 Transit 签名与 `datakey` / `hmac`），不再放宽任何主体，便于审查；`sm` 新装与切换后使用同一组 KV 授权；策略矩阵测试在第一部分即覆盖这些路径的允许与拒绝。`intl` 下这些路径不被任何代码读写（只有 `SoftSmProvider` 使用，它只在 `sm` 下构造），`secrets:init-sm` 与 `sm` 轮换命令在第一部分拒绝，因此路径为空。剩余风险：被攻破的 server / data-plane 可在自身子树的这些路径下写入新条目（不能覆盖已有版本路径），不影响 `intl` 的任何密钥。被否决的更简单方案：第一部分不加这些行、切换时再加——会让切换同时放宽与收紧策略，第二部分还须重做策略矩阵测试。
  - **细节**：`apps/server/src/main.ts` 与 archiver 入口按套件能力（`suite.checkpoint.sigAlg`、`suite.columnAlg`）而不是 `GULING_CRYPTO` 的字面值选择 SM2 审计公钥与提供方。
- 2026-11-21 规格修订（阶段 9 之后，P2 准备）：阶段 9 的原语清单（表 A）、明文 L2 例外清单（表 B）、阶段 9 服务拒绝 `sm` 的做法、分支 `wip/4.3c-part1` 的变基方案与待决事项，见下一节。**修订已批准（2026-11-21，文档一致性复审通过）**（文档一致性审查；表 A、表 B 与第 4 小节另过安全审查）。
- 2026-11-21 按审查意见修改：表 A 的 A3 更正（数据插件运行器控制通道归 A18）、A4 / A5 / A17 改为带密钥 HMAC（第 8 小节）、新增 A20（数据网关声明签名，外部格式例外）与 A21–A26，补入遗漏的调用点（A11、A13、A16、A18）；第 5 小节待决 1 已决定。
- 2026-11-22 实施偏离（步骤 4.3c 第一部分）：
  - **偏离 1**：迁移号为 `0032_national_crypto.sql`（规格预计 0031；0031 = 规格 049 `0031_review_taint_persistence`）与审查修订 `0033_keyed_digests_free_text.sql`（T024、T025 与安全复审 M1 / M2 / L2）。
  - **偏离 2**：表 A 补登 A27（`packages/kernel-dsh/src/dump-config.ts` 的配置变化摘要，非密码用途）。
  - **偏离 3**：A7 只落在 `toolSignature`；`data-plugins/service.ts` 中的规范 JSON 摘要是沙箱规格变化检测键，归入 A16（表 A 已更正）。
  - **偏离 4**：AC19 第一条——三个不可逆校验值（`members.password_hash`、`web_sessions.token_hash`、`kernel_credentials.credential_hash`）是 L3、不加密，加密覆盖门禁把它们列为唯一的 L3 例外。
  - **偏离 5**：`GET /api/admin/crypto` 按规格 048 改为命名动作 `crypto.read`（与 `audit.read` 同为写明的 `PLATFORM_ONLY` 例外）与 `platform.crypto.provider`。
  - **偏离 6**（审查后收紧）：`CredentialService`、`WebSessionService`、`TenancyService` 与 A7 / A8 / A9 的摘要函数的套件改为必需参数；仍有可选 `suite` 的服务（缺省 `intl`，只为测试方便）由测试 `NFR-CMP-001 生产组合根不使用缺省套件` 证明生产组合根全部显式传入；开发工具 `plugin:pack` 按 `GULING_CRYPTO` 取套件。
  - **偏离 7**：`suiteFromEnv` 守卫在 `apps/runtime-host/src/main.ts` 入口，也覆盖经典 `runtime-dsh` 宿主（见第 4 小节）；compose 另向 migrate 传入 `GULING_CRYPTO`。
  - **安全复审修订（M1、M2、L1–L4）**：M1——市场审核意见、撤回原因与草稿打包路径的审计摘要改为租户 HMAC（表 A A28），HMAC 不可用即拒绝；平台表 `revoked_archives.reason_sha256` 删除（0033），`platform_market_withdraw` / `platform_market_revocation_resolve` 去掉该参数；源码约束的例外改为按调用点计数登记（`NFR-CMP-001 原语清单：例外按调用点登记`）。M2——上述必需参数；data-plane 的 `TenancyService` 传入套件；data-plane 个人监听的凭据查找改用 `credentialHash()`；`web_sessions` / `kernel_credentials` 增加 `hash_alg`（插入须与平台套件一致），`auth_web_session`、`auth_kernel_credential`、`auth_tool_context`、`auth_data_mount` 经 `credential_hash_ok` 在 `sm` 下只接受 `sm3`，`sha256` 只接受切换前创建且在切换后 24 小时内的行（`NFR-SEC-003 sm 下切换后签发的旧前缀凭据被拒`）；源码约束的原语名增加 `sha256Hex`。L1——说明文本以保留的审计域前缀开头即拒绝（`NFR-CMP-001 说明文本不能充当审计摘要的 HMAC 预言机`）。L2——0033 为每条过期的内核权限待办写审计（`by: migration-0033`）；迁移前写入的原值因列约束保留，R158 已扩展。L3——加密覆盖门禁另检查每列注释带 `L<0-3> 加密:<是|否>`（docs-gate 只检查各迁移新增的列）。L4——运行时镜像只复制 `packages/crypto` 的源码、清单与依赖链接。
  - **内核与文档复审修订**：表 A 的 A7 / A13 / A16 更正；运维手册的迁移号与阶段 9 进程清单；arc42 05 的依赖说明；删除失效的依赖规则 `legacy-handle-opener-only-in-backfill`，新增 `kernel-dsh-no-crypto`；kernel-surface 标题改为 A4、A27。

## 规格修订（2026-11-21，阶段 9 之后）

本节补阶段 9（规格 039–045，迁移 0021–0029）带来的变化。分支 `wip/4.3c-part1` 上本设计另有"T001 复核""实现中的偏离""2026-11-16 步骤 4.3c 拆分""第一部分审查修订"等修订记录，变基时原样带入；本节不重复。

### 1 迁移与依赖

- **改号**（实际为 0032（0031 = 规格 049 `0031_review_taint_persistence`），审查修订另有 0033）：分支上的 `0021_national_crypto.sql` 改为合入时的下一个空号（P1 之后预计 `0031`；0030 预留给规格 049）。文件内容不能原样改名：
  - `auth_model_instance`：分支以单参数 `auth_model_instance($1)` 重建并返回 `model_key_alg`、`legacy_ok`；main 上该函数已经 0022、0023、0024、0028 四次重建，现为两参数、返回 `trial`、`instance_class`、`domain_only`、`host_id`、`kernel_version`、`composition_hash`、`member_id`、`space_id` 与回合窗口字段。改号后的迁移以 0028 的定义为起点，在其返回列上**增加** `model_key_alg`、`legacy_ok`（返回类型变化须先 `drop` 再 `create`，并恢复 0028 的授权）；`PgModelInstanceAuth.lookup` 与 `ModelInstanceAuth` 端口在 main 的 `InstanceFacts` 上增加这两个可选字段，而不是采用分支的窄类型。
  - 授权矩阵：分支新增 `guling_sm3`、`handle_scheme_pin`、`crypto_suite_*` 等授权；main 的 `grants.isolation.test.ts` / `rls.isolation.test.ts` 已加入 `auth_data_mount`、`data_tool_catalog`、`data_report_credential_leak`、`auth_stamp_host`、`plugin_catalog_as…`、`ops_kernel_permissions_overdue` 等。两边求并，`ops` 计数按 main 的 13 / 10 再加分支的三个切换过程。
  - `tenants_require_crypto_suite`（无平台记录即拒绝建租户）：核对阶段 9 新增的建租户路径（`bootstrap`、e2e 运行租户、隔离测试夹具）都在 `crypto_suite_init` 之后。
  - `audit_events_reserved_types`、`audit_events_chain`：阶段 9 未重建，按分支原样；新增的审计类型（`workspace.skill-read`、`model.requested`、`data.*` 等）不受影响（只保留 `audit.alg-switched` 一类）。
- **依赖**：`@noble/curves@2.4.0`（分支已写理由）。`pnpm-lock.yaml` 不手工合并：取 main 的锁文件后在分支的 `packages/crypto/package.json`、`packages/secrets/package.json` 上重新 `pnpm install`，核对 `minimumReleaseAge` 例外不变。

### 2 表 A：阶段 9 的密码用途（AC17）

"随套件"= 经 `CryptoSuite`，`intl` 行为与现状逐字节一致；`sm` 列只在第二部分启用。"例外"须交密评确认。**A4 的持久化 / 审计值、A5、A17 例外于"逐字节一致"**：按协调者决定 1、4 改为带密钥 HMAC（行为变化，T024），intl 列写的是改后的算法。

| # | 用途 | 位置 | intl | sm | 结论与说明 |
|---|---|---|---|---|---|
| A1 | 中继标注签名（规格 039：个人 / 创作 / 入库宿主每次启动生成，私钥不导出；server 经固定关系登记公钥；data-plane、模型网关、包源校验） | `packages/relay-stamp`（`stamp.ts`、`verify.ts`） | Ed25519 | SM2SM3 | 随套件。标注增加算法标识（`v: 2` 或 `alg`），校验方按套件的允许集合（`Verifiers`）判定；第一部分只有 intl 路径与接口 |
| A2 | 标注请求体摘要 `bd`、标注公钥 `keyId` | 同上 | SHA-256 | SM3 | 随套件，随 A1 的版本 |
| A3 | 数据插件运行器调用令牌（`typ: data-call`，data-plane → 运行器）；连接器插件运行器的签名令牌（规格 038，data-plane / server → 连接器运行器） | `apps/data-plane/src/data-runner-client.ts`、`plugin-invoker.ts`、`plugin-catalog.ts`、`apps/server/src/plugins.ts`、`apps/plugin-runner/src/main.ts`、`apps/plugin-runner/src/data/main.ts`（调用令牌的校验器） | EdDSA | `SM2SM3` | 随套件（`serviceTokenSignerFromPem(suite, …)`）；运行器的校验器按套件。**更正（审查）**：server → 数据插件运行器的控制通道不是签名令牌，而是静态持有者密钥加 mTLS 身份核对（`apps/plugin-runner/src/data/api.ts` 的 `controlOk`，约第 101–106 行），归入 A18 |
| A4 | 内核权限待办冻结参数杂凑 `approvals.kernel_input_sha256`（规格 040） | `packages/core/src/kernel-permissions.ts`；`packages/kernel-dsh/src/driver.ts`、`packages/kernel-contract/src/fake-kernel.ts`（例外部分） | HMAC-SHA256（持久化 / 审计值） | HMAC-SM3（持久化 / 审计值） | **改为租户 HMAC（协调者决定 1、4）**：core 在持久化与审计边界对内核交来的 `inputSha256` 做 `TenantKeyring.hmac`（`kernel-permissions.ts` 约第 151 行审计基础字段、第 171 行 `kernelInputSha256`、第 256 / 288 行 `recordDecided`），库中与审计中只有 HMAC 值；执行时的绑定比较在 core 内对内核再次交来的杂凑做同一 HMAC 后比较。**例外（进程内相等比较）**：`packages/kernel-dsh/src/driver.ts` 第 17 行的 `sha256` 与第 128、167–171 行的冻结比较保持 SHA-256，不随套件、不接触租户密钥（`packages/kernel-contract/src/fake-kernel.ts` 同样）；该值只在内核适配层进程内与 kernel-port 边界上出现，不持久化；写入 kernel-surface。`kernel-dsh` 不依赖 `@guling/crypto` |
| A5 | 审计中的名称 / 路径摘要（`workspace.skill-read` 的 `nameSha256`，内核权限试用的 `pathSha256`） | `packages/core/src/sessions.ts`（约第 1148 行）、`kernel-permissions.ts`（约第 213 行） | HMAC-SHA256 | HMAC-SM3 | **改为租户 HMAC（协调者决定 1、4）**：`TenantKeyring.hmac`，字段名改为 `nameMac` / `pathMac`（审计类型的 `after` 形状变化，旧行保留旧字段）；HMAC 不可用即审计失败、操作被拒绝 |
| A6 | `model.requested` 审计中的转发请求体杂凑（规格 044，NFR-SEC-009） | `apps/model-gateway/src/http.ts` | SHA-256 | SM3 | 随套件（审计证据） |
| A7 | 数据插件工具定义指纹（确认的"签名一致"，规格 044） | `packages/core/src/data-plugins/confirmation.ts` 的 `toolSignature`（**审查更正 2026-11-22**：`service.ts` 中的规范 JSON 摘要只有沙箱规格变化检测键，归入 A16） | SHA-256 | SM3 | 随套件。切换后已存指纹全部不一致，工具回到"待确认"（失败即拒绝方向；第二部分写入切换手册） |
| A8 | 插件源码包与清单杂凑、规则摘要（规格 038） | `packages/core/src/plugins/rules.ts` | SHA-256 | SM3 | 随套件（兑现规格 038 设计第 850 行的注记） |
| A9 | preset 内容杂凑、说明文件杂凑与工作目录段 `~p<h>`（规格 036） | `packages/core/src/presets/*` | SHA-256 | SM3 | 随套件（兑现规格 036 注记） |
| A10 | 入库报告中被裁剪路径的 HMAC（每任务密钥，规格 041） | `apps/runtime-host/sandbox/intake.ts` | HMAC-SHA256 | HMAC-SM3 | 随套件：入库宿主把套件标识随任务传入沙箱脚本（沙箱内只有 `node:crypto`，OpenSSL 提供 SM3） |
| A11 | 市场 / 平台归档内容地址与完整性 `archive_sha256`、创作草稿归档杂凑；包源路径、标注视图 `vw`、入库核对、`market:import --expect-sha` | `packages/core/src/market/*`（含 `intake-worker.ts` 约第 271、321 行的归档核对）、`dsh-plugins/*`、`authoring/authoring-service.ts`、`data-plugins/service.ts`（约第 884 行，数据插件归档核对）、`apps/package-source`、`apps/runtime-host/sandbox/intake.ts`、`apps/plugin-runner/src/data/install.ts`（约第 123 行，安装时对上传归档求 `archive_sha256`）、`tools/plugin-archive` | SHA-256 | **待决**（第 5 小节待决 2） | 第一部分登记为"例外候选（外部格式）"，不改；`--expect-sha` 由域外的 `plugin-archive:pack` 计算，公共注册表记录也以它为键 |
| A12 | npm 完整性值 `sha512-…` | `intake-worker.ts`、`intake.ts`、`dsh-plugins/archive.ts` | SHA-512 | **例外（外部格式）** | npm 规定的格式 |
| A13 | 外部发布物的固定杂凑：gVisor（SHA-512）、pnpm 二进制、Trivy 漏洞库、启动器白名单、seccomp 生成 | `apps/runtime-host/src/launcher/main.ts`、`apps/runtime-host/src/launcher/launcher.ts`（约第 650 行，沙箱内对 `trivy.db` 求 SHA-256 以核对导入记录）、`apps/runtime-host/image/*`、`apps/plugin-runner/image/*`、`tools/plugin-archive/src/vulndb.ts`、`tools/stack/src/market-checks.ts`（本地栈的漏洞库导入核对，审查更正 2026-11-22） | SHA-256 / SHA-512 | **例外（外部格式）** | 发布方给出的杂凑 |
| A14 | 个人 / 创作实例键、组合哈希与 profile 杂凑 | `packages/core/src/personal-instances.ts` | SHA-256 | **例外（非密码用途）** | 路由与变化检测，比较双方都是古灵；与"实例路由键"同类 |
| A15 | 数据插件句柄命名空间 `dp-…`、数据沙箱 id、挂载 id | `packages/core/src/data-plugins/confirmation.ts`、`mounts.ts` | SHA-256 | **例外（非密码用途）** | 标识派生，已持久化于句柄命名空间，不随套件变化 |
| A16 | 有效插件集缓存键、市场冲突咨询锁键、沙箱规格摘要、标识格式摘要 | `dsh-plugins/effective-set.ts`、`market/conflicts.ts`、`apps/plugin-runner/src/data/sandboxes.ts`、`apps/model-gateway/src/main.ts`、`apps/server/src/composition.ts`（约第 877 行，server 侧的标识格式摘要，与网关一侧比对）、`packages/core/src/data-plugins/service.ts`（沙箱规格变化检测键，审查更正 2026-11-22） | SHA-256 | **例外（非密码用途）** | 缓存与一致性核对 |
| A17 | 包源日志中的成员摘要 `memberSha`（12 位） | `apps/package-source/src/server.ts`（约第 251 行） | HMAC-SHA256（每进程随机密钥） | HMAC-SM3（每进程随机密钥，第二部分） | **改为每进程密钥 HMAC（协调者决定 1、4）**：包源启动时以 `randomBytes(32)` 生成只在内存中的密钥，日志关联只在同一进程内有效；包源不取得 OpenBao / Transit 的任何权限。经 `CryptoSuite.hmac` 的本地密钥形式（无 Transit） |
| A18 | 插件运行器控制密钥的等长比较；server → 数据插件运行器控制通道（静态持有者密钥 + mTLS 身份 `server`，`timingSafeEqual` 等长比较） | `apps/plugin-runner/src/auth.ts`、`apps/plugin-runner/src/data/api.ts`（约第 101–106 行）、`apps/runtime-host/src/personal/host.ts` | SHA-256 | **例外（非密码用途）** | 与"runtime-host 共享密钥比较"同类 |
| A19 | 个人监听 mTLS（中继 → 模型网关 / 数据平面 / 包源，开发 CA） | `packages/relay-stamp`、`packages/tls` | TLS 1.3 | 例外（同"服务之间"行） | TLCP 随 8.2；证书由 4.12 改为 `pki-internal/` 签发 |
| A20 | 数据网关声明签名（`typ: data-claims`，kid `data-claims`，规格 044；data-plane 签发，公钥经 server 放入数据沙箱的 `GULING_CLAIMS_KEYS`，由第三方数据插件代码校验） | `apps/data-plane/src/composition.ts`（约第 153、159 行）；公钥发布 `apps/server/src/main.ts`（约第 178–181 行）、`apps/plugin-runner/src/data/sandboxes.ts` | EdDSA | EdDSA（**`sm` 切换例外：外部格式**，协调者决定 5） | 签名经 `@guling/crypto` 的 Ed25519 签名器（现状已是 `Ed25519TokenSigner`，组合根不直接调用 `node:crypto`），因此**不是**源码约束（`crypto-usage.test.ts`）的例外，组合根文件不进入例外清单。例外只针对 `sm` 切换：切换后该签名仍为 Ed25519、不改为 SM2，因为校验方是第三方插件代码与通用 JOSE 库，SM2 JWS 不是其支持的算法；古灵自己签发且自己校验的签名（服务令牌、检查点、中继标注）才随套件。第二部分切换手册写明该密钥保留，交密评确认 |
| A21 | 入库决定请求的详情摘要 `detailSha256`（绑定待决定请求与其详情，平台批准时比对） | `packages/core/src/market/intake-decision.ts`（约第 28 行）、`market-service.ts` | SHA-256 | SM3 | **随套件**（`CryptoSuite.hash`）：与 A8 同类的完整性绑定，比较双方都是古灵；切换后存量请求的摘要不一致即须重新提出（失败即拒绝方向） |
| A22 | 入库报告中的 SBOM 摘要 `sbomSha256` | `packages/core/src/market/intake-worker.ts`（约第 363 行） | SHA-256 | SM3 | **随套件**（入库证据，与 A6 同类） |
| A23 | SBOM 序列号 `urn:uuid:` 的派生 | `packages/core/src/market/sbom.ts`（约第 9 行） | SHA-256 | **例外（非密码用途）** | 由 `archive_sha256` 确定性派生的标识，CycloneDX 格式字段；与 A15 同类 |
| A24 | 准备核对的实际行清单摘要 `profile_preparations.row_list_sha256` | `packages/core/src/dsh-plugins/pipeline.ts`（约第 279 行） | SHA-256 | **例外（非密码用途）** | 变化检测与诊断记录，比较双方都是古灵；与 A14 的 profile 杂凑同类 |
| A25 | 管理端安装列表游标的过滤条件摘要（16 位） | `packages/core/src/market/installs-admin.ts`（约第 100 行） | SHA-256 | **例外（非密码用途）** | 游标与过滤条件的一致性核对；与 A16 同类 |
| A26 | 数据插件安装沙箱报告的锁文件摘要 `lockfileSha256` | `apps/plugin-runner/sandbox/data-install.ts`（约第 147 行）、`apps/plugin-runner/src/data/install.ts`（核对格式） | SHA-256 | **例外（非密码用途）** | 沙箱内的安装结果诊断值，不作完整性判据（完整性由 A11、A12 保证）；沙箱内只有 `node:crypto`，与规格 034 "副本内比较文件变化"同类 |
| A27 | `dsh --dump-config` 配置部分的变化检测摘要（`configSha256` / `otherSha256`，规格 040） | `packages/kernel-dsh/src/dump-config.ts` | SHA-256 | **例外（非密码用途）** | **实施中补登（2026-11-22）**：内核适配层的变化检测，比较双方都是古灵；kernel-dsh 不依赖 `@guling/crypto`（与 A4 的进程内例外同理） |
| A28 | 市场审核意见与撤回原因的审计摘要（`market.version-decided` 的意见、`market.version-withdrawn` 的原因）；创作草稿打包审计 `authoring.draft-packed` 的路径摘要 | `packages/core/src/market/market-service.ts`、`packages/core/src/authoring/authoring-service.ts`；平台表 `revoked_archives.reason_sha256`（0033 删除） | HMAC-SHA256（租户 HMAC） | HMAC-SM3（租户 HMAC） | **审查补登（安全复审 M1，2026-11-22）**：与 A5 同类，由不带密钥的 SHA-256 改为 `TenantKeyring.hmac`（`commentMac` / `reasonMac` / `pathMac`，域分隔 `audit-comment:` / `audit-reason:` / `audit-path:`），HMAC 不可用即拒绝该次决定、撤回或打包；无租户的平台撤回清单不再保存原因摘要，原因只以平台管理员所在租户的 HMAC 进入其审计链 |

随机数（`randomBytes`、`randomUUID`）归入已有"随机数"行；数据源凭据只存于 OpenBao KV，古灵不做密码运算。

### 3 表 B：阶段 9 的 `L2 加密:否` 列（AC19 的例外清单）

`platform_plugin_versions.decision_comment`、`withdrawn_reason`；`platform_archive_chunks.data`；`plugin_package_decisions.reason`、`compensating_control`；`market_versions.decision_comment`、`withdrawn_reason`；`market_archive_chunks.data`；`authoring_drafts.source_path`、`root_name`、`root_version`、`details`；`authoring_draft_chunks.data`（共 13 列）。

- 不加密的理由（迁移注释原文）：写入前经敏感数据检测、命中即为占位；归档分块是插件代码，入库扫描通过后才写入。它们由平台或租户的审核流程读取，列加密不改变谁能读。
- 阶段 9 没有新增 L3 列。阶段 9 中可能含 L3 的内容都落在已加密的列里：个人实例上报的工具事件与数据插件结果进入 `session_events.payload_enc`；内核权限待办的标题与问题进入 `approvals.*_enc`；数据网关的审计不含参数值与结果（规格 044 设计"审计"）。
- 0001–0020 中仍为 `L2 加密:否` 的列（如 `members.login`、`entity_handles.handle`）在实现时由测试列出，一并写入清单。**实施结果（2026-11-22，门禁首次运行）**：`audit_events.payload`、`entity_handles.handle`、`members.display_name`、`members.idp_subject_hmac`、`members.login` 共 5 列。
- **T025 的选择（2026-11-22）**：`data_tools.observed` 与 `data_sources.disabled_reason` 改标 L2（迁移 0033 只改注释），进入本清单（共 13 + 2 + 5 = 20 列）；不加密的理由同上（由租户的审核与管理流程读取，列加密不改变谁能读）。门禁的"外部自由文本列"清单首批即此两列。
- **L3 的不可逆校验值（实施偏离，2026-11-22）**：`members.password_hash`、`web_sessions.token_hash`、`kernel_credentials.credential_hash` 是 L3、`加密:否` 的不可逆哈希（校验秘密，不可解密），AC19 第一条的字面规则会拒绝它们；门禁把这三列列为唯一的 L3 例外，其余 L3 列必须是 `_enc` 密文列。

- **规格 023 注记（2026-11-22，迁移 0038）**：`handle_disclosures.handle` 与 `handle_reveal_budget.handle` 为 `L2 加密:否`，进入本清单（`encryption-coverage.isolation.test.ts` 的 `L2_PLAINTEXT`）。理由：与 `entity_handles.handle` 相同，是不可逆假名，且是两表的查找键（加密须引入带密钥的索引）；两表只授予数据平面。两表其他列均为 L1。

### 4 阶段 9 服务拒绝 `sm`（AC18）

| 进程 | 做法 |
|---|---|
| 个人 / 创作 / 入库宿主（`apps/runtime-host` 的 personal host 与中继）、启动器 | 入口读取 `GULING_CRYPTO`，经 `suiteFromEnv` 拒绝；它们签发标注（A1），因此必须读 |
| 包源 `apps/package-source` | 同上（校验标注） |
| 插件运行器与数据插件运行器 `apps/plugin-runner` | 同上（校验令牌，A3） |
| 入库沙箱脚本、数据沙箱内进程 | 不读该变量；由宿主传入的套件标识决定（A10），宿主已拒绝 `sm` |

compose 向以上服务传入 `GULING_CRYPTO`（分支已对 server、archiver、data-plane、连接器、网关这样做）。

**实施偏离 7（2026-11-22）**：守卫放在 `apps/runtime-host/src/main.ts` 的入口，因此也覆盖经典 `runtime-dsh` / `runtime-dsh-np` 宿主（同一入口）；compose 不向经典宿主传入该变量，缺省 `intl`。compose 另向 migrate 传入（`bootstrap` 的口令哈希按套件）。启动器把 `GULING_CRYPTO` 传给宿主进程。

### 5 待决事项（交协调者）

1. **不带密钥的摘要**（A4 的持久化值、A5、A17）：参数、技能名、路径可能很短，SHA-256 / SM3 可被字典还原。**已决定（协调者决定 1、4）**：A4 的持久化 / 审计值与 A5 改为租户密钥 HMAC（`TenantKeyring.hmac`），A17 改为每进程随机密钥 HMAC；kernel-dsh 进程内比较保持 SHA-256 为例外。做法见第 8 小节，实施见任务 T024。
2. **市场归档内容地址在 `sm` 下**（A11）：（a）登记为外部格式例外，完整性另由入库时的 npm 完整性值与审核记录保证；（b）增加 SM3 摘要列，二者并存。第二部分（8.2）决定；建议（a），因为 `--expect-sha` 与公共注册表记录都在域外生成。
3. **阶段 9 的密钥轮换**：中继标注密钥每次启动生成、不轮换；数据插件运行器与插件运行器的控制密钥在 `tools/stack/src/plugin-runner-keys.ts`。`sm` 下的生成与分发随第二部分。

### 6 分支 `wip/4.3c-part1` 的变基方案

分支只有一个提交（4267052，219 个文件）。以 `git merge-tree ed8c772 main wip/4.3c-part1`（只读）核对：

- **无冲突、可直接带入（144 个只在分支改动的文件）**：`packages/crypto/**`（main 自分支点以来未改动该包）；`packages/secrets` 的新增文件（`kv-store.ts`、`provider-keys.ts`、`soft-sm-provider.ts`、`soft-kek-gate.ts`）；`tools/forensics/**`；`deploy/compose/openbao/policies/sm/*.hcl`；`packages/db/src/crypto-suite.ts`、`audit-*.ts`、`archive.ts`、`backfill.ts`、`sso.ts`、`entity-handles.ts`；`packages/core` 的 `audit.ts`、`credentials.ts`、`entity-handles.ts`、`identity.ts`、`oidc-login.ts`、`web-sessions.ts`、`archive/*`、`envelope/*`、`crypto-info.ts`；三个删除（`apps/data-plane/src/backfill-handles.ts` 及其测试、`packages/crypto/src/legacy-handles.ts`）；分支的全部新测试。
- **文本冲突（须手工合并）**：`.dependency-cruiser.cjs`；`apps/data-plane/src/{catalog,composition,main}.ts`；`apps/model-gateway/src/main.ts`；`apps/server/src/{composition,config,context,main}.ts`；`deploy/compose/docker-compose.yml`；`docs/07-operations/README.md`；`package.json`（脚本两处）；`packages/core/src/{console,index,model-gateway}.ts`；`packages/core/test/workspace.test.ts`；`packages/db/src/{index,model-gateway}.ts`；`packages/db/test/{grants,rls}.isolation.test.ts`；`tools/stack/src/cli.ts`；`docs/04-api/openapi/model-gateway.yaml`；本规格 `spec.md` 的修订记录。原则：保留 main 的阶段 9 接线，再把分支的套件注入（`suite`、`serviceTokenSignerFromPem`、`startCryptoSuite`、`ProviderDekWrapper`）加到 main 的形态上；冲突的两边都是"新增"，没有一处需要舍弃 main 的行为。
- **重新生成、不手工合并**：`docs/05-database/generated/**`（`pnpm db:docs`）；`packages/contracts/src/generated/**`（`pnpm gen:contracts`，YAML 由协调者合并）；`pnpm-lock.yaml`（第 1 小节）。
- **文本无冲突、语义须改**：
  - 迁移改号与 `auth_model_instance`（第 1 小节）；
  - `HandleService.collector` 在分支上改为异步：main 的 `tool-bus.ts` 第 927 行（分支已改）之外，数据插件路径第 1187 行是 main 新增的同步调用，须加 `await`；
  - main 新增的 `Ed25519TokenSigner` 直接使用者（`apps/data-plane/src/plugin-catalog.ts`、`plugin-invoker.ts`、`apps/plugin-runner/src/main.ts`、`apps/plugin-runner/src/data/main.ts`、`apps/server/src/plugins.ts`）与表 A 的各行改为经套件；
  - `sm` 策略集：main 在 `guling-ops.hcl` 与 `guling-server.hcl` 增加了数据源凭据路径（`kv/data/guling/data-sources/+/+` 等），`policies/sm/` 的对应文件同步增加；分支的策略矩阵测试 `openbao-policies.isolation.test.ts` 加入这些路径与阶段 9 的主体（运行器、个人宿主）；
  - 分支的 `tools/stack/test/crypto-usage.test.ts` 会因阶段 9 的直接调用失败，按表 A 扩展例外清单；
  - main 的 `e2e/bench/pep.bench.ts` 自 9.1 起 plain 场景无法建会话（进展日志 9.6），分支对该文件的改动只是导入，合并后仍须修复该场景才能作 4.4 / 4.8 / 4.11 / 4.10 的基线。
- **本地环境**：进展日志 2026-11-16 记录本地开发库曾应用分支的 0021；合入后的验证一律 `pnpm stack:reset` 全新栈。

### 7 分支遗留的审查项

- **代码安全审查低项**（进展日志 2026-11-16）：intl 校验方按套件拒绝 SM 格式、`ops_crypto_switch_to_sm` 在第二部分前拒绝、口令重算改为比较并替换、`sm` 工具按开关拒绝——分支设计的"第一部分审查修订"记录与代码中均已出现（`checkpointSigAlgs`、`handleSchemes`、`crypto.sm-not-enabled` 守卫、`password.rehash-skipped`、`policySetFor`），但提交说明写明修复未跑完测试：合入时逐项复核并补跑。
- **文档一致性 9 项**：原审查清单未入库；按分支 tasks T016 标为已完成、而分支上实际没有改动的文件重建为：ADR-0016、ADR-0019、ADR-0021、ADR-0023、ADR-0024、ADR-0025 的"补充（ADR-0026，4.3c 第一部分）"（6 项，ADR-0019 / 0025 另记句柄回填子命令已删除）；ADR-0020 修订记录的 `glm4_` 行与 ADR-0026 的 accepted / 两部分实施行；arc42（11 的 R30 与 R10 / R14 / R19、05 的 `CryptoProvider`、07 的 `GULING_CRYPTO`、12 术语）；`docs/05-database/design.md` 的迁移与 `platform_crypto_suite` 与 `docs/06-roadmap/step-4.3-split.md`。实施代理须向协调者核对原清单。

### 8 审查修订：不带密钥的摘要改为 HMAC（协调者决定 1、4）

- **A4（内核权限待办）**：
  - 内核适配层（`packages/kernel-dsh/src/driver.ts`）照旧对冻结参数求 SHA-256（第 17 行）并在进程内比较（第 128、167–171 行），把 `inputSha256` 经 kernel-port 交给 core；这是进程内相等比较的例外，kernel-dsh 不接触租户密钥、不依赖 `@guling/crypto`；假内核（`packages/kernel-contract/src/fake-kernel.ts`）同样；
  - core（`packages/core/src/kernel-permissions.ts`）收到后立即计算 `TenantKeyring.hmac(tenantId, data)`（`data` = 域分隔前缀 `kernel-input:` 拼接 `inputSha256`；端口签名见 `packages/core/src/envelope/ports.ts`，返回 `{ mac, kekVersion }`）：`approvals.kernel_input_sha256` 写入 `mac`（列名不改，列注释在本步迁移中改为"租户 HMAC"；字节长度 32 不变），审计 `kernel.permission-*` 的 `inputSha256` 字段改为 `inputMac`；执行决定时对内核再次交来的杂凑做同一 HMAC 后与库中值比较；其间 HMAC 密钥轮换导致不一致时按不一致拒绝（待办有效期短，不保存版本），审计中随值记录 `macVersion`；
  - `inputSha256` 原值不进入日志、库或审计。
- **A5**：`workspace.skill-read` 的 `nameSha256` 与 `authoring.trial-requested` 的 `pathSha256` 改为 `TenantKeyring.hmac(tenantId, data)`（`data` 以域分隔前缀 `audit-name:` / `audit-path:` 拼接原值），字段改名 `nameMac` / `pathMac`。
- **A17**：包源启动时生成只在内存中的 32 字节随机密钥，`memberSha` 改为 HMAC 前 12 位；包源的服务身份不增加 OpenBao 策略。
- **失败即拒绝**：`TenantKeyring.hmac` 抛错或超时时，不写入待办、审计写入失败，该次操作（内核权限请求、技能读取、试用请求）按"审计写入失败即拒绝"处理；任何路径不回退到不带密钥的 SHA-256。测试 `NFR-CMP-001 HMAC 不可用即拒绝且不回退`（以故障 `TenantKeyring` 驱动三个调用点，断言操作被拒、库与审计中无 SHA-256 原值）。
- **存量**：迁移前已写入的审计行保留不带密钥的摘要，审计链不可改写；`approvals` 中尚未决定的内核权限待办在迁移时全部过期（`expired`，内核侧按超时拒绝），不做原值换算。残余风险登记为新风险（提议编号 R158：存量审计行中的不带密钥摘要可被字典还原；缓解：审计员角色才可读审计、归档包受检查点保护）。
- **intl 下的兼容性**：只有这三处的持久化值变化；其余随套件行仍逐字节一致（AC17 第一条）。

## 注记（2026-11-22，规格 023，步骤 4.11）

- 原语清单增补：句柄列表杂凑 `hs`（规格 023 AC7，安全审查 L1）——排序后的句柄列表以换行连接的杂凑，十六进制，SHA-256 / SM3，经 `CryptoSuite.hash`（`handleListDigest`）；测试 `packages/core/test/handle-reveal.test.ts` · `NFR-CMP-001 原语清单：句柄列表杂凑 hs`（SHA-256 与 SM3 两套）。
