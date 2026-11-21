# syntax=docker/dockerfile:1
# 古灵插件运行容器镜像（规格 038 设计第 3、3a 节）。运行器与外部监督进程是同一镜像的两个入口。构建上下文为仓库根目录：
#   docker build -f apps/plugin-runner/image/Dockerfile -t guling-plugin-runner:dev .
# 阶段：gvisor（签名 apt 仓库 + 锁定指纹 + .deb SHA-512）、canary（发行版 gcc，只在构建阶段）、build（工作区依赖）、
# sandbox（专用只读沙箱根与编译缓存）、运行阶段（不含 gcc、gpg 与源码包）。
ARG NODE_IMAGE=node:24.12-bookworm-slim

FROM ${NODE_IMAGE} AS gvisor
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates gpg && rm -rf /var/lib/apt/lists/*
COPY apps/plugin-runner/image/gvisor.lock.json apps/plugin-runner/image/gvisor-archive-key.asc /lock/
RUN set -eu; \
  lock() { node -p "const l=require('/lock/gvisor.lock.json'); $1"; }; \
  want_fpr=$(lock 'l.repository.keyFingerprint'); \
  got_fpr=$(gpg --show-keys --with-colons /lock/gvisor-archive-key.asc | awk -F: '$1=="fpr"{print $10; exit}'); \
  [ "$got_fpr" = "$want_fpr" ] || { echo "gVisor signing key fingerprint mismatch: $got_fpr" >&2; exit 1; }; \
  gpg --dearmor -o /usr/share/keyrings/gvisor.gpg /lock/gvisor-archive-key.asc; \
  echo "deb [arch=${TARGETARCH} signed-by=/usr/share/keyrings/gvisor.gpg] $(lock 'l.repository.url') $(lock 'l.repository.suite') $(lock 'l.repository.component')" > /etc/apt/sources.list.d/gvisor.list; \
  apt-get update --error-on=any -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/gvisor.list -o Dir::Etc::sourceparts=-; \
  mkdir -p /dl /out; cd /dl; \
  apt-get download "$(lock 'l.package')=$(lock 'l.packageVersion')"; \
  deb=$(ls /dl/*.deb); \
  echo "$(lock "l.debs['${TARGETARCH}'].sha512")  $deb" | sha512sum -c -; \
  dpkg-deb -x "$deb" /out; \
  mkdir -p /gv; install -m 0755 /out/usr/bin/runsc /gv/runsc; cp -a /out/usr/bin/gvisor-bin /gv/gvisor-bin; \
  /gv/runsc --version | head -n 1 | grep -qx "runsc version $(lock 'l.version')"

# Spec 039 security review M3 / spec 044 security re-review 8a: every file equals its recorded SHA-512 and nothing else is
# present — checked in a stage of its own, so a `--build-context gvisor=<dir>` override (local copy) is verified as well.
FROM ${NODE_IMAGE} AS gvisor-verified
ARG TARGETARCH
COPY --from=gvisor /gv/ /gv/
COPY apps/plugin-runner/image/gvisor.binaries.json /lock/
RUN set -eu; \
  node -e "const l=require('/lock/gvisor.binaries.json');const b=l[process.argv[1]];if(!b){console.error('no recorded gVisor binaries for '+process.argv[1]);process.exit(1)}console.log(b.join('\\n'))" "${TARGETARCH}" > /tmp/sums; \
  cd /gv && sha512sum -c --strict --quiet /tmp/sums && [ "$(find . -type f | wc -l)" -eq "$(wc -l < /tmp/sums)" ] && [ "$(find . ! -type f ! -type d | wc -l)" -eq 0 ]

FROM ${NODE_IMAGE} AS canary
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/*
COPY apps/plugin-runner/image/helpers/seccomp-canary.c /src/
RUN gcc -O2 -Wall -Werror -o /seccomp-canary /src/seccomp-canary.c

# 规格 044（内核 L3）：数据插件运行器安装沙箱用的 pnpm 原生二进制，独立固定（pnpm.lock.json）。缺省从 npm 源下载并按完整性值核对；
# 可用 `--build-context pnpm-dist=<目录>`（含 pnpm/pnpm）覆盖为已核对的本地副本；两种来源都在构建沙箱根时按二进制 SHA-256 再核对。
FROM ${NODE_IMAGE} AS pnpm-dist
ARG TARGETARCH
ARG NPM_REGISTRY=https://registry.npmmirror.com
COPY apps/plugin-runner/image/pnpm.lock.json /lock/pnpm.lock.json
RUN set -eu; A=$( [ "$TARGETARCH" = amd64 ] && echo x64 || echo arm64 ); \
  INTEGRITY=$(node -p "require('/lock/pnpm.lock.json').tarballIntegrity['${TARGETARCH}']"); \
  VERSION=$(node -p "const v=require('/lock/pnpm.lock.json').version; if(!/^[0-9][0-9.]*[0-9]$/.test(v)) throw new Error('bad pnpm version'); v"); \
  PNPM_TGZ="${NPM_REGISTRY}/@pnpm/exe.linux-${A}/-/exe.linux-${A}-${VERSION}.tgz" PNPM_INTEGRITY="$INTEGRITY" node -e "const c=require('crypto'),f=require('fs');fetch(process.env.PNPM_TGZ).then(r=>r.arrayBuffer()).then(a=>{const b=Buffer.from(a);if('sha512-'+c.createHash('sha512').update(b).digest('base64')!==process.env.PNPM_INTEGRITY){console.error('pnpm integrity mismatch');process.exit(1)}f.writeFileSync('/pnpm.tgz',b)})"; \
  mkdir -p /x /pnpm && tar -xzf /pnpm.tgz -C /x --strip-components=1 --no-same-owner && cp /x/pnpm /pnpm/pnpm && rm -rf /x /pnpm.tgz

FROM ${NODE_IMAGE} AS build
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY} npm_config_registry=${NPM_REGISTRY} COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@12.11.2 --activate
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "@guling/plugin-runner..." \
 && rm -rf experiments specs e2e runtime deploy .github docs plugins

FROM build AS sandbox
RUN node apps/plugin-runner/image/build-sandbox.ts /app apps/plugin-runner/image/gvisor.lock.json
# 规格 044：数据插件运行器的沙箱根（数据沙箱与安装沙箱共用）。
COPY --from=pnpm-dist /pnpm/pnpm /opt/pnpm-dist/pnpm
RUN node apps/plugin-runner/image/build-data-sandbox.ts /app apps/plugin-runner/image/gvisor.lock.json /opt/pnpm-dist/pnpm apps/plugin-runner/image/pnpm.lock.json && rm -rf /opt/pnpm-dist

FROM ${NODE_IMAGE}
RUN groupadd --system --gid 10002 guling-sup \
 && useradd --system --uid 10002 --gid 10002 --home-dir /nonexistent --shell /usr/sbin/nologin guling-sup \
 && mkdir -p /run/plugin /run/data /obs/slice /obs/calls /obs/runsc \
 && command -v choom mount >/dev/null
# runsc finds its sidecars (gvisor_sentry, …) in gvisor-bin/ next to itself.
COPY --from=gvisor-verified /gv/ /usr/local/bin/
COPY --from=canary /seccomp-canary /usr/local/bin/seccomp-canary
COPY --from=sandbox /opt/plugin-sandbox /opt/plugin-sandbox
COPY --from=sandbox /opt/data-sandbox /opt/data-sandbox
COPY --from=build /app /app
WORKDIR /app/apps/plugin-runner
ENV NODE_ENV=production
CMD ["node", "src/main.ts"]
