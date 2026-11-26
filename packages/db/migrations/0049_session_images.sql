-- 0049：规格 052（原型期）：成员随消息发送的图片（粘贴截图、拖入或"+"添加）。图片可能显示患者信息，按 L3 对待：字节只以会话列密钥
-- 加密存储（data_enc，列 session_images.data，行键为图片 id，从第一次写入起就是密文，不在回填清单中）；user.message 事件只带
-- {id, mimeType, bytes, sha256}。随会话清除（purge_session 删除 sessions 行）级联删除。只有 server（guling_app）读写，按租户 RLS。

create table session_images (
  tenant_id uuid not null,
  session_id uuid not null,
  id uuid not null,
  media_type text not null check (media_type in ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  byte_size integer not null check (byte_size between 1 and 5242880),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  data_enc bytea not null check (octet_length(data_enc) between 34 and 5242930),
  created_at timestamptz not null default now(),
  primary key (tenant_id, session_id, id),
  foreign key (tenant_id, session_id) references sessions (tenant_id, id) on delete cascade
);
comment on table session_images is '规格 052：随消息发送的图片（加密字节）';
comment on column session_images.tenant_id is 'L1 加密:否 所属租户';
comment on column session_images.session_id is 'L1 加密:否 会话';
comment on column session_images.id is 'L1 加密:否 图片 id（user.message 事件引用它）';
comment on column session_images.media_type is 'L1 加密:否 图片类型（按字节头核对）';
comment on column session_images.byte_size is 'L1 加密:否 字节数（≤ 5 MiB）';
comment on column session_images.sha256 is 'L2 加密:否 图片字节的 SHA-256（完整性核对；同一图片可被关联）';
comment on column session_images.data_enc is 'L3 加密:是 图片字节（会话列密钥加密，可能含患者信息）';
comment on column session_images.created_at is 'L1 加密:否 发送时间';
alter table session_images enable row level security;
alter table session_images force row level security;
create policy tenant_isolation on session_images
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on session_images to guling_app;
