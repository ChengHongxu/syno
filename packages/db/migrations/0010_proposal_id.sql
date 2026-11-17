-- 给 changes 表加 proposal_id 外键，消灭时间窗口关联 hack
-- M3 — 2026-11-18

alter table changes add column if not exists proposal_id text references proposals(id);

create index if not exists changes_proposal_id_idx
  on changes(proposal_id) where proposal_id is not null;
