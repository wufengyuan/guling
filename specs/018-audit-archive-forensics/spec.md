---
status: approved (autonomous, 2026-11-14)
spec: 018-audit-archive-forensics
requirements: [REQ-AUD-003, REQ-SES-009, REQ-AUD-002, NFR-SEC-005, NFR-CMP-002]
roadmap-step: 4.5
---

# 审计签名检查点、WORM 归档、审计取证包与会话保留期

## 目标

- REQ-AUD-003：每日根哈希签名并归档到 WORM 存储；导出的取证包可被独立工具校验（路线图 4.5 完成标准"取证包可独立校验"，以审计范围的取证包满足）。
- 签名覆盖 `session_events` 的每期摘要，消除 R14 的主要部分：数据库所有者改写、删除最近一个已归档检查点之前的审计记录或会话事件，能被独立发现并定位；截断检查点表能借归档副本发现。
- REQ-SES-009：会话数据按租户配置的保留期清理，清理写审计；审计链与检查点永不删除。默认不清理。
- REQ-AUD-002 注：控制台链校验改为增量并结合检查点。
- 决策见 ADR-0023。依赖规格 017（步骤 4.2，迁移 0015 的 `break_glass`），4.2 先于 4.5 合入。

## 用户故事

- 作为审计员，我在控制台看到每天的签名检查点是否按时生成和归档、有没有断点；我能为一段检查点区间的审计记录导出取证包，交给外部鉴定机构离线校验。
- 作为外部鉴定人员，我不连古灵数据库、不装古灵，只用一个校验工具、包的口令和医院在合规登记中登记的公钥指纹，就能判断包里的记录是否与当时签名的一致、在哪一条被改过。
- 作为租户管理员，取得法务确认后，我按院内制度设置会话保留期；设置 7 天后生效，到期会话的内容被清理，清理留有审计。
- 作为运维人员，签名或归档出问题时我收到告警，系统不会在归档不健康时清理数据。

## 验收标准

- AC1 检查点生成：
  - **截止时间与时机**：每个租户按 UTC 日生成检查点，截止时间为该日结束。数据库 `now()` 超过截止时间 10 分钟后才生成。
  - **规范文本字段**（键排序、无多余空白）：
    - `v`、`kind`、`tenantId`、`seq`（租户内从 1 连续）、`cutoff`、`createdAt`；
    - `prevHash`：上一检查点规范文本的 SHA-256，首个为 64 个 0；
    - `audit`：`alg`，以及截止时间前最后一条审计行的 `seq` 与 `head`（无记录时为 0 与 64 个 0）；
    - `sessionEvents`：`alg`、`leaves`、`rows`、`root`、`anomalies`（见 AC3）；
    - `status`（`ok` / `broken`）、`breaks`（未处置的断点）、`acks`（本期纳入的确认，见 AC2）；
    - `history`：累计的 `{ breaks, acks, lastAckCheckpoint }`（历来检测到的断点数、历来的确认数、最近一次确认所在检查点序号或 null），每个检查点都携带并签名；
    - `sig`：`alg`（`Ed25519`）与 `kid`。

    签名对象是该规范文本的 UTF-8 字节，规范文本 ≤ 64 KiB。
  - **读取链头**：在只读事务中短暂取得该租户的 `audit:` 咨询锁，保证没有进行中的写入；校验截止前最后一行的时间早于截止时间，且下一行（若有）不早于截止时间。
  - **补齐**：从租户第一条审计记录所在日起，逐日补齐缺失的检查点（按截止时间顺序），没有活动的日子也生成。
  - **幂等**：同一租户同一截止时间至多一个检查点（唯一约束），并发或重复执行不产生重复。
  - **即时检查点**：运维命令 `--once --cutoff now` 可生成截止时间为数据库 `now()` 减 1 分钟的检查点。
  - **数据库触发器**：
    - 截止时间严格递增，晚于 `now()` 加 5 分钟容差即拒绝；
    - `created_at` 由触发器强制为 `now()`；
    - `seq`、`prevHash`、`hash = sha256(body)` 衔接，见设计。
- AC2 签名前校验、断点与确认：
  - **增量校验**：生成新检查点前，对该租户校验——
    - 上一检查点的签名用配置的公钥验证通过，`prevHash` 衔接；server 与 archiver 都重算 `sha256(body)` 并与存储的 `hash` 比对；
    - 上一检查点的 `audit.seq` 行仍存在，且其哈希等于 `audit.head`；
    - 新增审计行从该链头起按 v1 输入格式复算一致、序号连续。
  - **异常检查点**：任一不符时，本期仍签名，生成 `status: broken` 的异常检查点：
    - `breaks` 记录断点：检测到的检查点序号、审计序号、原因码 `head-mismatch` / `chain-mismatch` / `gap` / `signature`；
    - `audit.head` 取数据库当前该序号行的实际哈希；
    - 照常归档，并记 `level: alert` 的 `audit.chain-broken`。

    此后每期检查点都带着未处置的断点，状态保持 `broken`。
  - **确认**：数据库所有者以 `pnpm audit:ack --tenant <租户代码> --checkpoint <序号> --code <原因码> --ticket <工单号>` 登记一条只追加的确认（所有者连接，应用与 archiver 角色无写权限），内容为：确认标识、被确认的断点、重新锚定的链头（登记时该序号行的哈希）、规范文本哈希。
    - 同一事务内写审计 `audit.break-acked`（类别、对象、原因码、工单号）。
    - archiver 发现新确认时记 `level: alert` 的 `audit.break-acked`。
    - 同一命令的两个变体共用确认表（字段 `kind` 区分）：`--session <会话标识>` 处置会话异常（AC3）；`--archive <检查点序号>` 处置归档不一致（AC5）。
    - 下一检查点把确认纳入 `acks`、移除对应断点，无其他断点时恢复 `ok`；增量校验以重新锚定的链头为新起点。
    - 原因码与工单号受格式约束，不接受自由文本。
  - **校验工具**：对跨越任一 `broken` 检查点的区间返回 1，**即使断点已被确认**；总是打印累计历史并标出非零值（AC9）。
- AC3 `session_events` 摘要：
  - **写入约束**：
    - 应用角色对 `session_events.created_at` 无插入权限（列级授权），`BEFORE INSERT` 触发器强制 `created_at := now()`；
    - 检查 `seq` 等于该会话现有最大序号加 1，否则拒绝。
  - **行哈希**：`eh = SHA-256(canonicalJson(["guling-sessev-v1", tenantId, sessionId, seq, atMicros, type, payloadText]))`：
    - `sessionId` 为小写；
    - `seq` 为十进制字符串；
    - `atMicros` 为 `created_at` 的 Unix 微秒十进制字符串（在数据库中计算，不经 JS `Date`）；
    - `payloadText` 为数据库 `payload::text` 的原文。
  - **水位**：每个会话以叶子中记录的已覆盖序号为水位。本期纳入"`created_at` 早于截止时间且序号大于水位"的行；候选会话取 `created_at` 不早于上一截止时间减 1 小时的会话。迟到提交的行进入下一期，不重复、不遗漏。
  - **会话异常**：以下情况只影响该会话，异常写入本期 `sessionEvents.anomalies`（每项为会话标识、原因码、序号），检查点状态不因此改变；带异常的会话本期不出叶子，此后不能被清理，直至运维处置。异常超过 500 项时状态改为 `broken`（原因 `too-many-anomalies`）。未处置的会话异常在之后每个检查点中重复出现，直到被确认：`pnpm audit:ack --session <会话标识>` 把该会话水位重置为其当前最大序号，下一检查点在 `acks` 中带上这条确认并不再列出该异常。校验工具与 `--deep` 都报告这类确认。
    - `session-stale`：待纳入的行 `created_at` 早于"上一截止时间减 1 小时"；
    - `session-gap`：段内序号不连续，或段首不紧接水位。
  - **段与叶子**：每个有新行且无异常的会话得一段 `(from, to]`。
    - 段哈希 = `SHA-256(各行 eh 的十六进制按序号以 \n 连接)`；
    - `leaf = SHA-256(canonicalJson(["guling-sessev-leaf-v1", tenantId, sessionId, from, to, segmentHash]))`。
  - **根**：`SHA-256("guling-sessev-root-v1\n" + 全部叶子按字节序（`collate "C"`）升序以 \n 连接)`；没有叶子时为 `SHA-256("guling-sessev-root-v1\n")`。
  - **段时间规则**：每段事件时间必须落在 `[上一截止时间 − 1 小时, 本截止时间)` 内（首个检查点没有下限）。archiver 生成时与 `--deep` 校验时都检查，将来的会话范围取证包同样检查。
  - **已知答案向量**：行哈希、叶子、根各一组，合成数据，在 `packages/core` 与校验工具的测试中共同断言。
- AC4 角色与密钥：
  - **数据库角色**：
    - 新增 `guling_archiver`（非超级用户、不能绕过 RLS），以独立 secret `database_url_archiver` 交给 archiver。
    - 只有它能插入 `audit_checkpoints`、`audit_checkpoint_leaves`、`audit_archive_receipts`，并执行 `purge_session` 与 `sessions_to_purge`。
    - `guling_app` 对三张表只有 select，对这两个函数无执行权限。
  - **签名私钥**：archiver 只接受文件形式的 `AUDIT_SIGNING_KEY_FILE`（PKCS#8 PEM，Ed25519）。以下情况拒绝启动：缺失、不可读、不是 Ed25519、与 `AUDIT_PUBLIC_KEYS_FILE` 中任何公钥都不配对、对应公钥等于 server 或 data-plane 的服务令牌公钥（archiver 以文件取得这两把公钥）。
  - **server 公钥**：server 以新 secret `audit_public_keys`（`AUDIT_PUBLIC_KEYS_FILE`，一个或多个 SPKI PEM）取得审计公钥。以下情况拒绝启动：缺失、为空、含非 Ed25519 公钥、`kid` 重复、含与 server 或 data-plane 服务令牌公钥相同的公钥。
  - **标识**：`kid` 为公钥 SPKI DER 的 SHA-256 前 16 个十六进制字符，指纹为完整 SHA-256。
  - **不泄露**：私钥、数据库口令、S3 密钥与取证包口令在日志、响应与审计中出现 0 次。
- AC5 WORM 归档：
  - **并发**：每个租户的整轮处理（检查点、归档、对账、清理）持有会话级咨询锁 `pg_try_advisory_lock(hashtextextended('archiver:' || tenant_id, 0))`，取不到即跳过该租户；两个 archiver 并发运行时同一对象只产生一个版本（测试）。
  - **对象**：每个检查点写一组对象 `audit/v1/<tenantId>/<seq 补零到 10 位>-<部分号 3 位>.ndjson`，每部分 ≤ 16 MiB，archiver 不把整期内容装入内存。
    - **确定性**：部分的字节只由数据库行按固定规则生成（不含归档时间等运行时值），切分规则见设计，同一检查点重新生成得到逐字节相同的部分。
    - 每部分以 `archive-part` 记录开头（检查点序号、部分号、总部分数，定宽），第 0 部分随后是检查点记录（规范文本与签名）。
    - 之后依次为本期叶子列表与本期审计行（`(上一 audit.seq, audit.seq]`），可跨部分。
    - 不含会话事件内容。
  - **写入**：
    1. PUT 前先 HEAD 该键。键已存在时：恰有一个版本，且校验和、锁模式（COMPLIANCE）与保留截止时间都与重新生成的字节相符，即视为上次 PUT 后崩溃，直接补写回执（采纳）；其他任何情况都是 `audit.archive-mismatch`，该租户停止归档与清理，绝不覆盖。T001 证实支持时另带 `If-None-Match: *`。
    2. 以 `x-amz-object-lock-mode: COMPLIANCE`、`x-amz-object-lock-retain-until-date`（归档时间 + `AUDIT_ARCHIVE_RETENTION_DAYS`，默认 186，不得小于 186）与 `x-amz-checksum-sha256` 写入。
    3. PUT 后再 HEAD：保留模式为 COMPLIANCE、保留截止时间不早于预期、校验和一致，才写回执（对象键、部分号、版本号、ETag、校验和、保留截止时间）。
    4. 按检查点序号顺序归档，前一个未全部归档时后一个不归档。
  - **公钥对象**：对每个尚未归档的 `kid` 写 `audit/v1/keys/<kid>.pem`。
  - **探针**（每次进程启动与每轮开始前，结果缓存 1 小时）：以下任一失败即本轮不归档、不清理，记 `audit.worm-probe-failed`：
    1. 桶的对象锁配置为开启、默认模式为 COMPLIANCE，版本控制为 `Enabled`；
    2. 写探针对象 `probe/<随机>`（COMPLIANCE，保留 1 天），响应与 HEAD 带保留头；
    3. 按版本号删除探针对象，须被拒，之后按 `versionId` 读取内容不变；
    4. 以 `PutObjectRetention` 缩短其保留期，须被拒；
    5. 删除归档桶，须被拒。

    保留期已过的探针版本由 archiver 删除。
  - **对账**：每轮按租户前缀 LIST 对象与对象版本，以下任一不符即记 `audit.archive-mismatch` 并停止该租户的归档与清理：
    - 最大检查点序号等于数据库最新回执，各部分的校验和与 `versionId` 等于回执；
    - 下一个序号的键不存在；
    - 任一键没有多于一个版本。

    保留截止时间已过的对象允许缺失（不算不一致）。
  - **不一致的出口**：数据库所有者以 `pnpm audit:ack --tenant <租户代码> --archive <检查点序号> --code <原因码> --ticket <工单号>` 登记一条归档类确认（同事务写审计 `audit.break-acked`）。之后 archiver 以重发键 `<seq>-<part>-r<确认序号>.ndjson` 写入重新生成的字节并记回执，对账接受该确认所列的键与版本。原有版本与新版本都留在 WORM 中；`--archive-dir` 仍报告该序号的异常。
  - **叶子比对**：每个检查点归档后，archiver 读回一次归档的叶子列表，与数据库叶子逐一比对，不符同样记 `audit.archive-mismatch`。
  - **S3 身份与请求**：archiver 的 S3 身份只对归档桶有 Read / Write / List，没有 Admin；请求一律 `redirect: 'error'`。
- AC6 失败处理与告警：
  - 签名、归档、探针、对账、校验、清理中任一失败，都记 `level: alert` 日志：`audit.checkpoint-failed`、`audit.archive-failed`、`audit.worm-probe-failed`、`audit.archive-mismatch`、`audit.chain-broken`、`session.purge-failed`、`session.purge-mismatch`。日志不含行内容与密钥，下一轮重试。
  - 某租户最新已归档检查点的截止时间落后超过 `AUDIT_ARCHIVE_MAX_LAG_DAYS`（默认 3，范围 1–30）天时：每轮记 `audit.archive-lagging`；控制台显示"归档滞后"；`purge_session` 在函数内拒绝（AC11）。
  - 审计写入与会话业务不受影响。取证包照常可导出，清单与校验结果标出未签名部分与断点。
- AC7 控制台与链校验：
  - **`GET /api/admin/audit/archive`**（审计员、平台管理员）返回：
    - 归档状态（均由数据库推得）：最新检查点与最新已归档检查点的序号和截止时间、滞后天数、是否超过滞后阈值、最新检查点状态与未处置断点；
    - 公钥指纹列表（界面提示与合规登记比对）；
    - 待生效的保留期缩短（新值与冷静期截止）；
    - 检查点分页（序号倒序，每页 ≤ 100）：序号、截止时间、状态、审计序号与链头、叶子数、行数、会话异常数、哈希、`kid`、是否已归档、签名延迟（`createdAt − cutoff`）。
  - **`POST /api/admin/audit/verify`** 增加可选请求体 `{ mode: 'incremental' | 'full' }`，默认 `incremental`：
    - 检查点序号、`prevHash` 与重算的 `sha256(body)` 衔接（全部检查点，只读检查点表）；
    - 最新检查点的签名有效（server 配置的公钥）；
    - 最新检查点的链头仍在；
    - 从该链头起复算新行。

    两种模式都给出截断提示：链为空、或第一条不是 `tenant.created` 或 `tenant.bootstrapped` 时报告"链首可能被截断"。检查点的链头锚定已覆盖大部分截断情形，该提示补充覆盖首个检查点之前。

    `full` 为原有的全量复算，另加以上检查。响应增加 `checkpoint`（`seq`、`cutoff`、`status`、`signature: ok`）与 `unsignedRows`，原因码增加 `checkpoint-signature`、`checkpoint-link`、`checkpoint-anchor`、`checkpoint-broken`。
  - **`pnpm audit:verify --deep [--tenant <租户代码>]`**：在全量复算之外，做以下检查。发现"叶子有、行无"而没有对应 `session.purged` 审计时报告篡改。退出码规则不变。
    - 全部检查点的签名、衔接与链头；
    - 由数据库叶子重算每个检查点的根与叶子数；
    - 对未清理的会话重算全部段与叶子，并检查段时间规则；
    - 有归档访问参数时，与归档的叶子列表比对；
    - 报告全部确认（断点、会话、归档类）与累计历史。
  - **审计查询索引**：迁移为 `searchAudit` 的会话筛选（对象或 `payload` 的 `after.sessionId`）增加索引（2.10 推迟到 4.5 的项）。
  - **审计页"归档"区域**：状态、断点、检查点列表、公钥指纹、待生效的保留期缩短、"导出取证包"对话框（AC8）。
- AC8 审计取证包导出：`POST /api/admin/audit/forensic-packages`。
  - **权限**：新动作 `audit.export`，要求本租户 `auditor`，且不是 `tenant_admin`、不是平台管理员；其他人一律 403。
  - **角色互斥约束**：迁移为 `members.tenant_roles` 增加约束，`tenant_admin` 与 `auditor` 互斥（应用已在 `tenancy.ts` 中检查）。
  - **请求体**：
    - `fromCheckpoint`：默认 0，即创世；
    - `toCheckpoint`：默认最新；
    - `includeUnsignedTail`：未给 `toCheckpoint` 时默认 true；
    - `caseRef`：案件或工单编号，`^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$`，界面提示不得填写个人信息；
    - `password`：`^[A-Z2-7]{26}$`，由控制台在浏览器以 `crypto.getRandomValues` 生成、只显示一次；校验失败的错误信息不回显其值。
  - **处理顺序**：
    1. 在一个 `REPEATABLE READ READ ONLY` 事务中读取，在内存中生成包。明文上限 64 MiB，超过即 413 `package-too-large`，提示缩小范围。
    2. 加密，计算包文件的 SHA-256。
    3. 写审计 `audit.forensic-exported`：检查点区间、是否含未签名尾部、各类记录条数、`caseRef`、包 SHA-256；不含口令。
    4. 审计提交成功后以 `application/octet-stream` 返回：`Content-Disposition` 文件名为 `guling-forensic-<租户代码>-<时间>.glpkg`，响应头 `X-Guling-Package-Sha256`。

    审计写入失败即 503，不返回包。
  - **范围约束**：检查点区间不存在或倒置 → 400。包中只有审计行（L2），会话事件、句柄解析结果一概不含（审计载荷中的实体只以句柄出现）。
  - **限流**：每成员每小时 10 次（429）。每租户同时只能有 1 个导出在进行，全局最多 2 个（429 `export-in-progress`）。
  - 请求体与口令不进入请求日志。导出不因归档滞后或断链而拒绝。
- AC9 取证包格式与独立校验：
  - **文件结构**：
    - 首行为明文 JSON 头 `{"format":"guling-forensic-package-v1","kdf":"scrypt","N":32768,"r":8,"p":1,"salt":…,"cipher":"aes-256-gcm","iv":…}` 加 `\n`；
    - 其后为 AES-256-GCM 密文与 16 字节标签，附加数据为首行字节（含 `\n`）；
    - 明文为 NDJSON，记录类型依次为 `manifest`、`key`、`checkpoint`、`audit`、`boundary`（可无）、`end`（格式见设计）。
  - **校验工具**：`node tools/forensics/src/verify.ts <包文件> --password-file <文件> --trust <指纹>[,<指纹>…] [--archive-dir <目录>] [--json]`。
    - 单文件，只引用 `node:` 内置模块，Node ≥ 24（低于即退出码 2），可单独复制到无古灵环境运行（依赖规则与测试保证）。
    - 指纹须取自合规登记，从不取自包内。包内公钥只作载体，指纹不在 `--trust` 中的检查点一律不予认可。
  - **健壮性**：
    - 只接受上述固定的 scrypt 参数（以 `maxmem` 限制内存）；
    - 单行 ≤ 1 MiB、记录数 ≤ 500 万；
    - 拒绝重复 `kid`；
    - 要求 `canonicalJson(JSON.parse(body)) === body`；
    - 未知记录类型或字段即格式错误。
  - **校验内容**：
    - 解密与格式；
    - 清单与结束记录的记录数；
    - 公钥指纹与 `kid`；
    - 每个检查点：签名、租户一致、序号连续、`prevHash` 衔接；
    - 审计行：从起点检查点的链头（或创世）起按 v1 复算，序号连续。在每个检查点处：`audit.seq` 行的哈希等于 `audit.head`，且该行时间早于 `cutoff`。
    - 边界证据：最后一个检查点之后的第一行（`boundary` 记录）单独报告，校验其 `prevHash` 衔接最后检查点的链头、`atMicros >= cutoff`，以证明检查点覆盖了截止前的全部记录；它不算未签名尾部。
  - **报告内容**：
    - 迟签：`createdAt − cutoff` 超过 26 小时的检查点逐个列出并标注；
    - 相邻检查点截止时间间隔超过 26 小时的提示；
    - 未签名尾部的条数（"以下 N 条未经签名"）；
    - 累计历史 `history` 与包内全部确认，非零值醒目标出。
  - **`--archive-dir`**：读取从归档桶下载的该租户对象（含全部版本）。逐字节比对包内每个检查点与归档中同序号的检查点；报告归档中比包更新的检查点；同一序号出现多于一个正文即失败。不给该参数时，输出明确写出"未与归档副本比对，无法发现检查点表被截断"。
  - **退出码**：
    - 0：至少一个受信任的检查点、全部通过、没有未签名部分；
    - 1：发现不一致（输出第一处不一致的记录类型、序号与原因），或区间跨越任一 `broken` 检查点，或包内没有任何检查点（没有已签名的锚点）；
    - 2：无法解密、格式错误或运行环境不符；
    - 3：有检查点的公钥未被信任；
    - 4：通过但含真实的未签名尾部（边界证据行不算）。
  - 说明文字为中文；`--json` 输出机器可读结果。
- AC10 会话保留期配置：`GET /api/admin/tenant/retention`（租户管理员、审计员）与 `PUT /api/admin/tenant/retention`（租户管理员）。
  - **内容**：`{ sessionRetentionDays }`，整数 186–3650，或 null 表示永不清理；默认 null。响应另含待生效的新值与冷静期截止 `purgeNotBefore`（无时为 null）。
  - **写入**：经数据库函数 `set_tenant_session_retention(p_days, p_actor)`：
    - 从 null 首次设为天数视同缩短；缩短时设 `session_purge_not_before = now() + 7 天`，冷静期内该租户不清理任何会话；
    - 延长（含改回 null）立即生效，不改变已有冷静期；
    - 函数在内部同事务写审计 `tenant.retention-changed`（前后天数、冷静期截止），审计失败即 503 且不生效。
  - **法务确认**：任一租户启用清理（设为非 null）前须取得法务对保留期的书面确认，这是上线前置条件（运维文档与合规登记）。界面在首次设置时提示。
- AC11 会话清理：
  - **`closed_at` 可信**：`sessions` 的 `BEFORE UPDATE` 触发器在状态首次进入 `closed` 或 `interrupted` 时设 `closed_at := now()`，此后不可改；应用角色对 `closed_at` 无更新权限。倒填被拒（测试）。
  - **候选**：archiver 在每轮检查点与归档之后，以 `sessions_to_purge(p_limit)`（definer，只授权 `guling_archiver`）取当前租户的候选：已结束且 `closed_at` 早于保留期。每轮每租户至多 500 个。
  - **调用前**：archiver 确认该租户最新检查点没有未处置的断点，且本轮探针、对账与叶子比对都通过。然后重算该会话的全部段与叶子（从序号 0 连续、与数据库叶子一致），并重算截止时间落在 `[会话创建 − 1 小时, closed_at + 1 天]` 内的每个检查点的根与叶子数，不符即不清理并记 `session.purge-mismatch`。
  - **`purge_session(p_session, p_max_lag_days)`**（security definer）：在当前租户上下文内复核以下全部条件，任一不满足即不删，并返回原因码：
    1. 会话属于当前租户，已结束，`closed_at` 早于 `now()` 减保留期；租户保留期非 null（`not-ended` / `not-expired` / `retention-off`）；
    2. 不在冷静期内（`cooling`）；
    3. 没有 `pending` 的审批；没有处于 `awaiting` / `approved` / `executing` / `unknown` 的写操作（`pending`）；
    4. 该会话没有进行中（`ended_at is null`）或 `review_status = 'pending'` 的 `break_glass`（`review-pending`）；
    5. 会话的最大事件序号不大于叶子中该会话的最大 `to`，覆盖它的检查点截止时间不早于 `closed_at`，且已全部归档（`not-covered` / `not-archived`）；没有事件的会话要求存在截止时间不早于 `closed_at` 的已归档检查点；
    6. 租户最新已归档检查点的截止时间晚于 `now()` 减 `least(p_max_lag_days, 30)` 天（`lagging`）；
    7. 租户最新检查点不是 `broken`（`chain-broken`）。
  - **历史会话**：迁移前已中断、`closed_at` 为 null 的会话永远不是清理候选（不回填）。
  - **删除**：同一事务内依次删除该会话的 `tool_writes`、`approvals`、`break_glass`、`kernel_credentials`、`session_events`、`sessions` 行，每条删除都显式按 `tenant_id` 过滤。
  - **审计**：函数在内部写审计 `session.purged`，内容为：空间、成员、创建与结束时间、事件条数与最大序号、审批 / 写操作 / 紧急访问条数、保留天数、覆盖检查点序号；不含标题与内容。审计失败则整体回滚，不删。
  - **保留不删**：审计链全部记录、检查点、叶子（含会话标识与段哈希）、归档回执、归档对象、实体句柄映射、用户工作目录。
  - **`session_events` 守护触发器**：拒绝 UPDATE 与 TRUNCATE；拒绝 DELETE，除非在 `purge_session` 内（事务级设置标记该会话）。应用角色与 archiver 角色对会话相关表都没有 delete 权限。
- AC12 部署：
  - **网络**：新增 internal 网络 `archive`（172.30.50.0/24），成员为 seaweedfs（.10）、archiver（.20）、dev-ports（.80，只转发 S3 端口到宿主）。SeaweedFS 移出 app 网络。
  - **SeaweedFS**：
    - 以 `cap_drop: [ALL]`、`no-new-privileges` 加固，能做到时用只读根文件系统（数据卷与 tmpfs 除外）；
    - 锁定能通过 AC5 探针的版本（T001 结论：`chrislusf/seaweedfs:4.53`，按摘要锁定），以启动参数关闭 `allowDeleteBucketNotEmpty`；
    - 若没有锁定版本能通过 T001，停止实现并先修订 ADR-0023（候选：锁定版本的 MinIO）。
  - **archiver 服务**：
    - server 镜像，命令为 archiver 入口；接 app（固定地址 172.30.10.25，访问数据库）与 archive；
    - 不监听端口；只读根文件系统、`cap_drop: [ALL]`、`no-new-privileges`；
    - secrets：`database_url_archiver`、`audit_signing_key`、`audit_public_keys`、`server_public_key`、`data_plane_public_key`、`archive_s3_secret_key`；
    - 依赖 migrate 完成与 seaweedfs 健康；
    - 健康检查：tmpfs 中的心跳文件在 2 轮间隔内更新。
  - **server**：新增 secret `audit_public_keys`。
  - **`pnpm stack:up`**：
    - 首次生成审计签名密钥对（不存在才生成、永不覆盖）与 `guling_archiver` 口令。口令只在该角色尚无口令时设置一次，以客户端计算的 SCRAM-SHA-256 校验值设置，明文不发送给数据库，此后不改写；4.3a（规格 019）以 OpenBao 静态角色接管并立即轮换；
    - 生成 archiver 的 S3 身份（只对归档桶有 Read / Write / List）；
    - 经 Admin 身份创建开启对象锁与版本控制的归档桶，默认保留 COMPLIANCE 1 天（本地）；
    - 打印审计公钥指纹。
  - **冒烟**（锁未生效、探针失败时冒烟失败，从不跳过）：
    - `archiveProbeCheck`：探针通过，并以 Admin 身份做正向对照（按版本删除被拒）；
    - `archiveCheck`：`--once --cutoff now` 生成检查点并归档，PUT 后 HEAD 的保留模式正确；
    - `seaweedPortsCheck`：从 archive 网络上每个对端（archiver、dev-ports）探测 SeaweedFS 的全部非 S3 端口均不可达，S3 端口从 archiver 可达；app 网络上无 SeaweedFS；
    - `forensicCheck`：以合成审计员导出审计范围的包，经校验工具以 `stack:up` 打印的指纹并配合 `--archive-dir` 校验，退出码为 4（含未签名尾部）或 0；
    - 规格 015 的服务网络清单（`SERVICE_NETWORKS`）与 internal 网络列表加入 `archive` 与 archiver；外网探测覆盖 archiver 与 seaweedfs；
    - 日志扫描的密钥集合加入审计签名私钥、`guling_archiver` 口令与 archiver 的 S3 密钥。

## 边界情况

- **截止附近的会话事件**：`created_at` 早于截止时间、但在作业读取后才提交的行，由水位与 1 小时回看纳入下一期。单条插入是自动提交的短事务，10 分钟的执行延迟已足够，回看是第二道保险；超出回看的行记 `session-stale`，不纳入。
- **archiver 停机数天**：恢复后逐日补齐，每个检查点仍以对应日的截止时间计算。签名延迟会被控制台与校验工具标注为迟签。超过 1 小时回看的迟到会话事件记 `session-stale`。
- **新租户**：第一条审计记录所在日起生成；首个检查点 `prevHash` 为 64 个 0。
- **密钥轮换**：新私钥上线前，先把新公钥加入 server 与 archiver 的公钥包并登记指纹；旧公钥永久保留。检查点以 `kid` 选择公钥。
- **数据库所有者删除检查点表最近几行（截断）**：对账发现与桶中不一致（`audit.archive-mismatch`）；`--archive-dir` 报告归档中有更新的检查点。只凭包本身发现不了（校验工具如实提示）。
- **所有者回滚或覆盖归档对象**：PUT 前 HEAD、LIST 版本检查与 `--archive-dir` 的"同一序号多个正文"发现。
- **数据库所有者删除整个会话**：叶子仍在，`--deep` 报告"叶子有、行无"；`session.purged` 审计缺失即可区分正常清理与篡改。
- **中断（`interrupted`）的会话**：首次中断时 `closed_at` 即被设定，之后关闭不改变它。
- **到期时仍有 `unknown` 写操作或待审查的紧急访问**：不清理，每轮跳过并计数（运维须人工处置后才会清理）。
- **保留期缩短后又延长**：冷静期截止时间不变（只有缩短会设置冷静期）。
- **单期审计行很多**：归档对象按 16 MiB 分部分；取证包超过 64 MiB 时拒绝（413），提示缩小检查点区间。

## 不做

- **会话范围的取证包（含 L3 对话内容）**：后续步骤以双人控制提供——审计员申请、租户管理员批准、一次性、绑定会话、24 小时有效。R15 的傀儡审计员问题（租户管理员可新建并控制审计员）会削弱双人控制，须在那时一并处理。
- **外部锚定**（RFC 3161 可信时间戳、异地或第三方发布）：会新增出域通道；运维文档建议把每日检查点哈希抄送到另一管理域。
- **每小时或更短周期的检查点**：格式已支持任意截止时间，只差调度配置。
- **签名私钥进入 OpenBao Transit、国密 SM2 / SM3 签名与哈希、`session_events.payload` 列级加密后的行哈希版本**：随 4.3（格式以 `sig.alg`、`kid` 与版本字符串区分，校验工具同步增加）。
- **archiver 数据库口令交由 OpenBao 静态角色轮换**：随 4.3a（规格 019）。
- **归档对象加密**（SSE 或信封加密）：本步归档对象最高 L2，依赖生产数据盘加密；随 4.3 评估。
- **按接收方公钥加密取证包**。
- **诉讼保全**（对单个会话暂停保留期清理）与清理前双人确认。
- **"严格模式"**：归档中断超过阈值时拒绝新会话或写操作。
- **审计记录本身的保留期删除**：数据库内永久保留；NFR-CMP-002 的"可配"以归档对象锁保留期满足。
- **内核侧会话副本的主动清理**：不触碰 DSH_HOME；以 4.6 运行时池回收约束实例存活时间低于最短保留期。
- **`entity_handles` 映射的删除**：随 5.3。
- **归档对象的生命周期迁移、跨站点复制。**
