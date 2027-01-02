alter table devices add column if not exists screen_width integer;
alter table devices add column if not exists screen_height integer;
alter table devices add column if not exists ram_free_mb integer;
alter table devices add column if not exists ram_total_mb integer;
alter table devices add column if not exists battery_temp_c double precision;
