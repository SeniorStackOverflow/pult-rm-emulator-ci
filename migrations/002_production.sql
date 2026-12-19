alter table devices add column if not exists ip_address text;
alter table devices add column if not exists capabilities text;
alter table devices add column if not exists agent_version text;

create table if not exists transfer_files (
  id text primary key,
  owner_key text not null,
  device_id text not null references devices(id),
  name text not null,
  mime text,
  size_bytes integer not null,
  content_b64 text not null,
  created_at timestamptz not null default now()
);

create index if not exists transfer_files_device_idx on transfer_files (device_id, created_at desc);
create index if not exists transfer_files_owner_idx on transfer_files (owner_key, created_at desc);
