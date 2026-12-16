-- 嚮導管理：嚮導資料、證照、可出團日期、排班、代墊費用報帳
-- 全部開啟 RLS 且不開 policy → 前端 anon key 讀寫不到，一律經過 Edge Function guide-api（service role）：
--   嚮導（guide.html）用 Google 登入，伺服器用登入的 Email 找到嚮導，只拿得到自己的資料
--   後台（index.html「嚮導管理」）用後台密碼驗證
-- 單據與證照照片放在私有 Storage bucket「guide-files」，只能透過 guide-api 產生的短時效連結上傳／檢視。

-- 嚮導名單：後台先用 Gmail 建好，嚮導才能登入前台
create table if not exists public.guides (
  id              uuid primary key default gen_random_uuid(),
  email           text not null unique check (email = lower(email)),
  name            text not null,
  phone           text,
  birthday        date,
  id_number       text,                 -- 身分證字號（入園、保險用）
  address         text,
  emergency_name  text,
  emergency_phone text,
  bank_code       text,                 -- 銀行代碼（3 碼），例：822
  bank_name       text,                 -- 銀行／分行名稱
  bank_account    text,
  account_name    text,                 -- 戶名
  level           text,                 -- 後台填：例 主嚮導、副嚮導、實習
  active          boolean not null default true,   -- 停用後不能登入、不能排班
  admin_note      text,                 -- 後台備註，嚮導看不到
  last_login_at   timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- 證照：嚮導自己上傳，後台也可以改
create table if not exists public.guide_certs (
  id          uuid primary key default gen_random_uuid(),
  guide_id    uuid not null references public.guides(id) on delete cascade,
  name        text not null,            -- 例：山岳嚮導證、WFR 野外急救、EMT-1
  cert_no     text,
  issuer      text,
  issued_on   date,
  expires_on  date,                     -- 空白＝永久有效
  photo_path  text,                     -- guide-files 裡的路徑
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (expires_on is null or issued_on is null or expires_on >= issued_on)
);
create index if not exists guide_certs_guide_idx on public.guide_certs(guide_id);
create index if not exists guide_certs_expire_idx on public.guide_certs(expires_on);

-- 可出團日期：嚮導在前台點日期標「可以／不行」，沒標的就是未回覆
create table if not exists public.guide_availability (
  guide_id   uuid not null references public.guides(id) on delete cascade,
  day        date not null,
  status     text not null check (status in ('ok','no')),
  updated_at timestamptz not null default now(),
  primary key (guide_id, day)
);

-- 排班：後台把嚮導排進團務列表的活動（trips.id），嚮導在前台確認
create table if not exists public.guide_shifts (
  id          uuid primary key default gen_random_uuid(),
  trip_id     text not null,            -- 對應 trips.id
  guide_id    uuid not null references public.guides(id) on delete cascade,
  role        text not null default 'lead' check (role in ('lead','assist','trainee')),
  status      text not null default 'assigned' check (status in ('assigned','confirmed','declined')),
  guide_note  text,                     -- 嚮導回覆時的備註（例如無法出團的原因）
  responded_at timestamptz,
  created_at  timestamptz not null default now(),
  unique (trip_id, guide_id)
);
create index if not exists guide_shifts_guide_idx on public.guide_shifts(guide_id);

-- 報帳單：一次送出一張，對應一個團（也可以不對應），裡面有多筆代墊費用
-- 流程：pending 待審核 → approved 已核准 → paid 已付款；退回 rejected 後嚮導可修改再送出
create table if not exists public.guide_claims (
  id            uuid primary key default gen_random_uuid(),
  guide_id      uuid not null references public.guides(id) on delete restrict,
  trip_id       text,                   -- 對應 trips.id（可空：不屬於特定團的支出）
  trip_name     text,                   -- 送出時的活動名稱與日期（團務列表改名或刪除後仍看得到）
  trip_date     date,
  status        text not null default 'pending' check (status in ('pending','approved','paid','rejected')),
  total         numeric(12,0) not null default 0 check (total >= 0),
  note          text,
  bank_code     text,                   -- 送出時的匯款帳戶（之後嚮導改資料不影響這張單）
  bank_name     text,
  bank_account  text,
  account_name  text,
  reject_reason text,
  paid_on       date,
  paid_note     text,                   -- 例：匯款末五碼
  submitted_at  timestamptz not null default now(),
  reviewed_at   timestamptz,
  paid_at       timestamptz,
  updated_at    timestamptz not null default now()
);
create index if not exists guide_claims_guide_idx on public.guide_claims(guide_id, submitted_at desc);
create index if not exists guide_claims_status_idx on public.guide_claims(status);

create table if not exists public.guide_claim_items (
  id          uuid primary key default gen_random_uuid(),
  claim_id    uuid not null references public.guide_claims(id) on delete cascade,
  sort        integer not null default 0,
  category    text not null,            -- 交通、餐費、住宿、門票／入園、裝備、雜支、其他
  spent_on    date,
  description text,
  amount      numeric(12,0) not null check (amount > 0),
  receipts    text[] not null default '{}'   -- guide-files 裡的路徑
);
create index if not exists guide_claim_items_claim_idx on public.guide_claim_items(claim_id, sort);

alter table public.guides             enable row level security;
alter table public.guide_certs        enable row level security;
alter table public.guide_availability enable row level security;
alter table public.guide_shifts       enable row level security;
alter table public.guide_claims       enable row level security;
alter table public.guide_claim_items  enable row level security;

revoke all on public.guides, public.guide_certs, public.guide_availability, public.guide_shifts,
  public.guide_claims, public.guide_claim_items from anon, authenticated;

-- 私有 bucket：沒有任何 storage policy，只有 service role（guide-api）能產生上傳／檢視連結
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('guide-files', 'guide-files', false, 10485760, array['image/jpeg','image/png','image/webp','application/pdf'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
