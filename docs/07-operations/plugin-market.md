# 插件市场运维（规格 041）

面向平台管理员与运维。界面随 9.4 / 9.7，9.3 只有接口与命令行。

## 平台导入（离线）

1. 在有外网的构建机上（域外）打包：`pnpm plugin-archive:pack <名@版本> --registry https://registry.npmjs.org/ --out <目录>`。得到 `<杂凑>.garchive` 与 `<杂凑>.registry.json`（每个包的名、版本与注册表 `dist.integrity`，打包时已逐个核对）。只接受精确版本的根包；依赖只接受精确、`^`、`~` 范围与注册表形式的说明。
2. 把两个文件带入域内，以平台管理员会话的 cookie 值写入一个只有本人可读的文件（`--token-file`），然后：
   - `pnpm market:import registry-import <杂凑>.registry.json --server <地址> --token-file <路径>`（公共注册表记录，同一 `name@version` 不同完整性值整批拒绝）；
   - `pnpm market:import <杂凑>.garchive --expect-sha <杂凑> --entry '<条目 JSON>' --reviewer <另一名平台管理员的成员 id> --server <地址> --token-file <路径>`。
3. 入库在入库宿主上自动进行；结论见 `GET /api/platform/market/versions/{id}`。`needs-decision` 的版本在平台管理员建立所需的包决定（`/api/platform/market/package-decisions`）后由维护者"重新检查"。

## 漏洞库更新

- 入库要求最近一次导入的漏洞库 `UpdatedAt` 不早于 30 天（`MARKET_VULNDB_MAX_AGE_DAYS`），否则版本以 `vulndb-unavailable` 拒绝（可重新检查），告警 `market.vulndb-stale`。已发布的插件不受影响。
- 更新：取得 Trivy 官方离线库（`db.tar.gz`，只含 `trivy.db` 与 `metadata.json`），`pnpm market:vulndb import <tar> --dest <入库宿主漏洞库卷的挂载目录> --server <地址> --token-file <路径>`：只接受这两个常规文件（拒绝链接、目录、其他文件与路径穿越），校验通过后才替换，并登记导入记录（摘要、`UpdatedAt`、导入人）。建议每周一次。
- 本地 compose：`pnpm stack:up` 在 `metadata.json` 变化时把 `MARKET_VULNDB_DIR`（缺省 `.tools/trivy-db`，内含 `db/trivy.db`、`db/metadata.json`）复制到卷 `market-vulndb`；冒烟与 e2e 自行登记导入记录。

## 安全撤回处置

- 平台版本：`POST /api/platform/market/versions/{id}/withdraw { reason, security: true }` 在一个事务中写 `revoked`、全局撤回清单与审计；之后包含该归档的个人实例在扫描间隔内（`MARKET_REVOKE_SWEEP_S`，生产 60 s）停止、会话收到 `plugin.revoked` 并中断；下次启动按重建规则重建。同一杂凑的租户市场行同样不可用，维护者收到 `market.revoked-elsewhere`。
- 租户版本：租户管理员的安全撤回只作用于本租户，并登记平台撤回请求（只含杂凑，告警 `market.revocation-escalation`）；平台管理员在 `GET /api/platform/market/revocation-requests` 处理（`revoke` 写全局清单，`dismiss` 只记为已处理）。
- 超过 `MARKET_REVOKE_DEADLINE_S`（300 s）仍有实例未停止：告警 `market.revocation-overdue`，重扫持续进行；先确认对应个人宿主的可达性。包源与启动前复核已在撤回提交时拒绝该归档。

## 镜像中的 Trivy

- 个人宿主镜像只锁定了 arm64 发行包的 SHA-256（cosign 验证过的校验和文件）；amd64 的杂凑尚未锁定，amd64 构建会以校验和不符失败（失败即拒绝）。在 amd64 机器上构建前须按同样流程验证并写入 `TRIVY_SHA256_amd64`。

## 入库宿主回收

- 入库宿主（`runtime-dsh-pi`，`HOST_CLASS=intake`）在报告异常（`intake-report-invalid`）或沙箱崩溃（`intake-crash`）后、以及每 `INTAKE_HOST_RECYCLE_JOBS`（50）个任务后由 server 请求 `/host/recycle`：进程退出、容器重启、tmpfs 中的任务目录清空。回收时仍在运行的任务结果丢弃并重新排队（不计入尝试次数）。
- 告警 `market.intake-host-recycle-failed` 时手工 `docker compose restart runtime-dsh-pi`（本地）或重建该 Pod（生产形态，随部署步骤）。
- 标识格式：server 与模型网关的 `IDENTIFIER_FORMATS` 必须同源；不一致时入库暂停（`intake-unavailable`），告警 `market.identifier-formats-mismatch`，每 60 s 重新比较。
