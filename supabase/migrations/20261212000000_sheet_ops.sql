-- 團務列表 → 報名回覆試算表 的寫回佇列（雙向同步）
-- 後台按「轉團／待轉團／取消」時記一筆；Apps Script（入野門 Google 帳號）把它寫進試算表後標成 done。
-- 只有 service_role（Edge Function sheet-writeback）讀寫得到。
create table if not exists public.sheet_ops (
  id          bigserial primary key,
  created_at  timestamptz not null default now(),
  trip_id     text,                         -- 按下按鈕時所在的梯次
  sheet_id    text not null,                -- 回覆試算表的 Drive 檔案 id
  row_no      int,                          -- 同步時那個人在第幾列（寫入前會再用姓名核對）
  name        text not null,
  op          text not null check (op in ('transfer', 'pending', 'cancel')),
  value       text,                         -- transfer：新的出團日期（例：2027/1/14-16）；pending：例 2027?
  status      text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  error       text,
  attempts    int not null default 0,
  done_at     timestamptz
);
create index if not exists sheet_ops_status_idx on public.sheet_ops(status);
create index if not exists sheet_ops_trip_idx on public.sheet_ops(trip_id);
alter table public.sheet_ops enable row level security;
revoke all on table public.sheet_ops from public, anon, authenticated;
