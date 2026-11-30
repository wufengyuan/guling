# syntax=docker/dockerfile:1
# 古灵 DSH 运行时镜像：runtime-host + 锁定版本的 DSH（ADR-0002、ADR-0009、ADR-0014）。
# 构建上下文为仓库根目录：docker build -f runtime/dsh-0.2.2-rc.1/Dockerfile .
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
COPY runtime/dsh-0.2.2-rc.1/package.json runtime/dsh-0.2.2-rc.1/pnpm-workspace.yaml runtime/dsh-0.2.2-rc.1/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod \
 && node node_modules/@deepseek-ai/dsh/lib/bin.js --version | grep -qx '0.2.2-rc.1' \
 && P="$(ls -d /opt/dsh/node_modules/.pnpm/@deepseek-ai+dsh-agent-preset@0.2.2-rc.1_*/node_modules/@deepseek-ai/dsh-agent-preset)" \
 && test "$(printf '%s\n' "$P" | wc -l)" = 1 \
 && cp -rL "$P/skills" /opt/dsh/creator-skills \
 && for s in agent-experience cordis-composition-reference cordis-plugin-development editing-cordis-compositions; do test -f "/opt/dsh/creator-skills/$s/SKILL.md"; done \
 && chmod -R a+rX,go-w /opt/dsh/creator-skills

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="guling-dsh-runtime" org.guling.dsh-version="0.2.2-rc.1" org.guling.dialect="dsh-0.2.2"
RUN groupadd --system guling && useradd --system --gid guling --home-dir /nonexistent --shell /usr/sbin/nologin guling \
 && mkdir -p /var/lib/guling/instances /data/ws && chown guling:guling /var/lib/guling/instances
COPY --from=dsh /opt/dsh /opt/dsh
COPY --from=host /app/node_modules /app/node_modules
COPY --from=host /app/packages/kernel-port /app/packages/kernel-port
COPY --from=host /app/packages/runtime-launcher /app/packages/runtime-launcher
COPY --from=host /app/packages/gvisor /app/packages/gvisor
COPY --from=host /app/packages/relay-stamp /app/packages/relay-stamp
# 规格 021（表 A A1 / A2）：中继标注经 @guling/crypto；只复制源码、清单与指向 @noble/curves 的依赖链接（不含测试与向量）。
COPY --from=host /app/packages/crypto/package.json /app/packages/crypto/package.json
COPY --from=host /app/packages/crypto/src /app/packages/crypto/src
COPY --from=host /app/packages/crypto/node_modules /app/packages/crypto/node_modules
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

# 沙箱内工具：bubblewrap（Debian bookworm 固定版本）与 pnpm。规格 040 T001 第 0 条：pnpm 12 的 npm 包只是首次运行时联网
# 下载原生二进制的占位入口；这里直接取 `@pnpm/exe.linux-<arch>@12.11.2`（按 npm 完整性值 SHA-512 核对）中的原生二进制。
# 规格 041：Trivy 发行包的可选本地来源。缺省为空阶段（构建时从 GitHub 下载）；可用 `--build-context trivy-dist=<目录>` 覆盖为
# 已下载、已核对的发行包目录（无外网或 GitHub 不稳定时）。两种来源都按下方锁定的 SHA-256 核对。
FROM scratch AS trivy-dist

FROM ${NODE_IMAGE} AS sbxtools
ARG TARGETARCH
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV PNPM_INTEGRITY_arm64=sha512-6e8ZAQUwFXAWHHHv5FesWqf/kEK04wuitBv5f/gxzkC0DiBfaixr+f+6JQede8SF4Ji5LcMwVFJbzAtffpWxEg== \
    PNPM_INTEGRITY_amd64=sha512-FK7QKe24AYgppJwO3mpooYptduuvIGqKJPi5ac7MdnWkjUy46JBfYhCW0grnkWKC8YOf0x+vGviuQqJEj3SpQQ==
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap=0.8.0-2+deb12u1 && rm -rf /var/lib/apt/lists/* \
 && A=$( [ "$TARGETARCH" = amd64 ] && echo x64 || echo arm64 ) \
 && PNPM_TGZ="${NPM_REGISTRY}/@pnpm/exe.linux-${A}/-/exe.linux-${A}-12.11.2.tgz" PNPM_INTEGRITY="$(eval echo \$PNPM_INTEGRITY_${TARGETARCH})" node -e "const c=require('crypto'),f=require('fs');fetch(process.env.PNPM_TGZ).then(r=>r.arrayBuffer()).then(a=>{const b=Buffer.from(a);if(!process.env.PNPM_INTEGRITY||'sha512-'+c.createHash('sha512').update(b).digest('base64')!==process.env.PNPM_INTEGRITY){console.error('pnpm integrity mismatch');process.exit(1)}f.writeFileSync('/pnpm.tgz',b)})" \
 && mkdir -p /opt/pnpm-exe && tar -xzf /pnpm.tgz -C /opt/pnpm-exe --strip-components=1 --no-same-owner && rm /pnpm.tgz \
 && /opt/pnpm-exe/pnpm --version | grep -qx '12.11.2'
# 规格 041（入库宿主，ADR-0047）：入库沙箱的漏洞扫描器 Trivy 0.76.2 静态二进制。校验和文件经 cosign 3.1.4 验证签名（证书身份
# github.com/aquasecurity/trivy/.github/workflows/…@refs/tags/v0.76.2，签发者 token.actions.githubusercontent.com；T001 E1），
# 这里按其中的 SHA-256 核对 tar 包；升级时重新做 cosign 验证并更新锁定值。分类器依赖的 yaml 2.8.1 按 npm 完整性值核对。
ENV TRIVY_SHA256_arm64=ab9d51f86e6a5fb936f605faff6b593ac51bc378fff4d3e8b9d58358b9c367c3 \
    TRIVY_SHA256_amd64=bc0fc726e017b8927a62b2d3531d7a84ee01769daf5c99ed866dced54089fdbf \
    YAML_INTEGRITY=sha512-lcYcMxX2PO9XMGvAJkJ3OsNMw+/7FKes7/hgerGUYWIoWu5j/+YQqcZr5JnPZWzOsEBgMbSbiSTn/dv/69Mkpw==
COPY --from=trivy-dist / /trivy-dist/
RUN A=$( [ "$TARGETARCH" = amd64 ] && echo 64bit || echo ARM64 ) \
 && TRIVY_FILE="/trivy-dist/trivy_0.76.2_Linux-${A}.tar.gz" TRIVY_URL="https://github.com/aquasecurity/trivy/releases/download/v0.76.2/trivy_0.76.2_Linux-${A}.tar.gz" TRIVY_SHA256="$(eval echo \$TRIVY_SHA256_${TARGETARCH})" node -e "const c=require('crypto'),f=require('fs');(async()=>{for(let i=0;i<4;i++){try{const b=f.existsSync(process.env.TRIVY_FILE)?f.readFileSync(process.env.TRIVY_FILE):Buffer.from(await (await fetch(process.env.TRIVY_URL,{signal:AbortSignal.timeout(300000)})).arrayBuffer());if(!process.env.TRIVY_SHA256||c.createHash('sha256').update(b).digest('hex')!==process.env.TRIVY_SHA256){console.error('trivy checksum mismatch');process.exit(1)}f.writeFileSync('/trivy.tgz',b);return}catch(e){if(i===3)throw e}}})()" \
 && mkdir -p /opt/trivy && tar -xzf /trivy.tgz -C /opt/trivy --no-same-owner trivy && rm -rf /trivy.tgz /trivy-dist && /opt/trivy/trivy --version | grep -q 'Version: 0.76.2' \
 && YAML_TGZ="${NPM_REGISTRY}/yaml/-/yaml-2.8.1.tgz" node -e "const c=require('crypto'),f=require('fs');fetch(process.env.YAML_TGZ).then(r=>r.arrayBuffer()).then(a=>{const b=Buffer.from(a);if('sha512-'+c.createHash('sha512').update(b).digest('base64')!==process.env.YAML_INTEGRITY){console.error('yaml integrity mismatch');process.exit(1)}f.writeFileSync('/yaml.tgz',b)})" \
 && mkdir -p /opt/yaml && tar -xzf /yaml.tgz -C /opt/yaml --strip-components=1 --no-same-owner && rm /yaml.tgz

# 规格 051：插件 Host 拉起的 Python 后端（"后端就绪 · Python 3.x"）。沙箱根带 Debian bookworm 的 python3 3.11.2：逐包固定版本、
# 取自镜像已信任的 Debian 签名源（不新增下载渠道，随 Debian 安全更新升级时改这里的版本）。
# 规格 051 修订（2026-11-26）：DSH 插件照常 `python3 -m venv` 后 `pip install -r requirements.txt`（如 dsh-medical-pipeline），
# 故另带 Debian 的 venv / ensurepip 轮子；沙箱无网络，pip 只经 /etc/pip.conf 从下面的离线轮子仓安装。
FROM runtime AS sbxbase
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3=3.11.2-1+b1 python3-minimal=3.11.2-1+b1 libpython3-stdlib=3.11.2-1+b1 \
      python3.11=3.11.2-6+deb12u9 python3.11-minimal=3.11.2-6+deb12u9 libpython3.11-stdlib=3.11.2-6+deb12u9 libpython3.11-minimal=3.11.2-6+deb12u9 \
      python3-venv=3.11.2-1+b1 python3.11-venv=3.11.2-6+deb12u9 python3-pip-whl=23.0.1+dfsg-1 python3-setuptools-whl=66.1.1-1+deb12u2 \
 && rm -rf /var/lib/apt/lists/* \
 && python3 --version | grep -qx 'Python 3.11.2' \
 && python3 -m venv /tmp/venv-check && /tmp/venv-check/bin/python -m pip --version && rm -rf /tmp/venv-check

# 规格 051 修订：离线 Python 轮子仓。按 runtime/sandbox-python/requirements.lock 逐包核对 SHA-256 下载（只要轮子、不解依赖），
# 并在一次性 venv 中只从轮子仓安装、导入，确认闭包完整。下载用的 pip 只在本阶段，不进沙箱根。
FROM sbxbase AS pywheels
ARG PIP_INDEX_URL=https://pypi.org/simple
COPY runtime/sandbox-python/requirements.lock /tmp/requirements.lock
RUN apt-get update && apt-get install -y --no-install-recommends python3-pip=23.0.1+dfsg-1 && rm -rf /var/lib/apt/lists/* \
 && pip3 download --no-deps --only-binary=:all: --require-hashes --index-url "$PIP_INDEX_URL" -r /tmp/requirements.lock -d /opt/pywheels \
 && python3 -m venv /tmp/v && /tmp/v/bin/pip install -q --no-index --find-links /opt/pywheels fastapi uvicorn openpyxl \
 && /tmp/v/bin/python -c 'import fastapi, uvicorn, openpyxl, pydantic_core' && rm -rf /tmp/v

# 专用只读沙箱根：DSH 运行时阶段的文件系统（另加上面的 python3），去掉 /app、实例目录与工作区，去掉全部 setuid / setgid 位。
FROM ${NODE_IMAGE} AS sbxroot
COPY --from=sbxbase / /opt/sbxroot/
COPY --from=sbxtools /usr/bin/bwrap /opt/sbxroot/usr/bin/bwrap
COPY --from=sbxtools /opt/pnpm-exe/pnpm /opt/sbxroot/usr/local/bin/pnpm
COPY apps/runtime-host/sandbox/forwarder.ts apps/runtime-host/sandbox/prep-runner.ts apps/runtime-host/sandbox/wsops.ts /opt/sbxroot/opt/guling/
# 规格 041：入库脚本、视图库与读文件脚本，以及它们只读使用的 core 副本（与仓库同一份源文件，不经宿主进程）。
COPY apps/runtime-host/sandbox/intake.ts apps/runtime-host/sandbox/view-registry.ts apps/runtime-host/sandbox/read-file.ts /opt/sbxroot/opt/guling/
# 规格 043 AC7：打包沙箱脚本与它使用的同一份归档构建实现（core 副本）；Creator 随包 skill 已在 /opt/dsh/creator-skills（上方 dsh 阶段）。
COPY apps/runtime-host/sandbox/pack-draft.ts /opt/sbxroot/opt/guling/
COPY packages/core/src/dsh-plugins/archive-build.ts /opt/sbxroot/opt/guling/core/dsh-plugins/
COPY packages/core/src/dsh-plugins/archive.ts packages/core/src/dsh-plugins/classify.ts packages/core/src/dsh-plugins/registry-view.ts /opt/sbxroot/opt/guling/core/dsh-plugins/
COPY packages/core/src/market/display.ts /opt/sbxroot/opt/guling/core/market/
COPY packages/core/src/egress-guard.ts /opt/sbxroot/opt/guling/core/
COPY --from=sbxtools /opt/yaml /opt/sbxroot/opt/guling/core/node_modules/yaml
COPY --from=sbxtools /opt/trivy/trivy /opt/sbxroot/opt/trivy/trivy
COPY --from=pywheels /opt/pywheels /opt/sbxroot/opt/guling/pywheels
# 规格 051 修订：古灵的 connection 提供者（个人 / 创作层以绝对 file URL 加载的 DSH 插件行 guling-plugin-connection）。
COPY packages/kernel-dsh/host-plugins/guling-connection.mjs /opt/sbxroot/opt/guling/dsh/guling-connection.mjs
# 规格 051 修订（2026-11-29）：古灵的 configEditor 提供者（插件设置页保存；取代 DSH 的 config-editor 行）。
COPY packages/kernel-dsh/host-plugins/guling-config-editor.mjs /opt/sbxroot/opt/guling/dsh/guling-config-editor.mjs
RUN set -eu; R=/opt/sbxroot; \
  printf '[global]\nno-index = true\nfind-links = /opt/guling/pywheels\ndisable-pip-version-check = true\n' > "$R/etc/pip.conf"; chmod 0644 "$R/etc/pip.conf"; \
  chmod -R a+rX,go-w "$R/opt/guling/pywheels"; chmod 0755 "$R/opt/guling/dsh"; chmod 0644 "$R/opt/guling/dsh/guling-connection.mjs" "$R/opt/guling/dsh/guling-config-editor.mjs"; \
  rm -rf "$R/app" "$R/var/lib/guling" "$R/data" "$R/etc/ssl/private"; \
  chmod 0755 "$R/usr/local/bin/pnpm"; \
  mkdir -p "$R/inst/dsh-home" "$R/inst/home" "$R/inst/agents-home" "$R/inst/launch" "$R/inst/profile" "$R/run/up" "$R/data/ws" "$R/ws" "$R/presets" "$R/roots/dsh-home" "$R/roots/agents-home"; \
  chmod 0644 "$R/opt/guling/forwarder.ts" "$R/opt/guling/prep-runner.ts" "$R/opt/guling/wsops.ts" "$R/opt/guling/intake.ts" "$R/opt/guling/view-registry.ts" "$R/opt/guling/read-file.ts" "$R/opt/guling/pack-draft.ts"; \
  chmod -R a+rX,go-w "$R/opt/guling/core" "$R/opt/trivy"; chmod 0755 "$R/opt/trivy/trivy"; mkdir -p "$R/in" "$R/vulndb" "$R/seed"; \
  find "$R" -xdev \( -perm -4000 -o -perm -2000 \) -type f -exec chmod ug-s {} +; \
  test -z "$(find "$R" -xdev -perm /6000 -type f)"; \
  test ! -e "$R/app" && test ! -e "$R/usr/local/bin/runsc" && test ! -e "$R/usr/local/bin/gvisor-bin"; \
  test -z "$(find "$R" -xdev \( -name '*.key' -o -name '*.pem' \) -path '*guling*' )"

FROM runtime AS personal
ARG TARGETARCH
LABEL org.opencontainers.image.title="guling-dsh-runtime-personal" org.guling.dsh-version="0.2.2-rc.1" org.guling.dialect="dsh-0.2.2"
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
# Spec 040 design 4.2: the fixed preparation / verify command shapes of this DSH (from the dialect; the launcher accepts
# nothing else). kernel-dsh's runtime-images test compares them with the dialect. Spec 047: the image declares its own
# Creator skills (CREATOR_SKILLS_DIR / CREATOR_SKILLS, equal to the dialect's authoring section) for the image check.
ENV HOST_CLASS=personal \
    SANDBOX_ROOTFS=/opt/sbxroot \
    PREP_SHAPE='{"profileDir":"profiles/acp","entries":[{"name":"package.json","kind":"file"},{"name":"cordis.patch.yml","kind":"file"},{"name":"pnpm-lock.yaml","kind":"file"},{"name":"pnpm-workspace.yaml","kind":"file"},{"name":"node_modules","kind":"dir"}],"homePatch":"cordis.patch.yml","add":["plugin","--profile","acp","add","{pkg}","--registry=http://127.0.0.1:18082/","--ignore-scripts"],"bootstrap":["--profile","acp","--dump-config"],"verify":["--profile","acp","{patches}","--dump-config"],"patchFlag":"--patch","extraEnv":["npm_config_update_notifier"],"build":{"entry":"/usr/local/bin/pnpm","command":"rebuild","allowFlag":"--config.allowBuilds="}}' \
    WSOPS_SHAPE='{"quarantineNames":[".agents",".dsh","AGENTS.md",".guling-root",".npmrc",".pnpmfile.cjs",".yarnrc.yml",".envrc"],"projectSkillDirs":[{"path":[".agents","skills"]},{"path":[".dsh","skills"],"flatMarkdown":true},{"path":[".dsh","skills"]}],"dshHomeSkills":"skills","agentsHomeSkills":"skills"}' \
    PACK_SHAPE='{"bundleKey":["dsh","bundle"]}' \
    AUTHORING_ENV=pnpm_config_registry \
    CREATOR_SKILLS_DIR=/opt/dsh/creator-skills \
    CREATOR_SKILLS=agent-experience,cordis-composition-reference,cordis-plugin-development,editing-cordis-compositions
USER 0:0
HEALTHCHECK --interval=5s --timeout=3s --retries=40 CMD ["node", "-e", "fetch('http://127.0.0.1:7070/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "/app/apps/runtime-host/src/launcher/main.ts"]

# 红队目标：只用于 isolation profile 的 runtime-dsh-prt，把探针放进沙箱根（规格 039 AC12）。
FROM personal AS redteam
COPY apps/runtime-host/test/redteam/ /opt/sbxroot/opt/guling-redteam/

# 缺省目标仍是 DSH 运行时（runtime-dsh、runtime-dsh-np；不带 --target 的构建）。
FROM runtime
