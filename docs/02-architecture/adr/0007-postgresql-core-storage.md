---
status: accepted
date: 2026-11-13
related: [NFR-OPS-002]
---

# ADR-0007 PostgreSQL 为核心存储，应用侧中文分词

## 背景
需要关系数据、任务队列、向量检索、全文检索；希望组件少、兼容信创数据库。

## 考虑过的方案
1. **PostgreSQL 17 + pgvector；任务队列用 pg-boss；中文全文检索在应用侧用 jieba 分词后存 `simple` 配置的 tsvector**。
2. **PostgreSQL + zhparser 扩展**：需自建数据库镜像，信创库未必支持该扩展。
3. **MySQL + Elasticsearch + Milvus + RabbitMQ**：组件多。

## 决策
选方案 1。所有业务表带 `tenant_id` 并启用 RLS；迁移为手写 SQL；数据字典由 tbls 生成。规模上来再引入 Milvus / OpenSearch / NATS（需新 ADR）。

## 后果
- 正面：一个数据库覆盖多种需求；SQL 保持 PG 兼容子集便于信创适配。
- 负面：极大规模检索需迁移。

## 验证方式
RLS 跨租户测试；迁移在 openGauss 容器上的兼容性测试（阶段 8）。
