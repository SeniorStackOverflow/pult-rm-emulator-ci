create table if not exists scenarios (
  id text primary key,
  user_id text not null,
  name text not null,
  description text not null default '',
  enabled boolean not null default true,
  definition jsonb not null,
  webhook_token_hash text,
  webhook_token_prefix text,
  last_run_at timestamptz,
  last_run_status text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists scenarios_user_idx on scenarios (user_id, updated_at desc);
create unique index if not exists scenarios_webhook_hash_idx on scenarios (webhook_token_hash) where webhook_token_hash is not null;

create table if not exists scenario_runs (
  id text primary key,
  scenario_id text not null,
  user_id text not null,
  device_id text,
  trigger_type text not null,
  status text not null,
  dry_run boolean not null default false,
  skip_reason text,
  event jsonb not null default '{}'::jsonb,
  steps jsonb not null default '[]'::jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  error text
);

create index if not exists scenario_runs_user_idx on scenario_runs (user_id, started_at desc);
create index if not exists scenario_runs_scenario_idx on scenario_runs (scenario_id, started_at desc);

alter table devices add column if not exists scenario_seen_online boolean;
alter table devices add column if not exists scenario_battery integer;
alter table devices add column if not exists scenario_charging boolean;
alter table devices add column if not exists scenario_network text;
alter table devices add column if not exists scenario_app text;

alter table commands add column if not exists scenario_run_id text;
