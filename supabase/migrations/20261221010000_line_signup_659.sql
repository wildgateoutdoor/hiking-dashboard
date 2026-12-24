-- LINE 報名新增日報改到每天 06:59（台灣時間）＝ 22:59 UTC
select cron.alter_job((select jobid from cron.job where jobname = 'line-signup-daily'), schedule := '59 22 * * *');
