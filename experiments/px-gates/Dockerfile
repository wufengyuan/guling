# PX gates experiment image (NOT product). Built only from local images (no registry access): the pinned DSH runtime
# image (Node 24 + DSH 0.2.2-rc.1 in /opt/dsh) as the host and as the dedicated read-only sandbox root, plus runsc and
# its gvisor-bin from the spec 038 plugin-runner image (signature- and SHA-512-verified at that image's build).
# Host scripts and sandbox scripts are bind-mounted at run time (compose.yml), not baked in.
FROM guling-plugin-runner:dev AS gv
FROM guling-dsh-runtime:0.2.2-rc.1-dev AS rt
# PX-E5 finding: DSH's default sandbox mode (workspace-write) needs a Linux backend (bwrap or Landlock) inside
# the sandbox; without one, bash refuses to run. bubblewrap is added to the sandbox root only (~100 KB).
USER root
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap && rm -rf /var/lib/apt/lists/*
# PX-E4 finding: `dsh plugin` forwards to pnpm on PATH; the runtime image has none. Same pnpm as the repository.
RUN npm install -g pnpm@12.11.2 --registry=https://registry.npmmirror.com && pnpm --version
FROM guling-dsh-runtime:0.2.2-rc.1-dev
USER root
COPY --from=gv /usr/local/bin/runsc /usr/local/bin/runsc
COPY --from=gv /usr/local/bin/gvisor-bin /usr/local/bin/gvisor-bin
COPY --from=rt / /opt/sbxroot/
RUN rm -rf /opt/sbxroot/app /opt/sbxroot/var/lib/guling /opt/sbxroot/data \
 && mkdir -p /opt/sbxroot/dsh-home /opt/sbxroot/home/u /opt/sbxroot/ws /opt/sbxroot/run/up /opt/sbxroot/run/guling \
             /opt/sbxroot/opt/px /opt/sbxroot/launch /opt/sbxroot/fixtures /opt/sbxroot/profile /opt/sbxroot/other \
 && mkdir -p /opt/pxhost /opt/pxsbx /opt/fixtures /var/lib/px /run/px \
 && /usr/local/bin/runsc --version | head -1
WORKDIR /
CMD ["node", "/opt/pxhost/pxhost.ts"]
