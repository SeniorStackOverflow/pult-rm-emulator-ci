alter table devices add column if not exists platform text not null default 'android';
alter table devices add column if not exists bridge_id text;
alter table devices add column if not exists target_id text;
alter table devices add column if not exists companion text;
alter table devices add column if not exists screenshot_file_id text;

create index if not exists devices_bridge_idx on devices (bridge_id, target_id);
