alter table user_daily_prefs
  add column if not exists journal_collection_id text references nodes(id) on delete set null,
  add column if not exists journal_date_field_id text,
  add column if not exists journal_collection_bound boolean not null default false;

-- Under FORCE RLS the JSON date expression remains a filter, so only index the lookup keys.
create index if not exists nodes_ws_parent_record_journal_date_idx
  on nodes (workspace_id, parent_id)
  where type = 'record' and deleted_at is null and props ? 'journal_date';
