---
status: approved (autonomous, 2026-11-15)
spec: 021-national-crypto-mode
requirements: [NFR-CMP-001, REQ-OPS-004, REQ-AUD-003, NFR-SEC-002, NFR-SEC-003, NFR-SEC-005, NFR-PERF-001, NFR-PERF-002]
roadmap-step: 4.3c（见 docs/06-roadmap/step-4.3-split.md）
---

# 国密模式 `GULING_CRYPTO=sm`：算法套件、SM2 实现、各用途切换、单向切换与过渡、审计链 SM3、句柄方案 2、离线校验工具双模式

## 目标

- NFR-CMP-001：国密模式下签名用 SM2、杂凑用 SM3、对称加密用 SM4，**古灵自身的每一处密码应用**都切换或列入显式例外清单；以 `GULING_CRYPTO=sm` 运行全套单元、契约、隔离测试与冒烟全部通过（路线图 4.3 原完成标准，拆分后为 4.3c 的完成标准）。
- REQ-OPS-004 第三部分"支持国密算法切换"：部署级、安装时选定或以一次维护窗口单向切换；切换后存量数据按各自的算法标识永远可验证、可解密，不改写历史；切换后旧算法的**签名能力**被收回（只保留验证与解密）。
- 决策依据 [ADR-0026](../../docs/02-architecture/adr/0026-national-crypto-mode.md)（accepted，已按规格 021 的实测与两轮审查修订正文；对其他 ADR 的修订写在 ADR-0026 的"对既有 ADR 的修订"一节，并已作为 2026-11-16 的补充写入被修订的六个 ADR，只属于切换的部分标为第二部分）。
- 规格 018 / ADR-0023 的推迟项：SM2 / SM3 检查点、校验工具双模式。
- 规格 012 / ADR-0019 的推迟项：句柄方案 2、存量租户例外、句柄 HMAC 密钥导入 Transit 的评估（结论：本步不采用，理由见设计）。
- 规格 020 的推迟项：密文 `alg = 2`、SM4 DEK 的密钥包装（`KeyWrapper` 端口）、删除 `LegacyHandleOpener` 与句柄回填子命令。

**硬前置**：

- 步骤 4.3a（[规格 019](../019-openbao-secrets-db-roles/spec.md)，迁移 `0018_service_roles.sql`）已合入。
- 步骤 4.3b（[规格 020](../020-envelope-encryption/spec.md)，迁移 `0019_envelope_encryption.sql`、`0020_drop_plaintext.sql`）已合入，**存量明文为零**。
- 本规格与设计已批准；ADR-0026 为 accepted，其"对既有 ADR 的修订"已写入被修订的六个 ADR：ADR-0016、ADR-0019、ADR-0021、ADR-0023、ADR-0024、ADR-0025（与 tasks.md 的前置一致）。

本规格的迁移：`0021_national_crypto.sql`。

## 用户故事

- 作为医院信息科负责人，我要求部署为国密模式后，古灵对审计、凭据、口令、业务数据所做的签名、杂凑与加密都使用国密算法，并能拿到一份逐项对照与例外清单交密评机构。
- 作为审计员：
  - 我要求切换前后的审计链、检查点与取证包都能用同一个离线校验工具校验，校验不需要任何密钥，也不需要联网；
  - 我要求切换之后任何人都不能悄悄把某一段链退回 SHA-256，或用仍然存在的 Ed25519 密钥伪造覆盖切换后记录的检查点。
- 作为平台安全审查者：
  - 我要求自行实现的 SM2 以国标示例和 OpenSSL 双向互操作证明正确，任何算法不符都拒绝，不回退到另一种算法；
  - 我要求软件实现与密钥存放带来的能力损失被逐项写明，不夸大为"经认证的密码模块"或"与 Transit 等价"。
- 作为运维人员：
  - 我可以在新装时直接选国密模式，或在一个维护窗口内把已有国际算法部署单向切换为国密模式；
  - 切换失败时部署确定地停留在切换前的状态或可以续做，切换期间服务角色无法登录，切换成功后误以国际模式启动的服务会拒绝启动。

## 验收标准

- AC1 套件与模式选择（NFR-CMP-001、NFR-SEC-003）：
  - **套件**：`packages/crypto` 提供 `CryptoSuite`，两个实例 `intl` 与 `sm`；业务代码只经套件取得哈希、HMAC、KDF、认证加密、签名、口令哈希与各凭据格式，按套件**能力**分支（例如 `suite.checkpointVersion`、`suite.columnAlg`、`suite.handleScheme`），不比较套件名称。
  - **选择**：环境变量 `GULING_CRYPTO`，取值只能是 `intl`（缺省）或 `sm`，其他值拒绝启动。
  - **平台记录** `platform_crypto_suite`（单行，迁移 0021）：
    - 迁移 0021 在**已有任何租户**时插入 `intl`；没有租户（新数据卷）时不插入；
    - `crypto_suite_init(p)`：表为空时插入；`p = 'sm'` 且已有租户即拒绝；已有一行且相同为空操作，不同即报错；
    - `pnpm stack:up` 在迁移之后、第一个租户创建之前调用 `crypto_suite_init(<GULING_CRYPTO>)`；
    - 只允许 `intl → sm`；`sm → intl`、删除与截断一律被数据库拒绝；
    - **行不存在时一律拒绝**：审计触发器、检查点与确认触发器、`dek_insert`、`handle_scheme_pin`、租户插入与服务启动都报错，不退回 `sha256` 或任何缺省值。
  - **启动核对**：server、data-plane、模型网关、archiver、迁移工具与运维命令启动时读取平台记录，记录不存在、与 `GULING_CRYPTO` 不一致、或 `sm` 而 `finalized_at` 为空（AC12）即拒绝启动（`crypto-suite-mismatch`，日志写明两边的值）。server、data-plane 与模型网关运行中每 60 秒复读一次，不一致即告警退出。连接器在 `sm` 下只接受 `SM2SM3` 服务令牌（AC11）；runtime-host 不涉及套件（设计"原语清单"）。
  - **启动自检**：`sm` 模式下每个使用套件的进程启动时运行已知答案自检（SM3、SM4、HMAC-SM3、HKDF-SM3、SM4-CTR + HMAC-SM3、SM2 示例曲线验签、推荐曲线一次签名—验签往返）；server 另以数据库执行 `guling_sm3('abc')` 核对 GB/T 32905 示例。任一失败即拒绝启动。
  - **源码约束**：测试扫描 `apps/`、`packages/`、`tools/` 的源文件，`createHash` / `createHmac` / `createCipheriv` / `hkdf` / `pbkdf2` / `scrypt` / `sign` / `verify` 只出现在 `packages/crypto/src` 与设计"原语清单"中列为例外的文件；新增调用点即测试失败。
  - 测试：未知取值拒绝；环境与平台记录不一致的组合；记录缺失时各触发器与启动都拒绝；已有租户时 `crypto_suite_init('sm')` 被拒；迁移在有租户 / 无租户两种数据卷上的结果；`sm → intl` 被拒；网关 60 秒复读；自检任一向量被篡改即拒绝启动；源码扫描。
- AC2 SM2（GB/T 32918.1–.5、GM/T 0009；ADR-0026 的规范）：
  - **实现**：在 `@noble/curves`（2.4.0，精确版本）的通用短 Weierstrass 曲线运算之上实现，规范按 ADR-0026 "SM2 规范"：推荐曲线参数、`Z_A` 与 `e`、`d ∈ [1, n − 2]`、对冲随机数 `k`、盲化求逆、验签步骤、公钥校验、秘密标量只用 `multiply`。
  - **用户标识**：全部用途使用 GM/T 0009 默认标识 `1234567812345678`，按用途写为套件常量，从不取自令牌、请求或包内任何输入。
  - **编码**：签名在全部存储与传输格式中为 `r ‖ s`（各 32 字节大端，共 64 字节）；DER 只用于与 OpenSSL 互操作的测试与文档，其解码器严格。公钥 SPKI（`id-ecPublicKey` + 曲线 OID `1.2.156.10197.1.301`，65 字节未压缩点），私钥 PKCS#8。
  - **已知答案向量**：GB/T 32918.2-2016 附录 A 示例曲线（`Z_A`、`e`、`r`、`s`）；推荐曲线、默认标识、`message digest`、固定 `d` 与 `k` 的示例（`r = F5A03B06…EEE720B3`、`s = B1B6AA29…85BBC1AA`，出处在 T001 核对，找不到国标出处则改称"OpenSSL 交叉向量"）；推荐曲线基点与 `createECDH('SM2')` 一致。
  - **互操作**（OpenSSL ≥ 3.0 命令行，CI 镜像固定提供；本地缺少时跳过，CI 中缺少即失败）：双向各 20 组随机消息与密钥，OpenSSL 使用 `-pkeyopt distid:1234567812345678`。
  - **反例**：`r` 或 `s` 为 0 或不小于 `n`；`r + s = n`；错误的用户标识；不在曲线上、坐标越界或为无穷远点的公钥；`s` 换成 `n − s`；签名长度不是 64；DER 尾随字节与非最短编码——全部验签失败。
  - **其他**：对冲 `k`（同一消息两次签名不同）；固定 `k` 的测试接缝不在 `index.ts` 的导出中；私钥落在 `[1, n − 2]`；Node 生成的 SM2 PEM 能被读入。
- AC3 对称原语与认证加密（GB/T 32905、GB/T 32907、GB/T 15852.2、GB/T 17964）：
  - SM3：GB/T 32905-2016 示例 1、2。SM4：GB/T 32907-2016 示例 1 与百万次迭代示例 2。
  - HMAC-SM3、HKDF-SM3、PBKDF2-SM3、SM4-CTR：OpenSSL 命令行生成的交叉向量（生成命令写在测试注释中）。
  - **SM4-CTR + HMAC-SM3**（`aead2`，ADR-0026 规范）：子密钥 `HKDF-SM3(IKM, 32 个 0 字节, "guling-sm4ctr-hmacsm3-v1", 48)` → `encKey`（16）‖ `macKey`（32）；12 字节随机 nonce，初始计数块 `nonce ‖ 00000001`；`tag = HMAC-SM3(macKey, "guling-sm4ctr-v1" ‖ u64(len(aad)) ‖ aad ‖ u64(len(nonce ‖ ct)) ‖ nonce ‖ ct)`，32 字节；先以 `timingSafeEqual` 校验标签再解密。
  - 测试：向量；改动 nonce、密文任一字节、标签、附加数据、长度前缀，截断与追加，一律失败且不返回任何明文。
- AC4 原语清单逐项切换：设计"原语清单"的每一行在 `sm` 模式下使用所列国密算法或属于所列例外；每一行有对应测试（测试名以 `NFR-CMP-001 原语清单：<用途>` 开头，`intl` 与 `sm` 各断言一次）。
- AC5 存储格式中的算法标识，失败即拒绝（NFR-SEC-003）：
  - 每一种持久化或跨进程的格式都带算法标识（设计"算法标识"表）。
  - **选择算法的只有数据自带的标识**，且须落在校验方按套件与切换状态确定的允许集合内；缺失、未知、不在允许集合、与关联记录不符，一律拒绝；**从不**以另一种算法重试。
  - **单调性与覆盖**：
    - 同一租户的审计链中，**若存在任何 `sha256` 行，则第一条 `sm3` 行必须是 `audit.alg-switched`**；第一条 `sm3` 行之后出现 `sha256` 行即为断点；
    - 检查点 `v` 不下降；
    - **覆盖规则**：检查点的 `audit.alg` 必须等于它覆盖的每一条审计行（序号在上一检查点 `audit.seq` 之后、本检查点 `audit.seq` 及之前）的 `alg`；不覆盖新行时等于链头行的 `alg`；因此覆盖任何 `sm3` 行的检查点必须是 `v: 3`；
    - `sm` 套件下数据库拒绝新建 `alg = 1` 的 DEK、`v < 3` 的检查点、`hash_alg = 'sha256'` 的检查点与确认。
  - `intl` 模式下全部存储格式与 4.3b 相同（新增列取缺省值），旧版本工具与测试结果不变。
  - 测试：逐格式篡改标识均被拒；"失败后不改用另一算法"以计数桩断言只调用了一次底层原语；覆盖规则在核心、数据库触发器与校验工具三处各有正反例。
- AC6 审计链 SM3（REQ-AUD-003）：
  - 迁移 0021 把 `pgcrypto` 安装在专用模式 `pgcrypto`（撤销 PUBLIC 对该模式及其函数的权限），触发器经所有者的 `public.guling_sm3(bytea)`（security definer，只计算 SM3）调用；`audit_events.alg` 允许 `sm3`。
  - 触发器在租户咨询锁下：链头为 `sm3` 行，或套件为 `sm` 且链头为空（新租户）→ `sm3`；套件为 `sm` 而链头为 `sha256` → 只接受切换过程插入的 `audit.alg-switched`（该租户第一条 `sm3` 行），其他插入报错；套件为 `intl` → `sha256`；平台记录不存在 → 报错。
  - 行哈希输入格式不变（算法名本身在输入中），只换哈希函数；哈希仍只由数据库计算。
  - `audit.alg-switched` 只能由切换过程写入（审计守护拒绝服务角色插入该类型）。
  - 核心链校验与离线校验工具按每行 `alg` 选择算法，并执行 AC5 的规则（措辞相同）。
  - 测试（隔离）：新租户首行为 `sm3`；切换后同一租户的行衔接；服务角色无法插入 `alg-switched`；`sm` 套件下非切换行不能接在 `sha256` 链头之后；核心校验与校验工具结论相同；篡改一行的 `alg` 即哈希不符；PUBLIC 不能执行 `pgcrypto` 的函数。
- AC7 检查点 `v: 3`、会话事件摘要 SM3、SM2 检查点签名（NFR-SEC-005）：
  - `sm` 套件下 archiver 写 `v: 3`：`v: 2` 的全部字段加 `hashAlg: "sm3"`；`audit.alg`、`sessionEvents.alg` 为 `sm3`，`sig.alg` 为 `SM2`；`v: 3` 只允许这一组取值。
  - 检查点自身的哈希用该检查点声明的 `hashAlg`（`v ≤ 2` 为 SHA-256）；`audit_checkpoints.hash_alg` 与正文一致。
  - **覆盖规则**（AC5）由 `audit_checkpoints` 的触发器、`packages/core` 与校验工具各自检查。
  - 会话事件行哈希、叶子与根在 `sessionEvents.alg = "sm3"` 时使用 SM3 与 `guling-sessev-v2-sm3`、`guling-sessev-leaf-v1-sm3`、`guling-sessev-root-v1-sm3`；根校验触发器按 `hash_alg`；清理前的重算按每段所属检查点的算法。
  - 签名：SM2、默认用户标识、`r ‖ s`（base64url 86 字符，列约束不变）；`kid` 为 SM3(SPKI DER) 的前 16 个十六进制字符，指纹为完整 SM3。私钥在 `platform/archiver/checkpoint-sm2/v<N>`（只给 archiver）或经 `CryptoProvider` 的密码机。
  - `CheckpointKeyring` 接受 Ed25519 与 SM2 公钥；审计签名公钥不得等于任何服务令牌公钥，**跨算法**检查：archiver 的 `platform/archiver/peer-public-keys` 增加 server 与 data-plane 的 SM2 服务令牌公钥。
  - `audit_break_acks.hash_alg` 同理。
  - **控制台**：审计页归档面板的公钥指纹列表显示算法与指纹算法（接口见设计）。
  - 已知答案向量：`archive-kat.ts` 与 `tools/forensics/test/kat.json` 各增加 SM3 行哈希、叶子、根与一份 `v: 3` 正文，两边相同。
- AC8 取证包与离线校验工具（REQ-AUD-003）：
  - `sm` 套件下导出的包：外层头 `guling-forensic-package-v2`、`kdf: "pbkdf2-sm3"`（固定 100,000 次；口令为 130 位随机串）、`cipher: "sm4-ctr-hmac-sm3"`，头为附加数据；清单 `guling-forensic-v2`，`algorithms` 为包内实际出现的算法**列表**。`intl` 套件下格式不变（v1）。
  - **校验工具** `tools/forensics/src/verify.ts`：
    - 仍为单文件、只引用 `node:` 内置模块；SM3、SM4-CTR、HMAC-SM3、PBKDF2-SM3 用 `node:crypto`；
    - SM2 验签以 `BigInt` 实现（只处理公开数据），并且：`s·G + t·P_A` 为无穷远点即拒绝；Jacobian 加点正确处理"两点相同"（转为倍点）与"互为相反数"（得无穷远点）；SPKI 必须是曲线 OID 为 SM2、子公钥恰为 65 字节且以 `0x04` 开头的未压缩点（压缩与混合格式拒绝），点须在曲线上、坐标 < p、不是无穷远点；签名与包内全部 base64url 字段须为规范编码（解码后重新编码逐字节相等）；
    - 同时校验 v1 包、v2 包与跨越切换点的包；执行 AC5 的单调性与覆盖规则；
    - 运行时缺少 SM3 或 SM4-CTR 而包需要它们时退出码 2；旧版工具遇到 v2 包以退出码 2 拒绝；
    - `--trust` 接受两种指纹，摘要中标明指纹算法。
  - 测试：三种包各自通过；规格 018 的全部篡改用例在 v2 包上重做；跨切换点后插入 `sha256` 行、把 v3 改回 v2、**切换后以 Ed25519 签名的 v2 检查点覆盖 `sm3` 行**、把 SM2 公钥记录的 `alg` 改为 `Ed25519` 均被发现；SM2 验签特例与反例向量：`P = G`、`P = −G`（加点的"两点相同"与"互为相反数"分支）、结果为无穷远点的构造签名、压缩与混合 SPKI、非规范 base64url；子进程在临时目录单独复制该文件运行；工具中的 SM2 与 `packages/crypto` 在 200 组随机向量与全部国标 / 互操作向量上结论一致。
- AC9 列加密 `alg = 2` 与密钥包装（REQ-OPS-004）：
  - `sm` 套件下新 DEK 为 `alg = 2`：32 字节 CSPRNG；规格 020 的全部派生改用 HKDF-SM3（`info` 不变）；列密文用 `aead2`，固定开销 50 字节（约束不变）。
  - 已有 `alg = 1` 的 DEK 照常解密；切换时退役每个租户两个系列的当前版本；`dek_insert` 在 `sm` 下拒绝 `alg = 1`、在 `intl` 下拒绝 `alg = 2`。
  - **`KeyWrapper` 端口**的软件实现（`SoftSmProvider`）：
    - KV 布局全部在规格 019 已有的各服务子树中，**按版本分路径**，版本状态（当前版本、最低可解密版本、在用版本）写在同一子树的 `state` 条目的数据中，服务不读取任何 `platform/metadata/*`：
      - 列 KEK：`platform/server/kek-sm/columns/<租户 id>/{state, v<N>}`——server 创建与读取；data-plane **只读**（不能写入或创建，测试）；
      - 指令 HMAC 密钥：`platform/server/hmac-sm/instructions/<租户 id>/{state, v<N>}`——只有 server 可读，data-plane 读取被拒（测试），因此 data-plane 不能伪造 `hmacSm3`；
      - 句柄 KEK：`platform/data-plane/kek-sm/handles/<租户 id>/{state, v<N>}`——data-plane 创建与读取；server 无任何能力（规格 020 的句柄性质保留）。
    - 包装为 `aead2`（KEK 经 HKDF-SM3 派生子密钥），附加数据绑定租户与系列；文本 `smkek:v<N>:<base64>`。
    - **轮换**：写 `v<N+1>` 前若该路径已存在，视为篡改：中止、不更新 `state`、告警（测试）。
    - **退役即销毁**：`pnpm secrets:retire tenant-kek-sm` 在规格 020 的前置条件满足后更新 `state` 并以 KV v2 `destroy` 销毁旧版本路径的全部 KV 版本；测试断言退役版本的读取返回已销毁、无数据。
    - **相对规格 020（Transit）的能力损失**（设计与 R30 逐项写明）：密钥可被带走；data-plane 能以列 KEK 包装新的列 DEK（Transit 下只有 `decrypt`；数据库仍只允许 `guling_app` 登记列 DEK）；server 能自行重新包装列 DEK（Transit 下 `rewrap` 只有运维；数据库仍只允许所有者改写包装）。
    - 指令 HMAC 在 `sm` 下为 HMAC-SM3，审计字段 `hmacSm3`。
    - **闸门**：软件 KEK 须显式 `GULING_ALLOW_SOFT_SM_KEK=1`，启动告警；`NODE_ENV=production` 时拒绝，除非同时 `GULING_ACCEPT_SOFT_SM_KEK_RISK=1`。
    - **密码机**：`CryptoProvider` 端口与进程外代理协议；本步交付端口、软件实现与测试替身，不交付厂商适配器。
  - 测试：`alg = 2` 篡改矩阵；跨租户、跨系列粘贴包装文本失败；KV 已存在的版本路径不能被 server / data-plane 覆盖（T001 实测语义）；上述各读写允许与拒绝；退役销毁；闸门三种组合；测试替身通过同一组端口契约测试。
- AC10 句柄方案 2：
  - 方案按租户**首次使用时**固定：`tenants.handle_scheme`（可空、设置后不可改），data-plane 首次为该租户创建句柄时调用 `handle_scheme_pin()`，取值由数据库按平台套件决定（`intl` → 1，`sm` → 2）。
  - 方案 2：每租户 HMAC 密钥 = HKDF-SM3(主密钥, 小写租户 id, `guling-handle-hmac-v2:<租户 id>`, 32)，句柄 = `h_` + HMAC-SM3(`namespace \0 id`) 的前 20 个 base32 字符；主密钥指纹以 HMAC-SM3 登记为方案 2 行。
  - 已固定为方案 1 的租户保持 HMAC-SHA256（显式例外）；其映射的加密随 DEK 系列改为 `alg = 2`。
  - 删除 `LegacyHandleOpener` 与句柄回填子命令。
  - 测试：同一主密钥下两方案句柄不同；切换前已有句柄的租户句柄不变；切换前没有句柄的租户为方案 2；`handle_scheme` 不可改；server 不能调用 `handle_scheme_pin`。
- AC11 凭据与口令（NFR-SEC-002）：
  - **服务令牌**：JWS `alg: "SM2SM3"`，签名 `r ‖ s`；校验方固定算法，`sm` 下不接受 `EdDSA`。`mcp-kit` 的连接器校验器支持 `SM2SM3`，连接器以 `GULING_CRYPTO` 选择。
  - **实例模型凭据**：`glm4_<实例 id>.<b64url(模型列表)>.<版本>.<b64url(r ‖ s)>`，签名对象 `guling-model-token-v4\0<id>\0<list>`；私钥在 `platform/server/model-token-sm2/v<N>` 或密码机；网关的公钥来自 `platform/model-gateway/model-token-sm2-public`；`kernel_instances.model_key_alg` 记录实例所用算法，网关要求凭据前缀与该列一致。
  - **会话与内核凭据的存储哈希**：`sm` 下新签发的 Web 会话令牌前缀 `gws2_`、内核会话凭据前缀 `gls2_`，存储 SM3；旧前缀 `gws_` / `gls_` 只在切换后 24 小时内、且对应行签发于切换之前时接受（SHA-256），之后拒绝；按前缀选择算法。
  - **口令**：按存储哈希的**前缀**选择算法校验（`scrypt$…` 用 scrypt，`pbkdf2-sm3$…` 用 PBKDF2-HMAC-SM3）；`sm` 下登录成功且存储为 `scrypt$` 时重算为 `pbkdf2-sm3$600000$…`；未知前缀校验为假。**时间均衡**（`sm`）：不存在的账户对伪 PBKDF2-SM3 哈希校验一次；`scrypt$` 账户校验 scrypt 后另对伪 PBKDF2-SM3 哈希执行一次（结果丢弃）；因此三种情形各恰好一次 PBKDF2-SM3。运维查询 `pnpm crypto:legacy-report` 报告剩余 `scrypt$` 数量。
  - **OIDC**：状态 Cookie `v2.`（`aead2`，附加数据 `guling-oidc-state-v2`，密钥由状态密钥经 HKDF-SM3 派生），`v1.` 在 `sm` 下拒绝；主体 HMAC 为 HMAC-SM3，`members.idp_subject_alg` 记录算法，存量绑定在下次 SSO 登录成功时改写为 `sm3`。
  - 测试：每种凭据的篡改、旧格式在窗口内外、前缀与行算法不符；口令按前缀分派、存量 scrypt 登录后改写、未知前缀为假、不存在 / scrypt / PBKDF2-SM3 三种账户的 KDF 工作量相同（计数桩）；`v1.` Cookie 被拒；SSO 存量绑定改写。
- AC12 单向切换与过渡（REQ-OPS-004）：
  - **命令** `pnpm crypto:switch-sm`（所有者连接 + OpenBao 根令牌仪式，维护窗口内）：
    1. **前置检查**（任一不满足即拒绝，不做任何改动）：0020 已执行；平台套件为 `intl`；没有服务角色的数据库连接；`sm` 所需密钥已在 OpenBao 中就绪；数据库 SM3 自检通过；archiver 已为每个租户写出覆盖到当前的最后一个 `v ≤ 2` 检查点。
    2. **数据库阶段**：`call ops_crypto_switch_to_sm()`（含事务控制的存储过程）：从 `pg_roles` 枚举全部登录角色中除执行者（所有者）、超级用户与 `guling_bao` 之外的角色（含规格 020 的 `guling_backfill`，若仍存在），记录名单并改为 `NOLOGIN` 后提交；在过程内**再次**检查 `pg_stat_activity`，存在名单内角色的会话即按名单恢复 `LOGIN` 并报错；然后在一个事务中改平台记录为 `sm`、记录切换时间、为每个租户插入 `audit.alg-switched`、退役每个租户两个系列的当前 DEK；最后只对名单中的角色恢复 `LOGIN`。切换事务失败即回滚并按名单恢复；进程中断时这些角色停留在 `NOLOGIN`（拒绝即安全），`--resume` 续做。
    3. **OpenBao 阶段**（根令牌）：应用 `sm` 策略集，收回 server 对 `transit/sign/guling-model-token`、archiver 对 `transit/sign/guling-audit-checkpoint` 的签名能力，以及对租户 KEK 的 `datakey` / `hmac`（保留读取公钥与 `decrypt`）；以 KV v2 `destroy` 销毁 server 与 data-plane 的 Ed25519 服务令牌私钥的全部版本；以按策略签发的临时令牌验证签名被拒、私钥读取无数据。
    4. `select crypto_suite_finalize()` 写 `finalized_at`；此前 `sm` 服务拒绝启动。之后以 `GULING_CRYPTO=sm` 启动全部服务与连接器。
  - **过渡**（只针对仍在运行的运行时实例与浏览器所持凭据）：网关接受 `glm3_` 的条件为当前（数据库）时间早于切换后 24 小时且实例行 `model_key_alg = 'ed25519'`；server 在 24 小时内滚动重启全部实例；`gls_` / `gws_` 见 AC11；24 小时后旧格式一律拒绝（`legacy-token`）。
  - **单向**：切换后以 `intl` 启动任何服务被拒；不支持切回。
  - 测试：前置检查逐项失败；锁定名单来自 `pg_roles`（含 `guling_backfill`、不含 `guling_bao` 与所有者），切换前已为 `NOLOGIN` 的角色在恢复后仍为 `NOLOGIN`；切换中途有服务角色连接（被 `NOLOGIN` 拒绝；切换前已建立的会话使过程恢复 `LOGIN` 并报错）；事务注入失败后平台记录、审计与 DEK 不变且角色恢复 `LOGIN`；中断后 `--resume`；切换后各租户链衔接；**切换后以服务 AppRole 请求 Transit Ed25519 签名被拒（403）**；Ed25519 服务令牌私钥读取无数据；`finalized_at` 为空时 `sm` 服务拒绝启动；窗口内外的 `glm3_`；以 `intl` 启动被拒。
- AC13 软件实现的告知与控制台显示：`sm` 模式下 server、data-plane、网关、archiver 启动日志各打印一次所用 `CryptoProvider`（`soft` / 适配器名）与"软件实现，不是经认证的密码模块"的告警；新接口 `GET /api/admin/crypto`：平台管理员、租户管理员与审计员可读，返回套件、切换与完成时间与所用算法；**只有平台管理员**的响应另含提供方与是否软件 KEK（其他角色的响应中没有这两个键，测试）；控制台的租户设置页与审计页归档面板显示可见的部分。
- AC14 性能（NFR-PERF-001、NFR-PERF-002）：设计"性能预算"中的每一项在参考机器上满足；`pnpm bench:pep` 在 `GULING_CRYPTO=sm` 下仍满足 P95 < 20 ms，且与同机 `intl` 相差 ≤ 3 ms；`pnpm bench:crypto` 增加 SM 各项并记入进展日志。
- AC15 国密模式全套测试通过（4.3c 完成标准）：
  - CI 以两种模式各运行一次 `pnpm check`、`pnpm test:contract`、`pnpm test:isolation`、`pnpm stack:up && pnpm stack:smoke` 与 `pnpm e2e`；`sm` 一次以 `GULING_CRYPTO=sm` 新建数据卷；
  - **零跳过**：`sm` 运行的 vitest JSON 报告中跳过数为 0（本地缺少 OpenSSL 时只允许互操作测试跳过，CI 中不允许）；测试按套件能力分支断言，不以 `skipIf(sm)` 绕过；
  - 另一次从 `intl` 数据卷（含 v2 检查点、`alg = 1` 密文、方案 1 句柄、scrypt 口令、SSO 绑定、运行中的实例）执行 `pnpm crypto:switch-sm` 后冒烟通过，切换前与跨切换点导出的取证包都经校验工具通过。
- AC16 合规说明（NFR-CMP-001）：`docs/08-compliance/` 新增国密对照：逐项列出原语清单的算法与标准、显式例外及理由、"本模式声称与不声称"、能力损失与剩余风险，并登记 SM2 审计公钥的 SM3 指纹为证据项。所有内容标注"需密评机构与法务复核"。

## 边界情况

- 宿主或容器的 OpenSSL 为 FIPS 构建、不提供 SM3 / SM4：`sm` 模式自检失败拒绝启动；校验工具退出码 2；数据库缺少 SM3 时切换命令与 server 启动都拒绝。
- 平台记录缺失（例如手工删除或未执行初始化）：全部写入路径与启动拒绝，不退回缺省值。
- 切换中有服务试图连接：角色为 `NOLOGIN`，连接被拒；切换前已建立的会话使过程中止并恢复。
- 切换后创建的租户：链首行即为 `sm3`，没有 `alg-switched` 行；句柄方案 2；DEK 只有 `alg = 2`。
- 检查点区间跨越切换点：最后一个 `v ≤ 2` 检查点覆盖切换前的全部审计行（前置条件），第一个 `v: 3` 检查点只覆盖 `sm3` 行（覆盖规则）。
- 切换后被攻破的 server / archiver 想用 Ed25519 伪造检查点：Transit 签名已被收回；即使以旧私钥（例如 4.3a 之前的文件残留）伪造，覆盖 `sm3` 行的 `v ≤ 2` 检查点被数据库、核心与校验工具拒绝。
- 连接器未升级（只认 `EdDSA`）：`sm` 下工具调用按现有路径拒绝；切换前检查清单要求先升级。
- 软件 KEK 版本路径被删除或改写：解包失败或 KCV 不符 → `crypto-integrity`；不回退。
- 密码机（将来）不可用：拒绝（503 `crypto-unavailable`），不退回软件实现。
- 时钟回拨：过渡窗口以数据库 `now()` 与平台记录的切换时间比较。
- `@noble/curves` 升级：精确版本；升级须重新通过 AC2 全部向量与互操作测试。
- openGauss（NFR-OPS-002，8.2）：`pgcrypto` 可用性在 8.2 确认。

## 不做

- 国密 TLS / TLCP：4.6 / 8.2。
- 密码机厂商适配器与经认证的密码模块。
- 改写存量数据（`sha256` 审计行、Ed25519 检查点、`alg = 1` 密文、方案 1 句柄）：显式例外，按标识永远可验证 / 可解密。
- 按租户选择套件；从 `sm` 切回 `intl`。
- OpenBao 国密插件；第三方组件内部的密码（见例外清单）。
- 符合 GM/T 0105 的国密随机数发生器。
- 句柄 HMAC 密钥导入 Transit（评估结论见设计）。
- SM9、ZUC；浏览器端国密运算；会话范围取证包。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按安全审查（3 高、5 中、3 低）与文档审查（6 项）修订：
  - **H1**：切换收回 Transit 的 Ed25519 签名能力并销毁 Ed25519 服务令牌私钥；检查点覆盖规则（核心、校验工具、数据库触发器）；伪造 v2 检查点的测试。
  - **H2**：KV 按版本分路径、状态写在条目数据中；退役以 `destroy` 销毁；指令 HMAC 密钥独立且只给 server；data-plane 对列 KEK 只读；删除"一一对应"的表述，逐项写明能力损失。
  - **H3**：迁移在有租户时插入 `intl`；已有租户时不能初始化为 `sm`；记录缺失一律拒绝。
  - **中、低**：统一 `alg-switched` 规则措辞；校验工具 SM2 的无穷远点、加点特例、SPKI 与 base64url 规范性；切换过程中 `NOLOGIN` 与过程内复查连接；网关 60 秒复读；`pgcrypto` 专用模式。
  - **文档**：KV 路径改在规格 019 已有子树中且不读 metadata；新接口 `GET /api/admin/crypto` 与控制台改动；口令改为按前缀分派、成功登录后重算；硬前置列出六个被修订的 ADR。
- 2026-11-15 按复审修订：口令在按前缀选择之外，`scrypt$` 情形另跑一次伪 PBKDF2-SM3 以均衡时间（N1）；切换从 `pg_roles` 枚举并锁定全部非所有者登录角色、只恢复被改动的（N2）；轮换遇到已存在的版本路径即中止告警（N3）；`provider` / `softKek` 只返回给平台管理员（N4）；OpenBao 策略写出完整能力（见设计）。

- 注记（2026-11-16，[规格 036](../036-agent-factory-presets/spec.md) 实施，步骤 6.2）：规格 036 的内容杂凑与说明文件杂凑暂用 `node:crypto` SHA-256（main 尚无 `CryptoSuite`）；4.3c 合入时迁到 `CryptoSuite.hash`（国密模式 SM3）。`pr1` 的 `doc-review` 用途 `preset` 随 4.4 恢复登记。
- 2026-11-16 步骤 4.3c 拆分（协调者按用户要求；ADR-0026 accepted，决策不变）：第一部分交付国密原语、带算法标识的格式、迁移 0021、`CryptoProvider` 与软件提供方、句柄方案 2、凭据与口令的国密路径与离线校验工具，全部经 `CryptoSuite` 抽象并有单元 / 隔离测试，但 `sm` **不可选用**（`SM_SUITE_ENABLED = false`：`GULING_CRYPTO=sm` 启动即以 `crypto.sm-not-enabled` 拒绝；`ops_crypto_switch_to_sm()`、`secrets:init-sm` 与 `sm` 的轮换 / 退役命令同样拒绝；`stack:up` 不加载 `sm` 策略集）；第二部分完成切换、控制台、全套 `sm` 测试与性能后再启用。各验收标准的归属：
  - **第一部分交付**：AC2、AC3、AC5、AC6、AC7、AC8、AC9、AC10、AC11；AC1（套件、选择、平台记录、启动核对与 60 秒复读、`sm` 自检、源码约束均已实现，`GULING_CRYPTO=sm` 暂时以 `crypto.sm-not-enabled` 拒绝启动）。第一部分只在 `intl` 下运行全套测试；`intl` 的校验方只接受 `intl` 的标识（口令 `scrypt$`、检查点 `v ≤ 2` 与 Ed25519 公钥、句柄方案 1），`sm` 的标识在 `intl` 下一律拒绝（AC5，测试）。
  - **第一部分部分交付**：AC4（`sm` 路径的每个用途已实现并以单元测试断言，"`intl` 与 `sm` 各断言一次"的全套运行随第二部分）；AC12（只有数据库过程 `ops_crypto_switch_to_sm()`、`ops_crypto_switch_busy`、`ops_crypto_switch_resume`，隔离测试在临时库中验证去掉守卫后的过程体；迁移后的过程第一句即以 `crypto.sm-not-enabled` 拒绝；`pnpm crypto:switch-sm` 命令、OpenBao 阶段、`sm` 策略集的应用与 `audit.alg-switched` 的实际写入随第二部分）；AC13（只有接口 `GET /api/admin/crypto`，返回 `intl` 信息；提供方告警只在 `sm` 下出现、控制台页面，均随第二部分）。
  - **推迟到第二部分**：AC14（性能）、AC15（全套测试在 `sm` 下通过）、AC16（合规对照）与 `GULING_CRYPTO=sm` 下的 `pnpm test:contract`。
- 2026-11-21 规格修订（阶段 9 之后，P2 准备）：本步收窄为第一部分，迁移改号，新增 AC17–AC20（阶段 9 的密码用途、阶段 9 服务拒绝 `sm`、加密覆盖门禁、合入验证），见下一节。**修订已批准（2026-11-21，文档一致性复审通过）**（文档一致性审查；AC17、AC19 另过安全审查）。
- 2026-11-21 按审查意见修改：AC17 把 A4 的持久化 / 审计值、A5、A17 移出"逐字节一致"，改为带密钥 HMAC 且不可用即拒绝；AC17、AC18 写明测试名；AC19 增加外部自由文本列规则；协调者决定 4–7。
- 2026-11-22 实施偏离与审查修订（步骤 4.3c 第一部分）：见设计修订记录"2026-11-22 实施偏离（步骤 4.3c 第一部分）"（迁移 0032 / 0033、表 A A27 / A28、市场与草稿打包的审计摘要改为租户 HMAC、`suite` 改为必需参数、旧前缀凭据由查找函数限定等）。
- 2026-11-22 全栈验证修订（协调者决定）：0032 的触发器函数 `platform_crypto_suite_guard()` 未收回 PUBLIC 执行权（`market.isolation` 的"新函数固定 search_path 且不对 public 授予执行权"失败）；迁移 **0041** `revoke execute … from public`（已应用的 0032 不改）。

## 规格修订（2026-11-21，阶段 9 之后）

依据：[路线图](../../docs/06-roadmap/roadmap.md) 4.3c 行与 [重新规划](../../docs/06-roadmap/replan-2026-11-19.md) 第 2、4 节；进展日志 2026-11-16"4.3c 暂停"。分支 `wip/4.3c-part1`（提交 4267052，基于 ed8c772，main 其后已有 29 个提交，含阶段 9 全部）上的 spec.md 另有一条"2026-11-16 步骤 4.3c 拆分"修订记录（AC 的第一 / 第二部分归属），变基时原样带入；本节只补阶段 9 带来的变化，不改 ADR-0026 的决策。

### 范围

- **本步 = 第一部分**：分支上的 T001–T011 与 T016 的第一部分文档同步，变基到 main，加上本节的 AC17–AC20。`sm` 仍不可选用（`SM_SUITE_ENABLED = false`，`GULING_CRYPTO=sm` 启动即以 `crypto.sm-not-enabled` 拒绝）。
- **第二部分**（T012–T015、T017：单向切换、控制台页面、`sm` 下全套测试、性能；AC14–AC16 与 `sm` 下的契约测试）随路线图 8.2，不属于本步完成标准。8.2 的新规格引用本规格第二部分。

### 过时与改写

- "本规格的迁移：`0021_national_crypto.sql`"：0021 已被 `0021_presets.sql`（规格 036）占用，0022–0029 为阶段 9，0030 预留给规格 049（9.7a）。合入时取下一个空号（P1 完成后预计 `0031_national_crypto.sql`）；本规格、设计与任务中凡写"迁移 0021"处均按此理解。（**实际为 0032**——0031 = 规格 049 的 `0031_review_taint_persistence`——**审查修订另有 0033**）
- 硬前置"4.3a / 4.3b 已合入"已成立（路线图 4.3a、4.3b 为 done）。
- AC15 原为"4.3c 完成标准"，改为 8.2 的完成标准；本步完成标准为路线图 4.3c 行与 AC20。
- 规格 036、038 实施注记中"4.3c 合入时迁到 `CryptoSuite`"由本步兑现（AC17）。

### 新增验收标准

- **AC17 阶段 9 密码用途登记与接线**（NFR-CMP-001）：设计"规格修订"一节表 A 的每一行——
  - 标为"随套件"的行经 `CryptoSuite`（`hash`、`hmac`、`serviceTokens`，以及新增的中继标注签名接口）实现；`intl` 下与现状逐字节一致：已存杂凑、已签发令牌、已持久化的句柄命名空间与路由键都不变——**但下一条的三处除外**；
  - **改为带密钥 HMAC 的三处（协调者决定 1，行为变化，不在"逐字节一致"范围内）**：
    - A4 的**持久化与审计值**（`approvals.kernel_input_sha256`、审计 `kernel.permission-*` 的 `inputSha256`）：core 在持久化 / 审计边界对内核交来的参数杂凑再做 `TenantKeyring.hmac`（intl 为 Transit HMAC-SHA256），库中与审计中只出现 HMAC 值；`packages/kernel-dsh` 进程内的冻结参数比较（driver 中的 SHA-256 相等比较，假内核同样）保持不变，登记为表 A 的例外，kernel-dsh 从不接触租户密钥；
    - A5（`workspace.skill-read` 的 `nameSha256`、创作试用的 `pathSha256`）：改为 `TenantKeyring.hmac`；
    - A17（包源日志的 `memberSha`）：改为以**每进程随机密钥**做 HMAC（包源不取得 OpenBao 或 Transit 的任何权限；同一进程内可关联，重启后不可关联）；
    - 失败即拒绝：HMAC 不可用（Transit 不可达、密钥缺失、超时）时审计写入失败、该次操作被拒绝，**从不回退为不带密钥的 SHA-256**；
    - 存量审计行保留原来的不带密钥摘要（审计链不可改写），作为风险登记（提议编号 R158，见设计"规格修订"第 8 小节）；
  - 标为"例外"的行写明理由（非密码用途、外部格式或协议）；
  - 每行一个测试，测试名 `NFR-CMP-001 原语清单：<用途>`；另有 `NFR-CMP-001 内核参数杂凑在持久化与审计边界改为租户 HMAC`、`NFR-CMP-001 技能名与路径摘要改为租户 HMAC`、`NFR-CMP-001 包源成员摘要为每进程密钥 HMAC`、`NFR-CMP-001 HMAC 不可用即拒绝且不回退`；
  - 源码约束（分支上的 `crypto-usage.test.ts` 扩展）：`node:crypto` 的杂凑、HMAC、签名直接调用只允许出现在 `packages/crypto` 与表 A 例外行所列文件中；测试名 `NFR-CMP-001 密码原语调用点只在 packages/crypto 与例外清单`（沿用 AC1 的测试，例外清单扩展到表 A）。
- **AC18 阶段 9 服务拒绝 `sm`**（NFR-SEC-003，失败即拒绝）：阶段 9 新增的每个进程——个人 / 创作 / 入库宿主（含中继与启动器）、包源、插件运行器与数据插件运行器——在 `GULING_CRYPTO=sm` 时于读取任何密钥、建立任何监听之前以 `crypto.sm-not-enabled` 拒绝；不读取该变量的进程须由 compose 不向其传入、且其签名与校验对端已拒绝来保证。逐个服务的做法写在设计中；测试增补到 `crypto-startup.test.ts` 与各服务的启动测试，测试名 `NFR-SEC-003 阶段 9 服务在 GULING_CRYPTO=sm 下读密钥与监听之前拒绝启动：<服务>`（每个进程一条），以及 `NFR-SEC-003 compose 向阶段 9 服务传入 GULING_CRYPTO`。
- **AC19 加密覆盖门禁**（REQ-OPS-004，R12）：数据库隔离测试读取 `pg_description`：
  - 注释以 `L3` 开头的列必须是 `bytea`、列名以 `_enc` 结尾、注释含"加密:是"；
  - 注释以 `L2 加密:否` 开头的列必须在显式例外清单中（含阶段 9 的 13 列，见设计表 B），清单之外的即失败；
  - **来自外部输入的自由文本不得标为 L1**：存放第三方或成员输入的自由文本的列（如 `data_tools.observed`——第三方插件报告的名称、说明与输入模式；`data_sources.disabled_reason`——管理员填写的停用原因）须标为 L2（并因此进入上一条的例外清单或加密），或者在写入路径上经敏感数据检测、命中即为占位，并由清单逐列写明所依据的检测；门禁维护一份"外部自由文本列"清单，清单中的列注释以 `L1` 开头且没有登记检测依据即失败。实施时先把这两列改标 L2（新迁移只改注释，不改数据）或补上检测依据，二选一写入设计表 B；
  - 测试名 `REQ-OPS-004 L3 列必须为 _enc 密文列`、`REQ-OPS-004 L2 明文列必须在例外清单中`、`REQ-OPS-004 外部自由文本列不得为未经检测的 L1`；
  - 此后 4.8 / 4.11 / 4.10 等步骤新增的列自动受此门禁约束。
- **AC20 合入验证（第一部分完成标准）**：
  - `intl` 下：`pnpm check`；`pnpm test:contract`；全新栈 `COMPOSE_PROFILES=isolation pnpm test:isolation`（零失败；分支此前全量隔离中出现 9 次的 PostgreSQL 后端退出码 2 须复现并说明原因，或在全新栈上确认不再出现）；`pnpm stack:reset && pnpm stack:up && pnpm stack:smoke`；`pnpm e2e`；`pnpm runtime-personal:image:check`；`pnpm plugin-runner:image:check`；`pnpm plugin-fixtures:build --check`；`pnpm docs:check`；
  - 分支遗留的代码安全审查低项与文档一致性 9 项关闭（设计"规格修订"一节列出）；
  - 安全、内核边界（本步改动 `packages/kernel-dsh` 与 `kernel-port` 时）与文档一致性三项审查通过。

### 不做（补充）

- 不把阶段 9 新增的 `L2 加密:否` 列改为加密（理由见设计表 B）；只由 AC19 门禁固定这份清单。
- 不改 npm 完整性值（`sha512-…`）以及 gVisor、pnpm、Trivy 漏洞库等外部发布物的固定杂凑。
- 不改市场归档的内容寻址（`archive_sha256` 及其在包源路径、中继标注视图、`--expect-sha` 中的用法）；`sm` 下的处理是第二部分的待决事项（设计）。

### 协调者决定（2026-11-21，阶段 9 之后修订）

1. 未加密钥的摘要（内核输入杂凑、skill 名 / 路径摘要、包源成员杂凑）改为租户 HMAC，须安全审查。
2. 市场归档内容地址（`archive_sha256`）在 `sm` 下登记为外部格式例外（第 2 部分最终确认）。
3. 采用按分支任务 T016 重建的 9 项文档缺口清单。
4. （审查修订，2026-11-21，最终）决定 1 的落点：A4 只改持久化与审计值（core 在边界做 `TenantKeyring.hmac`），`packages/kernel-dsh` 进程内的冻结比较保持 SHA-256 并登记为例外、不接触租户密钥；A5 改为租户 HMAC；A17 改为每进程随机密钥 HMAC，包源不取得 OpenBao / Transit 权限。HMAC 不可用即审计失败、操作被拒绝，不回退。三处移出 AC17 的"逐字节一致"范围，由专门任务（T024）实施。存量审计行的不带密钥摘要不改写，登记风险。
5. 数据网关声明签名（`typ: data-claims`，Ed25519，表 A 的 A20）在 `sm` 下登记为**外部格式例外**：校验方是数据沙箱中的第三方数据插件代码（经 `GULING_CLAIMS_KEYS` 取得公钥），通用 JOSE 库只支持 EdDSA 等标准算法；本规格对 `sm` 的签名要求只覆盖古灵自己签发且由古灵（或古灵的校验工具）校验的签名（服务令牌、检查点、中继标注），与此一致。第二部分（8.2）的切换手册写明该密钥保留、不随切换销毁，并交密评确认。
6. 表 A 的 A3 更正：server → 数据插件运行器的控制通道是静态持有者密钥加 mTLS（无签名令牌），归入 A18；遗漏的调用点按设计"规格修订"第 2 小节逐行归类。
7. AC19 增加"外部自由文本列不得为未经检测的 L1"规则（`data_tools.observed`、`data_sources.disabled_reason` 为首批）。
