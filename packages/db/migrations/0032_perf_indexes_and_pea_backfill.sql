-- 0032: 性能优化索引与 principal_effective_access 存量权限投影回填
-- 遵守 Expand-and-Contract 策略，全部语句幂等可重复执行。

-- 1. 全工作空间活跃节点按 sort_key 排序索引（加速不带 spaceId 的 node.list 侧栏全树拉取）
create index if not exists nodes_ws_active_sort_idx
  on nodes (workspace_id, sort_key collate "C", id)
  where deleted_at is null;

-- 2. 回填存量 workspace 与 space 级 principal_effective_access（消除全表空投影回退递归 CTE）
with active_grants as (
  select workspace_id,
         replace(subject, 'principal:', '') as principal_id,
         relation,
         object,
         case relation
           when 'viewer' then 1
           when 'commenter' then 2
           when 'approver' then 2
           when 'editor' then 3
           when 'publisher' then 4
           when 'owner' then 5
           else 0
         end as rrank
    from grants
   where subject like 'principal:%'
     and (expires_at is null or expires_at > now())
),
ws_agg as (
  select workspace_id,
         principal_id,
         'workspace'::text as object_type,
         workspace_id as object_id,
         max(rrank)::smallint as relation_rank,
         bool_or(relation = 'commenter' or rrank >= 3) as has_commenter,
         bool_or(relation = 'approver' or rrank >= 3) as has_approver
    from active_grants
   where object = 'workspace:' || workspace_id
   group by workspace_id, principal_id
),
space_agg as (
  select s.workspace_id,
         p_ids.id as principal_id,
         'space'::text as object_type,
         s.id as object_id,
         max(ag.rrank)::smallint as relation_rank,
         bool_or(ag.relation = 'commenter' or ag.rrank >= 3) as has_commenter,
         bool_or(ag.relation = 'approver' or ag.rrank >= 3) as has_approver
    from spaces s
    join active_grants ag
      on ag.workspace_id = s.workspace_id
     and (ag.object = 'workspace:' || s.workspace_id or ag.object = 'space:' || s.id)
    join principals p_ids
      on p_ids.id = ag.principal_id
     and p_ids.workspace_id = s.workspace_id
   group by s.workspace_id, p_ids.id, s.id
),
all_rows as (
  select w.* from ws_agg w
  join principals p on p.id = w.principal_id and p.workspace_id = w.workspace_id
  union all
  select * from space_agg
)
insert into principal_effective_access
  (workspace_id, principal_id, object_type, object_id, relation_rank, has_commenter, has_approver, updated_at)
select workspace_id, principal_id, object_type, object_id, relation_rank, has_commenter, has_approver, now()
  from all_rows
 where relation_rank > 0
on conflict (workspace_id, principal_id, object_type, object_id) do update
  set relation_rank = greatest(principal_effective_access.relation_rank, excluded.relation_rank),
      has_commenter = principal_effective_access.has_commenter or excluded.has_commenter,
      has_approver = principal_effective_access.has_approver or excluded.has_approver,
      updated_at = now();
