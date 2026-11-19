-- M4 关系物化（edges）：统一物化双链（references）、块级引用（block_ref）、同步嵌入块（embeds）、
-- 未创建页目标（uncreated）与集合记录关系字段（rel_field），对齐 docs/02-architecture.md §3.1。
create table if not exists edges (
  id            bigserial primary key,
  workspace_id  text not null references workspaces(id) on delete cascade,
  src_node      text not null references nodes(id) on delete cascade,
  src_block     text,
  dst_node      text references nodes(id) on delete cascade,
  dst_block     text,
  dst_text      text,
  kind          text not null check (kind in ('references', 'block_ref', 'embeds', 'uncreated', 'rel_field')),
  props         jsonb not null default '{}'::jsonb,
  created_by    text not null,
  created_at    timestamptz not null default now()
);

create index if not exists idx_edges_src_node on edges (src_node);
create index if not exists idx_edges_dst_node on edges (workspace_id, dst_node) where dst_node is not null;
create index if not exists idx_edges_dst_block on edges (workspace_id, dst_block) where dst_block is not null;
create index if not exists idx_edges_uncreated on edges (workspace_id, lower(dst_text)) where kind = 'uncreated' and dst_text is not null;

-- 平滑回填已有 node_links 为 references 边（幂等）
insert into edges (workspace_id, src_node, src_block, dst_node, kind, props, created_by, created_at)
select l.workspace_id, l.source_node_id, l.block_id, l.target_node_id, 'references', '{}'::jsonb, n.updated_by, l.created_at
  from node_links l
  join nodes n on n.id = l.source_node_id
 where not exists (
   select 1 from edges e
    where e.src_node = l.source_node_id
      and e.src_block is not distinct from l.block_id
      and e.dst_node = l.target_node_id
      and e.kind = 'references'
 );
