# 合成临床数据连接器 `synth`

只含合成数据的"类 HIS"连接器（规格 011），用 `packages/mcp-kit` 开发、注册到数据平面工具总线。用于本地栈、演示、冒烟与后续步骤（实体句柄、出域规则、红队）的测试。**不含任何真实个人信息。**

## 工具

模型看到的名字是 `mcp__guling__synth_<工具>`；空间配置 `toolAllowlist` 按总线名 `synth_<工具>` 开放。

| 工具 | 类型 / 级别 | 参数 | 结果与字段级别 |
|---|---|---|---|
| `ward_census` | 读 / L1 | `ward?` | 各病区床位数与在院人数（统计，不受数据范围影响） |
| `patient_search` | 读 / L3 | `ward?`、`query?`（患者句柄或床位） | `{ total, patients[≤10] }`；`mrn` / `name` L3；`bed` / `sex` / `age` / `admittedOn` / `diagnosis` L2；`ward` / `total` L1 |
| `lab_results` | 读 / L2 | `patient`、`item?` | `{ bed, results }` |
| `medication_orders` | 读 / L2 | `patient` | `{ bed, orders }`（含最近 5 条草稿） |
| `vital_signs` | 读 / L2 | `patient` | `{ bed, vitals }`（最近 3 次） |
| `order_draft` | 写 / L2 | `patient`、`drug`、`dose`、`frequency`、`note?` | `{ draftId, bed, status: 'draft' }` |

`patient` 写患者句柄（`h_…`，来自 `patient_search` 结果）或床位；病历号经总线返回时已换为句柄（规格 012），总线在调用前把句柄解析回病历号。按用途的效果（规则 PDP）：`clinical` / `qc_audit` 看不到姓名与病历号，其余可见；`research` 只能用 `ward_census` 与 `patient_search` 的病区和总数，患者级工具被拒绝（床位是指向单个患者的间接标识，为 L2）。

## 合成标识格式

供实体句柄（3.3）与出域规则（3.4，"连接器登记的标识格式"）使用：

| 标识 | 格式 | 示例 |
|---|---|---|
| 病历号 | `SYN` + 8 位数字 | `SYN04817263` |
| 床位 | `<病区代码>-<两位床号>`，病区代码 `C3` / `R2` / `E5` | `C3-07` |
| 姓名 | `测试` + 天干 + 两位序号 | `测试丙07` |

## 数据与范围

- 数据由租户 id 派生（`sha256("synthetic-clinical:v1:" + tenantId)` 作种子），每次相同、各租户不同，不落盘；所有日期由 `2026-01-01` 派生，不读当前时间。
- 每个病区 12 张床、占用 8–11 张；每患者 4–6 项检验、2–4 条医嘱、3 次体征。诊断不含 L3 特殊病种。
- **数据范围**：每个患者属于诊疗组 0–2；成员的诊疗组 = `sha256(tenantId:memberId)` 首字节 mod 3。`own` 只看本组患者，`space` 看全部。真实连接器应按自己的人员与排班关系判断"本人负责"——这里用哈希只是为了演示，不需要任何配置。
- 范围外与不存在的患者统一返回"未找到患者"。`research` 下 `patient_search` 忽略 `query`。
- **不按姓名匹配**：姓名是 L3，若按姓名片段查询，`clinical` 可见的床位会让模型逐字还原姓名（安全审查实测约 40 次查询）。真实连接器同样不要对高于会话可见级别的字段做模糊匹配。
- **残余风险**：`clinical` 下按完整病历号查询可以得知该病历号是否在自己的范围内（标识由用户本人输入，风险低）。

## 写操作

`order_draft` 只在审批后由总线调用（令牌带 `approvalId`；没有则拒绝）。草稿只在进程内存中：**连接器重启即清空**；每患者最多 20 条、全进程最多 10000 条。草稿的 `note` 只存不返回；`drug` / `dose` / `frequency` 会回流到同空间其他成员的会话，只允许汉字、字母、数字、空格与 `. % / -`（存储型注入面，输入防护在 3.5）。草稿编号为 `DRAFT-<审批编号>`。

## 运行

```bash
BUS_PUBLIC_KEY_FILE=deploy/compose/.generated/secrets/data_plane_public_key node apps/connectors/synthetic-clinical/src/main.ts
```

环境变量：`BUS_PUBLIC_KEY_FILE`（数据平面 Ed25519 公钥，必填）、`BUS_KID`（默认 `data-plane`，须与数据平面签名密钥一致）、`HOST`（默认 127.0.0.1）、`PORT`（默认 9101）。compose 中为 `connector-synthetic` 服务，位于内部网络 `connectors`（无外网）。
