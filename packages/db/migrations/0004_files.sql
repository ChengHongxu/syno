-- 文件表：附件元数据。字节存在磁盘上（storage_path），库里只留索引。
-- 内容按 sha256 去重：同一份字节只落一份，多个记录可以引用同一个 file id。

create table if not exists files (
  id            text primary key,
  workspace_id  text not null references workspaces(id) on delete cascade,
  name          text not null,
  mime          text not null default 'application/octet-stream',
  size          bigint not null check (size >= 0),
  sha256        text not null,
  -- 相对 SYNO_FILES_DIR 的路径，形如 "ab/cd/<sha256>"；不存绝对路径，
  -- 这样换部署目录不用改数据
  storage_path  text not null,
  uploaded_by   text not null references principals(id),
  created_at    timestamptz not null default now(),
  deleted_at    timestamptz
);

create index if not exists files_ws_idx on files(workspace_id, created_at desc);
create index if not exists files_sha_idx on files(workspace_id, sha256) where deleted_at is null;
