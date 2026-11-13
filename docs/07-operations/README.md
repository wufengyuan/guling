# 运维文档

| 文档 | 内容 |
|---|---|
| 本地部署 | 见下文 |
| [DSH 升级手册](dsh-upgrade.md) | 发现、检查、处理、证明零改动、镜像、灰度回滚 |
| [升级检查报告](kernel-check/) | `pnpm kernel:check` 生成 |
| Kubernetes 部署 | 步骤 4.6 |
| 备份恢复与灾备 | 步骤 8.3 |
| 应急预案 | 步骤 8.5 |

## 本地部署（docker compose）

```bash
pnpm install
pnpm stack:up      # 首次运行生成 deploy/compose/.env（随机密钥，0600，不提交），构建镜像并启动
pnpm stack:smoke   # 冒烟：基础设施、运行时、经 edge 登录
```

- 入口：<http://127.0.0.1:18080>（edge）。演示租户代码 `demo-hospital`，管理员 `admin`，密码见 `deploy/compose/.env` 中的 `DEMO_ADMIN_PASSWORD`。
- 一次性服务 `migrate` 以数据库所有者身份执行迁移并初始化演示租户；`server` 只持有应用角色密码。
- 本地开发模式：基础设施在 compose 中运行，应用在宿主机运行（`pnpm db:migrate`、`node apps/server/src/main.ts`，`COOKIE_SECURE=false`）。
- `pnpm stack:reset` 清空全部数据卷。
