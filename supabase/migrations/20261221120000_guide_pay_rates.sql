-- 嚮導費率：每位嚮導可以個別調整
-- pay_rates 是 null ＝ 跟著後台設定的預設費率（settings.guideRateDefaults）
-- 有值 ＝ 這位嚮導的個別費率，例：{"d0":1000,"hill_full":2500,"hill_half":2000,"high":3500,"high_carry":4500}
-- 只有後台（guide-api admin:*）讀寫；嚮導前台不會拿到這個欄位
alter table public.guides add column if not exists pay_rates jsonb;
