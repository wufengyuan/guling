---
status: approved (autonomous, 2026-11-15)
spec: 030-doc-parser
adrs: [ADR-0035, ADR-0006, ADR-0007, ADR-0009, ADR-0016, ADR-0022, ADR-0025, ADR-0026, ADR-0027, ADR-0029, ADR-0030, ADR-0031, ADR-0033]
---

# 文档解析服务 设计

## 方案

### 1. 总览

```
浏览器 ──POST 原始字节──▶ edge ──▶ server /api/admin/spaces/{id}/documents
                                     │ 权限、在途字节、魔数、大小、配额、限流
                                     │ 加密 source（租户 columns DEK）→ doc_blobs；doc_files = queued；审计 doc.uploaded
                                     ▼
                         server 作业循环（doc_claim_next，按租户轮转）
                                     │ 解密 source
                                     │ mTLS（TLS 1.3）POST /v1/parse，docparse 网络（连接清单第 31 行）
                                     ▼
                  doc-parser 容器（docparse 网络唯一监听者，零出口，无业务密钥）
                     监听进程（标准库）──▶ 作业子进程（资源上限）：解析前检查 → docling + RapidOCR + TableFormer
                     ◀── guling-parse-raw-v1（JSON，≤ 32 MiB） ── 清场
                                     │
                         server：边读边限、schema / 枚举 / 上限校验 → packages/core 规范化（中和标记字符）、
                                 规范文本、偏移、chunk-v1 → 规则检测 → 监督复核（模型网关，第 32 行）
                                 → 有效级别 → 加密 parsed → doc_blobs；doc_files = parsed；审计 doc.parsed（同一事务）
                                     │
                         5.2：DocumentStore.readParsed → 切分 / 索引；检索只经 data-plane 工具总线（AC22）
```

解析器不连接数据库、OpenBao、对象存储、模型网关或其他任何服务；它只回答 server 的请求。

### 2. 解析器服务（`services/doc-parser`）

目录：

```
services/doc-parser/
  pyproject.toml              # 元数据；不在此解析依赖
  requirements.lock           # 精确版本 + 哈希（运行时）
  requirements-bench.lock     # 基准生成器的附加依赖（reportlab 等）
  models.lock.json            # 模型名称、来源、提交级修订、文件、格式（safetensors / onnx）、SHA-256、许可证
  config.json                 # 冻结的解析参数（OCR 模式、表格模式、阈值、上限）
  src/guling_doc_parser/
    server.py                 # 监听进程：TLS、请求校验、作业调度、清场、换新（只用标准库）
    job.py                    # 作业子进程入口：资源上限 → 解析前检查 → 引擎 → 原始结果
    zygote.py                 # 预加载 fork（T001 选用时）
    precheck.py               # ZIP / XML / PDF / 图片的解析前检查
    engine.py                 # docling 管线配置（RapidOCR、TableFormer），块与表格映射
    hidden.py                 # 不可见文字检测（T001 实测后确定范围）
    raw.py                    # guling-parse-raw-v1 的构造与自检
    logs.py                   # 结构化日志与字段白名单
    batch.py                  # 批处理模式（基准与现场评估）：同一 job 代码路径
  benchmark/
    generate.py               # 合成语料生成器（固定种子）
    templates/                # 版式模板（主集）
    attacks/                  # 攻击与异常样本的生成器与预期结果
    thresholds.json           # 门槛（与规格 AC14 一致）
    holdout/                  # 留出集模板（AC15，冻结参数之后由独立代理编写）
  tests/                      # unittest（标准库）与 run.py（命名检查），在镜像的 test 阶段离线运行
```

**监听进程（`server.py`）**：

- `http.server.HTTPServer`（单线程）+ `ssl.SSLContext(PROTOCOL_TLS_SERVER)`：`minimum_version = maximum_version = TLSv1_3`、`verify_mode = CERT_REQUIRED`、加载内部 CA 与吊销列表（规格 028 的 CRL 文件；`VERIFY_CRL_CHECK_LEAF`），握手后核对客户端证书 DNS SAN 恰为 `server.guling.internal`，否则关闭连接。TLS 参数不经 `packages/tls`（Python 进程），作为原语清单中登记的、有测试覆盖的例外（第 14 节）。
- 路由只有 `POST /v1/parse` 与 `GET /healthz`（healthz 同样要求客户端证书；容器健康检查用进程内探针文件，不发网络请求）。
- 请求校验：`Content-Length` 必填且 ≤ 64 MiB；`Guling-Format` ∈ `pdf | docx | xlsx | png | jpeg | tiff`；`Guling-Job-Id` 为 UUID；`Guling-Deadline-Ms` 为 10,000–900,000 的整数。不合规 → 400。
- 忙（已有作业）→ 503 `busy`。
- **作业前清空**：删除 `/work` 与 `/dev/shm` 下的全部条目（含隐藏文件），再列目录核对为空；不为空（例如被残留进程重新写入）→ 返回 503 并退出换新。
- 把请求体写到 `/work/<jobId>/input.<扩展名>`（0600），启动作业子进程（见下），等待至截止时间；超时 → 强杀子进程，返回 422 `doc-timeout`。
- 子进程正常结束：读取 `/work/<jobId>/out.json`（≤ 32 MiB，否则 422 `doc-parser-output-invalid`），原样返回 200，不在监听进程中解析 JSON；子进程以约定的退出码报告文档级错误 → 422 `{ code }`；被 OOM 杀死（`SIGKILL` 且无退出码）→ 422 `doc-resource-limit`。
- **作业后清场**：响应发出后，枚举 `/proc`，向除自身、PID 1（init）与已登记 zygote 外的全部进程发送 `SIGKILL`，删除 `/work/<jobId>`；清场完成之前不接受下一个请求。
- **zygote 登记**：记录 zygote 的 PID 与 `/proc/<pid>/stat` 中的启动时间；每次作业前核对，不一致或已退出 → 退出换新。
- **换新**：累计处理 `DOC_PARSER_MAX_JOBS` 个作业后退出（退出码 0），compose `restart: always` / Kubernetes `restartPolicy: Always` 换新进程（zygote 随之换新）。
- 启动时 `prctl(PR_SET_DUMPABLE, 0)`（`ctypes` 调用 libc）；启动自检：模型文件 SHA-256 与 `models.lock.json` 一致、`/opt/models` 下没有 pickle 文件、TLS 文件存在且证书剩余有效期 ≥ 7 天、`/work` 与 `/dev/shm` 为空且挂载选项含 `noexec,nosuid,nodev`、根文件系统只读、`KB_PARSER_ISOLATION=gvisor` 时内核为 gVisor（`/proc/version` 特征，T001 确认），任一失败即退出。

**作业子进程（`job.py`）**：

- 冷启动方式：`subprocess.Popen([sys.executable, '-I', '-m', 'guling_doc_parser.job', …], env=最小环境, close_fds=True, start_new_session=True)`；`preexec_fn` 中设置 `RLIMIT_CPU`（默认 900 s）、`RLIMIT_FSIZE`（256 MiB）、`RLIMIT_NOFILE`（256）、`RLIMIT_CORE`（0），写 `/proc/self/oom_score_adj = 1000`。内存上限由容器 cgroup 负责（`RLIMIT_AS` 与 torch / onnxruntime 的虚拟地址预留冲突，T001 确认后决定是否另加 `RLIMIT_DATA`）。
- **zygote 方式**（T001 决定：模型加载 > 3 s 且引擎在加载后无后台线程时采用）：zygote 在接收任何文档之前加载模型，`PR_SET_DUMPABLE = 0`，只经监听进程在启动 zygote 之前以 `socket.socketpair(AF_UNIX, SOCK_SEQPACKET)` 创建、以继承的文件描述符传给它的一端接收指令（不使用任何有名或抽象 Unix 套接字，因此没有可供他人连接的地址）；指令为固定长度（作业 UUID 16 字节 + 截止时间 u32），长度或格式不符即退出；作为纵深防御，每条指令以 `SO_PEERCRED` 核对对端 PID 等于监听进程 PID，不符即退出。收到指令后 fork，子进程先关闭自己继承的这一端，再设置同样的资源上限；zygote 不读取任何文档。测试：作业子进程无法连接或写入 zygote（枚举自身的文件描述符不含该端，尝试连接任何抽象地址失败，伪造指令不被执行）。
- 环境：`HF_HUB_OFFLINE=1`、`TRANSFORMERS_OFFLINE=1`、`OMP_NUM_THREADS` 与容器 CPU 一致、无代理变量、`HOME=/work/<jobId>`、`TMPDIR=/work/<jobId>/tmp`。
- 流程：解析前检查（第 4 节）→ 引擎 → 不可见文字处理 → 构造原始结果并自检（类型、枚举、上限）→ 写 `out.json`。

**解析前检查（`precheck.py`，安全审查 M6）**：

- ZIP：
  1. 解析中央目录结束记录与中央目录；逐条读取对应的本地文件头，核对文件名、压缩方法（只允许 stored / deflate）、CRC、压缩与解压大小（含数据描述符）与偏移；重名、条目区间重叠、首个本地文件头之前或中央目录之后有多余数据 → `doc-corrupt`。
  2. 条目数 ≤ 10,000；逐条以 `zipfile.ZipFile.open` 分块读取，**按实际解出的字节计数**：累计 > 256 MiB 或某条目（≥ 1 MiB）实际压缩比 > 200 → 立即中止，`doc-archive-bomb`。
  3. `vbaProject.bin` → `doc-active-content`；CFB 魔数（`D0 CF 11 E0`，加密的 OOXML）→ `doc-encrypted`。
  4. 每个 `.xml` / `.rels` 部件：按 BOM 与 XML 声明确定编码，只接受 UTF-8 与 UTF-16（其他 → `doc-corrupt`）；解码后查找 `<!DOCTYPE` 与 `<!ENTITY`（命中 → `doc-active-content`）；再以 `defusedxml.ElementTree.fromstring(…, forbid_dtd=True, forbid_entities=True, forbid_external=True)` 完整解析，抛错 → 对应错误码。
  5. 不解压到磁盘；外部关系（`TargetMode="External"`）只计数为警告 `external-links-ignored`。
- PDF：pypdfium2 打开（需要口令 → `doc-encrypted`）；页数 ≤ `DOC_MAX_PAGES`（500）；页面尺寸 ≤ 200 × 200 英寸；文档级 JavaScript、`OpenAction`、嵌入文件只记警告。
- 图片：Pillow，`Image.MAX_IMAGE_PIXELS = 50,000,000` 且 `DecompressionBombWarning` 升级为错误；`verify()` 后重新打开；TIFF 帧 ≤ 500。
- 魔数核对：`Guling-Format` 与文件魔数一致；PDF 头前有其他格式签名（多格式拼接）→ `doc-type-mismatch`。
- `defusedxml`（PSF 许可，纯 Python）是本步唯一为安全新增的 Python 依赖；更简单的"只用正则查找 DOCTYPE"不能处理编码绕过，被否决（安全审查 M6）。

**引擎配置（`engine.py`，参数冻结在 `config.json`）**：

- docling `DocumentConverter`：PDF 用 docling-parse 后端；`do_ocr = true`，OCR 引擎 `RapidOcrOptions(backend = onnxruntime)`，检测 / 识别 / 方向分类模型与字典文件全部以本地路径显式给出（RapidOCR 默认会联网下载模型，显式路径加离线环境使其不可能发生）；图片输入与无文本层的页整页 OCR；`do_table_structure = true`，TableFormer 模式（`accurate` / `fast`）由 T001 按准确率与耗时决定。
- 一切模型加载调用显式 `trust_remote_code=False`；只加载 safetensors 与 ONNX 文件（加载前按 `models.lock.json` 核对格式与 SHA-256）。
- DOCX（python-docx）与 XLSX（openpyxl，只读模式，只取缓存值）走 docling 对应后端。
- 块映射：docling 的文档项 → `heading`（含层级）、`paragraph`、`list-item`、`table`、`caption`、`footnote`、`page-header`、`page-footer`、`formula`、`code`；图片中的文字以 `paragraph` 带 `ocr` 标志；表格为 `{ rows, cols, cells: [{ r, c, rs, cs, header, text }] }`。
- 位置：PDF / 图片为 `page`（1 起）与 `bbox`（页坐标，左上原点，单位 pt）；DOCX 为 `paragraph`（文档内段落序号，0 起）；XLSX 为 `sheet`（序号与名称）与 `range`（A1 记法）。

**原始结果 `guling-parse-raw-v1`**（schema 见 `docs/04-api/openapi/doc-parser.yaml` 的 `RawParseResult`）：

```json
{ "v": 1,
  "engine": { "parser": "guling-doc-parser 1.0.0", "docling": "<版本>", "ocr": "rapidocr <版本>", "models": "<models.lock.json 的 SHA-256>" },
  "format": "pdf",
  "pages": [{ "n": 1, "w": 595.3, "h": 841.9, "ocr": false, "ocrConfidence": null }],
  "blocks": [{ "type": "heading", "level": 1, "page": 1, "bbox": [72, 80, 523, 104], "text": "…", "flags": [] }],
  "warnings": ["external-links-ignored"],
  "stats": { "durationMs": 8123, "ocrPages": 0, "rssMb": 1830 } }
```

解析器不计算偏移、不切分、不判断级别，这些全部在 server 侧完成（第 6、7、10 节）。

**日志（`logs.py`）**：每行一个 JSON，只含规格 AC19 的白名单字段；根记录器挂过滤器：第三方记录器（docling、rapidocr、PIL 等）的记录改写为 `{ event: "lib.log", logger, level, errorType }`，丢弃消息与栈；作业子进程的标准输出与标准错误重定向到 `/dev/null`，只有监听进程写日志（子进程通过退出码与 `out.json` 报告）。

### 3. 镜像、模型与供应链（`deploy/docker/doc-parser.Dockerfile`）

- 阶段：
  1. `fetch`：基础镜像 `python:3.12-slim-bookworm@sha256:…`；`pip download --require-hashes --only-binary :all: -r requirements.lock`；按 `models.lock.json` 以**提交级修订**（40 位十六进制，不用分支或标签）下载模型并校验 SHA-256（只有此阶段有网络）。
  2. `runtime`：同一基础镜像；`pip install --no-index --find-links /wheels --require-hashes`；复制模型到 `/opt/models`（只读）；`useradd -u 10001`；无编译器、无 `pip` 缓存；`ENTRYPOINT ["python", "-I", "-m", "guling_doc_parser.server"]`。
  3. `test`：`runtime` + 测试代码，`python tests/run.py`（标准库 `unittest` 加命名检查，不引入 pytest）。
  4. `bench`：`runtime` + `requirements-bench.lock`（reportlab，BSD）+ Debian 包 `fonts-noto-cjk`（OFL，按快照源锁定版本）+ 生成器。
- **模型权重格式**（安全审查 M5）：只允许 `.safetensors` 与 `.onnx`。`models.lock.json` 每项带 `format` 字段；`fetch` 阶段拒绝其他扩展名；`runtime` 阶段的构建内测试与启动自检扫描 `/opt/models`，以扩展名（`.bin`、`.pt`、`.pth`、`.pkl`、`.pickle`、`.ckpt`）与魔数（pickle 协议头 `\x80\x02`–`\x80\x05`、torch zip 中的 `data.pkl`）拒绝 pickle。docling 版面与 TableFormer 模型若只有 pickle 版本，T001 停止并请用户决定（不在构建中加载 pickle 再转换）。
- torch 取 CPU 轮子（PyTorch CPU 索引的固定文件哈希），避免 amd64 上的 CUDA 依赖（上游 `docling-serve` 的 amd64 基础镜像因此约 8.7 GB）。
- **体积估算（T001 实测替换）**：基础镜像约 50 MB（压缩）；torch CPU 约 200 MB；docling、onnxruntime、openpyxl、python-docx、Pillow、pypdfium2、defusedxml 等约 150–250 MB；模型（版面、TableFormer、PP-OCR 检测 / 识别 / 方向分类）约 400–600 MB；`bench` 阶段的字体与 reportlab 约 100 MB。单架构下载 ≈ 1–1.3 GB，运行镜像解压后 ≈ 2.5–3.5 GB。门限：单架构下载 ≤ 2 GB、运行镜像 ≤ 4 GB、本步合计下载 ≤ 5 GB；超出即停止并请用户决定（不得为压体积换用 AGPL 组件）。本地开发只构建本机架构。
- **许可证**：`tools/stack` 的许可证扫描增加 Python 锁文件与 `models.lock.json` 的许可证字段；锁文件测试断言不含 `pymupdf`、`fitz`、`mupdf` 等 AGPL 包。
- 依赖更新：锁文件只能由 `pnpm kb:lock`（在 `fetch` 同版本基础镜像的一次性容器中生成）更新，拒绝发布不满 3 天的版本。
- 锁文件与模型的 SHA-256 是完整性校验，不是密码用途（第 14 节登记为非密码例外）。

### 4. 沙箱与威胁模型

| 威胁 | 例子 | 控制 | 验证 |
|---|---|---|---|
| 解析器内存破坏 → 代码执行 | pdfium / Pillow / onnxruntime 漏洞的恶意 PDF 或图片 | 子进程隔离；容器零出口、无业务密钥、只读根、无能力、非 root；清场与换新；多租户生产须 gVisor 或每租户解析器池 | 网络探测；清场测试；能力与挂载检查；隔离方式启动检查 |
| 横向移动 | 连接数据库、OpenBao、模型网关、data-plane、外网 | `docparse` 网络只有解析器监听、server 只出站；Kubernetes 出站全拒（含 DNS） | 冒烟 `docParserNetworkCheck`；`k8s` 网络测试 |
| 跨作业（跨租户）泄露或投毒 | 作业留下后台进程或文件窥探 / 篡改下一个作业 | 单作业并发；作业后杀进程；**作业前清空并核对 `/work` 与 `/dev/shm`**；`noexec,nosuid,nodev`；监听进程与 zygote 不可转储、zygote 登记核对；换新 | 清场测试；ptrace 测试；`noexec` 测试 |
| 解析器 TLS 私钥被读取 | 被攻破的作业读取挂载的私钥（同 uid） | 私钥只能在 `docparse` 网络上冒充解析器，而该网络上只有解析器与只出站的 server；证书可吊销、有效期短（规格 028 C 类）；写入 R53 | — |
| 恶意模型权重 | pickle 反序列化执行代码；远程代码 | 只允许 safetensors / ONNX；提交级修订 + SHA-256；`trust_remote_code=False`；pickle 锁测试 | 锁测试；启动自检 |
| 压缩炸弹 | 嵌套 / 重叠条目 ZIP；头部谎报大小；高压缩比 PDF 流 | 本地头与中央目录交叉核对；流式实测解压大小；PDF：cgroup 内存、CPU 与墙钟上限 | 攻击样本 |
| XML 实体膨胀 / 外部实体 | 十亿笑声、`SYSTEM` 实体、UTF-16 中隐藏 DTD | 解码后匹配、只接受 UTF-8 / UTF-16、`defusedxml` 完整解析 | 攻击样本 |
| 图片炸弹 | 10 万 × 10 万像素 PNG | 像素上限并把警告升级为错误；TIFF 帧 ≤ 500 | 攻击样本 |
| 活动内容 | PDF JavaScript / `OpenAction` / 嵌入文件；DOCX 宏、外部模板 | 不执行、不提取、不跟随（本就无网络）；宏文件拒绝 | 攻击样本 |
| 类型混淆 | PNG 头的 PDF、改扩展名 | server 与解析器两侧魔数检查 | 攻击样本；server 单测 |
| 输出炸弹 / 伪造输出 | 被攻破的解析器返回超大或畸形 JSON、越界页码、非法枚举、迟迟不返回 | 监听进程 32 MiB 上限；**server 边读边限 32 MiB、自设截止时间**、schema / 枚举 / 上限校验，失败告警 | `raw-schema.test.ts`；`doc-worker.test.ts` |
| 资源耗尽（拒绝服务） | 大量或超大上传 | 在途字节上限、每租户 / 每空间配额、限流、每租户排队上限、每租户并发 1、按租户轮转 | 单测 |
| 标记伪造 | 文档含 `⟦L3⟧` 或同形字符，伪造 / 闭合标记或让出域请求被反复拒绝 | 规范化时中和（第 7 节） | `canonical.test.ts`；攻击样本 |
| 提示注入 | 正文、隐藏文字、图片中的指令 | 来源标记、规则与监督检测（标记）、不可见文字丢弃；进入模型只经工具总线 | 第 10 节 |
| 信息泄露到日志 | 文件名、文本片段 | 解析器不知道文件名；日志白名单；第三方日志去消息 | 哨兵测试 |
| 宿主内核逃逸 | 容器逃逸漏洞 | 默认 seccomp、无能力、`no-new-privileges`；多租户生产须 gVisor 或每租户池；剩余风险 R53 | — |

### 5. 网络、传输与隔离方式

- **compose**（`deploy/compose/docker-compose.yml`，profile `kb`）：
  - 网络 `docparse`：`internal: true`，172.30.80.0/24；`ip_range` 之外的固定地址：`doc-parser` 172.30.80.10（监听 9443），server 172.30.80.20（只出站，不在该地址监听）。
  - `doc-parser`：`user: 10001:10001`、`read_only: true`、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、`init: true`、`pids_limit: 512`、`mem_limit`（T001 定，预计 4g）、`cpus: 2`、`tmpfs: ["/work:size=1g,mode=0700,uid=10001,noexec,nosuid,nodev", "/dev/shm:size=256m,mode=1777,noexec,nosuid,nodev"]`、`restart: always`；只挂载 `doc_parser_tls`（证书与私钥）、内部 CA 与 CRL；`KB_PARSER_ISOLATION=gvisor` 时 `runtime: runsc`。
  - server：`networks` 增加 `docparse`（固定地址），`extra_hosts` 增加 `doc-parser.guling.internal: 172.30.80.10`；环境 `KB_ENABLED`、`DOC_PARSER_URL=https://doc-parser.guling.internal:9443`、`KB_PARSER_ISOLATION`、`MODEL_GATEWAY_REVIEW_URL`（第 32 行）。
  - 冒烟的"每个容器只接入其允许的网络"清单更新：server 增加 `docparse`；`doc-parser` 只有 `docparse`。
- **隔离方式**（规格 AC5）：
  - `single-tenant`：一个解析器服务一个租户；server 配置 `KB_TENANT_ID`，其他租户的上传返回 403 `kb-tenant-not-allowed`；本地与测试默认此方式且不要求 `KB_TENANT_ID`（`NODE_ENV` 非 production 时警告）。
  - `gvisor`：解析器以 gVisor 运行；server 在启动时经 `GET /healthz` 的 `engine.sandbox` 字段（解析器启动自检得出）核对为 `gvisor`，不符即拒绝启动。
  - `per-tenant`：`DOC_PARSER_POOLS` 为 `{ "<租户 id>": { "url", "identity" } }`；每个池是独立的容器、`docparse-<n>` 网络与证书身份 `doc-parser-<n>.guling.internal`；未登记的租户上传返回 403 `kb-tenant-not-allowed`；作业只发往本租户的池（`doc-worker.test.ts` 断言）。
- **TLS（规格 028 增补，本规格合入时写入其连接清单；第 30 行已为健康检查所用，故取 31、32）**：

  | # | 发起方 → 接收方 | 连接名 → compose 地址:端口（网络） | K8s | 目标 | 客户端认证 |
  |---|---|---|---|---|---|
  | 31 | server → doc-parser ✱（profile `kb`） | `doc-parser` → 172.30.80.10:9443（docparse）；`per-tenant` 时为各池 | CIP | mtls | server 证书（解析器只接受 `server` 身份） |
  | 32 | server → 模型网关复核接口 ✱（profile `kb`，4.4 之后） | `model-gateway` → 172.30.10.60:8091（app） | CIP | mtls | server 证书；服务令牌 `sub: server`、`typ: doc-review` |

  - 解析器证书由 `pki-internal/` 的角色签发（DNS SAN `doc-parser.guling.internal`，无 IP SAN），按规格 028 的 C 类（可吊销）处理；解析器不是 OpenBao 客户端：compose 由 `pnpm stack:up` 渲染到只挂载给它的文件，Kubernetes 为 Secret `guling-doc-parser-tls`（与规格 028 中非 OpenBao 客户端连接器的例外同类，加入 Secret 例外清单）。
  - 证书续期：渲染步骤写入新文件后，监听进程在下一次换新时加载；启动时剩余有效期 < 7 天即告警退出。
- **Kubernetes**（`deploy/helm/guling`，`kb.enabled`）：Deployment `doc-parser`（`per-tenant` 时每池一个 Deployment）、固定 ClusterIP、`automountServiceAccountToken: false`、`securityContext` 符合 `restricted`（`runAsNonRoot`、`seccompProfile: RuntimeDefault`、`capabilities.drop: [ALL]`、`readOnlyRootFilesystem`）、`emptyDir`（`medium: Memory`）挂 `/work` 与 `/dev/shm`（`noexec` 由 T011 以 `kubectl debug` 实测；不支持时以 gVisor 或启动自检拒绝补足并记录）、资源 requests / limits、`runtimeClassName`（`gvisor` 时必填）；NetworkPolicy：入站只允许 server 的 Pod 到 9443，`policyTypes: [Ingress, Egress]` 且出站规则为空；server 的 NetworkPolicy 出站增加到解析器 ClusterIP:9443。schema：`kb.enabled` 且 `profile: production` 时镜像必须带摘要、`kb.parser.isolation` 必填。

### 6. server 编排

**模块**：`packages/core/src/documents/`（领域，纯函数与端口）与 `apps/server/src/handlers/documents.ts`（路由）、`apps/server/src/doc-worker.ts`（作业循环，组合根注册）、`packages/db/src/documents.ts`（仓储）。

- `ports.ts`：`DocumentRepository`（创建、列出、取元数据、领取、完成、失败、删除、过期清理、配额汇总）、`DocumentBlobStore`（写 / 读 / 删除密文块）、`DocParserClient`（`parse(bytes, format, jobId, deadlineMs) → RawResult | DocFailure`）、`DocReviewClient`（`review(tenantId, spaceId, units, deadlineMs) → { identifiers, injection }[]`）。
- `raw-schema.ts`：解析器返回的校验（规格 AC9 的上限与全部枚举；以 `docs/04-api/openapi/doc-parser.yaml` 的 `RawParseResult` 为唯一 schema，运行时用文档 schema 校验，ADR-0015）。
- `canonical.ts`、`chunk.ts`：第 7 节。
- `levels.ts`：有效级别与 `chunkLevel`（第 10 节）。
- `metrics.ts`：基准打分（第 9 节），与 server 共用规范化。

**上传路由**：

1. 认证（`onRequest`）→ `can(p, 'doc.upload', { spaceId })`；空间状态为 active；隔离方式允许该租户。
2. **在途字节**：`Content-Length` 必填；进程内计数器加上该值后超过 `DOC_INFLIGHT_BYTES` → 503 `doc-busy`（在读取请求体之前）；请求结束（含失败）时扣回。
3. `Content-Type` 在允许列表；`Guling-Data-Level`、`Guling-Filename` 校验（解码后 NFC，去掉控制字符，1–255 字符）。
4. Fastify 为六种类型注册原始请求体解析器，`bodyLimit = DOC_MAX_BYTES`；魔数检查（PDF：前 1,024 字节内有 `%PDF-`；OOXML：`PK\x03\x04`；PNG / JPEG / TIFF 签名）。
5. 限流与排队上限。
6. `TenantKeyring.prepare(tenantId, 2)`（文件名与原文各一次；租户密钥不可用 → 503 `crypto-unavailable`，什么都不写）。
7. 事务：`select … from tenants where id = $1 for update`（串行化同租户的配额核对）→ 汇总该租户与该空间未删除文档的 `size_bytes + parsed_bytes`，加上本次大小超过配额 → 409 `doc-quota-exceeded` → 插入 `doc_files`（应用生成的 uuid v7；`status = queued`）、插入 `doc_blobs(source)`、写审计 `doc.uploaded`；审计失败 → 回滚 → 503 `audit-unavailable`。
8. 202。

**列表与元数据**：`can(p, 'doc.list', { spaceId })`；只有 `ownsSpace` 时解密并返回全部文件名；否则（租户管理员）有效级别为 L3 的行返回 `filename: null`、`filenameHidden: true`，且不解密该列。

**作业循环（`doc-worker.ts`）**：

- 在 `KB_ENABLED=1` 的 server 进程中启动，并发 `DOC_PARSE_CONCURRENCY`（默认 1；`per-tenant` 时每池 1）；每 2 秒或上传后立即唤醒。
- 领取：security definer 函数 `doc_claim_next(lease_seconds int, tenant_concurrency int) → (tenant_id, file_id)`（跨租户，只返回标识；授予 `guling_app`）：在 `status = 'queued'` 且 `next_attempt_at` 已到（或 `parsing` 且租约已过期）的行中，选"在途数小于上限、`last_served_at` 最早"的租户的最早一行，`for update skip locked`，置 `parsing`、`lease_until`、`attempts + 1`；`attempts` 已达 5 → 直接置 `failed`（`doc-parser-unavailable`）。之后的读写都在该租户上下文中经仓储进行（RLS）。
- 解密 `source` → `DocParserClient.parse`（`jobId` 为新随机 UUID，截止时间 `DOC_PARSE_TIMEOUT_MS`，默认 600,000）：
  - 客户端以 `AbortController` 在"截止时间 + 30 s"中止；响应体边读边计数，超过 32 MiB 立即中止连接 → `doc-parser-output-invalid` 并告警；
  - 连接失败 / 503 `busy` → 指数退避（10 s 起、上限 5 min）重新排队（`next_attempt_at`）；领取次数达到 5 → `failed`；
  - 422 `{ code }`（`code` 必须在文档级错误码枚举中，否则按输出不合规处理）→ `failed`（不重试）；
  - 200 → 校验 → 规范化与构建 → 规则检测 → 监督复核（第 10 节）→ 有效级别 → 加密 → 一个事务：确认行仍为 `parsing` 且未删除（否则丢弃）、插入 `doc_blobs(parsed)`、更新 `doc_files`（`parsed`、统计、`parsed_bytes`、`engine`、`warnings`、`effective_level`、`injection_flags`）、写审计 `doc.parsed`（与 `doc.level-raised`）。审计失败 → 回滚、按退避重新排队（不计入失败）。
- 过期清理（每小时）：`failed` 且早于 `DOC_FAILED_RETENTION_DAYS` 的文档删除 `source` 块，审计 `doc.deleted`（`failed-expired`）。
- 进程退出时放弃租约（不等待）；租约到期由其他实例接手。

**预览路由**：`can(p, 'doc.read-content', { spaceId })`（只有空间负责人）→ 先写审计 `doc.viewed`（页码）→ 解密 `parsed` → 返回该页（PDF / 图片）或该块区间（DOCX / XLSX，每页 200 块）的块。审计失败 → 503，不返回内容。

**权限动作**（`packages/core/src/authz.ts` 新增）：

| 动作 | 允许 |
|---|---|
| `doc.upload` | 空间负责人（`ownsSpace`） |
| `doc.list` | 空间负责人、租户管理员（L3 文件名对租户管理员隐藏） |
| `doc.read-content` | 空间负责人 |
| `doc.delete` | 空间负责人、租户管理员 |

`SpaceConfig.minDocLevel` 的修改沿用 `space.update`（租户管理员、空间负责人）；调低下限写审计 `space.config-changed`（已有事件）并在载荷中标出 `minDocLevel` 的新旧值。

### 7. 解析结果格式与 5.2 契约

**规范化与规范文本**（`canonical.ts`，纯函数）：

- 块文本、表格单元格、工作表名与文件名先规范化：NFC；去掉 NUL 与除 `\n`、`\t` 外的 C0 / C1 控制字符；行尾统一为 `\n`。
- **标记字符中和**（安全审查 H1）：以下码点替换为 `[` / `]`（左 / 右）：U+27E6 `⟦` / U+27E7 `⟧`、U+301A `〚` / U+301B `〛`、U+2E28 `⸨` / U+2E29 `⸩`、U+27EC `⟬` / U+27ED `⟭`、U+2983 `⦃` / U+2984 `⦄`、U+FF3B / U+FF3D（全角方括号，经 NFKC 视图核对）；另以 NFKC 视图检查，NFKC 后得到 U+27E6 / U+27E7 的任何码点同样替换。列表与规格 024 的中和函数共用一处定义（`packages/core/src/l3-marker.ts`，若规格 024 已提供则复用并扩充同形字符）。
- 表格块的文本：每行单元格以 ` | ` 连接，行以 `\n` 连接；合并单元格的文本只出现在左上格。
- 规范文本 = 非页眉页脚块的文本以 `\n\n` 连接；页眉页脚块保留在块列表中，不进入规范文本（但参与级别判定，第 10 节）。
- `spans`：每个进入规范文本的块的 `[start, end)`，以 **Unicode 码点**计。
- 确定性：同一原始结果两次构建逐字节相同（测试）。

**`guling-parsed-v1`**（schema 见 `doc-parser.yaml` 的 `ParsedDocument`；加密后存于 `doc_blobs(parsed)`）：

```json
{ "format": "guling-parsed-v1",
  "documentId": "…", "sourceFormat": "pdf", "engine": { … }, "pages": [ … ],
  "effectiveLevel": "L3", "levelSources": ["declared", "supervisor"],
  "blocks": [{ "id": "b00042", "type": "paragraph", "level": null,
               "loc": { "kind": "pdf", "page": 3, "bbox": [72, 300, 523, 360] },
               "text": "…", "table": null, "flags": ["ocr"], "injection": ["override-zh"] }],
  "canonical": { "text": "…", "spans": [{ "block": "b00042", "start": 10233, "end": 10391 }] },
  "chunks": { "version": "chunk-v1", "params": { "target": 600, "max": 1000 },
              "items": [{ "id": "c0007", "start": 10233, "end": 10788,
                          "anchors": [{ "block": "b00042", "start": 0, "end": 158 }, { "block": "b00043", "start": 0, "end": 395 }],
                          "loc": { "kind": "pdf", "pages": [3, 3] }, "section": ["b00031", "b00038"] }] },
  "warnings": ["low-ocr-confidence:3,7"], "stats": { … }, "trust": "untrusted-document" }
```

- `loc` 取值：`{ kind: "pdf" | "image", page, bbox }`、`{ kind: "docx", paragraph }`、`{ kind: "xlsx", sheet, sheetName, range }`；片段的 `loc` 为页码范围、段落范围或工作表与合并区域。
- `section` 记录节路径上标题块的标识（不重复文本）。
- 片段文本不存储（由区间从规范文本取出）。

**`chunk-v1`**（`chunk.ts`，纯函数）：

1. 按标题把块序列划分为节（一个标题到下一个同级或更高级标题之前）；片段不跨节。
2. 节内按顺序累积块，累积长度达到目标（600 码点）且下一块会使长度超过上限（1,000）时结束当前片段。
3. 单块超过上限：在句末标点（`。！？；` 与 `. ! ? ;` 后接空白）处切分，仍超长则在上限处硬切。
4. 表格块单独成片；超过上限的表格按行组切分，每组重复表头行（表头行的锚点指向原表格块）。
5. 不足 100 码点的片段与同节的前一片段合并（若合并后不超过上限）。
6. 页眉页脚块不进入任何片段。

**5.2 契约**：

- 读取：`DocumentStore.readParsed(tenantId, documentId) → ParsedDocument`（仓储解密并按 schema 校验，`status` 必须为 `parsed`）；5.2 可以用不同参数调用 `chunk()` 从同一块序列重新切分。读取方由 5.2 决定（本步 data-plane 无授权）。
- 出处展示：5.2 的检索结果至少带 `documentId`、版本（5.2 定义）、片段的 `loc` 与 `anchors`；工作台据此跳转到预览的对应页与块。
- 删除：5.2 的派生表以复合外键引用 `doc_files(tenant_id, id)`，并在 `DocumentRepository.delete` 的同一事务中删除（5.2 把自己的删除步骤注册到该方法；本步提供测试钩子：删除后任何引用该文件的行数为 0）。
- **级别与 L3（规格 AC22）**：片段级别 = `chunkLevel(effective_level, 当前空间 minDocLevel)`；只由 data-plane 经工具总线提供；L3 片段以 `⟦L3⟧…⟦/L3⟧` 包裹；路由可能出域的会话在检索阶段过滤掉 L3 片段（"可能出域"沿用规格 024 的判定）；5.2 必须有负例测试 `REQ-DP-002 路由可能出域的会话检索不到 L3 文档片段`。
- 信任：检索结果必须经工具总线 `shape`（规格 014 规则 + 规格 022 监督）；`injection` 标记可供 5.2 决定降权或附加提示，但不能替代总线检测。
- **派生数据的明文问题（交给 5.2）**：全文索引（jieba 分词后的 `tsvector`）与向量都是明文派生物，会在库中重新暴露 L3 内容，抵消 4.3b 的列级加密成果；5.2 必须在设计中处理（例如对词元做租户密钥 HMAC 的盲索引、向量的访问控制与反演风险评估），登记为 R56 的一部分（路线图 5.2 行已注明）。

### 8. 存储与加密

- **加密列清单**（`packages/core/src/envelope/columns.ts` 增加两行；行键新增种类 `docBlob = <文件 id>:<种类>`；ADR-0035 对 ADR-0025 列读写矩阵的修订）：

  | 表.列（密文列） | 编码 | 明文上限 | 作用域 | 系列 | 行键 | 必填 | 只写一次 | 写入者 / 读取者 |
  |---|---|---|---|---|---|---|---|---|
  | `doc_files.filename`（`filename_enc`） | text | 1,020 字节 | tenant | columns | id | 否（删除时清空） | 是 | server / server |
  | `doc_blobs.content`（`content_enc`；`kind` 为 `source` 时 bytes，为 `parsed` 时 json） | bytes / json | 67,108,864 字节 | tenant | columns | docBlob | 是 | 是 | server / server（5.2 另定） |

- 附加数据：`header ‖ "guling-col-v1" ‖ 租户 id ‖ "doc_blobs" ‖ "content" ‖ "<文件 id>:<种类>"`（ADR-0025 的长度前缀格式）。
- **单值加密为一次 AEAD**：最大 64 MiB（AES-256-GCM 单次上限约 64 GiB；SM4-CTR + HMAC-SM3 同样适用）；内存峰值 ≈ 明文 + 密文，受在途字节上限与作业并发约束。DEK 每次加密的计数按 ADR-0025 的预算照常扣减（每份文档 3 次：文件名、原文、解析结果）。
- `doc_blobs.content_enc` 设 `STORAGE EXTERNAL`（密文不可压缩，避免 TOAST 压缩尝试）。
- **容量门槛**：租户文档密文合计超过 200 GB 或单库文档占比超过 50% 时，按 ADR-0035 以新 ADR 迁移到对象存储（`DocumentBlobStore` 端口不变）；指标 `guling_doc_bytes`（无标签）供容量告警。
- 读取：本步只有 server；data-plane 与 archiver 对两表没有授权。

### 9. 基准集与 `pnpm kb:bench`

- **生成器（`benchmark/generate.py`，`bench` 镜像阶段）**：
  - 模板描述版式（单栏 / 双栏、页眉页脚、脚注、标题层级、表格位置与样式、合并单元格、跨页表格），内容来自合成词库（虚构的科室、药品通用名、检验项目、制度条款、政务事项、企业报表；人名与编号为明显虚构的格式），不含任何真实数据。
  - 文本型 PDF：reportlab 排版（Noto Sans / Serif CJK）。扫描件：用 pypdfium2 把文本型 PDF 渲染为 300 dpi 与 200 dpi 的灰度图，加 ±1.5° 旋转、高斯噪声、轻度模糊与 JPEG 质量 60–85 的压缩，再封装为 PDF；两档都含表格页。图片：渲染后加透视变换与光照渐变。DOCX：python-docx（标题样式、列表、表格含合并单元格）。XLSX：openpyxl（多工作表、合并单元格、数字格式、公式加缓存值）。
  - 真值：每个文档一份 JSON（每页的阅读顺序文本、页眉页脚、标题及层级、表格网格）。
  - 固定种子；主集种子区间 `[1, 10000)`，留出集 `[10000, 20000)`。生成结果与真值清单的 SHA-256 写入报告；二进制不入库。
- **流程（`tools/kb-bench`，TypeScript）**：
  1. `docker run --rm --network none -v .tmp/kb-bench:/out guling-doc-parser:bench generate --set main --out /out/corpus`；
  2. `docker run --rm --network none --read-only --tmpfs /work:noexec,nosuid,nodev … -v .tmp/kb-bench/corpus:/in:ro -v .tmp/kb-bench/raw:/out guling-doc-parser:runtime batch /in /out`（批处理模式按文件调用与作业子进程相同的 `job` 入口，同样的资源上限与清场）；
  3. TypeScript 读取原始结果 → `raw-schema` 校验 → `canonical` 构建 → `metrics` 打分 → `report.json`；与 `thresholds.json` 比较，任一不达标退出码 1。
- **打分实现（`packages/core/src/documents/metrics.ts`）**：编辑距离按码点计算（页级），表格配对按单元格文本的 Jaccard 重叠取最大者，标题层级 F1 按块配对（文本 CER ≤ 10% 视为同一块）。单测以手工构造的小样本验证每个指标的口径。
- **门槛范围**：表格还原率覆盖数字文档与 300 / 200 dpi 扫描件中的全部表格（协调者决定，按 REQ-KB-001 第 2 条）；相机拍摄风格图片不是"扫描件"，只报告。
- **攻击集**（`benchmark/attacks/`）：生成器写出样本与 `expected.json`（错误码或"成功 + 警告 / 中和结果"）；`pnpm kb:bench --set attacks` 逐个经同一批处理路径运行，并在每个样本后运行一个正常样本确认容器存活。
- **现场评估**：`pnpm kb:bench --corpus <目录> --truth <目录>`；真值格式同上；报告只含指标与文件序号，不含文件名与文本。
- **报告写入进展日志**：每次正式测量记录语料清单 SHA-256、镜像摘要、各指标与是否达标。

### 10. 不可信文本、标识与级别

- **来源标记**：`ParsedDocument.trust = "untrusted-document"`，每个块的 `injection` 记录规格 014 `inspectText` 命中的规则名与监督复核的注入判定（`supervisor`）；块文本超过规则检测的大小上限时按 64 KiB 窗口分段检测。存储的原文不改写（标记字符中和除外）：改写会破坏出处偏移，规则替换应发生在模型输入之前（工具总线），而不是在知识存储中。
- **不可见文字**（`hidden.py`）：T001 实测 docling-parse 与 pypdfium2 能否给出文本渲染模式、裁剪框与字号；可行则在映射块之前丢弃渲染模式 3 / 7、完全位于裁剪框外、字号 < 1 pt 的文字并记 `hidden-text-dropped`（附页码）；白底白字等颜色类隐藏不检测（R57）。
- **依赖边界**：`packages/core/src/documents/` 的 `readParsed` 只能被 `apps/server/src/handlers/documents.ts` 与 5.2 的知识库模块引用；dependency-cruiser 规则 `documents-readers` 禁止 `runtime-pool`、`sessions`、`kernel-*`、`apps/runtime-host` 引用；测试制造违规导入确认被拦截。
- **级别判定的输入单元**（安全审查 M2）：全部块文本（含页眉、页脚、脚注）、每个表格单元格、文件名、XLSX 工作表名——都取中和与规范化之后的文本。
- **规则扫描**：`scanRequest(units, formats)`（规格 013 的身份证号、手机号与部署登记格式，同一份格式配置）。
- **监督复核**（安全审查 H1，协调者决定）：
  - server 经模型网关的复核接口（规格 022 第 7 节）提交单元，取每个单元的 `identifiers`（直接标识：姓名、地址、证件号等）与 `injection` 判定。
  - 调用方扩展（实现时修改 `apps/model-gateway`，4.4 合入之后）：接口另接受 server 的服务令牌 `sub: server`、`aud: model-gateway`、`typ: doc-review`（有效期 ≤ 300 s，经 `CryptoSuite.serviceTokens`），请求体为 `{ tenantId, spaceId, purpose: "document", units }`，不带 `instanceId`；**server 的公钥**：`platform/model-gateway/peer-public-keys` 增加字段 `serverEd25519`（PEM）与 `serverSm2`（SM2 公钥），与已有的数据平面字段 `ed25519` / `sm2` 并列；网关按令牌的 `sub` 选择公钥集合（`sub: server` 只用 server 的公钥验证，`sub: data-plane` 只用数据平面的公钥，交叉一律拒绝），每 60 秒随整体替换刷新；写入由 `tools/stack` 的引导（只写不存在的字段）与 server 签名密钥轮换的运维命令执行（规格 019 / ADR-0024 的 KV 播种与运维策略增加该路径的写入；网关已有 `platform/data/model-gateway/*` 的 read，不新增网关策略行），不挂载公钥文件；**`typ: doc-review` 令牌只在 `/internal/review` 上被接受**（其他路径返回 401）；`tenantId` 携带在令牌声明中，与请求体中的 `tenantId` 不一致即 403；监督后端未配置为域内（`SUPERVISOR` 引用的后端 `egress: false` 且通过规格 022 的域内地址校验）时拒绝文档复核（503 `review_failed`，server 按复核不可用、文档按 L3 处理）；网关核对租户与空间存在且为 active；缓存作用域为（租户, 空间）；单次 ≤ 64 Ki 字符、≤ 4000 单元，server 分批提交；排队与公平性沿用规格 022（文档复核为低优先级类，不挤占会话的出域复核）。
  - 截止时间：每批 `SUPERVISOR_DOC_DEADLINE_MS`（默认 60,000）；整份文档的复核字符上限 `DOC_SUPERVISOR_MAX_CHARS`（默认 2,000,000）。
  - 失败、超时、超过上限或复核接口不可用（含 4.4 未合入）→ 有效级别 L3、警告 `level-review-unavailable`；不判为失败。
  - 只发送文本单元，不发送文件名以外的元数据；网关与监督后端不记录单元内容（规格 022 已有要求）。
- **有效级别**（`levels.ts`）：`max(declared, spaceMin, ruleHit ? L3 : -, supervisorIdentifier ? L3 : -, reviewUnavailable ? L3 : -)`，其中 `spaceMin = config.minDocLevel ?? (config.defaultPurpose === 'clinical' ? 'L3' : 'L0')`；记录 `levelSources`；数据库约束保证 `effective_level >= declared_level`。`chunkLevel(effective, currentSpaceMin) = max(...)`。
- **句柄**：本步不把文档中的标识替换为句柄（自由文本中的标识识别不可靠，句柄只用于连接器声明的字段，ADR-0019；协调者决定保持）；L3 文档的保护依靠有效级别、AC22 的 5.2 约束（data-plane 独家提供、`⟦L3⟧` 包裹、可能出域的会话收不到）与出域网关的 `l3-marker`、规则与监督复核。

### 11. 遥测

- server 指标（规格 026 第 4 节表格增补）：

  | 指标 | 类型 | 标签 | 来源 |
  |---|---|---|---|
  | `guling_doc_parse_total` | counter | `format`、`outcome`（`parsed` / `failed`）、`code`（错误码枚举或 `none`） | server |
  | `guling_doc_parse_duration_seconds` | histogram | `format`、`outcome` | server |
  | `guling_doc_queue` | gauge | `status`（`queued` / `parsing`） | server |
  | `guling_doc_bytes` | gauge | — | server |

- 告警事件：`doc.parser-output-invalid`（C 类：可能是解析器被攻破）、`doc.parser-unavailable`（持续 10 分钟）、`doc.review-unavailable`（持续 10 分钟）、审计失败沿用 `audit.write-failed`。
- server 日志字段白名单增加 `documentId`（标识字段，L1）与 `format`、`pages`。
- **偏离**（与连接器相同）：解析器不发送 OTLP——它没有到 Collector 的网络路径，开放会破坏零出口；由 server 代生成 span `doc.parse`（属性只含 `guling.outcome`、`error.type`）与指标；解析器标准输出按规格 026 收集容器日志的方式处理，字段白名单见规格 AC19；哨兵测试覆盖解析器的标准输出。规格 026 的"可交付、偏离"表在本规格合入时追加一行。

### 12. 界面（`apps/workbench/src/console/`）

- 空间配置下新增"知识文档"页（`DocumentsPage.tsx`，`React.lazy`）：上传（`<input type="file">`，级别单选必选，显示空间下限，L0–L2 旁提示含身份信息请选 L3；以 `fetch` 发送原始字节与两个请求头）、列表（轮询 5 秒直到没有 `queued` / `parsing`；`filenameHidden` 时显示"（L3 文件名已隐藏）"）、预览（按页 / 块区间，纯文本渲染，表格以只读表格组件按网格渲染，OCR 页与警告带标识）、删除（二次确认）。
- 空间配置页增加"文档级别下限"选择（临床空间默认 L3 的说明）。
- 文案写入 `i18n/zh.ts`；错误码映射到中文原因（与 OpenAPI 中登记的一致）。
- 只依赖 `contracts` 的类型（依赖规则 `workbench-only-contracts` 不变）。

### 13. 待实测（T001，结论写回本设计；T001 是 T002–T005 的闸门）

- E1 镜像体积与下载量（amd64、arm64 各自），对照第 3 节门限。
- E2 `--network none` 下全格式解析成功；RapidOCR 在只给本地路径时不尝试下载（`strace -f -e trace=network` 无连接尝试）。
- E3 模型加载耗时与 fork 安全性 → 决定冷启动或 zygote。
- E4 TableFormer `accurate` 与 `fast` 在一个 20 份的预备语料上的单元格还原率与每页耗时（含 200 dpi 扫描表格）。
- E5 峰值内存（100 页扫描 PDF、50 MiB 文本型 PDF）→ 容器 `mem_limit` 与 `DOC_PARSE_TIMEOUT_MS` 默认值。
- E6 不可见文字可检测的范围（渲染模式、裁剪框、字号）。
- E7 `RLIMIT_AS` / `RLIMIT_DATA` 与 torch / onnxruntime 的兼容性。
- E8 Python `ssl` 的 TLS 1.3 客户端证书校验与 CRL 检查在所选基础镜像上的行为（含吊销后拒绝）。
- E9 docling 版面、TableFormer 与 RapidOCR 所需权重是否都有 safetensors / ONNX 版本及其提交级修订；没有即停止并请用户决定。
- E10 gVisor（`runsc`）下解析器能否运行、性能损失与启动自检的识别方式（只在有 gVisor 的 Linux 主机上；本机不可用时记为待试点主机验证）。
- 实测脚本只放 `.tmp/s030/`；预备语料用生成器的单独种子区间 `[20000, 20100)`，不与主集和留出集重叠。

### 14. 规格 021 原语清单的增补（本规格合入时由规格 021 设计的修订记录引用，已追加注记）

| 用途 | 位置 | intl | sm | 说明 | 测试名 |
|---|---|---|---|---|---|
| 文档原文、文件名与解析结果的加密 | `envelope/columns.ts`（`doc_files.filename`、`doc_blobs.content`） | AES-256-GCM | SM4-CTR + HMAC-SM3（alg 2） | 随套件，经 `TenantKeyring` | `NFR-CMP-001 文档密文随套件切换 alg`（`packages/db/test/doc-files.isolation.test.ts`） |
| server → 复核接口的服务令牌 | `doc-worker.ts`、网关复核接口 | EdDSA | SM2SM3 | 经 `CryptoSuite.serviceTokens` | `NFR-CMP-001 文档复核令牌随套件签名`（`apps/server/test/doc-worker.test.ts`） |
| 解析器的 TLS（Python `ssl`） | `services/doc-parser/src/guling_doc_parser/server.py` | TLS 1.3（ECDSA P-256、AES-GCM / ChaCha20-Poly1305） | **例外**（与"服务之间"同类；TLCP 在 8.2） | 不经 `packages/tls`（Python 进程）；参数只在 `server.py` 一处设置 | `NFR-CMP-001 解析器 TLS 参数只在 server.py 中设置且为 TLS 1.3`（`services/doc-parser/tests/test_tls.py`） |
| 模型文件与锁文件的 SHA-256 | `models.lock.json`、`requirements.lock`、启动自检 | SHA-256 | **例外（非密码用途）** | 构建与启动的完整性核对，上游以 SHA-256 发布 | `NFR-CMP-001 解析器模型与锁文件校验为非密码例外`（`tools/kb-bench/test/locks.test.ts`） |

## 接口改动

先改 YAML，再运行 `pnpm gen:contracts`（T006 / T008；本草稿不改 YAML）。

**`docs/04-api/openapi/internal.yaml`**（tag 新增 `knowledge`）：

| 操作 | 方法与路径 | `x-req` | 说明 |
|---|---|---|---|
| `uploadDocument` | `POST /api/admin/spaces/{spaceId}/documents` | REQ-KB-001 | 请求体 `content` 为六种类型的 `format: binary`；请求头参数 `Guling-Filename`（必填，`maxLength: 2400`，百分号编码）、`Guling-Data-Level`（必填，枚举 `L0`–`L3`）；202 `DocumentFile`；400 / 403（含 `kb-tenant-not-allowed`）/ 404 / 409 `doc-quota-exceeded` / 413 `doc-too-large` / 415 `doc-unsupported-format`、`doc-type-mismatch` / 429 `doc-queue-full`、`rate-limited` / 503 `doc-busy`、`crypto-unavailable`、`audit-unavailable` |
| `listDocuments` | `GET /api/admin/spaces/{spaceId}/documents` | REQ-KB-001 | 查询 `cursor`、`limit`（≤ 100）；200 `{ items: DocumentFile[], nextCursor }` |
| `getDocument` | `GET /api/admin/spaces/{spaceId}/documents/{documentId}` | REQ-KB-001 | 200 `DocumentFile`；404 |
| `getDocumentParsed` | `GET /api/admin/spaces/{spaceId}/documents/{documentId}/parsed` | REQ-KB-001, REQ-KB-003 | 查询 `page`（PDF / 图片）或 `from`（块序号，DOCX / XLSX）；200 `ParsedPage { blocks: ParsedBlock[], pages, warnings }`；409 `doc-not-parsed`；500 `crypto-integrity`；503 `crypto-unavailable`、`audit-unavailable` |
| `deleteDocument` | `DELETE /api/admin/spaces/{spaceId}/documents/{documentId}` | REQ-KB-001, REQ-AUD-001 | 204；404；503 `audit-unavailable` |

- `DocumentFile`（`additionalProperties: false`）：`id`、`spaceId`、`filename`（可为 null）、`filenameHidden`、`format`、`sizeBytes`、`declaredLevel`、`effectiveLevel`、`levelSources`、`status`（`queued | parsing | parsed | failed`）、`errorCode`、`errorMessage`（中文）、`failedPages`、`warnings`（码数组）、`pageCount`、`charCount`、`tableCount`、`injectionFlags`、`createdAt`、`parsedAt`。
- `SpaceConfig` 增加可选字段 `minDocLevel`（枚举 `L0`–`L3`；`updateSpaceConfig` 与读取接口同步；`x-req` 增加 REQ-KB-001）。
- 错误码在描述中登记（见"错误码"表）；`Error.message` 为中文。

**新文件 `docs/04-api/openapi/doc-parser.yaml`**（`info.title: 古灵文档解析服务（内部）`；只有 server 调用，mTLS）：

| 操作 | 方法与路径 | `x-req` | 说明 |
|---|---|---|---|
| `parseDocument` | `POST /v1/parse` | REQ-KB-001 | 请求体 `application/octet-stream`；请求头 `Guling-Format`、`Guling-Job-Id`、`Guling-Deadline-Ms`；200 `RawParseResult`；400；422 `{ code }`（文档级错误码枚举）；503 `{ code: busy }` |
| `parserHealth` | `GET /healthz` | REQ-OPS-005 | 200 `{ status: ok, engine: { …, sandbox: runc | gvisor } }` |

- `components.schemas` 另含 `ParsedDocument`、`ParsedBlock`、`Chunk`、`Anchor`、`Location`（server 与 5.2 共用的持久格式；由 `gen:contracts` 生成类型）。

**模型网关复核接口**：规格 022 第 7 节的 `POST /internal/review` 增加调用方 `server`（`typ: doc-review`）与请求体形态 `{ tenantId, spaceId, purpose: "document", units }`；若 4.4 已把该接口登记在 `docs/04-api/openapi/model-gateway.yaml`，在同一操作中以 `oneOf` 增加该形态并在描述中写明两类调用方（T008）。

**MCP / AsyncAPI**：无（知识库工具随 5.2）。

## 数据改动

迁移 `packages/db/migrations/0027_doc_files.sql`（预计编号；实现时取 0026 之后的下一个空闲编号），随后 `pnpm db:docs`。

`doc_files`：

| 列 | 类型与约束 | 级别 / 加密 |
|---|---|---|
| `id` | uuid 主键（应用生成 uuid v7，不用默认值）；另设 `unique (tenant_id, id)` | L1，加密：否 |
| `tenant_id` | uuid 非空，外键 `tenants` | L1，加密：否 |
| `space_id` | uuid 非空；复合外键 `(tenant_id, space_id)` → `spaces(tenant_id, id)` | L1，加密：否 |
| `uploaded_by` | uuid 非空，外键 `members` | L1，加密：否 |
| `filename_enc` | bytea，可空（删除时清空）；`octet_length between 34 and 1070` | L3，加密：是（文件名可能含患者姓名） |
| `media_type` | text 非空，枚举六种 | L0，加密：否 |
| `size_bytes` | bigint 非空，1–67,108,864 | L1，加密：否 |
| `parsed_bytes` | bigint 非空，默认 0，0–67,108,864（配额汇总用） | L1，加密：否 |
| `declared_level` / `effective_level` | text 非空，`L0`–`L3`；`check (effective_level >= declared_level)` | L1，加密：否 |
| `level_sources` | text[] 非空，默认空；每项 ∈ `declared / space-minimum / rule / supervisor / review-unavailable` | L1，加密：否 |
| `status` | text 非空，`queued / parsing / parsed / failed / deleted` | L1，加密：否 |
| `attempts` | smallint 非空，默认 0，0–10 | L0，加密：否 |
| `lease_until`、`next_attempt_at` | timestamptz，可空 | L0，加密：否 |
| `error_code` | text，可空，`^doc-[a-z-]{2,40}$` | L1，加密：否 |
| `failed_pages` | int[]，可空，至多 500 项 | L1，加密：否 |
| `warnings` | text[] 非空，默认空；每项 `^[a-z-]{2,40}(:[A-Za-z0-9,×:-]{1,200})?$`，至多 50 项（只含码、页码、来源、规则名与次数） | L1，加密：否 |
| `engine` | text，可空，≤ 200 | L0，加密：否 |
| `page_count`、`char_count`、`block_count`、`table_count`、`injection_flags` | int，可空，≥ 0 | L1，加密：否 |
| `created_at`、`parsed_at`、`deleted_at`、`last_served_at` | timestamptz | L1，加密：否 |
| `deleted_by` | uuid，可空 | L1，加密：否 |
| `delete_reason` | text，可空，`user / failed-expired` | L1，加密：否 |

- 约束：`status = 'deleted'` ⇔ `deleted_at is not null` 且 `filename_enc is null`；`status in ('queued','parsing','parsed','failed')` ⇒ `filename_enc is not null`。
- 索引：`(tenant_id, space_id, created_at desc)`；`(status, next_attempt_at)` 部分索引（`status in ('queued','parsing')`）。

`doc_blobs`：

| 列 | 类型与约束 | 级别 / 加密 |
|---|---|---|
| `tenant_id` | uuid 非空 | L1，加密：否 |
| `file_id` | uuid 非空；**复合外键 `(tenant_id, file_id)` → `doc_files(tenant_id, id)`** | L1，加密：否 |
| `kind` | text 非空，`source / parsed`；主键 `(file_id, kind)` | L0，加密：否 |
| `content_enc` | bytea 非空，`STORAGE EXTERNAL`；`octet_length between 34 and 67108914` | L3，加密：是 |
| `created_at` | timestamptz 非空 | L1，加密：否 |

- 两表 `enable` + `force row level security`，策略 `tenant_id = current_setting('app.tenant_id')::uuid`。
- 授权：`guling_app`：`doc_files` 的 select、insert、update（列级：不含 `id`、`tenant_id`、`space_id`、`uploaded_by`、`media_type`、`size_bytes`、`declared_level`、`created_at`），`doc_blobs` 的 select、insert、delete；**`guling_dataplane`、`guling_gateway`、`guling_archiver`：无**（data-plane 的读取随 5.2）。`doc_files` 不授予 delete（墓碑）。
- 函数 `doc_claim_next(lease_seconds int, tenant_concurrency int)`：security definer、固定 `search_path`，只授予 `guling_app`；返回 `(tenant_id, file_id)`。
- `spaces.config` 为 jsonb，`minDocLevel` 不需要迁移（schema 在 OpenAPI 中校验）。
- 规格 019 的授权矩阵测试、规格 020 的"加密列清单与迁移约束一致"测试各增加对应行。

## 错误码

| 码 | HTTP / 状态 | 中文原因 |
|---|---|---|
| `doc-unsupported-format` | 415 | 不支持的文件格式，请上传 PDF、DOCX、XLSX、PNG、JPEG 或 TIFF |
| `doc-type-mismatch` | 415 / 失败 | 文件内容与文件类型不符 |
| `doc-too-large` | 413 | 文件超过大小上限（50 MiB） |
| `doc-quota-exceeded` | 409 | 本租户或本空间的文档存储已达上限 |
| `doc-busy` | 503 | 上传繁忙，请稍后重试 |
| `kb-tenant-not-allowed` | 403 | 本部署的文档解析服务未对本租户开放 |
| `doc-queue-full` | 429 | 待解析的文档过多，请稍后再上传 |
| `doc-too-many-pages` | 失败 | 文件页数超过上限（500 页） |
| `doc-encrypted` | 失败 | 文件受密码保护，请去除密码后重新上传 |
| `doc-active-content` | 失败 | 文件含宏或不安全的内嵌结构，不予解析 |
| `doc-corrupt` | 失败 | 文件已损坏或无法读取 |
| `doc-archive-bomb` | 失败 | 文件解压后体积异常，疑似压缩炸弹 |
| `doc-image-too-large` | 失败 | 图片尺寸或帧数超过上限 |
| `doc-timeout` | 失败 | 解析超时，请拆分文件后重试 |
| `doc-resource-limit` | 失败 | 解析超出资源限制，请拆分文件后重试 |
| `doc-no-text` | 失败 | 未识别出任何文字 |
| `doc-page-failed` | 失败（附页码） | 部分页面解析失败 |
| `doc-parser-unavailable` | 失败（重试后） | 解析服务暂不可用，请稍后重新上传 |
| `doc-parser-output-invalid` | 失败 | 解析结果校验未通过，已通知管理员 |
| `doc-not-parsed` | 409 | 文档尚未解析完成 |

警告码：`hidden-text-dropped`、`low-ocr-confidence`、`level-raised`、`level-review-unavailable`、`injection-flagged`、`formula-no-cached-value`、`external-links-ignored`、`embedded-files-ignored`、`javascript-ignored`。

## 安全与隐私影响

| 项 | 措施 | 验证 |
|---|---|---|
| 租户隔离 | 两表 RLS 与复合外键；领取函数只返回标识，之后在租户上下文中操作；解析器单作业并发、作业前后清场；多租户生产须 gVisor 或每租户池；附加数据绑定租户与文件 | `doc-files.isolation.test.ts`；清场测试；隔离方式测试；附加数据交换测试 |
| PEP / 权限 | 新增四个动作，内容预览只给空间负责人，L3 文件名只对空间负责人可见；跨空间、跨租户 404 | `authz.test.ts` 权限矩阵；`documents.isolation.test.ts` |
| L3 与出域 | 级别取声明、空间下限、规则、监督与复核不可用的最高者；标记字符中和；AC22 约束 5.2（data-plane 独家、`⟦L3⟧`、可能出域的会话收不到）；解析器零出口、运行时离线 | `levels.test.ts`；`canonical.test.ts`；网络探测；5.2 负例测试（5.2 交付） |
| 令牌 | 新增 server → 复核接口的服务令牌（`typ: doc-review`，经 `CryptoSuite`）；解析器连接以 mTLS 身份认证 | `doc-worker.test.ts`；规格 028 负例测试增加第 31、32 行 |
| 审计 | 六类事件；上传、预览、删除先审计，失败即拒绝；解析完成的审计与结果同事务 | `documents.test.ts` 故障注入 |
| 加密 | 文件名、原文、解析结果为租户 DEK 密文；加密擦除覆盖；本步不给 data-plane 授权 | 明文为零扫描；擦除夹具；授权矩阵 |
| 敏感数据 | 基准与测试只用合成数据；日志与审计不含文件名与文本；解析器不知道文件名与租户 | 哨兵测试；代码审查 |
| 注入 | 来源标记、逐块规则与监督检测（只标记）、不可见文字丢弃、预览纯文本 | 攻击样本；`documents-readers` 依赖规则 |
| 失败即拒绝 | 密钥不可用 / 审计失败 / 校验失败 / 不确定的解析结果一律不提交；复核不确定 → L3 | 单测与隔离测试 |
| 资源 | 在途字节、配额、限流、排队上限；server 边读边限与自设截止时间 | 单测 |
| 供应链 | 摘要锁定、哈希锁定、模型提交级修订 + SHA-256、只允许 safetensors / ONNX、许可证扫描、发布满 3 天 | 锁文件测试；pickle 测试；许可证扫描 |

## 被否决的更简单方案

- **纯 TypeScript 解析（pdf.js、mammoth、ExcelJS、tesseract.js）**：PDF 无表格结构，中文 OCR 弱，且在持有密钥的进程中运行（ADR-0035）。
- **上游 `docling-serve` 镜像**：约 4.4 GB、带 Web 框架、运行时可能下载模型、依赖不受我们哈希锁定。
- **对象存储（SeaweedFS 新桶）**：要么让 server 接入 `archive` 网络、破坏 4.5 的侧门约束，要么新增一个 SeaweedFS 实例与网络；以数据库 `bytea` + 端口代替，容量门槛之后再换。
- **pg-boss 承载解析作业**（ADR-0007 补充）：它自带的作业表不在租户 RLS 模型内，作业载荷（含文档标识）需另行加密；新增依赖；一个状态列加 `skip locked` 的领取函数足够。
- **multipart 上传**：需要新增 `@fastify/multipart`；单文件上传用原始字节加两个请求头即可。
- **正则查找 DOCTYPE 而不引入 `defusedxml`**：不能处理 UTF-16 等编码绕过（安全审查 M6）。
- **解析时把命中注入规则的文本替换为占位**：破坏出处偏移与原文保真；替换应在模型输入前由工具总线执行。
- **文档句柄化**：自由文本中的标识识别不可靠，句柄只用于连接器声明的字段；以有效级别与 AC22 代替（协调者决定）。
- **按内容摘要去重**：需要可比较的摘要，泄露"某份已知文档是否已上传"。
- **每文档一个容器**：需要把容器运行时权限交给 server，模型加载成本高。

## 风险（写入 arc42 第 11 章）

| 编号 | 风险 | 应对 | 验证步骤 |
|---|---|---|---|
| R53 | 解析器被恶意文件攻破（docling / pdfium / Pillow / onnxruntime 漏洞）：(a) 可篡改本份文档的解析结果（可能借此降低规则命中，但监督复核与空间下限仍在 server 侧执行）；(b) 可读取挂载的解析器 TLS 私钥，在 `docparse` 网络上冒充解析器——该网络上只有解析器与只出站的 server，影响限于伪造后续解析结果，直到证书吊销与换新；(c) 绕过清场（如内核漏洞）时可能窥探同一容器后续作业（`single-tenant` 之外即其他租户）的文档；(d) 宿主内核漏洞可逃逸 | 零出口网络、无业务密钥、只读根、无能力、单作业并发、作业前后清场与换新、server 严格校验与告警；**生产服务多于一个租户时必须 gVisor 或每租户解析器池**（启动检查强制）；证书短期且可吊销 | 5.1（本步）；5.5 评估 gVisor 时复核；试点主机验证 E10 |
| R54 | 合成基准集由作者编写，可能高估真实文档上的准确率（模板与生成器的偏差） | 留出集由独立代理在参数冻结后编写；现场评估工具在域内对客户样本测量（只报告） | 5.1；试点（4.9 之后的现场评估） |
| R55 | 级别依赖声明、空间下限、规则与本地监督：监督模型是通用指令模型，可能漏判姓名、地址或准标识组合；含 L3 内容的文档可能被定为 L0–L2，并在 5.2 中以较低级别参与检索与出域 | 声明必填、临床空间默认下限 L3、复核不可用按 L3；出域时网关规则 + 监督复核（规格 022）；审计可追溯 | 5.2（检索按片段级别）；4.4（监督） |
| R56 | 删除的文档在数据库备份与 WAL 到期前仍以密文存在，持有该租户 DEK 者可恢复；5.2 的全文索引与向量是明文派生物，会重新暴露 L3 内容 | 运维文档登记备份保留期；租户加密擦除（5.3）覆盖；5.2 设计必须处理派生数据（路线图 5.2 行已注明） | 5.2；5.3 |
| R57 | 文档携带的提示注入：颜色类隐藏文字、图片中的指令、改写与编码绕过规则与监督；本步只标记不替换 | 不可见文字按可检测范围丢弃；5.2 检索结果经工具总线的规则与本地监督复核（NFR-SEC-004）；写操作审批与句柄仍是主要防线 | 5.2；4.4 |

## 需要同步的文档

（规格批准后、实现合入时同步；本次修订已完成的标注"已追加"。）

- arc42：`05`（构件表 `doc-parser` 的职责与隔离理由，ADR-0006 补充；**5.5 表中"关系库……任务队列（pg-boss）"与"消息与任务 pg-boss"两行（约第 135、139 行）注明文档解析作业不用 pg-boss，见 ADR-0007 补充**）、`06`（上传与解析的运行时序列）、`07`（7.1 新增 `docparse` 网络行；7.2 profile `kb` 的服务与启动顺序；7.3 chart 的 `kb` 与隔离方式）、`08`（8.4 静态加密列表增加 `doc_files.filename_enc`、`doc_blobs.content_enc`，L3 文档只在域内；8.6 输入防护增加"文档来源标记"）、`11`（R53–R57）、`12`（术语：规范文本、出处锚点、`chunk-v1`、清场、文档级别下限）。
- ADR-0006、ADR-0007、ADR-0025 的补充段（ADR-0035 接受时写入）；ADR 索引状态。
- 规格 020 加密列清单的修订记录（两行与 `docBlob` 行键）；规格 021 设计修订记录（第 14 节，**已追加注记**）；规格 022 设计（复核接口的第二类调用方、`peer-public-keys` 增加 `serverEd25519` / `serverSm2`）；规格 019 设计与 ADR-0024 注记（KV 播种与运维策略增加 server 公钥字段的写入）；ADR-0027 的补充段（ADR-0035 接受时写入）；规格 024 设计（标记中和函数的同形字符扩充，若复用）；规格 025 chart 值与 schema 说明；规格 026 设计第 4 节（指标、日志字段、告警目录）与"可交付、偏离"表；规格 028 设计第 2 节连接清单第 31、32 行与 Secret 例外清单；规格 029 设计（试点启用 `kb` 的前置，**已追加注记**）。
- 路线图 5.2 行（派生明文与 L3 只在域内的义务，**已追加**）；5.1 行（引用本规格，**已追加**）。
- `docs/04-api/README.md`（新增 `doc-parser.yaml`）；`docs/05-database/design.md`（两张新表）。
- `docs/07-operations/`：profile `kb` 的启停、隔离方式、容量门槛与配额、备份中的文档密文与删除的关系、解析器镜像与模型升级。
- `PRD-knowledge-memory.md` REQ-KB-001 注记（错误码、格式清单与门槛口径）；进展日志。

## 验收标准 → 测试

**命名规则**：TypeScript 测试名以需求编号开头（`describe('REQ-KB-001 …')`）。Python `unittest` 的每个测试方法的文档字符串首行以需求编号开头（例如 `"""REQ-KB-001 解析前检查拒绝嵌套 ZIP 炸弹"""`）；`services/doc-parser/tests/run.py` 在运行前枚举全部测试，任一测试缺少以 `REQ-` 或 `NFR-` 开头的文档字符串即以非零退出，并把该首行作为报告中的测试名。

| AC | 测试文件 | 测试名（示例，均以编号开头） |
|---|---|---|
| AC1 | `services/doc-parser/tests/test_formats.py`；`apps/server/test/documents.test.ts` | `REQ-KB-001 六种格式均输出块与表格`；`REQ-KB-001 不支持的格式返回 415 doc-unsupported-format` |
| AC2 | `services/doc-parser/tests/test_offline.py`；`tools/kb-bench/test/locks.test.ts` | `NFR-PRIV-002 无网络时全部格式解析成功`；`REQ-KB-001 锁文件全部带哈希且不含 AGPL 包`；`REQ-KB-001 模型只允许 safetensors 与 ONNX 且无 pickle 文件`；`REQ-KB-001 模型修订为提交级哈希` |
| AC3、AC12 | `pnpm kb:bench --set attacks`（`tools/kb-bench/test/attacks.test.ts` 汇总）；`services/doc-parser/tests/test_precheck.py` | `REQ-KB-001 攻击样本逐项得到预期错误码`；`REQ-KB-001 每个攻击样本之后解析器仍可用` |
| AC4 | 冒烟 `docParserNetworkCheck`、`containerNetworksCheck`；`pnpm k8s:netcheck` | `NFR-PRIV-002 解析器容器到任何目标的连接都失败` |
| AC5 | `services/doc-parser/tests/test_sandbox.py`；`apps/server/test/doc-isolation-mode.test.ts` | `NFR-SEC-001 作业前 /work 与 /dev/shm 为空`；`NFR-SEC-001 作业后残留进程被清除`；`NFR-SEC-001 /work 不可执行`；`NFR-SEC-001 监听进程与 zygote 不可被 ptrace`；`NFR-SEC-001 作业子进程无法连接 zygote`；`NFR-SEC-003 生产多租户未配置隔离方式时拒绝启动`；`NFR-SEC-001 每租户池只接收本租户作业` |
| AC6 | `services/doc-parser/tests/test_precheck.py` | `REQ-KB-001 本地头与中央目录不一致即拒绝`；`REQ-KB-001 按实际解出字节中止压缩炸弹`；`REQ-KB-001 UTF-16 中的 DOCTYPE 被拒绝`；`REQ-KB-001 defusedxml 拒绝外部实体` |
| AC7 | `apps/server/test/doc-parser-tls.isolation.test.ts`；`services/doc-parser/tests/test_tls.py`；`apps/model-gateway/test/review-doc.test.ts`；`pnpm tls:capture` | `NFR-SEC-007 解析器拒绝无效客户端证书`；`NFR-SEC-002 doc-review 令牌只在复核接口上被接受`；`NFR-SEC-002 doc-review 令牌的租户与请求体不一致即拒绝`；`NFR-PRIV-001 监督后端不在域内时拒绝文档复核`；`NFR-SEC-002 网关只以 server 公钥验证 sub 为 server 的令牌`（`apps/model-gateway/test/review-doc.test.ts`）；`NFR-SEC-002 引导写入 server 公钥且不覆盖已有字段`（`tools/stack/test/openbao-seed.test.ts`）；`NFR-SEC-007 复核接口拒绝无效客户端证书`；`NFR-CMP-001 解析器 TLS 参数只在 server.py 中设置且为 TLS 1.3` |
| AC8 | `packages/core/test/authz.test.ts`；`apps/server/test/documents.isolation.test.ts`；`apps/server/test/documents.test.ts` | `NFR-SEC-001 文档权限矩阵`；`NFR-SEC-001 跨租户与跨空间访问文档返回 404`；`NFR-SEC-001 租户管理员看不到 L3 文件名`；`REQ-KB-001 超出租户或空间配额返回 409`；`REQ-KB-001 在途上传字节超限返回 503` |
| AC9 | `packages/core/test/documents/raw-schema.test.ts`；`apps/server/test/doc-worker.test.ts` | `REQ-KB-001 解析器输出越界或枚举非法即判为不合规`；`REQ-KB-001 响应超过 32 MiB 时边读边中止`；`REQ-KB-001 解析器不返回时按自设截止时间中止`；`NFR-SEC-003 解析完成的审计失败则回滚并重试`；`REQ-KB-001 按租户轮转领取` |
| AC10 | `packages/core/test/documents/levels.test.ts`；`apps/server/test/doc-worker.test.ts` | `REQ-KB-001 有效级别取声明、空间下限、规则与监督的最高者`；`REQ-KB-001 临床空间默认文档下限为 L3`；`REQ-KB-001 页眉页脚、文件名与工作表名参与级别判定`；`NFR-SEC-003 复核不可用时文档按 L3 处理` |
| AC11 | `packages/db/test/doc-files.isolation.test.ts`；`apps/server/test/documents.test.ts` | `REQ-OPS-004 文档表中文件名、原文与解析结果明文为 0`；`REQ-OPS-004 文档密文换文件、换种类或换租户即解密失败`；`NFR-SEC-001 data-plane 对文档表无任何权限`；`REQ-AUD-001 删除先审计，审计失败不删除`；`NFR-CMP-001 文档密文随套件切换 alg` |
| AC13 | `packages/core/test/documents/canonical.test.ts`、`chunk.test.ts` | `REQ-KB-002 片段锚点与区间取出的文本一致`；`REQ-KB-002 规范文本构建是确定性的`；`REQ-DP-002 规范文本中和 L3 标记字符与同形字符` |
| AC14、AC15、AC16 | `pnpm kb:bench`（`--set main`、`--set holdout`）；`packages/core/test/documents/metrics.test.ts` | `REQ-KB-001 字符准确率口径`；`REQ-KB-001 表格单元格还原率口径`；`REQ-KB-001 主基准集全部门槛达标`（`tools/kb-bench/test/report.test.ts` 读取正式报告） |
| AC17 | `packages/core/test/documents/injection.test.ts`；`.dependency-cruiser.cjs` 规则测试 | `REQ-DP-005 文档块的注入命中只标记不改写`；`REQ-DP-005 运行时与会话代理不能引用解析结果读取端口` |
| AC18 | `apps/server/test/documents.test.ts` | `REQ-AUD-001 文档审计载荷不含文件名与文本`；`NFR-SEC-003 上传与预览的审计失败即拒绝` |
| AC19 | 冒烟哨兵检查；`packages/telemetry` 字段白名单测试；`services/doc-parser/tests/test_logs.py` | `REQ-OPS-005 文档流程后日志与指标中哨兵为 0`；`REQ-OPS-005 解析器日志只含白名单字段` |
| AC20 | `COMPOSE_PROFILES=kb pnpm stack:up` 与冒烟 `docParseCheck`；chart schema 测试 | `REQ-OPS-002 生产 chart 启用 kb 时要求隔离方式与镜像摘要` |
| AC21 | `e2e/console-documents.spec.ts`；`apps/workbench/test/console/documents.test.tsx` | `REQ-KB-001 控制台上传、预览与删除文档`；`REQ-KB-001 失败文档显示中文原因` |
| AC22 | `packages/core/test/documents/levels.test.ts`（本步）；5.2 的负例测试（5.2 交付） | `REQ-DP-002 片段级别取文档有效级别与当前空间下限的较高者`；（5.2）`REQ-DP-002 路由可能出域的会话检索不到 L3 文档片段` |

## 验证方式

- `pnpm check`（含 `packages/core` 的新纯函数测试与依赖规则）；
- `pnpm kb:check`（构建解析器 `test` 阶段并以 `--network none` 运行 `tests/run.py`）；
- `pnpm kb:bench`（主集、留出集、攻击集）；
- `pnpm test:isolation`（权限、RLS、加密、TLS 负例、隔离方式）；
- `COMPOSE_PROFILES=kb pnpm stack:up && pnpm stack:smoke`（`docParseCheck`、`docParserNetworkCheck`、哨兵）与 `pnpm e2e`；
- `pnpm tls:capture`（规格 028 连接清单第 31、32 行）；chart 部分 `pnpm k8s:netcheck`；
- 不改内核适配层，不跑 `test:contract`。

## 修订记录

- 2026-11-15 初稿（draft）。
- 2026-11-15 按安全审查（不通过：1 高 5 中 4 低）与文档审查（不批准：9 项）修订，协调者决定：
  - H1：保持不做句柄化；解析时经模型网关复核接口做本地监督复核（第 10 节，复核接口增加调用方 `server`），复核不确定按 L3；空间文档级别下限（临床默认 L3）；标记字符与同形字符中和（第 7 节）；5.2 契约增加 L3 只在域内（规格 AC22）。
  - M2 级别判定覆盖全部块、单元格、文件名与工作表名；M3 配额与在途字节上限（第 6 节）；M4 作业前清空并核对 `/work` 与 `/dev/shm`、`noexec,nosuid,nodev`、zygote 不可转储与登记核对、隔离方式（第 5 节）、R53 写入 TLS 私钥暴露；M5 模型权重格式与修订（第 3 节）；M6 解析前检查重写（第 2 节，新增依赖 `defusedxml`）。
  - 低：复合外键与 `unique (tenant_id, id)`；data-plane 无授权；L3 文件名隐藏；server 边读边限、自设截止时间、枚举校验；下载功能须恶意软件扫描（规格"不做"）。
  - 文档：测试表改为带编号的测试名并写明 Python 命名规则；200 dpi 扫描表格纳入门槛；ADR-0035 增加对 ADR-0025、ADR-0007 的补充；连接清单行号为 31（解析器）与 32（复核接口）——协调者给出的 30 已被规格 028 的健康检查行占用；第 14 节原语清单增补并在规格 021 设计追加注记；路线图 5.1 / 5.2 行与规格 029 设计追加注记；遥测偏离写明（第 11 节）。
- 2026-11-15 按安全复审修订（N1、N2）：zygote 只经启动时 `socketpair()` 传入的一端接收固定长度指令，`SO_PEERCRED` 核对监听进程 PID，增加"作业子进程无法连接 zygote"测试（第 2 节）；`typ: doc-review` 令牌只在 `/internal/review` 上被接受、`tenantId` 在令牌声明中且须与请求体一致、监督后端不在域内时拒绝，增加对应测试（第 10 节、测试表）。
- 2026-11-15 按文档复审修订：ADR-0035 增加对 ADR-0027 的补充；网关经 `platform/model-gateway/peer-public-keys` 的 `serverEd25519` / `serverSm2` 取得 server 公钥，按 `sub` 选择公钥集合，播种与运维策略同步（规格 019 / ADR-0024），增加测试与同步项（第 10 节、测试表、同步清单）。
- 2026-11-15 注记（规格 031，步骤 5.2，草稿）：
  - 规格 AC22 第 1 条"server、运行时与其他进程不向内核或模型提供片段文本"中的"模型"指**生成模型**（会话编排与执行模型）；域内的嵌入与重排模型经模型网关接收片段文本，属于入库与检索的必要步骤（网关只调用 `egress: false` 且地址在域内的后端，规格 031 AC3、R60）。
  - 5.2 的读取方式：data-plane 只读 `doc_blobs` 中 `kind = index` 的知识索引块（限制性 RLS 策略），不读 `source` / `parsed`；删除事务增加"删除 `index` 块、递增 `kb_shards.generation`"，解析完成事务把 `kb_status` 置为 `pending`（规格 031 设计第 4、9 节）。
- 2026-11-15 注记（规格 033，步骤 5.4，草稿）：server 的复核令牌 `typ: doc-review` 同时用于产物复核——`/internal/review` 的 server 请求体形态的 `purpose` 由 `document` 扩为 `document | artifact`（契约以本设计"接口改动"中的 `oneOf` 写法登记）；`artifact` 复核不读也不写复核缓存、截止 30 s、与文档复核同属低优先级类；令牌只在 `/internal/review` 上有效、`tenantId` 一致性与按 `sub` 选择公钥的规则不变（ADR-0038 对 ADR-0027 / ADR-0035 的修订）。
- 2026-11-15 注记（规格 034，步骤 5.5）：第 10 节 server 复核令牌 `typ: doc-review` 的用途扩大到沙箱上传文件的复核——`/internal/review` 的 `purpose` 增加 `sandbox-file`（与规格 033 的 `artifact` 同一扩展方式：不读写缓存、30 s、低优先级类）；令牌只在 `/internal/review` 上有效、`tenantId` 一致性与按 `sub` 选择公钥的规则不变（ADR-0039 对 ADR-0027 / ADR-0035 的补充）。规格 034 的沙箱副本沿用本规格"零出口网络上唯一监听者"的模式，但每次执行一个 gVisor 沙箱，且清场由副本之外的监督进程核对。
- 2026-11-16 注记（规格 035，步骤 6.1）：第 10 节 server 复核令牌 `typ: doc-review` 的用途扩大到评测用例的去标识复核——`/internal/review` 请求体 `purpose: eval-case`，同样只在 `/internal/review` 上有效、只用域内监督后端、不读写复核缓存。
