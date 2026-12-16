alter table workspaces add column if not exists tag_colors jsonb not null default '{}'::jsonb;
