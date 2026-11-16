# syntax=docker/dockerfile:1
# Spec 038 T001 / E1 experiment image (NOT product): reuses the local mcp-kit app image, adds runsc from the
# checksum-verified spec 034 download (named build context `gv`), a dedicated read-only sandbox rootfs and the scripts.
FROM guling-connector-synthetic:dev AS app

FROM app
USER root
COPY --from=gv / /opt/gvisor/
COPY --from=app / /opt/sbxroot/
COPY sandbox/ /opt/sbxroot/opt/sbx/
COPY sandbox/ /opt/sbx/
COPY runner.ts supervisor.ts drive.ts /opt/exp/
COPY plugins/ /opt/exp/plugins/
RUN chmod -R a+rX /opt/exp /opt/sbx /opt/sbxroot/opt/sbx /opt/gvisor \
 && mkdir -p /opt/sbxroot/plugin /plugin /run/plugin /run/plugin-calls /run/plugin-runsc /obs/slice /obs/calls /obs/runsc
WORKDIR /
CMD ["node", "/opt/exp/runner.ts"]
