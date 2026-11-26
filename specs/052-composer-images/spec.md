---
status: approved (autonomous, 2026-11-26；原型期，用户提出"像 DSH 一样粘贴截图发给模型")
spec: 052-composer-images
requirements: [REQ-SES-007, REQ-EGR-001, REQ-EGR-002, REQ-EGR-003, REQ-KER-003]
roadmap-step: 原型期（输入框图片）
---

# 输入框图片：粘贴 / 拖入 / "+" 添加图片，随消息发给模型

## 目标

工作台输入框像 DSH 一样接受图片：`Cmd/Ctrl+V` 粘贴截图、拖入图片文件、"+" → "添加图片"。输入框上方显示缩略图（可 × 移除），随消息发出；已发送的用户消息与刷新后的历史中显示图片。典型用法：粘贴一张 DSH 对话或插件界面的截图，说"按这个截图做一个插件"。

## 限制

PNG / JPEG / WebP / GIF；每张 ≤ 5 MiB；每条消息 ≤ 5 张；文字可以为空（只发图片）。工作台在选图时检查，server 再按字节头核对类型、大小与张数（不符 400 `invalid`）。

## 链路

```
工作台 ──POST /api/sessions/{s}/messages {text, images:[{mimeType, data(base64)}]}（≤ 36 MiB，nginx 同）
server ──核对 → 每张图以会话列密钥加密存入 session_images（RLS）→ user.message 事件只带 {id, mimeType, bytes, sha256}
       ──driver.prompt(session, text, images) ── 只在 KernelCapabilities.promptImages 且实例握手声明可收图片时
DSH ACP session/prompt [text, image{mimeType, data}] ── DSH 自己存附件、按模型声明的输入模态决定可否收图
DSH ──OpenAI 兼容请求 content: [{type:text}, {type:image_url, image_url:{url:data:…}}] ──中继──模型网关
模型网关 ──域内后端：放行；出域后端：仅当 GULING_EGRESS_IMAGES 允许，文字部分照常规则 + 监督复核 + 别名
历史：GET /api/sessions/{s}/images/{id}（会话本人可读；nosniff、CSP none、private no-store）
```

- **内核**：DSH 0.2.2 rc.1 / rc.2 的 ACP 代理在 `initialize` 声明 `promptCapabilities.image`，条件是附件存储已挂载（基础行 `attachment-local` 开启）且默认模型在 `llm-pi-ai` 配置中声明 `input` 含 `image`。古灵方言只在 `KernelProfile.models[].imageInput` 为真时给该模型写 `input: [text, image]`，并为提供方写请求级图片上限（`maxRequestImageBytes` 6 MiB、`requestImageMaxBytes` 768 KiB，使带历史图片的请求不超过中继 8 MiB 的上限；更早的图片由 DSH 自己转为占位文字）。都是古灵自己那一层已有行的配置，不读写 DSH_HOME。
- **哪些模型收图**：部署事实，写在后端清单 `MODEL_BACKENDS_FILE` 的 `imageInput: true`（compose 中 `claude-gate`）。server 生成配置时按目录行的后端取值；模型网关在把带图请求送往不声明 `imageInput` 的后端（例如被改路由到域内缺省模型）时拒绝 400 `images_unsupported`。
- **端口**：`KernelCapabilities.promptImages`（DSH 方言、假内核为真）；`KernelDriver.prompt(sessionId, text, images?)`；`KernelDriver.acceptsImages()` 返回实例握手的声明。业务按能力分支，不按版本号。
- **WebSocket 分帧**：stdio 中继单帧上限 1 MiB，远端通道写入时按 256 KiB 切片（字节流，不改内容）。

## 出域规则（改动出域，需安全审查）

EgressGuard 与监督模型只能看文字，看不了图片。规则：

1. 发往**域内**后端（`egress: false` 且目录不标出域）：图片始终放行。
2. 发往**出域**后端：只有网关设置允许时放行。`GULING_EGRESS_IMAGES` 取 `allow` / `deny`：`GULING_DEPLOYMENT=compose-dev`（只放合成数据的开发栈，含测试服务器）未设置即 allow；其他部署未设置即 deny，设 `allow` **拒绝启动**（安全审查 M1：图片及其元数据中的文字无法检查，在有经过审查的机制——例如只放行与 `session_images` 摘要相符的成员上传图片——之前不开放生产开关）。放行时只接受恰好为 `{type: image_url, image_url: {url, detail?}}` 且 `url` 为 `data:image/(png|jpeg|webp|gif);base64,` 的部分；带其他字段的部分、外链 URL、音频、文件等仍按"不可检查内容"拒绝。
3. 拒绝时审计 `egress.denied`（规则 `non-text-content`，计数）；放行时 `egress.allowed` 带 `images: {count, bytes[]}`；个人 / 创作实例的 `model.requested` 同样带 `images`；域内共享实例的带图请求写 `model.images`（实例、模型、后端、张数、各张字节数）。**从不审计图片内容或摘要以外的任何像素数据**。
4. 规则扫描、监督复核单元与句柄别名改写都只看去掉图片后的请求，图片原样放回转发体。
5. 只限域内实例（domain-only / 创作）沿用既有开发覆盖开关：被覆盖为出域时同样受第 2 条约束。

## 数据

`session_images`（迁移 0049）：`tenant_id`、`session_id`、`id`、`media_type`、`byte_size`、`sha256`、`data_enc`（L3，会话列 DEK 加密，≤ 5 MiB）、`created_at`；RLS；随会话清除级联删除。图片可能含 PHI，按 L3 对待；原型期只用合成截图。

## 验证

单元：粘贴处理与限制（工作台）、server 核对与存取、假内核把图片转为 `image_url`、网关放行 / 拒绝 / 审计与去图扫描；契约：假内核与真实 DSH 的 `promptImages`。本地栈：Playwright 在新会话粘贴合成截图问 Claude 内容；创作会话粘贴插件界面截图"按这个截图做一个插件"。

## 安全审查（2026-11-26，一次）

无高危。M1（生产可开 allow → 工具结果或图片元数据中的标识可绕过复核出域）：改为 allow 只在 compose-dev 生效。L1（图片部分夹带字段）：只认规范形状。L2（排队消息占内存）：排队期间只留解码字节，回合开始时才转 base64。L3：图片响应加 `Cross-Origin-Resource-Policy: same-origin`。L4（明文 sha256 可被读库者用来确认已知图片）：记待办。

## 未做

图片不进全文检索与证据面板；不做客户端压缩；执行者会话、审批投递不带图片；出域图片无法内容复核（规则 2 是部署开关，不是检查）。
