alter table spaces
  add column if not exists icon text,
  add column if not exists archived_at timestamptz,
  add column if not exists deleted_at timestamptz;
