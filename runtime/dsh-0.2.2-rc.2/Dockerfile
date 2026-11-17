# syntax=docker/dockerfile:1
# 古灵 DSH 运行时镜像：runtime-host + 锁定版本的 DSH（ADR-0002、ADR-0009、ADR-0014）。
# 构建上下文为仓库根目录：docker build -f runtime/dsh-0.2.2-rc.2/Dockerfile .
ARG NODE_IMAGE=node:24.12-bookworm-slim
# 规格 039 第 4 节：runsc 与 seccomp 金丝雀取自插件运行器镜像（那里按 gvisor.lock.json 校验签名与 SHA-512），不重复下载。
ARG GVISOR_IMAGE=guling-plugin-runner:dev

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

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="guling-dsh-runtime" org.guling.dsh-version="0.2.2-rc.2" org.guling.dialect="dsh-0.2.2-rc.2"
RUN groupadd --system guling && useradd --system --gid guling --home-dir /nonexistent --shell /usr/sbin/nologin guling \
 && mkdir -p /var/lib/guling/instances /data/ws && chown guling:guling /var/lib/guling/instances
COPY --from=dsh /opt/dsh /opt/dsh
COPY --from=host /app/node_modules /app/node_modules
COPY --from=host /app/packages/kernel-port /app/packages/kernel-port
COPY --from=host /app/packages/runtime-launcher /app/packages/runtime-launcher
COPY --from=host /app/packages/gvisor /app/packages/gvisor
COPY --from=host /app/packages/relay-stamp /app/packages/relay-stamp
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

# ── 个人宿主（规格 039 第 4 节，ADR-0044）：pnpm stack:up 以 --target personal 构建 ─────────────────────────────────────
FROM ${GVISOR_IMAGE} AS gvisor

# 沙箱内工具：bubblewrap（Debian bookworm 固定版本）与 pnpm（精确版本，按 npm 完整性值 SHA-512 核对）。
FROM ${NODE_IMAGE} AS sbxtools
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV PNPM_TGZ=${NPM_REGISTRY}/pnpm/-/pnpm-12.11.2.tgz \
    PNPM_INTEGRITY=sha512-JaUWUqGWeFr18ovabf6NxYLr76SsHRgCIc4TkCMcX7dmN4IupLbkYzznSs3LCnf3Ja8RutOBd/3t2u6BipVcuQ==
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap=0.8.0-2+deb12u1 && rm -rf /var/lib/apt/lists/* \
 && node -e "const c=require('crypto'),f=require('fs');fetch(process.env.PNPM_TGZ).then(r=>r.arrayBuffer()).then(a=>{const b=Buffer.from(a);if('sha512-'+c.createHash('sha512').update(b).digest('base64')!==process.env.PNPM_INTEGRITY){console.error('pnpm integrity mismatch');process.exit(1)}f.writeFileSync('/pnpm.tgz',b)})" \
 && mkdir -p /opt/pnpm && tar -xzf /pnpm.tgz -C /opt/pnpm --strip-components=1 --no-same-owner && rm /pnpm.tgz

# 专用只读沙箱根：DSH 运行时阶段的文件系统，去掉 /app、实例目录与工作区，去掉全部 setuid / setgid 位。
FROM ${NODE_IMAGE} AS sbxroot
COPY --from=runtime / /opt/sbxroot/
COPY --from=sbxtools /usr/bin/bwrap /opt/sbxroot/usr/bin/bwrap
COPY --from=sbxtools /opt/pnpm /opt/sbxroot/opt/pnpm
COPY apps/runtime-host/sandbox/forwarder.ts /opt/sbxroot/opt/guling/forwarder.ts
RUN set -eu; R=/opt/sbxroot; \
  rm -rf "$R/app" "$R/var/lib/guling" "$R/data" "$R/etc/ssl/private"; \
  printf '#!/bin/sh\nexec node /opt/pnpm/bin/pnpm.cjs "$@"\n' > "$R/usr/local/bin/pnpm"; chmod 0755 "$R/usr/local/bin/pnpm"; \
  mkdir -p "$R/inst/dsh-home" "$R/inst/home" "$R/inst/agents-home" "$R/inst/launch" "$R/inst/profile" "$R/run/up" "$R/data/ws"; \
  chmod 0644 "$R/opt/guling/forwarder.ts"; \
  find "$R" -xdev \( -perm -4000 -o -perm -2000 \) -type f -exec chmod ug-s {} +; \
  test -z "$(find "$R" -xdev -perm /6000 -type f)"; \
  test ! -e "$R/app" && test ! -e "$R/usr/local/bin/runsc" && test ! -e "$R/usr/local/bin/gvisor-bin"; \
  test -z "$(find "$R" -xdev \( -name '*.key' -o -name '*.pem' \) -path '*guling*' )"

FROM runtime AS personal
ARG TARGETARCH
LABEL org.opencontainers.image.title="guling-dsh-runtime-personal" org.guling.dsh-version="0.2.2-rc.2" org.guling.dialect="dsh-0.2.2-rc.2"
USER root
RUN groupadd --system --gid 10010 guling-rh \
 && useradd --system --uid 10010 --gid 10010 --home-dir /nonexistent --shell /usr/sbin/nologin guling-rh \
 && mkdir -p /var/lib/guling/p /run/rh \
 && command -v setpriv mount umount >/dev/null
COPY --from=gvisor /usr/local/bin/runsc /usr/local/bin/runsc
COPY --from=gvisor /usr/local/bin/gvisor-bin /usr/local/bin/gvisor-bin
COPY --from=gvisor /usr/local/bin/seccomp-canary /usr/local/bin/seccomp-canary
COPY --from=sbxroot /opt/sbxroot /opt/sbxroot
COPY apps/plugin-runner/image/gvisor.lock.json /opt/gvisor.lock.json
COPY apps/plugin-runner/image/gvisor.binaries.json /opt/gvisor.binaries.json
# Security review M3: the copied runsc and gvisor-bin must be exactly the recorded files of the verified .deb (the
# GVISOR_IMAGE build argument is not trusted); the launcher compares them again at every start (/opt/sbxroot.json).
RUN node -e "const l=require('/opt/gvisor.lock.json');const b=require('/opt/gvisor.binaries.json')[process.argv[1]];if(!b){console.error('no recorded gVisor binaries for '+process.argv[1]);process.exit(1)}require('fs').writeFileSync('/opt/gvisor.sums',b.join('\\n')+'\\n');require('fs').writeFileSync('/opt/sbxroot.json',JSON.stringify({gvisorVersion:l.version,binaries:b}))" "${TARGETARCH}" \
 && cd /usr/local/bin && sha512sum -c --strict --quiet /opt/gvisor.sums && [ "$(find runsc gvisor-bin -type f | wc -l)" -eq "$(wc -l < /opt/gvisor.sums)" ] && cd / \
 && /usr/local/bin/runsc --version | head -n 1 | grep -qx "runsc version $(node -p "require('/opt/gvisor.lock.json').version")" \
 && test -z "$(find /opt/sbxroot -xdev -perm /6000 -type f)"
ENV HOST_CLASS=personal \
    SANDBOX_ROOTFS=/opt/sbxroot
USER 0:0
HEALTHCHECK --interval=5s --timeout=3s --retries=40 CMD ["node", "-e", "fetch('http://127.0.0.1:7070/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "/app/apps/runtime-host/src/launcher/main.ts"]

# 红队目标：只用于 isolation profile 的 runtime-dsh-prt，把探针放进沙箱根（规格 039 AC12）。
FROM personal AS redteam
COPY apps/runtime-host/test/redteam/ /opt/sbxroot/opt/guling-redteam/

# 缺省目标仍是 DSH 运行时（runtime-dsh、runtime-dsh-np；不带 --target 的构建）。
FROM runtime
