---
status: accepted
date: 2026-11-15
related: [REQ-KB-001, REQ-KB-002, REQ-OPS-004, REQ-DP-002, NFR-SEC-007, NFR-PRIV-002, ADR-0006, ADR-0007, ADR-0024, ADR-0025, ADR-0027, ADR-0029, ADR-0033]
amends: [ADR-0006, ADR-0007, ADR-0025, ADR-0027]
---

# ADR-0035 文档解析：docling + RapidOCR 的无出口沙箱容器由 server 编排；原文与解析结果以租户 DEK 加密存平台数据库；L3 文档只在域内

## 背景

步骤 5.1（REQ-KB-001）要把用户上传的 PDF（文本型与扫描型）、DOCX、XLSX 与图片解析为文本、段落层级与表格结构，并在合成基准集上达到字符准确率 ≥ 99%（文本型 PDF）、≥ 95%（扫描件中文 OCR）、表格单元格还原率 ≥ 90%。解析结果供 5.2 知识库切分、索引与"结果可追溯出处"。

约束：

- 上传文件是不可信输入。恶意 PDF、压缩炸弹、XML 实体膨胀、超大图片都必须考虑；解析器的漏洞不能扩散到持有密钥或数据库权限的进程。
- 数据不出域：解析、OCR 与模型权重全部在域内，运行时不得联网（宪章 3；NFR-PRIV-002）。
- 文档与解析出的文本可能含 L3 自由文本：静态加密要与 ADR-0025 一致，租户加密擦除（5.3）必须覆盖它们；L3 内容不得到达可能出域的模型。
- 架构已预留 Python 服务 `services/doc-parser`（arc42 5.2、实施方案 5.1 第 2 条："Python 只用在 AI 数据处理"）；许可证优先 Apache-2.0 / MIT / BSD，AGPL 默认不进安装包。
- 镜像同时构建 amd64 与 arm64；本步下载总量控制在 5 GB 以内。

## 决策驱动因素

- 达到 REQ-KB-001 的三项准确率，尤其是中文扫描件与表格结构。
- 解析器被攻破时：拿不到业务密钥，碰不到数据库，连不出去，也看不到其他租户的文档。
- 组件少：不为一个低频批处理新增对象存储实例、消息队列或常驻 Python Web 框架。
- 许可证、多架构与离线可构建；模型权重不能成为代码执行入口。

## 考虑过的方案

### 解析引擎

1. **纯 TypeScript：pdf.js + mammoth + ExcelJS + tesseract.js，在 server 内运行**：不引入 Python；但 pdf.js 不给表格结构（PDF 表格还原率无从谈起），tesseract 的中文识别弱于 PP-OCR 系列，而且解析发生在持有密钥的 server 进程里。被否决。
2. **Apache Tika + Tesseract（Java）**：一个容器覆盖多种格式；但表格结构弱、中文 OCR 同样弱，引入 JVM。被否决。
3. **MinerU / Marker / PyMuPDF 系**：版面效果好，但 AGPL / GPL（PyMuPDF 为 AGPL）。被否决（许可证）。
4. **Unstructured（hi_res）**：依赖 detectron2 / YOLOX 等，镜像远超 5 GB 预算。被否决。
5. **PaddleOCR PP-Structure（PaddlePaddle 框架）**：中文与表格效果好；但框架体积大、arm64 支持弱。被否决。
6. **上游 `docling-serve-cpu` 镜像**：开箱即用，但 CPU 镜像约 4.4 GB（官方 README），带 HTTP 框架与可选界面，运行时可能下载模型，供应链不受我们的哈希锁定。被否决。
7. **docling（MIT）+ RapidOCR（Apache-2.0，ONNX 版 PP-OCR 模型）+ TableFormer，在自建最小镜像中运行（选定）**：docling 自带 PDF（docling-parse，MIT；pypdfium2）、DOCX（python-docx）、XLSX（openpyxl）与图片管线和表格结构模型；RapidOCR 以 onnxruntime 运行 PP-OCR 中文检测 / 识别模型，不需要 PaddlePaddle；torch 取 CPU 版；模型权重只允许 safetensors 与 ONNX，按提交级修订与 SHA-256 在构建阶段下载并烘焙进镜像，`trust_remote_code=False`，运行时离线。

### 隔离

1. **在 server 进程内解析**：最简单，被否决（解析器漏洞即 server 被攻破）。
2. **每份文档启动一个容器**：隔离最强，但需要容器运行时权限（Docker 套接字或 Kubernetes Job 创建权限）交给 server，并且每份文档都付出模型加载时间。被否决。
3. **常驻解析容器，独占一个内部网络且是该网络上唯一的监听者，每个作业一个子进程，作业前后清场（选定）**：容器去掉全部能力、只读根文件系统、非 root、限制内存 / CPU / 进程数；`/work` 与 `/dev/shm` 为 `noexec,nosuid,nodev` 的 tmpfs，每个作业开始前清空并核对；只接新的内部网络 `docparse`，该网络上另一个成员是只出站的 server，因此解析器发不出任何连接；每个作业在资源受限的子进程中运行，结束后杀掉除监听进程、init 与已登记 zygote 外的全部进程；监听进程处理固定次数后退出、由重启策略换新。解析器只持有它自己的 TLS 证书与私钥，不知道租户、空间与文件名。**生产服务多于一个租户时，必须以 gVisor 运行解析器或为每个租户配置独立的解析器池**（server 启动检查强制）。

### 编排者

1. **新的独立进程（如 `doc-worker`）**：把解密能力与解析器的连接放在 server 之外；但它同样需要 server 已有的数据库角色与 `columns` DEK 能力，换来的只是多一类进程。被否决。
2. **data-plane**：data-plane 是权限执行点、唯一在 kernel 网络监听的服务，不应再承担大文件的接收与解析编排。被否决（本步 data-plane 对文档表没有任何授权；5.2 决定其读取方式）。
3. **server（选定）**：上传本就经 server；server 已有 `columns` 系列 DEK 的创建与解包能力（ADR-0025）；以作业循环领取任务、解密、经 mTLS 发给解析器、边读边限并严格校验返回、规范化、经模型网关做本地监督复核以确定级别、加密写回。

### 存储

1. **SeaweedFS（新桶）**：对象存储是文件的常规去处；但 4.5 起对象存储只在 `archive` 网络、只对 archiver 开放（server 接触不到对象锁的侧门端口，规格 018）。让 server 接入要么破坏该约束，要么再起一个 SeaweedFS 实例与网络，并新增 S3 身份与生命周期管理。被否决（现阶段）。
2. **平台数据库 `bytea`，以租户 `columns` 系列 DEK 加密（选定）**：一个表存密文块（原文、解析结果），与元数据在同一事务中写入和删除；RLS、审计、加密擦除全部沿用；单文件上限 64 MiB。代价是数据库与备份体积增长、大值经过 WAL；存储放在端口 `DocumentBlobStore` 之后，规模到达门槛时以新 ADR 换成对象存储。
3. **明文存储、依赖数据盘加密**：与 ADR-0025 的方向相反。被否决。

### 作业队列

1. **pg-boss**（ADR-0007 列出的任务队列）：它自带的作业表不在租户 RLS 模型内，作业载荷（含文档标识与租户）需另行处理；新增依赖与迁移之外的表。被否决（只对解析作业）。
2. **`doc_files` 状态列 + security definer 领取函数（`for update skip locked`，按租户轮转）（选定）**。

### L3 文档

1. **把文档中的标识换成实体句柄**：自由文本中的标识识别不可靠，漏换即泄露；句柄只用于连接器声明的结构化字段（ADR-0019）。被否决。
2. **按有效级别隔离（选定）**：有效级别取声明、空间下限（临床空间默认 L3）、规则扫描、本地监督复核（复核不确定按 L3）的最高者；文档文本中的 `⟦` / `⟧` 及同形字符中和；5.2 的片段只由 data-plane 提供，L3 片段以 `⟦L3⟧` 包裹（ADR-0029），路由可能出域的会话在检索阶段就收不到 L3 片段，网关的 `l3-marker` 为第二道防线。

## 决策

- **引擎**：docling + RapidOCR（ONNX PP-OCR 中文模型）+ TableFormer，CPU 推理；`services/doc-parser` 自建镜像：基础镜像按摘要锁定，Python 依赖以精确版本与哈希安装（`--require-hashes`，只装二进制轮子），模型权重只允许 safetensors / ONNX、按提交级修订与 SHA-256 烘焙；解析前检查以 `defusedxml` 处理 OOXML 部件；运行时设置离线环境变量，且网络上本就无路可走。下载预算：单架构 ≤ 2 GB、本步合计 ≤ 5 GB，超出须用户同意。
- **沙箱**：常驻容器 + 内部网络 `docparse`（唯一监听者，零出口）+ 每作业子进程（资源上限、超时）+ 作业前后清场 + 定期换新；多租户生产须 gVisor 或每租户解析器池；Kubernetes 以 NetworkPolicy（入站只放行 server，出站全拒）与 Pod Security `restricted` 实现。
- **连接**：server → doc-parser 与 server → 模型网关复核接口为 mTLS（TLS 1.3，ADR-0033；规格 028 连接清单第 31、32 行）。
- **编排**：server 的作业循环；解析器的返回视为不可信数据，在 `packages/core` 中按 schema、枚举与上限严格校验，再由 TypeScript 构建规范文本、偏移与切分（解析器无法伪造前后不一致的出处）。
- **存储**：表 `doc_files`（元数据，文件名加密）与 `doc_blobs`（`source` / `parsed` 两种密文块，复合外键），租户 `columns` 系列 DEK、AES-256-GCM（国密模式随套件），附加数据绑定租户 / 表 / 列 / `<文件 id>:<种类>`。
- **L3**：按有效级别隔离，不做句柄化（见上）。

## 后果

- 正面：
  - 解析器被攻破时拿不到业务密钥、数据库与网络，横向移动只剩宿主内核逃逸（多租户生产另有 gVisor 或按租户隔离）；
  - 文档、文件名与解析结果在库、备份与数据盘中都是密文，租户加密擦除自动覆盖；
  - 不新增对象存储实例、队列或 Python Web 框架（监听用标准库）；
  - 出处偏移由 TypeScript 统一计算，5.2 只消费一种格式；L3 文档有明确的域内边界。
- 负面 / 代价：
  - 仓库引入 Python 工具链与约 2.5–3.5 GB 的镜像（profile `kb`，不计入 core 配置的内存与下载）；
  - 常驻容器中，被攻破的作业子进程可篡改本份文档的解析结果、读取解析器的 TLS 私钥；与同一容器后续作业之间只靠清场与换新隔离（规格 030 的 R53）；
  - 监督复核增加解析耗时与本地推理负载；复核不可用时文档一律为 L3，云端编排的会话用不上这些文档；
  - 文档密文进入 WAL 与数据库备份：单份删除在备份到期前仍可由持有 DEK 者恢复（规格 030 的 R56）；
  - 数据库体积随文档增长；超过门槛（规格 030 设计第 8 节）须以新 ADR 迁到对象存储；
  - server 多接入一个内部网络（只出站）。

## 对既有 ADR 的补充（本 ADR 接受时写入）

- **ADR-0006**：Python 服务 `doc-parser` 作为独立部署单元：理由是"处理不可信输入的解析器与持有密钥的进程隔离"，在网络层可验证（只在 `docparse` 网络、零出口）。它不属于前四类进程中的任何一类，也不连接数据库或 OpenBao。
- **ADR-0007**：文档解析作业不使用 pg-boss，而用 `doc_files` 的状态列与 security definer 领取函数——pg-boss 的作业表不在租户 RLS 模型内、需另行处理作业载荷，且一个状态列足够；其他任务是否使用 pg-boss 不受影响。
- **ADR-0025**：
  - 列读写矩阵增加两行：`doc_files.filename`（写入者 server、读取者 server）与 `doc_blobs.content`（`kind` 为 `source` 或 `parsed`；写入者 server、读取者 server，5.2 另定）。本步 data-plane 对这两张表没有授权。
  - 行键新增种类 `docBlob`：`<文件 id 的规范 uuid 文本>:<种类>`，种类为 `source` 或 `parsed`；改动种类即解密失败。
  - 单个加密值最大 64 MiB，以一次 AEAD 加密（不分段）：AES-256-GCM 的单次上限远大于此，SM4-CTR + HMAC-SM3 同样适用；`check (octet_length(content_enc) between 34 and 67108914)`；`STORAGE EXTERNAL`。DEK 预算照常按次数扣减（每份文档 3 次）。

- **ADR-0027**：
  - 复核接口（`POST /internal/review`）增加第二类调用方 server：服务令牌 `sub: server`、`aud: model-gateway`、`typ: doc-review`，`tenantId` 在令牌声明中且须与请求体一致；请求体 `{ tenantId, spaceId, purpose: "document", units }`，不带 `instanceId`；该类令牌只在 `/internal/review` 上被接受；监督后端不在域内时拒绝。
  - 网关从 `platform/model-gateway/peer-public-keys` 的 `serverEd25519` / `serverSm2` 取得 server 公钥，按 `sub` 选择公钥集合（规格 019 / ADR-0024 的播种与运维策略同步）。
  - 文档复核的缓存作用域为（租户, 空间），不写入实例作用域。
  - 排队：文档复核为低优先级类，排在出域复核与工具结果注入复核之后，不挤占会话的出域复核与其截止时间。

## 验证方式

- 规格 030 的测试：解析器容器的网络探测（到 server、数据库、模型网关、OpenBao 与外网全部失败）；攻击样本集逐项得到预期错误码且容器存活；作业前后清场与 `noexec` 测试；隔离方式的启动检查；模型 pickle 锁测试；`doc_blobs` / `doc_files` 的 RLS、复合外键与明文为零扫描；附加数据换租户 / 种类即解密失败；有效级别与标记中和单测；`pnpm kb:bench` 基准达标；5.2 的负例测试（路由可能出域的会话检索不到 L3 片段）。
- 依赖规则：只有 `apps/server` 的组合根引用解析器客户端；读取解析结果的端口不得被运行时与会话代理引用；许可证扫描覆盖 Python 依赖与模型权重。

## 修订记录

- 2026-11-15 初稿（proposed），随规格 030 起草。
- 2026-11-15 按规格 030 的安全与文档审查修订（协调者决定）：L3 文档只在域内（不做句柄化，解析时本地监督复核、空间下限、标记中和、5.2 约束）；作业前清空 `/work` 与 `/dev/shm`、多租户生产须 gVisor 或每租户池；模型权重只允许 safetensors / ONNX；`defusedxml`；`amends` 增加 ADR-0007（不用 pg-boss）与 ADR-0025（矩阵两行、`docBlob` 行键、64 MiB 单次 AEAD）；本步 data-plane 无授权。
- 2026-11-15 按文档复审：`amends` 增加 ADR-0027（复核接口的第二类调用方、server 公钥、文档复核的缓存作用域与低优先级排队）。
