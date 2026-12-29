---
name: trip-sync
description: 入野門報名表 → 後台團務同步。使用者說「更新團務」「更新報名資料／人數」「同步報名表」「把報名表更新到團務系統」，或要調整報名表同步規則（哪些欄位、怎麼分梯、刪除線、出團日期…）時使用。規則同時寫在 supabase/functions/trip-sync（每 10 分鐘同步有新報名的試算表、每天 06:50 全部重新同步）；手動更新必須用這個 skill 的腳本跑「同一份」後端程式，不要另寫一套邏輯。
---

# 入野門報名表 → 團務同步

## 資料來源

- 報名表單資料夾（三個都要讀）：
  - 包團：`11-aOeIW07zZ0-JaoAfIBvW7_Ed4-MOy6`（每團一份表單，標題帶日期，例：`入野門包團2026.12.12~13-阿里山眠月線2天1夜報名表 (回覆)`）
  - 多日付費活動（山）：`1179tJGVgcX-lPaF5aXE6Am6sjIerW8Hr`
  - 單日付費：`1qtllDwJNPkks-QKxQ1i60MHmRznKqkih`
  - 讀資料夾裡所有標題含「回覆」的試算表；標題有 ❌ 的停用表單不讀。
  - **只有表單、沒有回覆試算表＝還沒有人報名**，略過。
- 每份試算表只讀**第一頁「表單回覆」**（不是日期分頁）。表頭在前 5 列裡有「姓名」的那列。
- 後台：Supabase 專案 `dygxochowbhmdftstgoz` 的 `trips` 表（`data` jsonb）。

## 梯次來源：表單的「行程日期」選項（每次更新都要先做）

**已自動化**：Apps Script（`apps-script/trip-sync-all.gs` 的 `syncForms`，執行過 `enableFormSync` 後每小時）會把表單選項送到 trip-sync（`{form:{title,options}}`），後台沒有的梯次自動新增，報名截止的日期從表單移除。手動更新時仍照下面步驟核對。

回覆 Excel 只有「已經有人報名」的梯次；**完整的梯次清單在 Google 表單的「行程日期」選擇題**。還沒人報名的日期，只看 Excel 會漏掉。

- 讀三個資料夾裡的**表單**（mimeType 是 Google Forms）。**標題開頭有 ❌ 的表單不用看**（停用的表單）。
- 一般表單：用 WebFetch 讀公開作答頁 `https://docs.google.com/forms/d/<表單檔案 id>/viewform`，取出標題含「行程日期」的選擇題的所有選項（可能有好幾題，例：富士山每種天數一題）。
  - **選項開頭有 ❌ 的略過**（例：`❌（路斷封閉至1/7）北大武｜2026/12/25-27`）。「其他」選項略過。
  - 表單要登入才看得到（例：2027 富士山回 401）→ 回報，不要猜日期。
- 包團表單：日期就在標題（例：`入野門包團2027.2.20-21-…`），不用打開；後台沒有對應的包團梯次 → 同步回覆試算表時會**自動新增**（見規則 0），只要回報新增了哪一團。
- 把選項整理成 `forms.json`：`[{"title": "表單標題", "options": ["…", …]}]`，執行
  `node --experimental-strip-types .claude/skills/trip-sync/scripts/form_dates.ts forms.json trips.json settings.json new_trips.sql`
  （settings.json 要包含 `deadlineRules`）。腳本用和同步相同的對梯次規則；選項寫「(交通天12/24)」的（玉山、雪山），梯次從交通天開始，並標 `transport: true`（後台日期顯示成「12/25-12/26（交通日：12/24）」）。
- 後台沒有的梯次 → 執行 `new_trips.sql` 新增：名稱用後台既有的路線名稱（沒有就用選項「｜」前的名稱）、狀態「報名中」、滿團 8 人（富士山 24 人）、報名截止照「團務規則設定 → 報名截止」的規則算、住宿依天數留空白欄。已經過去的日期不補。
- 回報新增了哪些梯次，提醒使用者確認滿團人數。

## 規則（每次更新都照這套）

0. **包團報名表**（標題有「包團＋日期」）：日期與路線都從標題來，整份表的人都算進那一團（不看每列的行程日期）。**只寫入包團梯次**（名稱後面有「（包團）」、或 `private: true`；舊資料是狀態 `private`）；對到的梯次不是包團（例：同日期的一般團）→ 不寫，回報請使用者確認（編輯活動勾「包團」後下次就會更新）。後台完全沒有這一團 → **自動新增**一梯包團（名稱＝後台既有路線名稱＋「（包團）」、`private: true`、狀態等待出團、滿團 8 人（富士山 24 人）、報名截止照規則；同路線有交通日設定就沿用 `transport`），回報新增了哪一團。標題日期已過 → 略過。
   **一般報名表不寫入包團梯次**，兩邊不會互相覆蓋。
1. **分梯日期**（一般報名表）：
   - 該列有填「**出團日期**」欄，而且看得出日期 → **以出團日期為準**（客服換梯後改的）。
   - 出團日期空白或看不出日期（例：`0`、`2027???`）→ 用「**行程日期**」（客人報名時選的）。行程日期有好幾欄（例：富士山 2天／3天／5天各一欄）就取第一個有填的。
   - 出團日期寫「**年份＋問號**」（例：`2027?`）＝**待處理**（要延期、還沒決定哪一梯；舊稱待轉團）：不算進任何梯次的人數；列在原本報名那一梯（已結束就列在同路線下一梯）的 `transferPending`，團務列表「編輯活動」看得到。
   - 出團日期已經是過去的日期 → 已出團，略過。
   - 出團日期是未來但對不到梯次（多半是打錯，例：`2027/12/31` 應為 2026）→ 先用行程日期，並在該梯「⚠️ 需要手動確認」提醒。
   - 沒寫年份 → 用「時間戳記」（填表時間）推算：出發日不會早於填表日。
2. **路線**：行程日期「｜」前的名稱（例：`富士山5天4夜｜…`）完全對到後台活動名稱就用它；否則用試算表標題（去掉「入野門-」「N天N夜」「報名表」「(回覆)」等，例：阿里山眠月線 → 後台名稱被包含在標題裡的「眠月線」）。比對時忽略空白、＋、＆、表情符號。
3. **對梯次**（日期有寫起訖時，例 `12/26-27`，起訖都會用到）：
   1. 起訖日完全相同的梯次。
   2. 同一天**結束**、且涵蓋開始日的梯次（玉山表單寫的是登山日：`12/25-26` → 12/24～26 那梯，`12/26-27` → 12/25～27 那梯）。
   3. 同一天出發的梯次。
   4. 日期範圍涵蓋開始日的唯一一梯；有好幾梯時，再看哪一梯也涵蓋結束日。
4. **刪除線＝取消**：姓名被槓掉，或那列一半以上有內容的格子被槓掉 → 不算這個人。
5. **人數**：同一梯「同一個人」只算一次（取最後一筆，重填表單）。**同一個人＝身分證相同**（沒有身分證欄就用護照號碼）；那一列沒有身分證／護照才用姓名判斷。所以同名不同身分證＝兩個人，身分證相同但姓名打錯＝同一人。姓名 `test`／`測試` 不算。
6. **已結束的梯次不更新**。之前從同一份報名表同步過、這次沒人選的梯次（全部換梯或槓掉）→ 歸零。
7. **更新的欄位**（其他欄位一律不動）：
   - `registered` 報名人數
   - `equipRenters`／`equipment` 裝備租借：依後台「裝備費用」比對品項；名稱互相包含也算（睡袋→羽絨睡袋、蛋殼睡墊→睡墊）。報名表來的標 `src:"sheet"`；後台手動加、且不在報名表的人保留。
   - `porterBuyers`／`porter` 代揹：「代背4公斤*2天」→ 4kg × 2 天；沒寫天數用行程天數；依「代揹費用」計價。
   - `diet` 餐食需求：葷／素人數、「不能吃什麼」、「過敏」。「無」「都吃」「都有」「不需要」「不需」「無特殊需求」「應該沒有」等視為沒有。有「肉」的算葷；「牛肉」「雞肉」這類主餐選擇照樣列在備註（訂餐用）。沒有葷素欄（一日行程）就只列不吃、過敏。
   - `startPoints` 出發地點：「行程費用」那題（上車地點）照原文分組，各地人數與名單；表單沒有這題就不記錄。
   - `excelLink` 報名名單連結：空白時補上這份回覆試算表的網址，手動填過的不覆蓋。
   - `sheetSync` 同步時間、來源、看不懂要人工確認的內容（`warnings`）。
   - `members` 報名名單（姓名、試算表第幾列 `row`、試算表 id `sheet`）、`transferPending` 待處理名單：團務列表寫回試算表時用。
   - `memberNotes` 成員備註：報名表「備註」欄有寫東西的人（`[{name, note}]`）；出團表 Word 的「成員備註」會連同飲食禁忌、過敏一起帶入。
8. **個資**：只讀時間戳記、出團日期、行程日期、姓名、出發地點、租借、代揹、葷素、不吃、過敏。電話、地址等不讀、不送、不印出來。
   身分證／護照號碼只在 `readxl.py`（或 Apps Script）裡當場算成一次性代號 `pid`（HMAC，每次執行換一把隨機鑰匙）用來判斷同一人；**原始號碼不輸出、不印出、不寫進後台**，代號無法還原、也無法跨次比對。不要另外寫程式讀這兩欄。

## 手動更新步驟

0. **先補梯次**：照上面「梯次來源：表單的行程日期選項」做完，再同步報名資料（新梯次建好後，報名的人才對得到）。
1. **列出試算表**：Google Drive `search_files`，三個資料夾各查一次（`parentId = '<資料夾 id>'`），挑出標題含「回覆」、沒有 ❌ 的試算表。
2. **下載**：每份用 `download_file_content`，`exportMimeType` = `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`（要 xlsx 才讀得到刪除線）。工具會回報存檔路徑。
3. **寫 manifest**（scratchpad）：`[{"title": "試算表標題", "id": "檔案 id", "file": "下載的 xlsx 路徑"}, …]`
4. **解析**：`python3 -I .claude/skills/trip-sync/scripts/readxl.py manifest.json > sheets.json`
5. **取後台現況**（只取同步需要的欄位；手動加的租借者／代揹才需要，報名表來的會重算）：
   ```sql
   select json_agg(json_build_object('id',id,'data',jsonb_strip_nulls(jsonb_build_object(
     'name',data->'name','date',data->'date','dateEnd',data->'dateEnd','status',data->'status','transport',data->'transport','registered',data->'registered','excelLink',data->'excelLink',
     'sheetSync',case when data ? 'sheetSync' then jsonb_build_object('source',data->'sheetSync'->'source') end,
     'equipRenters',(select jsonb_agg(r) from jsonb_array_elements(case when jsonb_typeof(data->'equipRenters')='array' then data->'equipRenters' else '[]' end) r where r->>'src' is distinct from 'sheet'),
     'porterBuyers',(select jsonb_agg(b) from jsonb_array_elements(case when jsonb_typeof(data->'porterBuyers')='array' then data->'porterBuyers' else '[]' end) b where b->>'src' is distinct from 'sheet')))))
   from trips where coalesce(data->>'dateEnd', data->>'date') >= to_char(now() at time zone 'Asia/Taipei','YYYY-MM-DD');
   ```
   存成 `trips.json`；`settings` 表 `equipPricing`、`porterPricing`、`deadlineRules` 存成 `settings.json`（`[{key,data}]`）。
6. **計算**：`node --experimental-strip-types .claude/skills/trip-sync/scripts/compute.ts sheets.json trips.json settings.json update.sql`
   - 用的是 `supabase/functions/trip-sync/index.ts` 本身，規則和自動同步完全一致。
   - 會印出每梯「人數 舊 → 新」、租借、代揹、警告、對不到的列。
7. **檢查再寫入**（使用者在線時）：人數變化大的（例如差很多、整梯歸零）先跟使用者確認；有測試資料、打錯的日期要提出來。沒問題就用 `execute_sql` 執行**整份** `update.sql`（人數沒變的梯次也要寫，這樣後台「已從報名表同步（時間）」才會顯示最後一次檢查的時間），再查一次人數確認。
   **排程自動執行時（沒人在線）**：**一律寫入整份 `update.sql`**（含自動新增的包團、沒變的梯次也寫，更新同步時間），不要因為人數大減或讀不到資料就跳過。
   但在回報裡標出來請使用者看一下：人數比後台少一半以上（且後台原本 ≥ 3 人）、整份試算表讀不到任何列、對不到梯次的列很多。
8. **回報**：列出有變動的梯次（舊 → 新）、被槓掉移除的人數、需要手動確認的項目。

## 雙向同步（團務列表 → 試算表）

團務列表「編輯活動 → 參加者名單」的按鈕會直接改回覆試算表（Edge Function `sheet-writeback` 記到 `sheet_ops` 表，Apps Script 寫入）：
- **延期** → 那一列「出團日期」填新梯次日期（`2027/1/14-16`；跨月 `2027/1/30-2/1`）。
- **待處理** → 「出團日期」填 `2027?`。
- 轉到別的活動（不同路線）不用按鈕：直接在試算表改出團日期。
- **取消／退費** → 那一列加刪除線。
- 找列：先看同步時記下的列號且姓名相同；不同就找同名、沒被槓掉的唯一一列；同名好幾列或找不到 → 不改，後台顯示「⚠️ 寫回失敗」。
- 寫完 Apps Script 會馬上重新同步那份試算表。不在報名表的人（手動加的）只改後台。
- 手動同步時不用管寫回；但看到 `sheet_ops` 有 `pending` 很久沒寫，代表 Apps Script 沒在跑，要提醒使用者。

## 改規則時

規則只寫在 `supabase/functions/trip-sync/index.ts`（後端）＋ `apps-script/trip-sync-all.gs`（讀哪些欄位）。改完要：
1. 部署 Edge Function `trip-sync`（`verify_jwt: false`）。
2. 更新本檔「規則」與 `TRIP_SYNC_SETUP.md`。
3. 開 PR 並合併上線（使用者要求：不要漏掉 merge）。
4. 如果 Apps Script 有改，提醒使用者重新複製貼上 `apps-script/trip-sync-all.gs`。
