-- 排班回覆期限：排入（或改回待回覆、再寄通知）時設為 2 天後
alter table public.guide_shifts add column if not exists respond_by timestamptz;
alter table public.guide_shifts add column if not exists notified_at timestamptz;
