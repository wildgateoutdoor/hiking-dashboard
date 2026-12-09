-- 嚮導自己用 Google 登入就會建檔；後台按「確認加入」之前 pending = true（可以填資料、證照、可出團日，還不能報帳）
alter table public.guides add column if not exists pending boolean not null default false;
