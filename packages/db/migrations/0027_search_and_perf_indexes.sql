-- 0027: 物化文档纯文本检索列（plain_text）+ pg_trgm 局部 GIN 索引 + 审计与节点列表复合索引
-- 遵守向后兼容（Expand-and-Contract）策略：新增列可为空，回填历史数据，不破坏 N-1 代码。

alter table nodes add column if not exists plain_text text;

-- 为历史文档回填纯文本，避免检索时全表扫描 doc::text 并消除 JSON 结构键名（如 "paragraph" / "blockId"）误命中
update nodes n
   set plain_text = coalesce(
         (
           select string_agg(part, E'\n')
             from (
               select nullif(
                        trim(
                          coalesce(
                            nullif(
                              (
                                select string_agg(
                                         case
                                           when item->>'type' = 'inlineMath' then coalesce(item->>'latex', '')
                                           when item->>'type' = 'mention' then case when coalesce(item->>'label', '') <> '' then '@' || (item->>'label') else '' end
                                           else coalesce(item->>'text', '')
                                         end,
                                         ''
                                       )
                                  from jsonb_array_elements(
                                         case when jsonb_typeof(blk.value->'content') = 'array' then blk.value->'content' else '[]'::jsonb end
                                       ) as item
                              ),
                              ''
                            ),
                            case blk.value->>'type'
                              when 'mathBlock' then coalesce(blk.value->'props'->>'latex', '')
                              when 'bookmark' then coalesce(
                                nullif(trim(coalesce(blk.value->'props'->>'title', '')), ''),
                                trim(coalesce(blk.value->'props'->>'url', ''))
                              )
                              when 'fileBlock' then trim(coalesce(blk.value->'props'->>'name', ''))
                              when 'subpage' then trim(coalesce(blk.value->'props'->>'title', ''))
                              else ''
                            end
                          )
                        ),
                        ''
                      ) as part
                 from jsonb_each(
                        case when jsonb_typeof(n.doc->'blocks') = 'object' then n.doc->'blocks' else '{}'::jsonb end
                      ) as blk
             ) parts
            where part is not null
         ),
         ''
       )
 where n.doc is not null
   and n.plain_text is null;

-- 仅对未删除且有纯文本的节点建 trigram GIN 索引，加速 ILIKE 与相似度排序
create index if not exists nodes_plain_text_trgm_idx
  on nodes using gin (plain_text gin_trgm_ops)
  where deleted_at is null and plain_text is not null;

-- 加速按主体维度分页查询审计记录与配额计数（changes 限流与 Agent 详情页）
create index if not exists changes_ws_principal_created_idx
  on changes (workspace_id, principal_id, created_at desc);

-- 加速 node.list 按空间 + sort_key 游标分页（仅覆盖活跃节点）
create index if not exists nodes_ws_space_active_sort_idx
  on nodes (workspace_id, space_id, sort_key collate "C", id)
  where deleted_at is null;
