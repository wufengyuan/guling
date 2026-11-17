# PX gates part B image (NOT product): the part A host image (guling-pxb-host:dev, built from experiments/px-gates/
# Dockerfile, local images only) plus mount points the data-plugin host sandbox needs. The sandbox root is read-only,
# so a per-sandbox hosts table (ADR-0046 "主机名解析表") needs an existing /etc/hosts file to bind over.
FROM guling-pxb-host:dev
RUN touch /opt/sbxroot/etc/hosts \
 && mkdir -p /opt/sbxroot/opt/pxb /opt/sbxroot/opt/core /opt/sbxroot/opt/yaml /opt/sbxroot/opt/certs /opt/sbxroot/archives \
             /opt/pxbhost /opt/pxbsbx /opt/core /opt/yaml /opt/certs /opt/archives
CMD ["node", "/opt/pxbhost/main.ts"]
