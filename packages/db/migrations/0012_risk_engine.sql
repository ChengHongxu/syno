-- M3 风险分级引擎：提案记录基础风险与抬升/高风险原因，供收件箱与 Agent 查验。
--
-- base_risk：操作声明的基础风险等级（OpDef.baseRisk）
-- risk_class：经 PolicyService 动态计算后的最终风险等级（max(baseRisk, sensitivity, blastRadius, reversibility)）
-- risk_reasons：触发高风险或抬升的可读中文原因数组（JSON 字符串数组）

alter table proposals
  add column if not exists base_risk smallint,
  add column if not exists risk_reasons jsonb not null default '[]'::jsonb;

update proposals
   set base_risk = risk_class
 where base_risk is null;

alter table proposals
  alter column base_risk set not null,
  alter column base_risk set default 2;
