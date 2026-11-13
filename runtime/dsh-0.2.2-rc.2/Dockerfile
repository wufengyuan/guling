# syntax=docker/dockerfile:1
# 古灵 DSH 运行时镜像：runtime-host + 锁定版本的 DSH（ADR-0002、ADR-0009、ADR-0014）。
# 构建上下文为仓库根目录：docker build -f runtime/dsh-0.2.2-rc.2/Dockerfile .
ARG NODE_IMAGE=node:24.12-bookworm-slim

FROM ${NODE_IMAGE} AS base
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY} npm_config_registry=${NPM_REGISTRY} COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@12.11.2 --activate

# runtime-host and its workspace dependencies (production only).
FROM base AS host
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter @guling/runtime-host... \
 && rm -rf experiments docs specs tools e2e deploy runtime

# The pinned DSH kernel.
FROM base AS dsh
WORKDIR /opt/dsh
COPY runtime/dsh-0.2.2-rc.2/package.json runtime/dsh-0.2.2-rc.2/pnpm-workspace.yaml runtime/dsh-0.2.2-rc.2/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod \
 && node node_modules/@deepseek-ai/dsh/lib/bin.js --version | grep -qx '0.2.2-rc.2'

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.title="guling-dsh-runtime" org.guling.dsh-version="0.2.2-rc.2" org.guling.dialect="dsh-0.2.2-rc.2"
RUN groupadd --system guling && useradd --system --gid guling --home-dir /nonexistent --shell /usr/sbin/nologin guling \
 && mkdir -p /var/lib/guling/instances /data/ws && chown guling:guling /var/lib/guling/instances
COPY --from=dsh /opt/dsh /opt/dsh
COPY --from=host /app/node_modules /app/node_modules
COPY --from=host /app/packages/kernel-port /app/packages/kernel-port
COPY --from=host /app/packages/runtime-launcher /app/packages/runtime-launcher
COPY --from=host /app/apps/runtime-host /app/apps/runtime-host
COPY --from=host /app/package.json /app/package.json
ENV INSTANCE_ROOT=/var/lib/guling/instances \
    PORT=7070 \
    HOST=0.0.0.0 \
    ALLOWED_COMMANDS=node \
    ALLOWED_ENTRIES=/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js \
    ALLOWED_FLAGS=--profile,--patch \
    ALLOWED_ENV=DSH_HOME,DSH_AGENTS_HOME,DSH_TELEMETRY_DISABLED,NARB_DISABLE_NATIVE_CACHE \
    MAX_INSTANCES=16 \
    NODE_ENV=production
USER guling
EXPOSE 7070
HEALTHCHECK --interval=5s --timeout=3s --retries=20 CMD ["node", "-e", "fetch('http://127.0.0.1:7070/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "/app/apps/runtime-host/src/main.ts"]
