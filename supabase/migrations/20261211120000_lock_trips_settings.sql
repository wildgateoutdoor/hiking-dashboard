-- 團務（含參加者名單）與設定不再開放匿名讀寫：後台改經 edge function trips-api（後台密碼）
drop policy if exists public_trips on public.trips;
drop policy if exists public_settings on public.settings;
alter table public.trips enable row level security;
alter table public.settings enable row level security;
revoke all on public.trips, public.settings from anon, authenticated;
