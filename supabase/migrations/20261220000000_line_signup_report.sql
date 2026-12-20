-- LINE 報名日報：每天 21:00（台灣時間）＝ 13:00 UTC 呼叫 line-remind { action:'cron_signup' }
select cron.unschedule(jobid) from cron.job where jobname = 'line-signup-daily';
select cron.schedule(
  'line-signup-daily',
  '0 13 * * *',
  $$
  select net.http_post(
    url := 'https://dygxochowbhmdftstgoz.supabase.co/functions/v1/line-remind',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-key', (select cron_key from public.line_remind_config where id = 1)
    ),
    body := '{"action":"cron_signup"}'::jsonb,
    timeout_milliseconds := 30000
  );
  $$
);
