alter table devices add column if not exists user_id text;
alter table commands add column if not exists user_id text;
alter table events add column if not exists user_id text;
alter table transfer_files add column if not exists user_id text;

-- Copy the existing account binding. Do not rewrite owner_key or move rows between accounts.
update devices d
set user_id = u.id
from panel_users u
where d.user_id is null and d.owner_key = 'user:' || u.id;

update commands c
set user_id = u.id
from panel_users u
where c.user_id is null and c.owner_key = 'user:' || u.id;

update events e
set user_id = u.id
from panel_users u
where e.user_id is null and e.owner_key = 'user:' || u.id;

update transfer_files f
set user_id = u.id
from panel_users u
where f.user_id is null and f.owner_key = 'user:' || u.id;

create index if not exists devices_user_idx on devices (user_id, created_at desc);
create index if not exists commands_user_idx on commands (user_id, created_at desc);
create index if not exists events_user_idx on events (user_id, created_at desc);
create index if not exists transfer_files_user_idx on transfer_files (user_id, created_at desc);

create table if not exists panel_sessions (
  token_hash text primary key,
  user_id text not null references panel_users(id),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists panel_sessions_user_idx on panel_sessions (user_id, expires_at desc);
