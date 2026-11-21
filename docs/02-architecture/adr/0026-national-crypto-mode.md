---
status: accepted
date: 2026-11-15
related: [NFR-CMP-001, REQ-OPS-004, ADR-0010, ADR-0016, ADR-0019, ADR-0020, ADR-0021, ADR-0023, ADR-0024, ADR-0025]
amends: [ADR-0016, ADR-0019, ADR-0021, ADR-0023, ADR-0024, ADR-0025]
---

# ADR-0026 国密模式：部署级、单向切换的算法套件 `GULING_CRYPTO=sm`；SM3 / SM4 用 Node 内置实现，SM2 在 `@noble/curves` 之上自行实现并以国标示例校验，SM4 密钥包装经密码机端口

## 背景

NFR-CMP-001：国密模式下签名 SM2、哈希 SM3、加密 SM4 全部生效，以 `GULING_CRYPTO=sm` 运行全套测试。路线图 4.3 的完成标准是"国密模式全套测试通过"（拆分后为 4.3c 的完成标准）。

已有的算法预留：审计链的 `alg` 列（ADR-0016）、`ServiceTokenSigner` 接口（规格 002）、句柄方案版本 `scheme`（ADR-0019）、检查点的 `sig.alg` / `kid`（ADR-0023）、信封加密的 `alg` 字节与 DEK 行的 `alg`（ADR-0025）。

2026-11-15 本机实测（Node 24.12.0，内置 OpenSSL 3.5.4；对照 OpenSSL 3.5.9 命令行）：

| 能力 | 结果 |
|---|---|
| SM3 | 可用；`"abc"` 摘要 `66c7f0f4…8f4ba8e0` 与 GB/T 32905 示例一致 |
| HMAC-SM3、HKDF-SM3、PBKDF2-SM3 | 可用 |
| SM4-ECB / CBC / CTR | 可用；GB/T 32907 示例 1 密文 `681edf34…536e4246` 一致 |
| SM4-GCM / CCM | **不可用**（`Unknown cipher`） |
| SM2 | 可生成 SM2 曲线密钥，但 `crypto.sign('sm3', …)` 的签名**不能**被 OpenSSL 按 GB/T 32918 / GM/T 0009 默认用户标识 `1234567812345678` 验证，反之亦然——Node 没有计算 Z 值的接口，内置签名不符合国标，不可用 |

OpenBao Transit 不支持任何国密算法（2026-11-15 以 OpenBao 2.4.4 实测：`sm2` / `sm4` / `sm4-gcm` 密钥类型、HMAC `sm3`、签名 `hash_algorithm=sm3` 均被拒）。

npm 候选（2026-11-15 `npm view`，未安装）：

| 包 | 版本（发布日） | 依赖 | 判断 |
|---|---|---|---|
| `sm-crypto` | 0.5.8（2026-10-26） | `jsbn` | 单一维护者；大数运算非恒定时间；不选 |
| `sm-crypto-v2` | 2.0.0（2026-10-27） | `@noble/curves`、`@noble/hashes`、`@noble/ciphers` | 上层国密代码未经独立审计；备选 |
| `gm-crypto` | 0.1.12（2023-06） | `jsbn`、`buffer`、`to-arraybuffer` | 停止更新；不选 |
| `@noble/curves` | 2.4.0（2026-08-27） | `@noble/hashes` | 独立审计覆盖的是 noble 1.x，选用的 2.4.0 未单独审计；只取通用短 Weierstrass 曲线运算；选定（实际引入两个包：`@noble/curves` 与传递依赖 `@noble/hashes`） |

## 决策驱动因素

- 符合国标并可用国标示例证明（已知答案）；与 OpenSSL 互操作。
- 依赖最少且可审计；不引入构建脚本。
- 业务代码按套件能力分支，不按算法名散落判断。
- 对侧信道防护如实陈述，不夸大。
- 密评的现实：生产中的密钥运算通常要求经认证的密码模块（服务器密码机，GM/T 0018 接口）；软件实现用于开发、测试与不要求密码机的部署。

## 考虑过的方案

### SM2

1. **Node 内置**：实测不符合国标。被否决。
2. **`sm-crypto` / `gm-crypto`**：`jsbn`、维护风险。被否决。
3. **`sm-crypto-v2`**：一个依赖解决 SM2 / SM3 / SM4，但引入未审计的国密代码与传递依赖。备选（若自行实现的审查不通过）。
4. **在 `@noble/curves` 的通用曲线运算之上自行实现（选定）**：约 200 行，规范见"决策"；SM3 用 Node 内置。曲线可参数化，能直接跑 GB/T 32918.2 附录 A 的示例曲线向量（固定随机数），并以 OpenSSL 命令行做互操作测试。
5. **只用密码机**：本地与 CI 无法运行；作为生产端口实现，不作为唯一实现。

### 恒定时间（如实陈述）

- `@noble/curves` 以 JavaScript `BigInt` 运算：
  - 点乘使用固定窗口并补伪运算，减少与标量相关的分支；
  - 但 `BigInt` 的运算时间随操作数大小变化，JIT 行为也不可控。
- **不声称恒定时间**。缓解措施：
  - 签名中 `(1 + d)^-1` 与 `r·d` 以每次新取的随机盲化因子 β 计算：`s = (β(1+d))^-1 · (β·k − β·r·d) mod n`；求逆用费马小定理（固定指数 `n − 2` 的模幂），不用扩展欧几里得；
  - 私钥只在签名路径使用。
- **防护范围**：对网络远程计时攻击有合理防护。同宿主的精细计时 / 缓存攻击不在防护范围，需要该级别防护的部署使用密码机。
- **SM4**：OpenSSL 的 SM4 实现在部署平台上的时序行为**未评估**，不作任何恒定时间声明。

### SM4 的认证加密

1. **自行实现 SM4-GCM（GHASH）**：JavaScript 中恒定时间的 GHASH 难写难审。被否决。
2. **SM4-CTR + HMAC-SM3，先加密后认证（选定）**：只用内置原语，规范见"决策"。
3. **SM4-CBC + HMAC-SM3**：需要填充，无优势。被否决。

### SM4 的密钥包装（KEK）

1. **Transit AES KEK 包装 SM4 DEK**：KEK 层不是国密。被否决。
2. **`KeyWrapper` 端口（选定）**：
   - 生产实现为密码机（GM/T 0018 SDF），经**进程外代理**接入（见"密码机接入"）。
   - 开发与测试实现为软件 SM4 KEK，存于 OpenBao KV，全部在规格 019 已有的服务子树中、**按版本分路径**，版本状态（当前版本、最低可解密版本、在用版本）写在同一子树 `state` 条目的数据中，服务不读取任何 metadata：
     - 列 KEK `platform/server/kek-sm/columns/<tenant_id>/{state, v<N>}`：server 创建与读取，data-plane 只读；
     - 指令 HMAC 密钥 `platform/server/hmac-sm/instructions/<tenant_id>/{state, v<N>}`：只有 server；
     - 句柄 KEK `platform/data-plane/kek-sm/handles/<tenant_id>/{state, v<N>}`：只有 data-plane。
     - 轮换遇到已存在的 `v<N+1>` 路径即视为篡改，中止并告警；退役以 KV v2 `destroy` 销毁旧版本路径。
     - 相对 Transit 的能力损失（如实陈述）：密钥可被带走；data-plane 能包装列 DEK（Transit 下只有 `decrypt`）；server 能自行重新包装（Transit 下 `rewrap` 只有运维）；退役靠销毁而不是服务端强制。数据库仍只允许 `guling_app` 登记列 DEK、只允许所有者改写包装。
     - 须显式 `GULING_ALLOW_SOFT_SM_KEK=1`，启动告警；
     - `NODE_ENV=production` 时拒绝，除非同时设置 `GULING_ACCEPT_SOFT_SM_KEK_RISK=1`；运维文档写明不满足密评对密码模块的要求。
3. **自写 OpenBao 国密插件**：新增需要长期维护的组件。被否决。

### 审计链的 SM3（数据库触发器）

审计链哈希由触发器在租户咨询锁下计算（ADR-0016）。

1. **触发器中用 `pgcrypto` 计算 SM3（选定）**：2026-11-15 实测 `pgvector/pgvector:0.8.1-pg17`（OpenSSL 3.0.18）的 `digest('abc', 'sm3')` 与 GB/T 32905 一致。`pgcrypto` 装在专用模式 `pgcrypto`，撤销 PUBLIC 权限，触发器经所有者的 `public.guling_sm3(bytea)`（security definer，只算 SM3）调用。ADR-0016"只有数据库计算"不变。
2. **应用在同一事务中取锁、读链头、算 SM3，触发器只校验衔接**：弱化 ADR-0016。被否决（1 可用）。

### 句柄 HMAC 密钥导入 Transit（ADR-0019 的选项，交由 4.3c）

存量（方案 1）租户的 HKDF 派生 HMAC 密钥可以以 BYOK 导入 Transit 的 `hmac` 类型密钥（不可导出），data-plane 不再持有主密钥，句柄改由 Transit 批量 HMAC 计算。

- 代价：每次含标识的工具调用多一次往返（NFR-PERF-002，须实测）。
- 局限：方案 2（HMAC-SM3）Transit 不支持，只能软件或密码机。

**结论（规格 021）：本步不采用**——只覆盖方案 1 租户；Transit 不支持 HMAC-SM3，`sm` 下 data-plane 仍须持有主密钥；每次调用一次 Transit 往返已超出规格 020 给句柄场景的 P95 增量预算（≤ 2 ms）。

### 切换粒度与方向

1. **按租户选择算法**：测试矩阵翻倍。被否决。
2. **部署级套件、单向切换、对在用凭据有限过渡（选定）**：见"决策"。

## 决策

`packages/crypto` 提供 `CryptoSuite`（`intl` / `sm`），业务只拿套件。

### SM2 规范（GB/T 32918.1–.5、GM/T 0009）

- **曲线**：GB/T 32918.5 推荐参数（p、a、b、n、Gx、Gy，余因子 1）。
- **用户标识**：`ENTL` 为标识的比特长度（2 字节大端），标识不超过 8191 字节。服务令牌、实例模型凭据、检查点三种用途都使用 GM/T 0009 默认标识 `1234567812345678`（按用途写为套件常量，第三方可以默认参数验签检查点），由校验方固定，从不取自令牌、请求或任何输入。
- **Z 值与消息摘要**：
  - `Z_A = SM3(ENTL ‖ ID ‖ a ‖ b ‖ Gx ‖ Gy ‖ x_A ‖ y_A)`（各 32 字节大端）；
  - `e = SM3(Z_A ‖ M)`，按大端整数解释。
- **私钥**：`d ∈ [1, n − 2]`（保证 `1 + d` 可逆）。
- **签名**：
  1. `k` 为对冲随机数：`k` 由 HMAC-SM3-DRBG 产生，种子为 `d ‖ e ‖ 32 字节 CSPRNG 输出`（RFC 6979 的结构加随机输入），拒绝采样到 `[1, n − 1]`。CSPRNG 失效时不退化为重复的 `k`，确定性部分也不会因随机输入而跨消息重复；
  2. `(x1, y1) = k·G`，`r = (e + x1) mod n`，若 `r = 0` 或 `r + k = n` 则重取 `k`；
  3. `s = (1 + d)^-1 (k − r·d) mod n`，以盲化方式计算，若 `s = 0` 则重取。
- **验签**：
  1. `r, s ∈ [1, n − 1]`；
  2. `t = (r + s) mod n ≠ 0`；
  3. `(x1', y1') = s·G + t·P_A`，`R = (e + x1') mod n`，`R = r` 才通过。
- **公钥校验**：坐标在 `[0, p − 1]`、点在曲线上、非无穷远点；另做 `n·P = O` 检查。
- **实现约束**：
  - 秘密标量（`d`、`k`）的点乘只用 noble 的 `multiply`（固定窗口、伪运算），从不用 `multiplyUnsafe`；`multiplyUnsafe` 只用于验签中的公开标量。
  - 国标示例需要的"固定 `k`"测试接缝不从包中导出（只在测试文件内经内部模块访问），生产代码路径不接受外部提供的 `k`。
  - DER 解码严格：只接受最短长度编码、正整数、无多余前导零，`SEQUENCE` 之后有任何尾随字节即拒绝。
- **启动自检**：`sm` 模式下每个使用套件的进程在启动时运行已知答案自检（SM3、SM4、HMAC-SM3、SM2 示例曲线验签与一次签名—验签往返），任一失败即拒绝启动。
- **编码**：
  - 全部存储与传输格式（JWS、检查点 `signature` 列、实例模型凭据、取证包）中签名为 `r ‖ s`（各 32 字节大端，共 64 字节）；DER `SEQUENCE { r, s }`（GM/T 0009）只用于与 OpenSSL 等外部工具互操作；
  - SM2 公钥指纹与 `kid` 用 SM3(SPKI DER)；
  - 公钥 SPKI（`id-ecPublicKey` + 曲线 OID `1.2.156.10197.1.301`），私钥 PKCS#8；
  - JWS `alg` 名 `SM2SM3`，由校验方固定。

### SM4-CTR + HMAC-SM3 规范（ADR-0025 的 `alg = 2`）

- **子密钥**：HKDF-SM3(IKM = DEK（或 ADR-0025 的会话子密钥）, salt = 32 个 0 字节, info = `"guling-sm4ctr-hmacsm3-v1"`, L = 48) 拆为两部分：
  - `encKey` = 前 16 字节；
  - `macKey` = 后 32 字节。
- **加密**：
  - 12 字节随机 nonce，初始计数块 = `nonce ‖ 00000001`（大端 32 位计数），SM4-CTR；
  - 单个密文上限 2^32 − 1 块（列上限远小于此）。
- **认证**：
  - `tag = HMAC-SM3(macKey, "guling-sm4ctr-v1" ‖ u64(len(aad)) ‖ aad ‖ u64(len(nonce ‖ ct)) ‖ nonce ‖ ct)`，32 字节；
  - `aad` 为 ADR-0025 的附加数据（含密文头）。
- **解密**：先以 `timingSafeEqual` 校验标签，通过后才解密；标签不符不返回任何明文。
- **使用预算**：与 ADR-0025 相同（随机 nonce，按 DEK 计数）。

### `sm` 下切换的内容

| 用途 | intl | sm |
|---|---|---|
| 服务令牌（JWS） | EdDSA | `SM2SM3` |
| 实例模型凭据 | Transit Ed25519（`glm3_`） | SM2（`glm4_`，`kernel_instances.model_key_alg`），私钥在 `platform/server/model-token-sm2/v<N>` 或密码机；网关公钥在 `platform/model-gateway/model-token-sm2-public` |
| 审计链行哈希 | `sha256` | `sm3`：若存在任何 `sha256` 行，则第一条 `sm3` 行必须是 `audit.alg-switched` |
| 检查点与会话事件摘要 | Ed25519 / SHA-256（`v ≤ 2`） | SM2 / SM3（`v: 3` 加 `hashAlg`；会话事件摘要版本字符串加 `-sm3`）；覆盖规则：检查点的 `audit.alg` 必须等于它覆盖的每一条审计行的 `alg`；SM2 检查点私钥在 `platform/archiver/checkpoint-sm2/v<N>`（只给 archiver）或密码机 |
| DEK 的密钥校验值与派生（ADR-0025） | HKDF-SHA256 | HKDF-SM3（按 DEK 行 `alg`） |
| 列加密 | AES-256-GCM（`alg` 1） | SM4-CTR + HMAC-SM3（`alg` 2） |
| KEK | Transit aes256-gcm96 | `KeyWrapper`：密码机或软件 SM4 KEK（每租户列 KEK 与句柄 KEK 两个，另有只给 server 的指令 HMAC 密钥；见"SM4 的密钥包装"） |
| 句柄 | 方案 1 | 方案按租户首次使用时固定（`tenants.handle_scheme`，由数据库按套件决定）：方案 2 为 HKDF-SM3 + HMAC-SM3，映射加密随 DEK 系列为 `alg = 2`；已固定为方案 1 的租户 HMAC 函数不变 |
| 口令哈希 | scrypt | PBKDF2-HMAC-SM3（600,000 次，与 OWASP 对 PBKDF2-HMAC-SHA256 的建议持平，实测单次 293 ms，预算 P95 ≤ 500 ms；参数编码在哈希串中，可上调）；按存储哈希的前缀选择算法校验，`sm` 下 `scrypt$` 情形另跑一次伪 PBKDF2-SM3 以均衡时间，存量 `scrypt$` 在登录成功后重算 |
| 取证包封装 | scrypt + AES-256-GCM（`package-v1`） | PBKDF2-SM3（固定 100,000 次）+ SM4-CTR + HMAC-SM3（`guling-forensic-package-v2`，清单 `guling-forensic-v2`） |
| Web 会话与内核凭据的存储哈希 | SHA-256（`gws_` / `gls_`） | SM3（`gws2_` / `gls2_`；旧前缀只在切换后 24 小时内接受） |
| OIDC 状态 Cookie 与主体 HMAC（ADR-0021） | AES-256-GCM（`v1.`）/ HMAC-SHA256 | SM4-CTR + HMAC-SM3（`v2.`）/ HMAC-SM3（`members.idp_subject_alg`） |
| 指令内容 HMAC（ADR-0025） | Transit HMAC | HMAC-SM3（独立密钥，只给 server） |

### 切换方向与过渡

- **平台记录** `platform_crypto_suite`（单行）：迁移在已有租户时插入 `intl`；新数据卷在第一个租户之前以 `crypto_suite_init` 写入，已有租户时不能初始化为 `sm`；只允许 `intl → sm`；记录缺失时触发器与服务启动一律拒绝，没有缺省分支。服务启动时核对，server、data-plane、网关每 60 秒复读。
- **单向切换**（`pnpm crypto:switch-sm`，维护窗口，平台服务全部停止）：
  1. **数据库阶段**（所有者的存储过程）：从 `pg_roles` 枚举全部非所有者、非超级用户的登录角色（不含 `guling_bao`，含 `guling_backfill` 等），记录名单并改为 `NOLOGIN` 后提交；过程内复查 `pg_stat_activity`，名单内角色有会话即按名单恢复并中止；一个事务内改平台记录为 `sm`、为每个租户写 `audit.alg-switched`、退役各租户当前 DEK；只对名单中的角色恢复 `LOGIN`。中断时这些角色停留在 `NOLOGIN`，`--resume` 续做。
  2. **OpenBao 阶段**（根令牌仪式）：应用 `sm` 策略集，**收回** Transit 中 Ed25519 模型凭据与检查点密钥的签名能力及租户 KEK 的 `datakey` / `hmac`（保留公钥读取与 `decrypt`）；以 KV `destroy` 销毁 Ed25519 服务令牌私钥；以临时令牌验证。
  3. `crypto_suite_finalize()`；此前 `sm` 服务拒绝启动。
  - 此后以 `intl` 启动任何服务都被拒绝；不支持切回。
- **有限过渡**（只针对仍在运行的运行时实例与浏览器所持凭据）：
  - **服务令牌**：没有双算法窗口——切换时服务已停止、服务角色不能登录，服务令牌不进入内核（ADR-0010），重启后不存在在途 `EdDSA` 令牌。
  - **实例模型凭据与会话 / 内核凭据**：`glm3_`（且实例行 `model_key_alg = 'ed25519'`）、`gls_`、`gws_` 只接受切换前签发、切换后 24 小时内的（数据库时间）；server 在 24 小时内滚动重启全部实例（会话按 2.12 恢复）。
  - **存档数据（不是凭据）**：已有检查点、审计行、密文、句柄按各自的算法标识永远可验证、可解密。
  - **审计链的单向性**：若存在任何 `sha256` 行，则第一条 `sm3` 行必须是 `audit.alg-switched`；第一条 `sm3` 行之后出现 `sha256` 行即为断点。数据库、核心校验与校验工具都检查。
  - **检查点的覆盖规则**：检查点的 `audit.alg` 必须等于它覆盖的每一条审计行的 `alg`，因此覆盖任何 `sm3` 行的检查点必须是 `v: 3`；即使残留旧 Ed25519 私钥，也签不出被接受的、覆盖切换后记录的检查点。

### 非国密的例外（显式清单，交密评确认）

- 存量数据：
  - `sha256` 审计行、Ed25519 / SHA-256 检查点、AES-256-GCM 密文（直到加密擦除）；
  - scrypt 口令哈希（直到用户下次登录）；
  - 方案 1 句柄的 HMAC-SHA256（永久，ADR-0019）。
- OpenBao 自身：
  - 封印与存储加密（AES-GCM）、Shamir；
  - TLS（ECDSA / AES）；
  - AppRole 与令牌。
- 数据库：SCRAM-SHA-256 认证。
- 外部协议：
  - Keycloak / OIDC 的 RS256；
  - S3 SigV4（HMAC-SHA256）；
  - SeaweedFS mTLS 与 JWT；
  - TLS（国密 TLS / TLCP 在 4.6 / 8.2）。
- 随机数：Node CSPRNG（接入密码机后可改由其提供）。
- 非密码用途与协议规定的杂凑（实例路由键、合成数据种子、迁移校验和、runtime-host 的等长比较、S3 校验和、PKCE `S256`）：逐项见规格 021 的原语清单。
- 本节与规格 021 原语清单之外再无例外：ADR-0025 的 KCV 与派生在 `sm` 模式下改用 HKDF-SM3（见上表），不列为例外。

### 已知答案向量

- GB/T 32905-2016 附录 A 示例 1、2（SM3）；
- GB/T 32907-2016 附录 A 示例 1 与百万次迭代示例 2（SM4）；
- GB/T 32918.2-2016 附录 A（SM2 签名，示例曲线、固定随机数）；
- GB/T 32918.5-2017 推荐曲线参数；
- HMAC-SM3、HKDF-SM3、SM4-CTR + HMAC-SM3 与 SM2 推荐曲线签名，由 OpenSSL 命令行生成并入库，作为交叉校验。

`GULING_CRYPTO=sm pnpm test`、`test:contract`、`test:isolation` 与冒烟全部通过，即 4.3c 的完成标准。

## 后果

- 正面：国密算法只引入两个包（`@noble/curves` 与传递依赖 `@noble/hashes`），其 1.x 有独立审计记录；算法切换集中在套件中；存量数据无需迁移；切换方向与过渡期明确。
- 负面 / 代价：
  - 自行实现 SM2 需要单独的安全审查与国标向量。
  - 软件实现不是恒定时间、也不是经认证的密码模块：密评能否通过取决于是否接入密码机（待决问题）。
  - 存量租户句柄是长期例外。
  - 切换后最长 24 小时内，运行中实例与浏览器所持的旧格式凭据仍被接受。
  - 数据库所有者可关闭平台记录与审计链的守护触发器并直接改写平台记录，改写本身不产生审计行；由服务启动与复读核对、`alg-switched` 规则与覆盖规则在检查点与离线校验中暴露（所有者即 R14 的攻击者）。
  - **没有密码机时的密钥降级与能力损失**：`intl` 模式下实例模型凭据、检查点签名与 KEK 是不可导出的 Transit 密钥；`sm` 模式下若不接密码机，这些 SM2 私钥与 SM4 KEK 存于 OpenBao KV，成为服务进程**可以读取**的密钥：被攻破的 server / data-plane / archiver 可以带走密钥而不只是借用；data-plane 能包装列 DEK、server 能自行重新包装（Transit 下都不能）；退役靠销毁。这是没有密码机时国密模式的代价，运维文档、R30 与密评材料如实写明。
  - **密码机接入**：GM/T 0018 SDF 接口通常以厂商原生库提供。选定**进程外代理**（一个只在接入密码机的部署中存在的新组件），不以原生插件进入每个服务（否则每个服务都要登记 `allowBuilds` 构建脚本与厂商原生库）。4.3c 只交付 `CryptoProvider` 端口、软件实现与测试替身；厂商适配器另立步骤。
- 风险：`@noble/curves` 主版本升级改变接口——锁定精确版本并由 Renovate 走常规审查。

## 对既有 ADR 的修订（本 ADR 接受时写入被修订的 ADR）

- **ADR-0016**：
  - `alg` 列的取值增加 `sm3`。国密模式下由触发器经 `public.guling_sm3`（`pgcrypto` 装在专用模式、撤销 PUBLIC 权限）计算，"只有数据库计算"不变；
  - 规则：若存在任何 `sha256` 行，则第一条 `sm3` 行必须是 `audit.alg-switched`；第一条 `sm3` 行之后不得出现 `sha256` 行；`audit.alg-switched` 只能由切换过程写入；
  - 平台记录 `platform_crypto_suite` 缺失时触发器拒绝写入；
  - 链校验与离线校验工具按每行 `alg` 选择算法。
- **ADR-0019**：
  - 句柄方案按租户首次使用时固定（`tenants.handle_scheme`，由数据库按平台套件决定，设置后不可改）；方案 2 = HKDF-SM3 派生的每租户密钥 + HMAC-SM3 句柄，句柄格式不变；映射加密随 ADR-0025 的 DEK 系列（`alg = 2`）；
  - 已固定为方案 1 的租户保持 HMAC-SHA256，作为 NFR-CMP-001 的永久例外；
  - "HMAC 密钥导入 Transit"的选项经评估不采用（规格 021）。
- **ADR-0021**：
  - 国密模式下状态 Cookie 为 `v2.`（SM4-CTR + HMAC-SM3，附加数据 `guling-oidc-state-v2`，密钥由状态密钥经 HKDF-SM3 派生），`v1.` 被拒；
  - 主体 HMAC 为 HMAC-SM3，`members.idp_subject_alg` 记录算法，存量 `sha256` 绑定在下次 SSO 登录成功时改写。
- **ADR-0023**：
  - 检查点 `v: 3`：在 `v: 2` 之上增加 `hashAlg`，只允许 SM3 / SM2 一组；检查点自身哈希按其声明的算法；`audit_checkpoints.hash_alg`、`audit_break_acks.hash_alg`；
  - 覆盖规则：检查点的 `audit.alg` 必须等于它覆盖的每一条审计行的 `alg`（数据库触发器、核心与校验工具三处检查）；
  - 会话事件摘要版本字符串加 `-sm3` 后缀；SM2 检查点签名为 `r ‖ s`，`kid` 与指纹用 SM3(SPKI DER)；审计签名公钥不得等于任何服务令牌公钥（跨算法）；
  - 取证包 `guling-forensic-package-v2`（PBKDF2-SM3 + SM4-CTR + HMAC-SM3）与清单 `guling-forensic-v2`；校验工具仍只用 `node:` 内置模块，SM2 验签以纯 `BigInt` 实现并拒绝无穷远点、非未压缩 SPKI 与非规范 base64url。
- **ADR-0024**：
  - KV 路径（全部在已有服务子树中，版本状态在条目数据中，服务不读 metadata）：`platform/server/kek-sm/columns/*`（server 创建与读取，data-plane 只读）、`platform/server/hmac-sm/instructions/*`（只给 server）、`platform/data-plane/kek-sm/handles/*`（只给 data-plane）、`platform/server/service-token-sm2`、`platform/data-plane/service-token-sm2`、`platform/server/model-token-sm2/*`、`platform/archiver/checkpoint-sm2/*`、`platform/server/audit-public-sm2`；`platform/archiver/peer-public-keys` 增加 SM2 服务令牌公钥；新增网关子树 `platform/model-gateway/*`（只读，存模型凭据 SM2 公钥）；
  - 策略（更具体的路径胜出、能力不合并，因此每条新模式写出完整能力）：server 对 `platform/data/server/kek-sm/columns/+/+` 与 `platform/data/server/hmac-sm/instructions/+/+` 为 `["create", "read"]`；data-plane 对 `platform/data/server/kek-sm/columns/+/+` 为 `["read"]`、对 `platform/data/data-plane/kek-sm/handles/+/+` 为 `["create", "read"]`；网关对 `platform/data/model-gateway/*` 为 `["read"]`；其余新条目落在已有 `platform/data/<服务>/*` 读模式内；公共片段对 metadata / delete / destroy 的拒绝不变；新增 `sm` 策略集（收回 Transit Ed25519 签名与租户 KEK 的 `datakey` / `hmac`），由切换的 OpenBao 阶段以根令牌应用；
  - `ops_model_key_versions()` 改为按 `model_key_alg` 返回；`secrets:retire model-token`（Transit）只看 `ed25519` 实例，`secrets:retire model-token-sm2` 只看 `sm2` 实例；软件 KEK 与 SM2 私钥的退役以 KV `destroy` 销毁旧版本。
- **ADR-0025**：
  - 密文 `alg = 2` = SM4-CTR + HMAC-SM3；DEK 派生（含 KCV）按 DEK 行 `alg` 选择 HKDF-SHA256 或 HKDF-SM3；
  - `alg = 2` 的 DEK 经 `KeyWrapper` / `CryptoProvider` 包装（软件 SM4 KEK 或密码机），包装前缀 `smkek:v<N>:` / `hsm:<适配器>:v<N>:`；`dek_insert` 按平台套件限制 `alg`；
  - 指令 HMAC 在国密模式下为 HMAC-SM3，密钥独立于列 KEK、只给 server。

本 ADR 另须在 **ADR-0020** 的修订记录中加一行：实例模型凭据 `glm4_`（SM2）与切换后 24 小时的 `glm3_` 过渡（不改变 ADR-0020 的决策，只改变凭据格式）。

## 验证方式

- `packages/crypto` 国标向量与互操作测试（OpenSSL 命令行存在时运行，CI 镜像固定提供）：
  - 互操作双向：OpenSSL 签名由本实现验签通过，本实现签名由 OpenSSL（`-pkeyopt distid:1234567812345678`）验签通过；
  - SM2 反例：`r` 或 `s` 为 0 或不小于 `n`、错误的用户标识、不在曲线上或为无穷远点的公钥、把 `s` 换成 `n − s`、DER 尾随字节与非最短编码——全部验签失败；
  - 盲化与费马求逆的单元测试；对冲 `k` 在相同消息与密钥下两次签名不同；固定 `k` 接缝不在包的导出中；
  - 启动自检失败即拒绝启动；
  - SM4-CTR + HMAC-SM3 标签篡改、截断、附加数据改动全部失败。
- 审计链单向性：若存在任何 `sha256` 行，则第一条 `sm3` 行必须是 `audit.alg-switched`；其后的 `sha256` 行被报告为断点；覆盖 `sm3` 行的 `v ≤ 2` 检查点被拒（数据库、核心、校验工具各有测试）。
- 切换：服务角色 `NOLOGIN` 期间连接被拒；`sm` 策略集下 Transit Ed25519 签名被拒；Ed25519 服务令牌私钥已销毁；平台记录缺失时一律拒绝。
- `GULING_CRYPTO=sm` 下全套单元、契约、隔离测试与冒烟（4.3c 规格）；切换的单向性（以 `intl` 启动被拒）与过渡期测试。
- 依赖边界：`@noble/curves` 只允许被 `packages/crypto` 引用（dependency-cruiser 规则）。

## 修订记录

- 2026-11-15 初稿（proposed）。
- 2026-11-15 按安全审查与文档审查修订：
  - **算法规范**：恒定时间如实陈述（BigInt；盲化与费马求逆）；SM2 完整规范（M10）；SM4-CTR + HMAC-SM3 完整规范（M11）。
  - **切换**：单向切换与在用凭据的有限过渡（M12）。
  - **审计链与密钥**：审计链 SM3 在触发器中的做法与替代方案；每租户软件 KEK；PBKDF2 迭代次数。
  - **例外与选项**：非国密例外清单；句柄 HMAC 密钥导入 Transit 的选项交由 4.3c。
  - 对 ADR-0016 的修订文本。
- 2026-11-15 按复审修订（仍为 proposed）：
  - **依赖与密钥位置**：如实写明两个包与审计覆盖的版本；写明 SM2 检查点与模型凭据私钥的位置；无密码机时不可导出密钥降级为服务可读密钥。
  - **SM2 实现约束**：对冲随机数、秘密标量只用 `multiply`、固定 `k` 接缝不导出、严格 DER、用户标识由校验方固定、启动自检、反例与双向互操作测试（M10）。
  - **审计链与密码机**：审计链 `sha256` 回退被拒（M12）；GM/T 0018 原生插件与 `allowBuilds` 的冲突（L7）。
  - **例外清单**：KCV 与会话子密钥在 `sm` 模式下改用国密原语。
- 2026-11-15 规格 021 起草时的实测与修订（仍为 proposed；接受时并入正文）：
  - **实测补充**（Node 24.12.0 / OpenSSL 3.5.4，原型在仓库之外）：
    - `generateKeyPairSync('ec', { namedCurve: 'SM2' })` 得到 `ec` 类型密钥，`crypto.sign('sm3', …)` 实为 SM2 曲线上的 ECDSA，OpenSSL 以默认标识、空标识、不设标识三种方式验签均失败——确认"Node 内置不可用"；Node 不能导出 SM2 的 JWK，只能从 PKCS#8 / SPKI DER 取标量与点。
    - 以 `@noble/curves` 2.4.0 + Node SM3 的原型复现 GB/T 32918.2 附录 A 示例曲线的 `Z_A`、`e`、`r`、`s`，以及推荐曲线示例（默认标识、`message digest`）的 `r`、`s`；与 OpenSSL 3.5.9 双向互操作通过。签名约 0.4 ms，已知公钥预计算后验签约 0.55 ms（M2 Pro）。
    - `pgvector/pgvector:0.8.1-pg17`（OpenSSL 3.0.18）的 `pgcrypto` 中 `digest('abc', 'sm3')` 与 GB/T 32905 一致：**审计链 SM3 采用方案 1（触发器内计算）**，ADR-0016 的"只有数据库计算"不变；检查点、断点确认的哈希与会话事件根的数据库校验同样按新列 `hash_alg` 计算。
    - OpenBao 2.4.4 Transit：`sm2` / `sm4` / `sm4-gcm` 密钥类型、HMAC `sm3`、签名 `hash_algorithm=sm3` 均被拒（实测），与"OpenBao Transit 不支持任何国密算法"一致。
    - PBKDF2-SM3 600,000 次单次 293 ms（同机 PBKDF2-SHA256 67 ms、scrypt 68 ms）。
  - **切换与过渡**：切换在平台服务全部停止时以一个数据库事务完成（`pnpm crypto:switch-sm`），因此**删除服务令牌 300 秒双算法窗口**（服务令牌不进入内核，重启后没有在途令牌）。过渡只针对运行中的实例与浏览器持有的凭据：`glm3_`（且实例行 `model_key_alg = 'ed25519'`）、`gls_`、`gws_`，只接受切换前签发、切换后 24 小时内的；窗口以数据库时间判定。
  - **软件 SM4 KEK 为每租户两个**：`platform/kek-sm/columns/<租户 id>` 与 `platform/kek-sm/handles/<租户 id>`，权限与 ADR-0025 / 规格 020 的两个 Transit KEK 一一对应（server 不能读句柄 KEK），代替"每租户一个"。
  - **SM2 编码与用户标识**：全部存储与传输格式中签名为 `r ‖ s`（64 字节；检查点 `signature` 列约束不变），DER 只用于 OpenSSL 互操作，代替"存储与互操作为 DER"；三种用途都用 GM/T 0009 默认标识 `1234567812345678`（按用途写为套件常量，仍由校验方固定），便于第三方以默认参数验签检查点。SM2 公钥指纹与 `kid` 用 SM3(SPKI DER)。
  - **口令**：PBKDF2-SM3 保持 600,000 次（与 OWASP 对 PBKDF2-HMAC-SHA256 的建议持平），删除"以单次约 100 ms 为目标"（约需降到 200,000 次）；预算单次 P95 ≤ 500 ms；过渡期间每次校验执行一次 scrypt 与一次 PBKDF2-SM3（一者为伪哈希），避免借时间区分账户状态。PBKDF2 非内存困难，强度损失记入 R10。
  - **格式标识定稿**：检查点 `v: 3`（新增 `hashAlg`，只允许 SM3 / SM2 一组）；会话事件摘要版本字符串加 `-sm3` 后缀；取证包 `guling-forensic-package-v2`（PBKDF2-SM3 固定 100,000 次 + SM4-CTR + HMAC-SM3）与清单 `guling-forensic-v2`（`algorithms` 为列表）；实例模型凭据 `glm4_`；会话 / 内核凭据前缀 `gws2_` / `gls2_`；OIDC 状态 Cookie `v2.` 与 `members.idp_subject_alg`；DEK 包装前缀 `smkek:v<N>:` / `hsm:<适配器>:v<N>:`。
  - **离线校验工具**：仍只用 `node:` 内置模块；SM3 / SM4 / PBKDF2-SM3 用 `node:crypto`，SM2 验签在工具内以纯 `BigInt` 实现（只处理公开数据，原型约 1.24 ms / 次），与 `packages/crypto` 的实现以向量比对。
  - **句柄**：方案按租户首次使用时固定（`tenants.handle_scheme`，由数据库按套件决定）；句柄 HMAC 密钥导入 Transit **本步不采用**（只覆盖方案 1 租户、Transit 不支持 HMAC-SM3、每次调用一次 Transit 往返超出规格 020 的 `handles` 场景预算）。
  - **密码机**：选**进程外代理**（不以原生插件进入每个服务）；4.3c 只交付 `CryptoProvider` 端口、软件实现与测试替身，厂商适配器另立步骤。
- 2026-11-15 按规格 021 的安全审查（3 高、5 中、3 低）与文档审查（6 项）修订，正文已同步（仍为 proposed）：
  - **正文与上一条修订对齐**：KEK 段、SM2 编码与用户标识、切换与过渡段、`sm` 下切换内容表、后果中的密码机二选一已按修订改写；上一条中的 KV 路径 `platform/kek-sm/<purpose>/<租户 id>` 作废，以本条为准。
  - **H1 旧密钥**：切换的 OpenBao 阶段以根令牌应用 `sm` 策略集，收回 Transit Ed25519 模型凭据与检查点密钥的签名能力及租户 KEK 的 `datakey` / `hmac`（保留公钥读取与 `decrypt`），以 KV `destroy` 销毁 Ed25519 服务令牌私钥；`crypto_suite_finalize` 之前 `sm` 服务拒绝启动；新增检查点覆盖规则（`audit.alg` 必须等于覆盖的每一条审计行）。
  - **H2 KV 与能力**：按版本分路径、状态在条目数据中、全部在已有服务子树中、服务不读 metadata；退役以 `destroy` 销毁；指令 HMAC 密钥独立且只给 server；data-plane 对列 KEK 只读；删除"权限一一对应"的表述，逐项写明能力损失。
  - **H3 平台记录**：迁移在有租户时插入 `intl`；已有租户时不能初始化为 `sm`；记录缺失一律拒绝。
  - **中、低**：`alg-switched` 规则统一为"若存在任何 `sha256` 行，则第一条 `sm3` 行必须是 `audit.alg-switched`"；切换过程以 `NOLOGIN` 锁定服务角色并在过程内复查连接；网关也每 60 秒复读；所有者可关闭守护触发器、平台记录改写无审计记入后果；`pgcrypto` 专用模式；SM4 时序"未评估"。
  - **`amends`** 增加 ADR-0019、ADR-0021、ADR-0023、ADR-0024、ADR-0025，各有修订文本；`related` 增加 ADR-0010、ADR-0020、ADR-0021；ADR-0020 的修订记录行列为同步项。
- 2026-11-15 按规格 021 复审修订（安全：通过，以 N1、N2 为条件；文档：2 项）：
  - **口令**：第二条修订记录中"过渡期间每次校验执行一次 scrypt 与一次 PBKDF2-SM3（一者为伪哈希）"的"双重校验"表述作废，改为：按存储哈希的前缀选择算法校验，`scrypt$` 情形另跑一次伪 PBKDF2-SM3（结果丢弃）只为时间均衡，不存在、scrypt 与 PBKDF2-SM3 三种账户各恰好一次 PBKDF2-SM3；没有结束条件。
  - **策略**：ADR-0024 修订中的每条新模式写出完整能力（`["create", "read"]` / `["read"]`）。
  - **切换锁定**：从 `pg_roles` 枚举全部非所有者登录角色（不含 `guling_bao`），只恢复被改动的角色。
  - **轮换**：`v<N+1>` 已存在即中止告警。
  - **接口**：`GET /api/admin/crypto` 的提供方与软件 KEK 字段只返回给平台管理员。

- 2026-11-22 步骤 4.3c 第一部分实施（规格 021 2026-11-21 修订；本 ADR 已为 accepted，决策不变）：迁移改号为 0032 与 0033；第一部分交付 `CryptoSuite` 抽象、SM 原语与格式、`CryptoProvider` 端口与软件提供方、句柄方案 2、凭据与口令的国密路径与离线校验工具，并把阶段 9 的密码用途登记到套件（规格 021 设计表 A，A1–A27），`GULING_CRYPTO=sm` 在每个服务读取密钥与监听之前拒绝（`crypto.sm-not-enabled`）；"对既有 ADR 的修订"已以"补充（2026-11-22，ADR-0026，步骤 4.3c 第一部分）"写入 ADR-0016、ADR-0019、ADR-0021、ADR-0023、ADR-0024、ADR-0025，ADR-0020 增加 `glm4_` 修订。第二部分（单向切换、`sm` 全套测试、性能、合规对照）并入路线图 8.2。
