create table if not exists devices (
  id text primary key,
  owner_key text not null,
  name text not null,
  kind text not null default 'phone',
  token_hash text not null unique,
  token_prefix text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  last_heartbeat_at timestamptz,
  battery_percent integer,
  charging boolean,
  network_type text,
  network_detail text,
  storage_free_mb integer,
  storage_total_mb integer,
  model text,
  os_name text,
  os_version text,
  active_app text,
  apps_count integer,
  apps_summary text,
  clipboard_text text,
  simulator_enabled boolean not null default false
);

create index if not exists devices_owner_idx on devices (owner_key, created_at desc);

create table if not exists commands (
  id text primary key,
  device_id text not null references devices(id),
  owner_key text not null,
  type text not null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'queued',
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  exit_code integer,
  stdout text,
  stderr text,
  result_payload jsonb
);

create index if not exists commands_device_status_idx on commands (device_id, status, created_at);
create index if not exists commands_owner_idx on commands (owner_key, created_at desc);

create table if not exists events (
  id text primary key,
  device_id text not null references devices(id),
  owner_key text not null,
  kind text not null,
  title text,
  body text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists events_device_idx on events (device_id, created_at desc);
create index if not exists events_owner_idx on events (owner_key, created_at desc);
