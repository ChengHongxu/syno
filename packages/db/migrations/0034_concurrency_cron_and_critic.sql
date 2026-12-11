alter table changes add column after_doc jsonb;

create function capture_change_after_doc() returns trigger language plpgsql as $$
begin
  if new.status = 'applied' and new.inverse->>'kind' = 'node.restoreDoc' then
    select doc into new.after_doc from nodes
      where id = new.node_id and workspace_id = new.workspace_id;
  end if;
  return new;
end;
$$;

create trigger changes_capture_after_doc before insert on changes
  for each row execute function capture_change_after_doc();

alter table node_mentions add column source text
  check (source in ('doc', 'comment', 'task'));
alter table node_mentions alter column source set not null;
alter table node_mentions drop constraint node_mentions_source_node_id_block_id_target_principal_id_key;
alter table node_mentions add unique (source_node_id, block_id, target_principal_id, source);

alter table automation_rules add column next_run_at timestamptz;
alter table automation_rules add column execution_principal_id text references principals(id) on delete cascade;
update automation_rules set execution_principal_id = created_by;
alter table automation_rules alter column execution_principal_id set not null;
create index automation_rules_due_idx on automation_rules (next_run_at, id)
  where enabled and trigger_type = 'schedule';

alter table automation_runs drop constraint automation_runs_status_check;
alter table automation_runs add constraint automation_runs_status_check
  check (status in ('pending', 'success', 'failed', 'skipped'));
create unique index automation_runs_rule_event_uidx on automation_runs (rule_id, trigger_event_id)
  where trigger_event_id is not null;

alter table outbox_events add column subscriptions_processed_at timestamptz;
alter table outbox_events add column attempts integer not null default 0;
alter table outbox_events add column retry_at timestamptz not null default now();

alter table proposal_reviews add column system_preflight boolean not null default false;
alter table proposal_reviews alter column reviewer_principal_id drop not null;
alter table proposal_reviews add constraint proposal_reviews_reviewer_check
  check ((reviewer_principal_id is null) = system_preflight);
create unique index proposal_reviews_preflight_uidx on proposal_reviews (proposal_id) where system_preflight;
alter table workspaces add column critic_agent_id text references principals(id) on delete set null;
alter table spaces add column critic_agent_id text references principals(id) on delete set null;
alter table agent_tasks add column review_proposal_id text references proposals(id) on delete cascade;
create unique index agent_tasks_review_uidx on agent_tasks (review_proposal_id) where review_proposal_id is not null;
