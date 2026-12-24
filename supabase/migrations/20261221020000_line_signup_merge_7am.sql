-- 報名日報併入每天 07:00 的待辦推播（line-remind { action:'cron' } 一次推播報名日報＋待辦，省 LINE 推播額度）
-- 拿掉獨立的 line-signup-daily 排程
select cron.unschedule(jobid) from cron.job where jobname = 'line-signup-daily';
