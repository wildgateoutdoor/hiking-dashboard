-- 戶籍地址、匯款帳戶的分行（銀行與分行分開填）
alter table public.guides add column if not exists reg_address text;
alter table public.guides add column if not exists bank_branch text;
alter table public.guide_claims add column if not exists bank_branch text;
