# syntax=docker/dockerfile:1
# 古灵 Node 应用通用镜像（Node 24 直接运行 TypeScript，ADR-0005）。构建上下文为仓库根目录：
#   docker build -f deploy/docker/node-app.Dockerfile --build-arg APP=@guling/server --build-arg APP_DIR=apps/server .
ARG NODE_IMAGE=node:24.12-bookworm-slim

FROM ${NODE_IMAGE} AS build
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG APP
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY} npm_config_registry=${NPM_REGISTRY} COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@12.11.2 --activate
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "${APP}..." \
 && rm -rf experiments specs e2e runtime deploy .github docs/0[1-35-8]* docs/proposal docs/templates

FROM ${NODE_IMAGE}
ARG APP_DIR
RUN groupadd --system guling && useradd --system --gid guling --home-dir /nonexistent --shell /usr/sbin/nologin guling \
 && mkdir -p /data/ws && chown guling:guling /data/ws
COPY --from=build /app /app
WORKDIR /app/${APP_DIR}
ENV NODE_ENV=production
USER guling
CMD ["node", "src/main.ts"]
