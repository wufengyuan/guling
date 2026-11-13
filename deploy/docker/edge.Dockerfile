# syntax=docker/dockerfile:1
# 古灵 edge：nginx + 构建好的 Web 工作台（规格 006 AC11）。构建上下文为仓库根目录：
#   docker build -f deploy/docker/edge.Dockerfile .
ARG NODE_IMAGE=node:24.12-bookworm-slim

FROM ${NODE_IMAGE} AS build
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY} npm_config_registry=${NPM_REGISTRY} COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@12.11.2 --activate
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter "@guling/workbench..." \
 && pnpm --filter @guling/workbench build

FROM nginx:1.29-alpine
COPY deploy/compose/edge/nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/compose/edge/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --from=build /app/apps/workbench/dist /usr/share/nginx/html
