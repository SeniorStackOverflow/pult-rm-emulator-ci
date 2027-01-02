alter table devices add column if not exists host_package text;
alter table devices add column if not exists auto_update boolean not null default true;
alter table devices add column if not exists token_enc text;
alter table devices add column if not exists update_config_json jsonb not null default '{}'::jsonb;
alter table devices add column if not exists pending_update_job_id text;
alter table devices add column if not exists pending_update_sdk_build text;
