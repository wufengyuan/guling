# 数据湖连接器 `lake`

数据湖**服务视图**上的参数化查询模板（规格 027，ADR-0032）：没有自由查询；按本次允许级别选择每个数据集独立的分级只读角色（L1 / L2 / L3）并只投影可见列；统计模板在返回前做统计披露控制（完整格表、查询集与互补保护、最小格 10、取整 5、截顶平均），总线再独立复核。只读贴源区与标准区之后的 `svc_<数据集>`。

## 组成

| 文件 | 作用 |
|---|---|
| `src/catalog.ts`、`catalog/synthetic.json` | 声明式视图目录：列级别 / 类别 / 标识 / 准标识 / 取值域、模板；自检（类别下限、视图规则、过滤与排序列不高于服务级别）；派生 `_meta.guling` 与期望授权 |
| `src/compile.ts` | 模板 → SQL（只有加引号的目录标识符与 `$n`） |
| `src/sdc.ts`、`src/budget.ts` | 统计披露控制；每会话 / 每成员小时预算与过窄暂停（内存，单副本） |
| `src/bindings.ts` | `LAKE_SOURCES` / `LAKE_TENANTS`：合成数据源与通配绑定只在 `LAKE_ALLOW_SYNTHETIC=1`；非合成数据源一个租户、范围模式只能 `none` |
| `src/driver.ts`、`src/grants.ts` | 每次查询 `begin read only` + `SET LOCAL` 并读回核对；授权自检（成员关系、`TEMP`、扩展、列级授权），数据源启动即停用直至首次自检通过 |
| `src/tools.ts`、`src/start.ts`、`src/main.ts` | 工具、装配；口令只从 OpenBao `platform/connector-lake/sources/<数据源>` 取得 |

## 配置

`BUS_PUBLIC_KEY_FILE`（或 `BUS_SM2_PUBLIC_KEY_FILE`）、`LAKE_CATALOG_FILE`、`LAKE_SOURCES`、`LAKE_TENANTS`、`LAKE_ALLOW_SYNTHETIC`（只在本地）、`OPENBAO_ADDR`（connsecrets 上的专用监听）、`OPENBAO_CA_FILE`、`OPENBAO_ROLE_ID_FILE`、`OPENBAO_SECRET_ID_FILE`。口令不进环境变量、不挂载文件；运维以 `pnpm secrets:lake-source put <数据源>`（标准输入 JSON）写入。

## 本地

`deploy/compose/lake/`：合成数据湖 `lake-synthetic`（两个合成数据集 demo1 / demo2、固定种子），只在 `lake` 网络；`connector-lake` 单副本。只含合成数据（姓名"测试"前缀、病历号 `SYN` + 8 位）。工具与错误码见 `docs/04-api/mcp/guling-tools.md`。
