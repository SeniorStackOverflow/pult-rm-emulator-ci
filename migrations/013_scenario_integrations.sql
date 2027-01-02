create table if not exists scenario_integrations (
  user_id text primary key,
  smtp_host text not null default '',
  smtp_port integer not null default 587,
  smtp_user text not null default '',
  smtp_pass_enc text not null default '',
  smtp_from text not null default '',
  resend_key_enc text not null default '',
  telegram_token_enc text not null default '',
  updated_at timestamptz not null default now()
);

create table if not exists scenario_notes (
  id text primary key,
  user_id text not null,
  scenario_id text,
  device_id text,
  title text not null default '',
  body text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists scenario_notes_user_idx on scenario_notes (user_id, created_at desc);
