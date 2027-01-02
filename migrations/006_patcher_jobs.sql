create table if not exists patcher_jobs (
  id text primary key,
  user_id text not null,
  device_id text not null,
  device_name text not null,
  apk_name text not null,
  apk_bytes integer not null,
  base_url text not null,
  allow_shell boolean not null default false,
  status text not null default 'queued',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  error text not null default '',
  exit_code integer,
  patched_bytes integer,
  seconds integer
);

create index if not exists patcher_jobs_user_idx on patcher_jobs (user_id, created_at desc);
create index if not exists patcher_jobs_status_idx on patcher_jobs (status, created_at);
