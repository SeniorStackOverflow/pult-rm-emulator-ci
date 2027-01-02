create table if not exists ai_configs (
  user_id text primary key,
  provider text not null default 'builtin',
  base_url text not null default '',
  model text not null default '',
  api_key text not null default '',
  updated_at timestamptz not null default now()
);
