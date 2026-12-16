-- 嚮導報名徵嚮導中的團（團務列表按了「找嚮導」、還沒排到人的團）
create table if not exists public.guide_applications (
  id uuid primary key default gen_random_uuid(),
  trip_id text not null,
  guide_id uuid not null references public.guides(id) on delete cascade,
  note text,
  created_at timestamptz not null default now(),
  unique (trip_id, guide_id)
);
create index if not exists guide_applications_guide_idx on public.guide_applications(guide_id);
alter table public.guide_applications enable row level security;
revoke all on public.guide_applications from anon, authenticated;

-- 寄「符合你空檔的團」通知信的時間（避免一直寄）
alter table public.guides add column if not exists match_mail_at timestamptz;
