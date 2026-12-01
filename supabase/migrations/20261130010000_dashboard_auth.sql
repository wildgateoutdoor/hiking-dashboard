-- 戰情室密碼驗證
-- 密碼以 bcrypt 雜湊存在 dash_settings（RLS 開啟、沒有任何 policy，只有 service_role 讀得到）。
-- 雜湊值不寫進 repo；設定／更換密碼請在 SQL editor 執行：
--   insert into public.dash_settings(key,value) values ('pw_hash', extensions.crypt('新密碼', extensions.gen_salt('bf',10)))
--   on conflict (key) do update set value=excluded.value, updated_at=now();
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.dash_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
alter table public.dash_settings enable row level security;
revoke all on table public.dash_settings from public, anon, authenticated;

create or replace function public.dash_check_pw(pw text)
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $fn$
  select coalesce((select value = extensions.crypt(coalesce(pw,''), value) from dash_settings where key='pw_hash'), false)
$fn$;
revoke all on function public.dash_check_pw(text) from public, anon, authenticated;
grant execute on function public.dash_check_pw(text) to service_role;
