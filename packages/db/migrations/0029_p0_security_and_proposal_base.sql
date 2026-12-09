-- P0 安全与数据正确性止血：
-- 1. proposals.base_snapshots：记录提案创建时的目标节点基线与块级哈希，用于审批时乐观并发冲突检测与 3-way merge。
-- 2. principals_agent_owner_required：数据库层硬约束 Agent 主体必须绑定人类责任人（owner_id NOT NULL）。

alter table proposals
  add column if not exists base_snapshots jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'principals_agent_owner_required'
  ) then
    alter table principals
      add constraint principals_agent_owner_required
      check (kind <> 'agent' or owner_id is not null) not valid;
    alter table principals
      validate constraint principals_agent_owner_required;
  end if;
end $$;
