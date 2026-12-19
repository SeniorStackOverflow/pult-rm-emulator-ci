create table if not exists panel_users (
  id text primary key,
  username text not null unique,
  password_salt text not null,
  password_hash text not null,
  owner_key text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists login_attempts (
  key text primary key,
  count integer not null,
  reset_at timestamptz not null
);
