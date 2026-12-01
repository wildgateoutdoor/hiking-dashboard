-- 入野門戰情室：資料函式（7 個 dash_* 函式，所有數字只在這裡算一次）
-- 權限：只開放給 service_role。前端不直接呼叫，一律經過 edge function dash-api，
--       由 dash-api 驗證戰情室密碼（x-dash-pw）後再呼叫這些函式。
--       不開放給 authenticated，因為會員用 Google 登入後也是 authenticated，不能讓會員讀到財務資料。
-- collapsed 在後台 UI 是「倒團」，排除在近期行程、填滿率與每月圖之外。

-- 關鍵數字（一列）
create or replace function public.dash_kpi()
returns json
language sql
stable
security definer
set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d),
    t as (
      select id,
        nullif(data->>'date','')::date as date,
        nullif(data->>'dateEnd','')::date as date_end,
        data->>'name' as name,
        data->>'status' as status,
        case data->>'status' when 'reg' then '報名中' when 'waiting' then '已成團' when 'private' then '包團' when 'notFormed' then '未成團' when 'collapsed' then '倒團' when 'done' then '已出團' else data->>'status' end as status_label,
        coalesce(nullif(data->>'registered','')::int,0) as registered,
        coalesce(nullif(data->>'capacity','')::int,0) as capacity,
        nullif(data->>'deadline','')::date as deadline,
        coalesce(data->>'applyStatus','') as apply_status,
        coalesce(data->>'preNoticeDone','') as prenotice,
        coalesce(nullif(data->>'tripFee','')::numeric,0) as fee,
        coalesce(nullif(data->>'guideFee','')::numeric,0)+coalesce(nullif(data->>'lodgeCost','')::numeric,0)+coalesce(nullif(data->>'charterCost','')::numeric,0)+coalesce(nullif(data->>'shuttleCost','')::numeric,0)+coalesce(nullif(data->>'mealCost','')::numeric,0)+coalesce(nullif(data->>'insuranceCost','')::numeric,0) as cost,
        coalesce((select sum(nullif(e->>'totalCost','')::numeric) from jsonb_array_elements(case when jsonb_typeof(data->'equipment')='array' then data->'equipment' else '[]'::jsonb end) e),0) as equip,
        coalesce(nullif(data->'porter'->>'totalCost','')::numeric,0) as porter
      from trips)
    select
      (select d from today)::text as today,
      (select count(*) from t, today where t.date between today.d and today.d+6 and status in ('reg','waiting','private'))::int as trips_7d,
      (select coalesce(sum(registered),0) from t, today where t.date between today.d and today.d+6 and status in ('reg','waiting','private'))::int as people_7d,
      (select coalesce(sum(registered),0) from t, today where t.date between today.d and today.d+29 and status in ('reg','waiting','private'))::int as reg_30d,
      (select coalesce(sum(capacity),0) from t, today where t.date between today.d and today.d+29 and status in ('reg','waiting','private'))::int as cap_30d,
      (select round(100.0*sum(registered)/nullif(sum(capacity),0),1) from t, today where t.date between today.d and today.d+29 and status in ('reg','waiting','private')) as fill_30d,
      (select count(*) from t, today where t.date >= today.d and status='reg')::int as open_trips,
      (select count(*) from t, today where t.date >= today.d and status in ('waiting','private'))::int as formed_trips,
      (select count(*) from t, today where status='reg' and deadline between today.d and today.d+7)::int as deadline_7d,
      (select coalesce(sum(registered),0) from t, today where t.date >= today.d and status in ('reg','waiting','private'))::int as future_people,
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
revoke all on function public.dash_kpi() from public, anon;
revoke all on function public.dash_kpi() from authenticated;
grant execute on function public.dash_kpi() to service_role;

-- 警示跑馬燈
create or replace function public.dash_alerts()
returns json
language sql
stable
security definer
set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d),
    t as (
      select id,
        nullif(data->>'date','')::date as date,
        nullif(data->>'dateEnd','')::date as date_end,
        data->>'name' as name,
        data->>'status' as status,
        case data->>'status' when 'reg' then '報名中' when 'waiting' then '已成團' when 'private' then '包團' when 'notFormed' then '未成團' when 'collapsed' then '倒團' when 'done' then '已出團' else data->>'status' end as status_label,
        coalesce(nullif(data->>'registered','')::int,0) as registered,
        coalesce(nullif(data->>'capacity','')::int,0) as capacity,
        nullif(data->>'deadline','')::date as deadline,
        coalesce(data->>'applyStatus','') as apply_status,
        coalesce(data->>'preNoticeDone','') as prenotice,
        coalesce(nullif(data->>'tripFee','')::numeric,0) as fee,
        coalesce(nullif(data->>'guideFee','')::numeric,0)+coalesce(nullif(data->>'lodgeCost','')::numeric,0)+coalesce(nullif(data->>'charterCost','')::numeric,0)+coalesce(nullif(data->>'shuttleCost','')::numeric,0)+coalesce(nullif(data->>'mealCost','')::numeric,0)+coalesce(nullif(data->>'insuranceCost','')::numeric,0) as cost,
        coalesce((select sum(nullif(e->>'totalCost','')::numeric) from jsonb_array_elements(case when jsonb_typeof(data->'equipment')='array' then data->'equipment' else '[]'::jsonb end) e),0) as equip,
        coalesce(nullif(data->'porter'->>'totalCost','')::numeric,0) as porter
      from trips)
    select row_number() over (order by pri, sort_date)::int as n, kind, day, name, detail from (
      select 1 as pri, '截止前衝刺' as kind, to_char(date,'MM/DD') as day, date as sort_date, name,
        '報名截止 '||to_char(deadline,'MM/DD')||'，目前 '||registered||'/'||capacity||' 人' as detail
      from t, today where status='reg' and deadline between today.d and today.d+7 and registered*2 < capacity
      union all
      select 2, '入山申請未完成', to_char(date,'MM/DD'), date, name, '已成團，出發前 '||(date - today.d)||' 天，入山／入園尚未申請'
      from t, today where status in ('waiting','private') and date between today.d and today.d+30 and apply_status <> 'applied'
      union all
      select 3, '行前通知未發', to_char(date,'MM/DD'), date, name, case when date=today.d then '今天出發，行前通知還沒發' else '出發前 '||(date - today.d)||' 天，行前通知還沒發' end
      from t, today where status in ('waiting','private','reg') and registered>0 and date between today.d and today.d+14 and prenotice <> 'yes'
      union all
      select 4, '零報名', to_char(date,'MM/DD'), date, name, '出發前 '||(date - today.d)||' 天仍 0 人報名'
      from t, today where status='reg' and registered=0 and date between today.d and today.d+30
    ) a order by pri, sort_date
  ) q
$fn$;
revoke all on function public.dash_alerts() from public, anon;
revoke all on function public.dash_alerts() from authenticated;
grant execute on function public.dash_alerts() to service_role;

-- 未來 45 天行程
create or replace function public.dash_upcoming()
returns json
language sql
stable
security definer
set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d),
    t as (
      select id,
        nullif(data->>'date','')::date as date,
        nullif(data->>'dateEnd','')::date as date_end,
        data->>'name' as name,
        data->>'status' as status,
        case data->>'status' when 'reg' then '報名中' when 'waiting' then '已成團' when 'private' then '包團' when 'notFormed' then '未成團' when 'collapsed' then '倒團' when 'done' then '已出團' else data->>'status' end as status_label,
        coalesce(nullif(data->>'registered','')::int,0) as registered,
        coalesce(nullif(data->>'capacity','')::int,0) as capacity,
        nullif(data->>'deadline','')::date as deadline,
        coalesce(data->>'applyStatus','') as apply_status,
        coalesce(data->>'preNoticeDone','') as prenotice,
        coalesce(nullif(data->>'tripFee','')::numeric,0) as fee,
        coalesce(nullif(data->>'guideFee','')::numeric,0)+coalesce(nullif(data->>'lodgeCost','')::numeric,0)+coalesce(nullif(data->>'charterCost','')::numeric,0)+coalesce(nullif(data->>'shuttleCost','')::numeric,0)+coalesce(nullif(data->>'mealCost','')::numeric,0)+coalesce(nullif(data->>'insuranceCost','')::numeric,0) as cost,
        coalesce((select sum(nullif(e->>'totalCost','')::numeric) from jsonb_array_elements(case when jsonb_typeof(data->'equipment')='array' then data->'equipment' else '[]'::jsonb end) e),0) as equip,
        coalesce(nullif(data->'porter'->>'totalCost','')::numeric,0) as porter
      from trips)
    select id, to_char(date,'YYYY-MM-DD') as date, to_char(date_end,'YYYY-MM-DD') as date_end, name, status_label as status,
      registered, capacity, round(100.0*registered/nullif(capacity,0)) as fill_pct,
      to_char(deadline,'YYYY-MM-DD') as deadline,
      case when apply_status='applied' then '已申請' else '未申請' end as permit,
      case when prenotice='yes' then '已發' else '未發' end as notice,
      (date - today.d) as days_left
    from t, today where date between today.d and today.d+44 and status in ('reg','waiting','private') order by date, name
  ) q
$fn$;
revoke all on function public.dash_upcoming() from public, anon;
revoke all on function public.dash_upcoming() from authenticated;
grant execute on function public.dash_upcoming() to service_role;

-- 每月報名與名額
create or replace function public.dash_monthly()
returns json
language sql
stable
security definer
set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d),
    t as (
      select id,
        nullif(data->>'date','')::date as date,
        nullif(data->>'dateEnd','')::date as date_end,
        data->>'name' as name,
        data->>'status' as status,
        case data->>'status' when 'reg' then '報名中' when 'waiting' then '已成團' when 'private' then '包團' when 'notFormed' then '未成團' when 'collapsed' then '倒團' when 'done' then '已出團' else data->>'status' end as status_label,
        coalesce(nullif(data->>'registered','')::int,0) as registered,
        coalesce(nullif(data->>'capacity','')::int,0) as capacity,
        nullif(data->>'deadline','')::date as deadline,
        coalesce(data->>'applyStatus','') as apply_status,
        coalesce(data->>'preNoticeDone','') as prenotice,
        coalesce(nullif(data->>'tripFee','')::numeric,0) as fee,
        coalesce(nullif(data->>'guideFee','')::numeric,0)+coalesce(nullif(data->>'lodgeCost','')::numeric,0)+coalesce(nullif(data->>'charterCost','')::numeric,0)+coalesce(nullif(data->>'shuttleCost','')::numeric,0)+coalesce(nullif(data->>'mealCost','')::numeric,0)+coalesce(nullif(data->>'insuranceCost','')::numeric,0) as cost,
        coalesce((select sum(nullif(e->>'totalCost','')::numeric) from jsonb_array_elements(case when jsonb_typeof(data->'equipment')='array' then data->'equipment' else '[]'::jsonb end) e),0) as equip,
        coalesce(nullif(data->'porter'->>'totalCost','')::numeric,0) as porter
      from trips)
    select to_char(date_trunc('month',date),'YYYY-MM') as month,
      count(*)::int as sessions,
      count(*) filter (where status in ('waiting','private','done'))::int as formed,
      sum(registered)::int as registered,
      sum(capacity)::int as capacity
    from t where status <> 'collapsed' and date is not null group by 1 order by 1
  ) q
$fn$;
revoke all on function public.dash_monthly() from public, anon;
revoke all on function public.dash_monthly() from authenticated;
grant execute on function public.dash_monthly() to service_role;

-- 路線熱度
create or replace function public.dash_routes()
returns json
language sql
stable
security definer
set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d),
    t as (
      select id,
        nullif(data->>'date','')::date as date,
        nullif(data->>'dateEnd','')::date as date_end,
        data->>'name' as name,
        data->>'status' as status,
        case data->>'status' when 'reg' then '報名中' when 'waiting' then '已成團' when 'private' then '包團' when 'notFormed' then '未成團' when 'collapsed' then '倒團' when 'done' then '已出團' else data->>'status' end as status_label,
        coalesce(nullif(data->>'registered','')::int,0) as registered,
        coalesce(nullif(data->>'capacity','')::int,0) as capacity,
        nullif(data->>'deadline','')::date as deadline,
        coalesce(data->>'applyStatus','') as apply_status,
        coalesce(data->>'preNoticeDone','') as prenotice,
        coalesce(nullif(data->>'tripFee','')::numeric,0) as fee,
        coalesce(nullif(data->>'guideFee','')::numeric,0)+coalesce(nullif(data->>'lodgeCost','')::numeric,0)+coalesce(nullif(data->>'charterCost','')::numeric,0)+coalesce(nullif(data->>'shuttleCost','')::numeric,0)+coalesce(nullif(data->>'mealCost','')::numeric,0)+coalesce(nullif(data->>'insuranceCost','')::numeric,0) as cost,
        coalesce((select sum(nullif(e->>'totalCost','')::numeric) from jsonb_array_elements(case when jsonb_typeof(data->'equipment')='array' then data->'equipment' else '[]'::jsonb end) e),0) as equip,
        coalesce(nullif(data->'porter'->>'totalCost','')::numeric,0) as porter
      from trips)
    select name,
      count(*)::int as sessions,
      count(*) filter (where date >= today.d and status in ('reg','waiting','private'))::int as future_sessions,
      coalesce(sum(registered) filter (where date >= today.d and status in ('reg','waiting','private')),0)::int as future_registered,
      coalesce(sum(capacity) filter (where date >= today.d and status in ('reg','waiting','private')),0)::int as future_capacity,
      coalesce(sum(registered) filter (where status='done'),0)::int as done_people
    from t, today group by name order by future_registered desc, sessions desc
  ) q
$fn$;
revoke all on function public.dash_routes() from public, anon;
revoke all on function public.dash_routes() from authenticated;
grant execute on function public.dash_routes() to service_role;

-- 每團收支
create or replace function public.dash_finance()
returns json
language sql
stable
security definer
set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    with today as (select (now() at time zone 'Asia/Taipei')::date d),
    t as (
      select id,
        nullif(data->>'date','')::date as date,
        nullif(data->>'dateEnd','')::date as date_end,
        data->>'name' as name,
        data->>'status' as status,
        case data->>'status' when 'reg' then '報名中' when 'waiting' then '已成團' when 'private' then '包團' when 'notFormed' then '未成團' when 'collapsed' then '倒團' when 'done' then '已出團' else data->>'status' end as status_label,
        coalesce(nullif(data->>'registered','')::int,0) as registered,
        coalesce(nullif(data->>'capacity','')::int,0) as capacity,
        nullif(data->>'deadline','')::date as deadline,
        coalesce(data->>'applyStatus','') as apply_status,
        coalesce(data->>'preNoticeDone','') as prenotice,
        coalesce(nullif(data->>'tripFee','')::numeric,0) as fee,
        coalesce(nullif(data->>'guideFee','')::numeric,0)+coalesce(nullif(data->>'lodgeCost','')::numeric,0)+coalesce(nullif(data->>'charterCost','')::numeric,0)+coalesce(nullif(data->>'shuttleCost','')::numeric,0)+coalesce(nullif(data->>'mealCost','')::numeric,0)+coalesce(nullif(data->>'insuranceCost','')::numeric,0) as cost,
        coalesce((select sum(nullif(e->>'totalCost','')::numeric) from jsonb_array_elements(case when jsonb_typeof(data->'equipment')='array' then data->'equipment' else '[]'::jsonb end) e),0) as equip,
        coalesce(nullif(data->'porter'->>'totalCost','')::numeric,0) as porter
      from trips)
    select id, to_char(date,'YYYY-MM-DD') as date, name, status_label as status, registered,
      fee::int as fee, cost::int as cost, equip::int as equip, (fee - cost)::int as margin,
      round(100.0*(fee-cost)/nullif(fee,0),1) as margin_pct
    from t where fee > 0 order by date
  ) q
$fn$;
revoke all on function public.dash_finance() from public, anon;
revoke all on function public.dash_finance() from authenticated;
grant execute on function public.dash_finance() to service_role;

-- 許願池
create or replace function public.dash_wishes()
returns json
language sql
stable
security definer
set search_path = public
as $fn$
  select coalesce(json_agg(q), '[]'::json) from (
    select coalesce(m.name, w.custom_name, '其他') as mountain, count(*)::int as wishes, sum(w.party_size)::int as people
    from wishes w left join wish_mountains m on m.id = w.mountain_id group by 1 order by people desc, wishes desc
  ) q
$fn$;
revoke all on function public.dash_wishes() from public, anon;
revoke all on function public.dash_wishes() from authenticated;
grant execute on function public.dash_wishes() to service_role;
