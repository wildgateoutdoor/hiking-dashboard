-- 嚮導準備考取的證照（名稱、預計報考的月份）
create table if not exists public.guide_cert_plans (
  id uuid primary key default gen_random_uuid(),
  guide_id uuid not null references public.guides(id) on delete cascade,
  name text not null,
  planned_month date,            -- 預計報考的月份（存該月 1 號）
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists guide_cert_plans_guide_idx on public.guide_cert_plans(guide_id);
alter table public.guide_cert_plans enable row level security;
revoke all on public.guide_cert_plans from anon, authenticated;
