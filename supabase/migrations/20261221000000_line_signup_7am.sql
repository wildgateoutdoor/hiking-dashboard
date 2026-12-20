-- LINE 報名新增日報改到每天 07:01（台灣時間）＝ 23:01 UTC（待辦提醒 07:00 之後）
-- 內容：前一天 00:00～23:59 新增；每月 1 號另附上個月月報（圓餅圖）
select cron.alter_job((select jobid from cron.job where jobname = 'line-signup-daily'), schedule := '1 23 * * *');
