-- 入園申請驗證碼轉發：申請腳本把「送件驗證碼」圖片交給 line-remind，
-- 由守門人MAX 推到團務群組；群組回覆的驗證碼存回這裡讓腳本取用。
create table if not exists public.permit_captcha (
  id uuid primary key default gen_random_uuid(),
  group_id text not null,
  label text not null default '',
  image_b64 text not null,
  img_token text not null default encode(gen_random_bytes(18), 'hex'),
  status text not null default 'pending',          -- pending / answered / done / expired
  code text,
  answered_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists permit_captcha_pending on public.permit_captcha (group_id, created_at desc) where status = 'pending';
alter table public.permit_captcha enable row level security;   -- 只給 service role（Edge Function）用

-- 申請腳本呼叫 line-remind 的 permit:* 動作時帶的金鑰（只存 SHA-256；值另外設定，不放在 repo）
alter table public.line_remind_config add column if not exists permit_key_hash text;
