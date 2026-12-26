alter table devices add column if not exists p2p_endpoint text;

create table if not exists p2p_nodes (
  user_id text primary key,
  node_id text not null unique,
  node_name text not null default 'Пульт-узел',
  public_url text not null default '',
  secret_hash text not null,
  secret_enc text not null,
  direct_enabled boolean not null default true,
  relay_fallback boolean not null default true,
  mesh_enabled boolean not null default true,
  updated_at timestamptz not null default now()
);

create table if not exists p2p_peers (
  id text primary key,
  user_id text not null,
  name text not null,
  url text not null,
  secret_enc text not null default '',
  remote_node_id text not null default '',
  status text not null default 'unknown',
  latency_ms integer,
  remote_devices_count integer not null default 0,
  last_seen_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_p2p_peers_user on p2p_peers(user_id);
