-- 戰情室：整理成共用的 dash_trips()，並納入後台另外兩種狀態
-- apply（申請中）、full（已滿團）視同「已成團」：算進未來場次、填滿率、已成團待出發，
--   也適用「入山申請未完成」「行前通知未發」兩條警示。
-- collapsed（倒團）排除在近期行程、填滿率與每月圖之外。
-- 只開放給 service_role（經 edge function dash-api 驗證戰情室密碼後呼叫）。

-- 共用：把 trips.data 轉成戰情室要的欄位（不含任何個資）
create or replace function public.dash_trips()
returns table(id text, date date, date_end date, name text, status text, status_label text,
  registered int, capacity int, deadline date, apply_status text, prenotice text,
  fee numeric, cost numeric, equip numeric, porter numeric)
language sql stable security definer set search_path = public
as $fn$
  select id,
    nullif(data->>'date','')::date,
    nullif(data->>'dateEnd','')::date,
    data->>'name',
    data->>'status',
    case data->>'status' when 'reg' then '報名中' when 'waiting' then '已成團' when 'private' then '包團'
      when 'apply' then '申請中' when 'full' then '已滿團' when 'notFormed' then '未成團'
      when 'collapsed' then '倒團' when 'done' then '已出團' else data->>'status' end,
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
  from trips
$fn$;

-- 關鍵數字（一列）
create or replace function public.dash_kpi()
returns json language sql stable security definer set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d), t as (select * from dash_trips())
    select
      (select d from today)::text as today,
      (select count(*) from t, today where t.date between today.d and today.d+6 and status in ('reg','waiting','private','apply','full'))::int as trips_7d,
      (select coalesce(sum(registered),0) from t, today where t.date between today.d and today.d+6 and status in ('reg','waiting','private','apply','full'))::int as people_7d,
      (select coalesce(sum(registered),0) from t, today where t.date between today.d and today.d+29 and status in ('reg','waiting','private','apply','full'))::int as reg_30d,
      (select coalesce(sum(capacity),0) from t, today where t.date between today.d and today.d+29 and status in ('reg','waiting','private','apply','full'))::int as cap_30d,
      (select round(100.0*sum(registered)/nullif(sum(capacity),0),1) from t, today where t.date between today.d and today.d+29 and status in ('reg','waiting','private','apply','full')) as fill_30d,
      (select count(*) from t, today where t.date >= today.d and status='reg')::int as open_trips,
      (select count(*) from t, today where t.date >= today.d and status in ('waiting','private','apply','full'))::int as formed_trips,
      (select count(*) from t, today where status='reg' and deadline between today.d and today.d+7)::int as deadline_7d,
      (select coalesce(sum(registered),0) from t, today where t.date >= today.d and status in ('reg','waiting','private','apply','full'))::int as future_people,
      (select count(*) from t where status='done')::int as done_trips,
      (select coalesce(sum(registered),0) from t where status='done')::int as done_people,
      (select count(*) from t where status='notFormed')::int as not_formed_trips,
      (select count(*) from t where fee>0)::int as fee_trips,
      (select coalesce(sum(fee),0) from t where fee>0)::int as fee_total,
      (select coalesce(sum(cost),0) from t where fee>0)::int as cost_total,
      (select coalesce(sum(fee-cost),0) from t where fee>0)::int as margin_total,
      (select round(100.0*sum(fee-cost)/nullif(sum(fee),0),1) from t where fee>0) as margin_pct,
      (select coalesce(sum(equip),0) from t)::int as equip_total,
      (select count(*) from members)::int as members,
      (select count(*) from members where tier<>'一般會員')::int as tier_members,
      (select coalesce(sum(balance),0) from member_accounts where account='stored')::int as stored_balance,
      (select coalesce(sum(balance),0) from member_accounts where account='rebate')::int as rebate_balance,
      (select count(*) from wishes)::int as wishes,
      (select coalesce(sum(party_size),0) from wishes)::int as wish_people
  ) q
$fn$;

-- 警示跑馬燈
create or replace function public.dash_alerts()
returns json language sql stable security definer set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d), t as (select * from dash_trips())
    select row_number() over (order by pri, sort_date)::int as n, kind, day, name, detail from (
      select 1 as pri, '截止前衝刺' as kind, to_char(date,'MM/DD') as day, date as sort_date, name,
        '報名截止 '||to_char(deadline,'MM/DD')||'，目前 '||registered||'/'||capacity||' 人' as detail
      from t, today where status='reg' and deadline between today.d and today.d+7 and registered*2 < capacity
      union all
      select 2, '入山申請未完成', to_char(date,'MM/DD'), date, name, '已成團，出發前 '||(date - today.d)||' 天，入山／入園尚未申請'
      from t, today where status in ('waiting','private','apply','full') and date between today.d and today.d+30 and apply_status <> 'applied'
      union all
      select 3, '行前通知未發', to_char(date,'MM/DD'), date, name, case when date=today.d then '今天出發，行前通知還沒發' else '出發前 '||(date - today.d)||' 天，行前通知還沒發' end
      from t, today where status in ('reg','waiting','private','apply','full') and registered>0 and date between today.d and today.d+14 and prenotice <> 'yes'
      union all
      select 4, '零報名', to_char(date,'MM/DD'), date, name, '出發前 '||(date - today.d)||' 天仍 0 人報名'
      from t, today where status='reg' and registered=0 and date between today.d and today.d+30
    ) a order by pri, sort_date
  ) q
$fn$;

-- 未來 45 天行程
create or replace function public.dash_upcoming()
returns json language sql stable security definer set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d), t as (select * from dash_trips())
    select id, to_char(date,'YYYY-MM-DD') as date, to_char(date_end,'YYYY-MM-DD') as date_end, name, status_label as status,
      registered, capacity, round(100.0*registered/nullif(capacity,0)) as fill_pct,
      to_char(deadline,'YYYY-MM-DD') as deadline,
      case when apply_status='applied' then '已申請' else '未申請' end as permit,
      case when prenotice='yes' then '已發' else '未發' end as notice,
      (date - today.d) as days_left
    from t, today where date between today.d and today.d+44 and status in ('reg','waiting','private','apply','full') order by date, name
  ) q
$fn$;

-- 每月報名與名額
create or replace function public.dash_monthly()
returns json language sql stable security definer set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    select to_char(date_trunc('month',date),'YYYY-MM') as month,
      count(*)::int as sessions,
      count(*) filter (where status in ('waiting','private','apply','full','done'))::int as formed,
      sum(registered)::int as registered,
      sum(capacity)::int as capacity
    from dash_trips() where status <> 'collapsed' and date is not null group by 1 order by 1
  ) q
$fn$;

-- 路線熱度
create or replace function public.dash_routes()
returns json language sql stable security definer set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d), t as (select * from dash_trips())
    select name,
      count(*)::int as sessions,
      count(*) filter (where date >= today.d and status in ('reg','waiting','private','apply','full'))::int as future_sessions,
      coalesce(sum(registered) filter (where date >= today.d and status in ('reg','waiting','private','apply','full')),0)::int as future_registered,
      coalesce(sum(capacity) filter (where date >= today.d and status in ('reg','waiting','private','apply','full')),0)::int as future_capacity,
      coalesce(sum(registered) filter (where status='done'),0)::int as done_people
    from t, today group by name order by future_registered desc, sessions desc
  ) q
$fn$;

-- 每團收支
create or replace function public.dash_finance()
returns json language sql stable security definer set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    select id, to_char(date,'YYYY-MM-DD') as date, name, status_label as status, registered,
      fee::int as fee, cost::int as cost, equip::int as equip, (fee - cost)::int as margin,
      round(100.0*(fee-cost)/nullif(fee,0),1) as margin_pct
    from dash_trips() where fee > 0 order by date
  ) q
$fn$;

do $$
declare f text;
begin
  foreach f in array array['dash_trips','dash_kpi','dash_alerts','dash_upcoming','dash_monthly','dash_routes','dash_finance','dash_wishes'] loop
    execute format('revoke all on function public.%I() from public, anon, authenticated', f);
    execute format('grant execute on function public.%I() to service_role', f);
  end loop;
end $$;
