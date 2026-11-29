-- 0065：规格 056 包 B P1（原型期，2026-11-29）：智能体内置工具 kb_search 由数据面读取本空间知识库。
-- guling_dataplane 只得到检索所需列的只读授权（列级）：文档的空间、标题、级别、状态、当前版本号与更新时间；版本的文档与版本号；
-- 片段的正文、段号、偏移与所在标题。不授予 kb_versions.content（全文）、上传人等列，不授予任何写权限。
-- 行级仍按 0057 的 tenant_isolation（app.tenant_id）；租户与空间取自已核验的会话凭据上下文，从不取自模型参数。
-- 工具总线只返回当前版本、状态 active、级别不高于该会话判定的可见级别（个人实例与可能出域的会话另按既有上限）的片段。
-- 无新列；数据级别见 0057 的列注释（kb_chunks.text / heading 为原型期明文 L2，只用合成数据，上线前改信封加密）。

grant select (tenant_id, id, space_id, title, level, status, current_version, updated_at) on kb_documents to guling_dataplane;
grant select (tenant_id, id, document_id, version) on kb_versions to guling_dataplane;
grant select (tenant_id, version_id, seq, text, start_offset, end_offset, heading) on kb_chunks to guling_dataplane;
