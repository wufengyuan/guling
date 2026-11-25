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

## 回退

```
cd /opt/guling/repo && GULING_COMPOSE_OVERRIDES=docker-compose.remote.yml node tools/stack/src/cli.ts reset
apt-get purge docker.io docker-compose-v2 docker-buildx && rm -rf /var/lib/docker /etc/docker
rm /usr/local/bin/runsc
sysctl -w net.ipv4.ip_forward=$(cat /opt/guling/rollback/ip_forward.before)
iptables-restore < /opt/guling/rollback/iptables.before
rm -rf /opt/guling
```
