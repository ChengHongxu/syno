-- M3-B 信任阶梯 + 驳回理由回传 — 2026-11-18
--
-- 1. proposals.reject_reason：驳回理由单独存，不再覆盖 Agent 写的 rationale
-- 2. principals.trust_reset_at：信任阶梯的统计窗口起点。
--    降级时写入 now()，此后的批准/驳回次数才计入升级条件。

alter table proposals add column if not exists reject_reason text;
alter table principals add column if not exists trust_reset_at timestamptz;

create index if not exists proposals_author_reviewed_idx
  on proposals(author_id, reviewed_at) where reviewed_at is not null;
