-- 0039: 加速按节点查询最近的审计记录（Expand-and-Contract，只新增索引）。
create index if not exists changes_ws_node_seq_idx
  on changes (workspace_id, node_id, seq desc)
  where node_id is not null;
