# 入野門戰情室

後台「戰情室 → 入野門戰情室」分頁。數字只在資料庫算一次，任何網站都讀同一份。

```
trips / members / member_accounts / wishes
   └─ dash_trips()（共用）→ dash_kpi / dash_alerts / dash_upcoming / dash_monthly / dash_routes / dash_finance / dash_wishes
        └─ edge function dash-api（驗證戰情室密碼，x-dash-pw）
             └─ index.html 戰情室分頁（每 5 分鐘自動更新）
```

## 權限
- `dash_*` 只開放給 `service_role`。匿名（anon）與會員登入（authenticated）都不能直接呼叫，
  因為會員用 Google 登入後也是 authenticated，不能讓會員讀到財務資料。
- 戰情室密碼和後台登入密碼是分開的。密碼以 bcrypt 雜湊存在 `dash_settings`（RLS 開啟、沒有 policy），不寫進 repo。
- 前端只拿到彙總數字，沒有姓名、電話、email。

## 更換戰情室密碼
在 Supabase SQL editor 執行：
```sql
insert into public.dash_settings(key,value) values ('pw_hash', extensions.crypt('新密碼', extensions.gen_salt('bf',10)))
on conflict (key) do update set value=excluded.value, updated_at=now();
```
換完後，已登入的人下次更新會被要求重新輸入。

## 狀態怎麼算
| 代碼 | 名稱 | 戰情室 |
|---|---|---|
| reg | 報名中 | 未來場次、填滿率 |
| waiting / private / apply / full | 已成團 / 包團 / 申請中 / 已滿團 | 未來場次、填滿率、已成團待出發 |
| notFormed | 未成團 | 只算未成團數 |
| done | 已出團 | 已出團、人次 |
| collapsed | 倒團 | 排除 |

要改算法：改 `supabase/migrations` 裡的 `dash_*` 函式（新增一個 migration），所有顯示戰情室的地方會同時更新。

## 放到其他網站
不要嵌在公開網站。要在別處顯示，就呼叫同一支 `dash-api`（帶 `x-dash-pw`），或用連結開後台的戰情室分頁。
