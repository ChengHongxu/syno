-- M3 提案部分接受（propose_change → 收件箱按条目勾选接受 → status = 'partial'）
-- resolution 记录部分接受时「哪些条目已执行、哪些条目被跳过」，供 Agent 与审批历史精确回溯
-- （提案一旦执行，文档与记录已发生变化，事后无法再按当前库状态重算当时的待审快照）

alter table proposals
  add column if not exists resolution jsonb;
