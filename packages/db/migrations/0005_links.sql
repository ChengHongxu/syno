-- 内部链接索引：把「谁引用了谁」从正文 JSON 里抽出来单独存，反查不用扫全库。
--
-- 来源：块的 link mark，href 形如 /p/<nodeId>。
-- 粒度到块：同一篇文档里两处引用同一个页面，就是两行，反链面板能定位到具体块。
-- 只存引用关系，不存正文 —— 正文仍是 nodes.doc 唯一真相，这张表随时可由它重建。

create table if not exists node_links (
  workspace_id    text not null references workspaces(id) on delete cascade,
  -- 引用方（文档）
  source_node_id  text not null references nodes(id) on delete cascade,
  -- 被引用方。被删的节点不清行：删除是软删除，恢复后链接应自动回来
  target_node_id  text not null references nodes(id) on delete cascade,
  -- 引用发生在哪个块里
  block_id        text not null,
  created_at      timestamptz not null default now(),
  primary key (source_node_id, block_id, target_node_id)
);

-- 反链查询：给定 target，按最近更新取 source
create index if not exists node_links_target_idx
  on node_links(workspace_id, target_node_id);

-- 落库时按 source 整体替换
create index if not exists node_links_source_idx
  on node_links(source_node_id);
