-- 團務狀態改版（2026-12）
--   狀態只剩：報名中 reg、申請中 apply、已滿團 full、等待出團 waiting、人數不足 notFormed、天氣不佳 weather、未中籤 lottery
--   倒團 collapsed → 天氣不佳 weather（不是的話後台手動改成未中籤）
--   已結束 done → 等待出團 waiting（回程日過了，後台本來就會自動歸到「已結束」分頁）
--   包團 private → 等待出團 waiting ＋ private: true ＋ 名稱後面加「（包團）」

update trips set data = jsonb_set(data, '{status}', '"weather"'), updated_at = now()
  where data->>'status' = 'collapsed';
update trips set data = jsonb_set(data, '{status}', '"waiting"'), updated_at = now()
  where data->>'status' = 'done';
update trips set data = data || jsonb_build_object(
    'status', 'waiting', 'private', true,
    'name', case when data->>'name' ~ '[（(]包團[)）]\s*$' then data->>'name' else (data->>'name') || '（包團）' end),
  updated_at = now()
  where data->>'status' = 'private';

-- 戰情室：dash_trips() 把新狀態換算成原本的分類，其他函式不用改
--   天氣不佳／未中籤（／舊的倒團）→ collapsed：不算進近期行程、填滿率與每月圖
--   回程日已過（不是人數不足／取消）→ done：已出團
--   包團（名稱有「（包團）」或 private）→ private
create or replace function public.dash_trips()
returns table(id text, date date, date_end date, name text, status text, status_label text,
  registered int, capacity int, deadline date, apply_status text, prenotice text,
  fee numeric, cost numeric, equip numeric, porter numeric)
language sql stable security definer set search_path = public
as $fn$
  with today as (select (now() at time zone 'Asia/Taipei')::date d),
  r as (
    select trips.id, data,
      nullif(data->>'date','')::date as d0,
      coalesce(nullif(data->>'dateEnd','')::date, nullif(data->>'date','')::date) as d1,
      data->>'status' as s,
      (data->>'private' = 'true' or data->>'status' = 'private' or data->>'name' ~ '[（(]包團[)）]\s*$') as priv
    from trips
  )
  select r.id, r.d0, nullif(data->>'dateEnd','')::date, data->>'name',
    case when s in ('collapsed','weather','lottery') then 'collapsed'
         when s = 'notFormed' then 'notFormed'
         when s = 'done' or r.d1 < today.d then 'done'
         when priv then 'private'
         else s end,
    case when s = 'weather' then '天氣不佳' when s = 'lottery' then '未中籤' when s = 'collapsed' then '倒團'
         when s = 'notFormed' then '人數不足'
         when s = 'done' or r.d1 < today.d then '已出團'
         when priv then '包團'
         when s = 'reg' then '報名中' when s = 'waiting' then '已成團' when s = 'apply' then '申請中' when s = 'full' then '已滿團'
         else s end,
    coalesce(nullif(data->>'registered','')::int,0),
    coalesce(nullif(data->>'capacity','')::int,0),
    nullif(data->>'deadline','')::date,
    coalesce(data->>'applyStatus',''),
    coalesce(data->>'preNoticeDone',''),
    coalesce(nullif(data->>'tripFee','')::numeric,0),
    coalesce(nullif(data->>'guideFee','')::numeric,0)+coalesce(nullif(data->>'lodgeCost','')::numeric,0)
      +coalesce(nullif(data->>'charterCost','')::numeric,0)+coalesce(nullif(data->>'shuttleCost','')::numeric,0)
      +coalesce(nullif(data->>'mealCost','')::numeric,0)+coalesce(nullif(data->>'insuranceCost','')::numeric,0),
    coalesce((select sum(nullif(e->>'totalCost','')::numeric) from jsonb_array_elements(
      case when jsonb_typeof(data->'equipment')='array' then data->'equipment' else '[]'::jsonb end) e),0),
    coalesce(nullif(data->'porter'->>'totalCost','')::numeric,0)
  from r, today
$fn$;

revoke all on function public.dash_trips() from public, anon, authenticated;
grant execute on function public.dash_trips() to service_role;
