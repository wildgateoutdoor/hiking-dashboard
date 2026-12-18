/**
 * 入野門｜報名表 → 後台團務自動同步（集中版，只要裝一次）
 *
 * 到 https://script.google.com 建一個新專案，貼上這整份，設定步驟見 TRIP_SYNC_SETUP.md。
 *
 * 每天 07:50、18:00（台灣時間）自動執行：
 *   1. 找出報名資料夾裡所有「(回覆)」試算表（沒有回覆試算表的表單＝還沒有人報名，略過）
 *   2. 讀每份試算表的第一頁「表單回覆」，每一列依「出團日期」（有填的話）或「行程日期」分到後台對應的梯次
 *   3. 整列（或姓名）被刪除線槓掉的人＝取消，從該梯移除
 *   4. 更新後台：報名人數、裝備租借、代揹服務、餐食需求、出發地點、報名名單；報名名單連結空白時補上（已結束的梯次不更新）
 *
 * 雙向同步：團務列表按「轉團／待轉團／取消」時，寫回這份試算表
 *   轉團   → 那一列「出團日期」填新梯次的日期（例：2027/1/14-16）
 *   待轉團 → 「出團日期」填「2027?」（確定轉團、還沒決定哪一梯）
 *   取消   → 那一列加刪除線
 *   部署成「網頁應用程式」後是即時寫回；沒部署也會每 10 分鐘補寫一次。寫完會馬上重新同步那份試算表。
 *
 * 只送出填表時間、行程日期、姓名、出發地點、租借、代揹、葷素、不吃、過敏；身分證、電話、地址等個資不會送出。
 * 判斷「同一個人」用身分證（沒有就用護照號碼）：只在這裡算成一次性的代號（每次執行都換一把隨機鑰匙），
 * 送出去的只有代號，看不出原本的號碼，也無法和別次同步對照。
 */

const SYNC_KEY = '貼上同步金鑰';  // 和 Supabase secret TRIP_SYNC_KEY 相同

// 報名表單資料夾；要多同步其他資料夾，把 id 加進來
const FOLDER_IDS = ['11-aOeIW07zZ0-JaoAfIBvW7_Ed4-MOy6', '1179tJGVgcX-lPaF5aXE6Am6sjIerW8Hr', '1qtllDwJNPkks-QKxQ1i60MHmRznKqkih'];  // 包團、多日付費活動（山）、單日付費

// 暫時不同步的試算表（標題包含這些字就略過）；要開始同步就把它從清單刪掉
const SKIP = [];

const SYNC_URL = 'https://dygxochowbhmdftstgoz.supabase.co/functions/v1/trip-sync';
const WRITEBACK_API = 'https://dygxochowbhmdftstgoz.supabase.co/functions/v1/sheet-writeback';

// 依表頭關鍵字找欄位（欄位順序變了也沒關係）
const COLUMNS = {
  ts:      ['時間戳記'],
  tripDate:['出團日期'],   // 有填就以出團日期為準（換梯），沒有才看行程日期
  date:    ['行程日期'],
  name:    ['姓名'],
  equip:   ['租借'],
  porter:  ['代背', '代揹'],
  diet:    ['葷/素', '葷素'],
  avoid:   ['不能吃'],
  allergy: ['過敏'],
  start:   ['行程費用', '出發地點', '上車地點'],
};

// 身分證／護照號碼欄：只用來判斷同一個人，不會送出原始內容
const ID_COLUMNS = [['身分證', '身份證'], ['護照號碼']];
const RUN_SALT = Utilities.getUuid();   // 每次執行換一把，代號無法還原、也無法跨次比對
function personKey(v) {
  const s = String(v || '').replace(/\s+/g, '').toUpperCase();
  if (s.length < 5) return '';
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(s, RUN_SALT)).slice(0, 16);
}

// 表頭不一定在第一列：前 5 列裡找有「姓名」的那列
function headerRow(values) {
  return values.slice(0, 5).findIndex(function (r) {
    return r.some(function (c) { return String(c).indexOf('姓名') >= 0; });
  });
}

/** 讀第一頁「表單回覆」 */
function readResponses(ss) {
  const sh = ss.getSheets()[0];
  const range = sh.getDataRange();
  const values = range.getDisplayValues();
  const lines = range.getFontLines();   // 'line-through' = 刪除線
  const h = headerRow(values);
  if (h < 0) return [];
  const col = {};
  Object.keys(COLUMNS).forEach(function (k) {
    col[k] = values[h].findIndex(function (cell) {
      return COLUMNS[k].some(function (kw) { return String(cell).indexOf(kw) >= 0; });
    });
  });
  if (col.name < 0) return [];
  let idCol = -1;
  ID_COLUMNS.some(function (kws) {
    idCol = values[h].findIndex(function (cell) { return kws.some(function (kw) { return String(cell).indexOf(kw) >= 0; }); });
    return idCol >= 0;
  });
  // 行程日期可能有好幾欄（例：富士山 2天／3天／5天各一欄），取第一個有填的
  const dateCols = [];
  values[h].forEach(function (cell, j) { if (String(cell).indexOf('行程日期') >= 0) dateCols.push(j); });
  const rows = [];
  for (let i = h + 1; i < values.length; i++) {
    const r = values[i];
    if (!String(r[col.name]).trim()) continue;
    // 姓名被槓掉，或一半以上有內容的格子被槓掉 → 取消
    let filled = 0, struck = 0;
    r.forEach(function (c, j) { if (String(c).trim()) { filled++; if (lines[i][j] === 'line-through') struck++; } });
    const o = { row: i + 1, struck: lines[i][col.name] === 'line-through' || (filled > 0 && struck * 2 >= filled) };
    Object.keys(col).forEach(function (k) { o[k] = col[k] >= 0 ? String(r[col[k]]) : (k === 'diet' ? null : ''); });
    const dc = dateCols.find(function (j) { return String(r[j]).trim(); });
    if (dc !== undefined) o.date = String(r[dc]);
    if (idCol >= 0) o.pid = personKey(r[idCol]);
    rows.push(o);
  }
  return rows;
}

/** 資料夾裡所有回覆試算表（名稱有 ❌ 的停用表單不讀） */
function responseSheets() {
  const out = [];
  FOLDER_IDS.forEach(function (fid) {
    const it = DriveApp.getFolderById(fid).getFilesByType(MimeType.GOOGLE_SHEETS);
    while (it.hasNext()) {
      const f = it.next();
      const name = f.getName();
      if (name.indexOf('回覆') < 0 || name.indexOf('❌') >= 0) continue;
      if (SKIP.some(function (w) { return name.indexOf(w) >= 0; })) continue;
      out.push(f);
    }
  });
  return out;
}

/** 同步一份試算表到後台 */
function syncSheet(ss, dryRun) {
  const res = UrlFetchApp.fetch(SYNC_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-sync-key': SYNC_KEY },
    payload: JSON.stringify({ source: ss.getName(), url: ss.getUrl(), rows: readResponses(ss), dryRun: !!dryRun }),
    muteHttpExceptions: true,
  });
  Logger.log('【' + ss.getName() + '】' + res.getResponseCode() + ' ' + res.getContentText());
}

function syncAll(dryRun) {
  responseSheets().forEach(function (f) {
    try {
      syncSheet(SpreadsheetApp.openById(f.getId()), dryRun);
    } catch (e) {
      Logger.log('【' + f.getName() + '】讀取失敗：' + e);   // 一份失敗不影響其他份
    }
  });
}

/** 先試跑：只看結果、不寫入後台 */
function testSync() { syncAll(true); }

/** 立即同步一次 */
function runSync() { syncAll(false); }

// ───────── 雙向同步：團務列表 → 試算表 ─────────

const clean_ = function (v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); };

/** 把團務列表的動作寫進試算表；回傳 [{id, ok, error}] */
function applyOps(ops) {
  const results = [], touched = {};
  const bySheet = {};
  ops.forEach(function (op) { (bySheet[op.sheet_id] = bySheet[op.sheet_id] || []).push(op); });
  Object.keys(bySheet).forEach(function (sid) {
    let ss, sh, values, lines, h, nameCol, dateCol;
    try {
      ss = SpreadsheetApp.openById(sid);
      sh = ss.getSheets()[0];
      const range = sh.getDataRange();
      values = range.getDisplayValues();
      lines = range.getFontLines();
      h = headerRow(values);
      if (h < 0) throw new Error('第一頁找不到「姓名」欄');
      nameCol = values[h].findIndex(function (c) { return String(c).indexOf('姓名') >= 0; });
      dateCol = values[h].findIndex(function (c) { return String(c).indexOf('出團日期') >= 0; });
    } catch (e) {
      bySheet[sid].forEach(function (op) { results.push({ id: op.id, ok: false, error: '打不開試算表：' + e.message }); });
      return;
    }
    bySheet[sid].forEach(function (op) {
      try {
        const name = clean_(op.name);
        // 先看同步時記下的那一列；被移動過就用姓名找（只找沒被槓掉的；同名好幾列就不猜）
        let row = 0;
        const r0 = Number(op.row_no) - 1;
        if (r0 > h && values[r0] && clean_(values[r0][nameCol]) === name) row = r0;
        if (!row) {
          const hits = [];
          for (let i = h + 1; i < values.length; i++) {
            if (clean_(values[i][nameCol]) === name && lines[i][nameCol] !== 'line-through') hits.push(i);
          }
          if (hits.length === 1) row = hits[0];
          else throw new Error(hits.length ? '有 ' + hits.length + ' 列都叫「' + name + '」，請手動修改' : '找不到「' + name + '」這一列');
        }
        if (op.op === 'cancel') {
          sh.getRange(row + 1, 1, 1, sh.getLastColumn()).setFontLine('line-through');
        } else {
          if (dateCol < 0) throw new Error('這份試算表沒有「出團日期」欄，請先新增');
          sh.getRange(row + 1, dateCol + 1).setNumberFormat('@').setValue(String(op.value));
        }
        touched[sid] = ss;
        results.push({ id: op.id, ok: true });
      } catch (e) {
        results.push({ id: op.id, ok: false, error: e.message });
      }
    });
  });
  SpreadsheetApp.flush();
  // 回報結果，再重新同步改過的試算表（後台名單、人數、租借、餐食跟著更新）
  UrlFetchApp.fetch(WRITEBACK_API, {
    method: 'post', contentType: 'application/json', headers: { 'x-sync-key': SYNC_KEY },
    payload: JSON.stringify({ action: 'done', results: results }), muteHttpExceptions: true,
  });
  Object.keys(touched).forEach(function (sid) {
    try { syncSheet(touched[sid], false); } catch (e) { Logger.log('重新同步失敗：' + e); }
  });
  return results;
}

/** 網頁應用程式：團務列表按下按鈕時，後台馬上呼叫這裡寫回試算表 */
function doPost(e) {
  let body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) {}
  if (body.key !== SYNC_KEY) {
    return ContentService.createTextOutput(JSON.stringify({ error: 'unauthorized' })).setMimeType(ContentService.MimeType.JSON);
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const results = applyOps(body.ops || []);
    return ContentService.createTextOutput(JSON.stringify({ ok: true, results: results })).setMimeType(ContentService.MimeType.JSON);
  } finally { lock.releaseLock(); }
}

/** 每 10 分鐘：補寫還沒寫回的動作（網頁應用程式沒部署、或當時沒連上） */
function processPending() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    const res = UrlFetchApp.fetch(WRITEBACK_API, {
      method: 'post', contentType: 'application/json', headers: { 'x-sync-key': SYNC_KEY },
      payload: JSON.stringify({ action: 'pending' }), muteHttpExceptions: true,
    });
    const ops = (JSON.parse(res.getContentText() || '{}').ops) || [];
    if (ops.length) Logger.log(JSON.stringify(applyOps(ops)));
  } finally { lock.releaseLock(); }
}

/** 執行一次就好：之後每天 07:50、18:00（台灣時間）自動同步，每 10 分鐘補寫團務列表的變更 */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['runSync', 'processPending'].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runSync').timeBased().everyDays(1).atHour(7).nearMinute(50).inTimezone('Asia/Taipei').create();
  ScriptApp.newTrigger('runSync').timeBased().everyDays(1).atHour(18).nearMinute(0).inTimezone('Asia/Taipei').create();
  ScriptApp.newTrigger('processPending').timeBased().everyMinutes(10).create();
  runSync();
}
