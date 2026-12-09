# 嚮導管理（嚮導專區＋後台）

| 頁面 | 給誰 | 說明 |
|---|---|---|
| `guide.html`（https://admin.wildgateoutdoor.com/guide.html） | 嚮導（手機版） | Google 登入；看排班並回覆、標記可出團日期、代墊費用報帳、填基本資料與證照 |
| `index.html` →「嚮導管理」 | 內部 | 排班、報帳審核、嚮導名單與證照 |

資料放在 Supabase 的 `guides`、`guide_certs`、`guide_availability`、`guide_shifts`、`guide_claims`、`guide_claim_items`，
都開啟 RLS 且沒有開放 anon；單據與證照照片放在**私有** bucket `guide-files`。所有讀寫都經過 Edge Function `guide-api`：

- 嚮導：Google 登入後，伺服器用登入的 Email 找嚮導，只拿得到自己的資料；Email 不在嚮導名單或已停用就進不來
- 後台：用後台登入密碼驗證（和會員管理、許願池相同）
- 照片：上傳和檢視都用 guide-api 發的短時效連結（檢視連結 1 小時失效），網址外流也看不到別人的單據

## 功能

### 嚮導名單・證照
- 後台先用嚮導的 **Gmail** 新增嚮導（姓名、等級），再把「嚮導專區」連結傳給嚮導
- 嚮導登入後自己填：手機、生日、身分證字號、地址、緊急聯絡人、匯款帳戶、證照（名稱、證號、發證單位、發證日、到期日、照片）
- 後台也可以修改所有欄位，另有「等級」「啟用／停用」「後台備註（嚮導看不到）」
- 證照 **60 天內到期**或**已過期**，後台名單上方會提醒；嚮導專區也會標示
- 有報帳紀錄的嚮導不能刪除（保留帳務），請改成「停用」

### 排班
- 嚮導在嚮導專區點日期標記「可以／不行」
- 後台「排班」依月份列出團務列表的活動，每團可加多位嚮導（領隊／協作／實習）。
  加嚮導時，標「可以」的嚮導排在前面，有問題的會標 ⚠️：那幾天標了不行、**撞團**（同時段排了別團）、**證照在出團前到期**
- 嚮導在嚮導專區看到排班（含集合地點／時間、出團提醒、同團嚮導電話），按「可以出團」或「無法出團」（需填原因，會寄信通知）
- 排班變動後，團務列表的「嚮導」欄位會自動改成排班的嚮導名字（領隊在前、不含無法出團的）
- 下方「可出團日期總表」：每位嚮導每天可以／不行／已排班，最下面一列是當天還有空的人數

### 代墊費用報帳
1. 嚮導選擇是**哪一團**（自己排過的團排在最前面，也可以選「不屬於特定團」）
2. 逐筆填費用：類別（交通、餐費、住宿、門票／入園、裝備、雜支、其他）、日期、說明、金額、**單據照片**（可多張，手機直接拍照，自動壓縮）
3. 填匯款帳戶（會帶入嚮導資料裡的帳戶，可勾選「存成我的匯款帳戶」）→ 送出，寄信通知內部信箱

後台「報帳審核」流程：**待審核 → 已核准 → 已付款**
- 待審核：核准，或**退回**（要填原因，嚮導會看到，可修改後重新送出）
- 已核准：標記已付款（付款日期、備註如匯款末五碼）；可勾選多張**一次標記已付款**
- 已付款後嚮導專區會顯示付款日期；記錯可「取消付款紀錄」回到已核准
- 待審核、已退回的報帳單嚮導可以修改或撤回；核准後就不能改
- 「匯出 CSV」會依目前篩選匯出每一筆費用（含匯款帳戶），方便對帳或做批次匯款
- 金額一律是整數元（資料庫 `numeric(12,0)`），合計在伺服器重新計算，不採用前端送來的數字

## 1. 建立資料表（需要執行）

套用 `supabase/migrations/20261209000000_guides.sql`（資料表＋私有 bucket `guide-files`）：

```bash
supabase db push
```

或把檔案內容貼到 Supabase SQL editor 執行。

## 2. 部署 Edge Function（需要執行）

```bash
supabase functions deploy guide-api --no-verify-jwt
```

## 3. Google 登入設定（需要做）

嚮導專區和許願池用同一個 Google OAuth 用戶端。到 [Google Cloud Console](https://console.cloud.google.com/) →「API 和服務」→「憑證」→ 那個 OAuth 用戶端：

- **已授權的 JavaScript 來源**加入：`https://admin.wildgateoutdoor.com`
- **已授權的重新導向 URI**加入：`https://dygxochowbhmdftstgoz.supabase.co/functions/v1/guide-api`

（登入用「跳轉模式」：手機上彈出視窗常常回不來，所以登入後 Google 會把結果送到 guide-api，確認後再轉回嚮導專區。）

> Google 不允許在 LINE、FB、IG 內建瀏覽器登入。從 LINE 點開會自動改用手機瀏覽器；其他 App 會提示「用瀏覽器開啟」。

## 4. 寄信通知（選填）

和許願池共用 `RESEND_API_KEY`、`NOTIFY_EMAIL`（見 WISH_SETUP.md）。設定好之後：

- 嚮導送出（或修改後重新送出）報帳單 → 寄信到內部信箱
- 嚮導回覆「無法出團」→ 寄信到內部信箱

後台「報帳審核」上方可以「寄測試信」。

## 其他設定（選填，Supabase Edge Function secrets）

| 名稱 | 預設 | 說明 |
|---|---|---|
| `GUIDE_SITE` | `https://admin.wildgateoutdoor.com/guide.html` | 嚮導專區網址（Google 登入後轉回這裡；改網址時第 3 步的 JavaScript 來源也要改） |
| `GUIDE_MAIL_FROM` | 同 `MAIL_FROM` | 報帳通知信的寄件者 |
| `ADMIN_PW_HASH` | 與團務系統相同 | 後台密碼的 SHA-256 |
| `GOOGLE_CLIENT_ID` | 與許願池相同 | Google 登入的 OAuth 用戶端 ID |

## 要改的話

- 費用類別：`supabase/functions/guide-api/index.ts` 的 `CLAIM_CATEGORIES`（前後台都從 API 讀，不用改 HTML）
- 證照名稱的建議選項：`guide.html` 的 `CERT_NAMES`
- 證照提醒天數：`guide.html` 與 `index.html` 裡的 `60`
