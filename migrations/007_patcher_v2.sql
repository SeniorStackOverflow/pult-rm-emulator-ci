alter table patcher_jobs add column if not exists stage text not null default 'queued';
alter table patcher_jobs add column if not exists progress integer not null default 0;
alter table patcher_jobs add column if not exists apk_sha256 text not null default '';
alter table patcher_jobs add column if not exists patched_sha256 text not null default '';
alter table patcher_jobs add column if not exists options_json jsonb not null default '{}'::jsonb;
