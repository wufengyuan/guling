# 远程测试服务器部署开发栈（原型期）

把与本地相同形态的 compose 开发栈（`GULING_DEPLOYMENT=compose-dev`，只用合成数据）部署到一台共用的 Linux 测试服务器，供浏览器访问工作台。
不是生产部署；生产形态见本目录其他文档。

## 前提（宿主机）

- Docker Engine（发行版 `docker.io`）+ `docker-compose-v2`（需支持 `!override`，2.24 以上）。
- 首次启动 dockerd **之前**写好 `/etc/docker/daemon.json`：
  - `"exec-opts": ["native.cgroupdriver=cgroupfs"]`：compose 以 `cgroup_parent: guling-runtime-*.slice` 创建、并把
    `/sys/fs/cgroup/guling-runtime-*.slice` 只读挂给监督进程，这是顶层 cgroupfs 路径（与 Docker Desktop 虚拟机相同）；systemd 驱动下路径是嵌套的，挂载会失败。
  - `"ip-forward-no-drop": true`：Docker 不把 iptables FORWARD 默认策略改成 DROP（服务器上的其他服务不受影响）。
  - 可选 `runtimes.runsc`（本栈不使用 Docker 级 runsc 运行时；插件运行器与个人宿主镜像自带 runsc）。
  - 中国大陆服务器：`"registry-mirrors": ["https://docker.m.daocloud.io"]`。
- 宿主机 Node 24 与 corepack（工具链 `tools/stack` 在宿主机上运行）。
- 安装前把 `sysctl net.ipv4.ip_forward`、`iptables-save` 的输出保存到 `/opt/guling/rollback/`，便于回退。

## 部署

1. 把仓库 `HEAD` 解包到 `/opt/guling/repo`（`git archive HEAD | ssh … tar -x`）。不要复制本地的 `deploy/compose/.env` 与 `.generated/`：密钥在服务器上首次 `stack:up` 时生成并写入服务器自己的 OpenBao。
2. 依赖：`COREPACK_NPM_REGISTRY=https://registry.npmmirror.com corepack pnpm install --frozen-lockfile`。
3. Trivy 发行包（个人宿主镜像需要）：GitHub 不稳定时，把已按校验和核对的 `trivy_0.76.2_Linux-64bit.tar.gz` 放到 `/opt/guling/trivy-dist/`（覆盖文件 `docker-compose.remote.yml` 以 `additional_contexts` 引入；Dockerfile 仍按 SHA-256 核对）。
4. 端口：在 `deploy/compose/.env` 里设 `EDGE_PORT`（对外的工作台端口）与 `SSO_PORT`；首次运行前写入，`stack:up` 不会覆盖已有值。
5. 启动：

   ```
   GULING_COMPOSE_OVERRIDES=docker-compose.remote.yml node tools/stack/src/cli.ts up
   ```

   覆盖文件只把 edge 的 `EDGE_PORT` 发布到所有网卡，其余开发端口仍只绑定 `127.0.0.1`。之后所有 `stack:*` 命令都要带同一个 `GULING_COMPOSE_OVERRIDES`。
6. 演示数据：`node tools/stack/src/demo-showcase.ts`。
7. 云安全组放行 `EDGE_PORT/TCP`。

## 增量重部署：`pnpm remote:redeploy`（2026-11-26 起测试服务器是唯一运行栈的地方）

```
pnpm remote:redeploy                     # 按自上次部署提交以来的改动路径决定重建哪些镜像
pnpm remote:redeploy --services edge,server   # 只重建指定镜像（别名：server、workbench、personal、plugin-runner）
pnpm remote:redeploy --all --seed        # 全部重建，之后运行 demo-showcase
pnpm remote:redeploy --prune             # 成功后另外清理悬空镜像、把构建缓存限制在 15GB（默认不清理）
```

- 前提：SSH 主控连接 `/tmp/guling-ssh-%r@%h` 已打开（不存在时命令直接退出并提示）。只部署**已提交的 HEAD**，工作区未提交的改动不上传。
- 多个 agent 可同时调用：服务器作业以 `flock /opt/guling/deploy.lock` 排队；作业以 `setsid nohup` 在服务器后台运行，本机每 15 秒轮询日志 `/opt/guling/redeploy/<时间>-<提交>.log`，SSH 断开不中断构建。
- 流程：上传 `git archive HEAD` → 锁内解包到 `/opt/guling/repo`（不覆盖 `.env`、`.generated/`、OpenBao 卷与 `/opt/guling` 下的服务器专用文件）→ `mirror-context.sh` → 逐个 `docker compose build` → `stack up --no-build`（只重建镜像或配置变化的容器，迁移照常执行）→ 可选 demo-showcase → 记录 `/opt/guling/deployed-commit`（手选 `--services` 时不记录，避免自动检测漏掉其他镜像）→ 核对按摘要固定的镜像有标签 → 健康摘要。
- 路径到镜像：`apps/workbench` → edge；`apps/server` → server（migrate）；`apps/runtime-host`、`runtime/` → runtime-dsh 与个人宿主；`apps/plugin-runner` → 插件运行器与个人宿主；`packages/`、锁文件、`node-app.Dockerfile` → 全部；文档、规格、`tools/`、`e2e/`、compose 配置不重建镜像（仍会 `stack up` 应用配置）。

## 原生 Linux 与 Docker Desktop 的差异（2026-11-26 在 Ubuntu 24.04 测试服务器上实测）

- **compose 文件密钥的权限**：原生 Linux 上文件密钥与 `.generated/` 下的绑定挂载保留宿主属主与 0600/0700，非 root 容器用户读不到（Docker Desktop 不检查）。测试服务器上用不进 git 的 `docker` 包装脚本（`/opt/guling/bin/docker`，由 `/opt/guling/up.sh` 放到 PATH 最前），在每次 `docker compose` 前把 `.generated/` 下的文件改为所有人可读、把 `seaweedfs/tls` 与 `plugin-fixtures` 目录改为可进入；`.generated/` 本身保持 root 0700，宿主上的其他用户仍进不去。
- **AppArmor**：Ubuntu 的 `docker-default` 配置拒绝 runsc 与启动器需要的挂载（cgroup 重新挂载、`/run/secrets` 上的 tmpfs），插件运行器、数据运行器的沙箱自检失败并按设计关闭；个人宿主（p1、p2、pi、pn1）以 `launcher.secrets-not-hidden` 退出。Docker Desktop 虚拟机没有 AppArmor。是否为这些服务设 `apparmor=unconfined` 或加载专用 AppArmor 配置，属于安全取舍，待用户决定。
- **构建加速（只在服务器的构建上下文副本里改，不进 git）**：apt 指向 `mirrors.aliyun.com`；仓库根目录写 `.npmrc`（`registry=https://registry.npmmirror.com/`）。镜像内的 pnpm 12 不读 `npm_config_registry`，不写 `.npmrc` 时会回退到 registry.npmjs.org。
- **amd64 锁定值**：首次 amd64 构建时登记了 Trivy、pnpm 原生二进制与 gVisor 二进制的杂凑（各锁文件注释写明方法）。

- **AppArmor（用户 2026-11-26 批准方案 A）**：覆盖文件只对插件运行器、数据运行器与个人宿主设 `apparmor=unconfined`（seccomp 与能力集合不变），其余容器保持 `docker-default`。
- **cgroup 位置**：cgroupfs 驱动在 cgroup v2 上把 `cgroup_parent: guling-*.slice` 建在 dockerd 自己的 cgroup 下（`/sys/fs/cgroup/system.slice/guling-*.slice`），不在根下。覆盖文件把各外部监督进程的只读挂载源改到实际位置（`GULING_CGROUP_ROOT` 可改前缀）；否则监督看到的是空目录，数据运行器判定为 unavailable。

## 经宿主现有 nginx 的 HTTPS 入口（用户 2026-11-26 批准）

- 只新增一个文件 `/etc/nginx/sites-available/zz-guling`（及 `sites-enabled` 中的链接）：`listen 443 ssl http2`、`server_name guling.gupo.com`，反代到 `http://127.0.0.1:18180`（WebSocket 头、SSE 不缓冲、1 小时读超时、`client_max_body_size 64m`）。命名 `zz-` 使其排在已有站点之后，不成为 443 的缺省站点；不改 `nginx.conf` 与已有站点。
- 证书：`/etc/nginx/guling-tls/current.{crt,key}` 先指向临时自签名证书；正式证书用 DNS-01（`certbot certonly --manual --preferred-challenges dns -d guling.gupo.com`，TXT 记录名 `_acme-challenge.guling.gupo.com`），取得后把 `current.*` 链接改指 `/etc/letsencrypt/live/guling.gupo.com/` 再 `nginx -t && systemctl reload nginx`。手动 DNS-01 不会自动续期（90 天）。
- 古灵侧无需改配置：edge 把 `Host` 原样转给 server，server 的同源检查比较 `Origin` 与 `Host`；`COOKIE_SECURE=false` 的 Cookie 在 HTTPS 下照常可用。
- 生效：`nginx -t && systemctl reload nginx`（平滑重载，不重启）。
- 移除：`rm /etc/nginx/sites-enabled/zz-guling /etc/nginx/sites-available/zz-guling && rm -rf /etc/nginx/guling-tls && nginx -t && systemctl reload nginx`。

## 回退

```
cd /opt/guling/repo && GULING_COMPOSE_OVERRIDES=docker-compose.remote.yml node tools/stack/src/cli.ts reset
apt-get purge docker.io docker-compose-v2 docker-buildx && rm -rf /var/lib/docker /etc/docker
rm /usr/local/bin/runsc
sysctl -w net.ipv4.ip_forward=$(cat /opt/guling/rollback/ip_forward.before)
iptables-restore < /opt/guling/rollback/iptables.before
rm -rf /opt/guling
```
