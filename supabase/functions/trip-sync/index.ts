// 報名表 → 團務自動同步（Supabase Edge Function）
//
// 集中版 Apps Script（apps-script/trip-sync-all.gs）每 10 分鐘（有新報名的試算表）與每天 06:50 讀取報名資料夾裡每份回覆試算表的
// 第一頁「表單回覆」，把每一列（含選的行程日期、是否被刪除線槓掉）POST 到這裡，這裡依行程日期分到各梯，更新後台 trips：
//   - 報名人數 registered
//   - 裝備租借 equipRenters / equipment（依後台「裝備費用」設定比對品項與單價）
//   - 代揹服務 porterBuyers / porter（依後台「代揹費用」設定計價）
//   - 餐食需求 diet（葷素人數、不吃的東西、過敏）
//   - 出發地點 startPoints（「行程費用」那題選的上車地點：各地人數與名單）
//   - 報名名單連結 excelLink（空白時補上這份回覆試算表的網址）
//   - 同步紀錄 sheetSync（時間、來源、無法辨識的內容）
//   - 報名名單 members（每個人在試算表第幾列）、待轉團 transferPending（出團日期寫「2027?」的人，不算人數）
//     → 團務列表按「轉團／待轉團／取消」時用來寫回試算表（sheet-writeback）
//   - 報名時間 signupDates（每人第一次填表的時間「YYYY-MM-DD HH:MM」，沒有姓名；LINE 每天 07:00 的報名統計用）
//   - 成員備註 memberNotes（報名表「備註」欄有寫東西的人；出團表 Word 的「成員備註」會帶入）
//   - 包團報名表在後台找不到梯次 → 自動新增一梯，名稱後面加「（包團）」、private: true（第一天是交通日的路線會沿用 transport 設定）
//
// 沒有「行程日期」的表單：讀「參與活動」，選項裡寫了後台路線名稱就對那條路線；「兩個活動都參加」算進 formSource＝這份報名表的每一梯
//
// 另一種呼叫：{ form: { title, options } }（Apps Script 讀 Google 表單「行程日期」選項送來）
//   → 後台沒有的梯次自動新增（狀態報名中、滿團 8 人（富士山 24 人）、報名截止照規則）；
//     回傳每個選項對到的梯次，該下架的選項 remove: true，Apps Script 會把它從表單移除：
//       要抽籤的路線（「申請規則」有規則、不是免申請）：抽籤日（＝申請截止日）的隔天
//       不用抽籤的路線：活動當天 0:00（台灣時間）
//   選項開頭有 ❌ 的、「其他」、包團表單都不處理。
//
// 只送姓名與上面這些欄位，身分證、電話、地址等個資不會傳過來。
// 梯次日期：有填「出團日期」（客服換梯後改的）就以它為準，沒有才看「行程日期」（客人報名時選的）。
// 被槓掉的列視為取消，不算人數；同一梯「同一個人」只算一次（取最後一筆）：
//   判斷同一人用身分證／護照號碼算出的一次性代號 pid（Apps Script／readxl.py 每次執行換一把鑰匙，原始號碼不會傳過來）；
//   該列沒有 pid（表單沒有身分證欄或沒填）才用姓名。
// 後台手動新增的租借者／代揹購買者（不在報名表裡的人）會保留。已結束的梯次不更新。
//
// 驗證：header x-sync-key 必須等於 secret TRIP_SYNC_KEY。
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 由 Supabase 自動提供。

import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

type Row = { pid?: string; note?: string; name?: string; equip?: string; porter?: string; diet?: string | null; avoid?: string; allergy?: string;
  date?: string; tripDate?: string; ts?: string; struck?: boolean; start?: string; row?: number };
type Trip = Record<string, any> & { id: string; name: string; date: string; dateEnd?: string };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const clean = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
// 「無」「不挑食」「沒有」之類視為空白
const NONE_WORD = /^(無|无|沒有|没有|都有|自備|不需要|不需|不必|不用|不挑食|都可以?|都行|都吃|全吃|什麼都吃|皆可|略|無特殊需求|無特別需求|應該沒有|none|no|n\/?a|x|-|—)$/i;
// 整段都是「無」「都吃」「都可以 不挑食」這類字眼
const isNone = (v: string) => v.split(/[\s,，、;；]+/).map((w) => w.replace(/[～~!！。.]+$/, "")).filter(Boolean).every((w) => NONE_WORD.test(w));
const NONE = { test: (v: string) => isNone(clean(v)) };
const meaningful = (v: unknown) => { const s = clean(v); return s && !isNone(s) ? s : ""; };
// 測試用的報名（姓名 test／測試）不算
const isTestName = (n: string) => /^(test|測試|测试)\d*$/i.test(clean(n));

// 出團日期寫「2027?」＝確定要轉團、還沒決定轉到哪一梯（待轉團）：不算進任何梯次的人數
const PENDING = /^(\d{4})\s*[?？]+$/;
const pendingYear = (v: unknown) => clean(v).match(PENDING)?.[1] || null;
const sheetIdOf = (url: unknown) => clean(url).match(/\/d\/([\w-]{20,})/)?.[1] || "";

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const todayTW = () => ymd(new Date(Date.now() + 8 * 3600000));
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

// 名稱比對時忽略空白、「+」「＆」「&」、表情符號
const norm = (v: unknown) => clean(v).replace(/[\s+＋&＆、・|｜🌸-🫶\u2600-\u27BF\uFE0F]/gu, "");

// 包團：名稱後面是「（包團）」、或 private: true（舊資料：狀態 private）
const PRIVATE_SUFFIX = "（包團）";
const baseName = (n: unknown) => clean(n).replace(/\s*[（(]包團[)）]\s*$/, "");
const isPrivateTrip = (t: Trip) => t.private === true || t.status === "private" || baseName(t.name) !== clean(t.name);

// 試算表標題「入野門-阿里山眠月線2天1夜報名表 (回覆)」→「阿里山眠月線」
const titleRoute = (t: string) => clean(clean(t).replace(/[（(]回覆[)）]|報名表|^\d{4}|入野門[-－]?|櫻花季|\d+天\d+夜/g, ""));

// 包團報名表：標題「入野門包團2026.12.12~13-阿里山眠月線2天1夜報名表 (回覆)」→ 日期與路線都從標題來，整份表＝一團
function privateTitle(t: string): { start: string; end: string; route: string } | null {
  const m = clean(t).match(/包團\s*(\d{4})\s*[.\/\-]\s*(\d{1,2})\s*[.\/\-]\s*(\d{1,2})(?:\s*[~～\-]\s*(?:(\d{1,2})\s*[.\/\-]\s*)?(\d{1,2}))?/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const start = `${y}-${pad(mo)}-${pad(d)}`;
  let end = start;
  if (m[5]) {
    const emo = m[4] ? +m[4] : mo, ed = +m[5];
    end = `${y}-${pad(emo)}-${pad(ed)}`;
    if (end < start) end = `${y + 1}-${pad(emo)}-${pad(ed)}`;
  }
  const route = clean(clean(t).slice((m.index || 0) + m[0].length).replace(/^[-－\s]+/, "")
    .replace(/[（(]回覆[)）]|報名表|的副本|櫻花季/g, ""));
  return { start, end, route };
}

// 每列要對哪條路線：先看行程日期「｜」前面的名稱（例：富士山5天4夜），再看試算表標題
function resolveRoute(names: string[], prefix: string, route: string): string | null {
  for (const cand of [prefix, route]) {
    const n = norm(cand);
    if (!n) continue;
    const exact = names.find((x) => norm(x) === n);
    if (exact) return exact;
  }
  for (const cand of [route, prefix]) {   // 後台名稱被包含在標題裡（例：「雪山主東峰」→「雪山主東」），取最長的
    const n = norm(cand);
    const hit = names.filter((x) => n && n.includes(norm(x))).sort((a, b) => b.length - a.length)[0];
    if (hit) return hit;
  }
  return null;
}

// 填表時間「2026/12/18 下午 3:45:12」「2026-12-18 15:45:12」→「2026-12-18 15:45」（看不出時間就只有日期）
function tsStamp(ts: unknown): string | null {
  const s = clean(ts);
  const t = s.match(/(\d{4})\s*[\/.\-]\s*(\d{1,2})\s*[\/.\-]\s*(\d{1,2})/);
  if (!t) return null;
  const day = `${t[1]}-${pad(+t[2])}-${pad(+t[3])}`;
  const rest = s.slice((t.index || 0) + t[0].length);
  const m = rest.match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (!m) return day;
  let h = +m[1];
  const pm = /下午|晚上|PM/i.test(rest), am = /上午|凌晨|早上|AM/i.test(rest);
  if (pm && h < 12) h += 12;
  if (am && h === 12) h = 0;
  return h < 24 ? `${day} ${pad(h)}:${m[2]}` : day;
}

// 選項文字裡直接寫了後台路線名稱（例：「只參加2027.06.18-23 熊野古道（Qualifying Journey）$49,000」）→ 取最長的那個
function nameInText(names: string[], text: string): string {
  const n = norm(text);
  return names.filter((x) => norm(x) && n.includes(norm(x))).sort((a, b) => norm(b).length - norm(a).length)[0] || "";
}
// 「兩個活動都參加」這類沒有日期的選項：算進這份報名表的每一梯（梯次的 formSource＝報名表標題）
const ALL_TRIPS = /(兩|两|二|全部|所有)?(個|个)?(活動|行程)?\s*(都|全部)參加|都參加/;

// 「合歡群峰｜2026/12/12-13 (六日)」「富士山5天4夜｜【開山梯】6/30（三）」「6/20-21」→ 出發日
// 沒寫年份：用填表時間推算（出發日不會早於填表日）
function rowDate(text: string, ts: string): string | null {
  return rowRange(text, ts)?.start || null;
}

// 「2026/12/26-27」「12/31-1/1」「2026/12/31-2027/1/2」→ {start, end}（沒寫結束日就 end = start）
function rowRange(text: string, ts: string): { start: string; end: string } | null {
  const t0 = clean(text);
  const start = rowStart(t0, ts);
  if (!start) return null;
  const m0 = t0.match(/(?:(\d{4})\s*[\/.\-]\s*)?(\d{1,2})\s*[\/.]\s*(\d{1,2})/)!;
  const rest = t0.slice((m0.index || 0) + m0[0].length);
  const e = rest.match(/^\s*[-~～—]\s*(?:(\d{4})\s*[\/.\-]\s*)?(?:(\d{1,2})\s*[\/.]\s*)?(\d{1,2})(?!\d)/);
  if (!e) return { start, end: start };
  let y = e[1] ? +e[1] : +start.slice(0, 4);
  const mo = e[2] ? +e[2] : +start.slice(5, 7), d = +e[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return { start, end: start };
  let end = `${y}-${pad(mo)}-${pad(d)}`;
  if (end < start && !e[1]) { y++; end = `${y}-${pad(mo)}-${pad(d)}`; }
  return { start, end: end < start ? start : end };
}

function rowStart(text: string, ts: string): string | null {
  const m = clean(text).match(/(?:(\d{4})\s*[\/.\-]\s*)?(\d{1,2})\s*[\/.]\s*(\d{1,2})/);
  if (!m) return null;
  const mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  if (m[1]) return `${m[1]}-${pad(mo)}-${pad(d)}`;
  const t = clean(ts).match(/(\d{4})\s*[\/.\-]\s*(\d{1,2})\s*[\/.\-]\s*(\d{1,2})/);
  let y = t ? +t[1] : +todayTW().slice(0, 4);
  const sub = t ? `${t[1]}-${pad(+t[2])}-${pad(+t[3])}` : todayTW();
  if (`${y}-${pad(mo)}-${pad(d)}` < sub) y++;
  return `${y}-${pad(mo)}-${pad(d)}`;
}

// 同一天出發的梯次；沒有的話找日期範圍涵蓋那天的梯次（例：玉山表單寫登山日 12/25，後台 12/24 出發）
// 對梯次的順序：
//   1. 起訖日完全相同
//   2. 有寫結束日：同一天結束、且涵蓋開始日（玉山表單寫登山日：12/25-26 → 12/24～26 那梯，12/26-27 → 12/25～27 那梯）
//   3. 同一天出發
//   4. 日期範圍涵蓋開始日的唯一一梯；有好幾梯時，再看哪一梯也涵蓋結束日
function findTrip(trips: Trip[], date: string, end?: string): Trip | null {
  const tEnd = (t: Trip) => t.dateEnd || t.date;
  const exact = trips.find((t) => t.date === date && tEnd(t) === (end || date));
  if (exact) return exact;
  if (end && end > date) {
    const sameEnd = trips.filter((t) => tEnd(t) === end && t.date <= date);
    if (sameEnd.length === 1) return sameEnd[0];
  }
  const same = trips.find((t) => t.date === date);
  if (same) return same;
  const cover = trips.filter((t) => t.date <= date && tEnd(t) >= date);
  if (cover.length === 1) return cover[0];
  if (end && end > date) {
    const both = cover.filter((t) => tEnd(t) >= end);
    if (both.length === 1) return both[0];
  }
  return null;
}

// 「登山杖一對 150元 Trekking Poles, 頭燈 150元 (含電池) Headlamp」→ [{item:'登山杖',qty:1},{item:'頭燈',qty:1}]
function parseEquip(text: string, priceItems: string[]) {
  const rentals: { item: string; qty: number }[] = [];
  const unknown: string[] = [];
  const s = meaningful(text);
  if (!s) return { rentals, unknown };
  // 依長度由長到短比對，避免「睡袋」先吃掉「羽絨睡袋」
  const items = [...priceItems].sort((a, b) => b.length - a.length);
  for (const part of s.split(/[,，、;；\n]+/).map(clean).filter(Boolean)) {
    if (NONE.test(part)) continue;
    // 「睡袋 350元」對「羽絨睡袋」、「蛋殼睡墊」對「睡墊」：名稱互相包含就算
    const word = part.match(/^[^\s\d(（]+/)?.[0] || part;
    const item = items.find((it) => part.includes(it)) || items.find((it) => word.length >= 2 && it.includes(word));
    if (!item) { unknown.push(part); continue; }
    const q = part.match(/(?:[x×*]\s*(\d+)|(\d+)\s*(?:個|組|支|件|份))/i);
    const qty = q ? +(q[1] || q[2]) : 1;
    const hit = rentals.find((r) => r.item === item);
    if (hit) hit.qty += qty; else rentals.push({ item, qty });
  }
  return { rentals, unknown };
}

// 「代背4公斤*2天 2000元」→ {kg:4, days:2}；「3公斤」→ {kg:3}；沒寫公斤數但不是「無」→ 無法辨識
function parsePorter(text: string): { kg: number; days: number | null } | null | "unknown" {
  const s = clean(text).split(/[,，、]/).map(clean).filter((x) => x && !NONE.test(x)).join(" ");
  if (!s) return null;
  const m = s.match(/(\d+(?:\.\d+)?)\s*(公斤|kg|ＫＧ|KG|Kg|k)/i);
  if (!m) return "unknown";
  const d = s.match(/(\d+)\s*天/);
  return { kg: +m[1], days: d ? +d[1] : null };
}

function dietKind(text: string): "veg" | "meat" | "" {
  const s = clean(text);
  if (/素|veg/i.test(s)) return "veg";
  if (/葷|meat|肉/i.test(s)) return "meat";
  return "";
}

function porterPrice(weight: number, pricing: { kg: number; price: number }[]) {
  if (!pricing.length) return 0;
  const sorted = [...pricing].sort((a, b) => a.kg - b.kg);
  return (sorted.find((r) => weight <= r.kg) || sorted[sorted.length - 1]).price;
}

type Rule = { months?: number; days?: number; names?: string[] };
// 和網站一樣：活動名稱包含的規則關鍵字取最長的
function matchRule(name: string, rules: Rule[]): Rule | null {
  let best: Rule | null = null, len = -1;
  for (const r of rules || []) for (const n of r.names || []) if (n && name.includes(n) && n.length > len) { best = r; len = n.length; }
  return best;
}
function dateBefore(date: string, r: Rule): string {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCMonth(dt.getUTCMonth() - (r.months || 0));
  dt.setUTCDate(dt.getUTCDate() - (r.days || 0));
  return ymd(dt);
}
// 報名截止：沒有規則就用出發日
function deadlineOf(name: string, date: string, rules: Rule[]): string {
  const r = matchRule(name, rules);
  return r ? dateBefore(date, r) : date;
}
// 抽籤日：「申請規則」有規則、不是免申請（months < 0）的路線要抽籤，抽籤日＝申請截止日；不用抽籤回傳 null
function lotteryOf(name: string, date: string, applyRules: Rule[]): string | null {
  const r = matchRule(name, applyRules);
  if (!r || (r.months || 0) < 0) return null;
  return dateBefore(date, r);
}

// 新梯次的預設滿團人數：富士山 24 人，其他路線 8 人
function capacityOf(name: string): number {
  return name.includes("富士山") ? 24 : 8;
}

// 新梯次的預設內容（和後台「新增活動」、form_dates.ts 相同的欄位）
function newTripData(name: string, start: string, end: string, rules: any[], status: string, transport: boolean) {
  const nights = Math.max(0, daysBetween(start, end));
  const id = "sy" + start.replace(/-/g, "") + Math.random().toString(36).slice(2, 8);
  return {
    id, name, date: start, dateEnd: end, deadline: deadlineOf(name, start, rules), status, transport,
    capacity: capacityOf(name), registered: 0, applied: 0, promoted: 0, guide: "", notes: "", notesHtml: "",
    meal: { pay: "no", book: "no" }, porter: { weight: 0, totalCost: 0 },
    lodging: Array.from({ length: nights }, () => ({ pay: "no", beds: "", book: "no", cost: 0, hutName: "", lodgeDate: "" })),
    tripFee: 0, tripFees: [], guideFee: 0, mealCost: 0, createdAt: Date.now(),
    departure: { time: "", notes: "", location: "" }, equipment: [], excelLink: "", lodgeCost: 0, mealNotes: "",
    folderLink: "", lodgeNotes: "", applyStatus: "notApplied", charterCost: 0, mealDetails: [], shuttleCost: 0,
    equipRenters: [], porterBuyers: [], charterDetail: { qty: "", contacts: [] },
    insuranceCost: 0, shuttleDetail: { qty: "", contacts: [] }, insuranceNotes: "", applyStatusNotes: "",
  };
}

function buildPatch(trip: Trip, rows: Row[], source: string, tab: string,
  equipPricing: { item: string; price: number }[], porterPricing: { kg: number; price: number }[]) {
  // 被槓掉的不算；同一個人只留最後一筆（重填表單）。同一人＝身分證代號相同；沒有代號才看姓名
  const byPerson = new Map<string, Row & { name: string }>();
  const firstDay = new Map<string, string>();   // 每個人第一次填表的時間（LINE 報名統計用）
  for (const r of rows) {
    const name = clean(r.name);
    if (!name || r.struck || isTestName(name)) continue;
    const k = clean(r.pid) ? `id:${clean(r.pid)}` : `name:${name}`;
    byPerson.delete(k);   // 重新放到最後，維持報名順序
    byPerson.set(k, { ...r, name });
    const d = tsStamp(r.ts);
    if (d && (!firstDay.has(k) || d < firstDay.get(k)!)) firstDay.set(k, d);
  }
  const people = [...byPerson.values()];
  // 報名時間「YYYY-MM-DD HH:MM」（只有時間，沒有姓名）：LINE 報名統計用
  const signupDates = [...byPerson.keys()].map((k) => firstDay.get(k)).filter(Boolean).sort() as string[];
  const names = new Set(people.map((p) => p.name));
  const warnings: string[] = [];
  const tripDays = trip.dateEnd && trip.dateEnd > trip.date ? daysBetween(trip.date, trip.dateEnd) + 1 : 1;
  const priceOf = (item: string) => equipPricing.find((p) => p.item === item)?.price || 0;

  // 裝備租借：報名表的人整批換新；後台手動加、且不在報名表的人保留
  const keepRenters = (trip.equipRenters || []).filter((r: any) => r.src !== "sheet" && !names.has(clean(r.name)));
  const sheetRenters: any[] = [];
  for (const p of people) {
    const { rentals, unknown } = parseEquip(p.equip || "", equipPricing.map((e) => e.item));
    if (rentals.length) sheetRenters.push({ name: p.name, rentals, src: "sheet" });
    for (const u of unknown) warnings.push(`${p.name} 的租借「${u}」對不到後台裝備費用設定`);
  }
  const equipRenters = [...keepRenters, ...sheetRenters];
  const eqMap: Record<string, number> = {};
  equipRenters.forEach((r: any) => (r.rentals || []).forEach((ri: any) => { eqMap[ri.item] = (eqMap[ri.item] || 0) + (ri.qty || 0); }));
  const equipment = Object.entries(eqMap).map(([item, qty]) => ({ item, quantity: qty, totalCost: qty * priceOf(item) }));

  // 代揹（加購服務）
  const keepBuyers = (trip.porterBuyers || []).filter((b: any) => b.src !== "sheet" && !names.has(clean(b.name)));
  const sheetBuyers: any[] = [];
  for (const p of people) {
    const pt = parsePorter(p.porter || "");
    if (pt === "unknown") { warnings.push(`${p.name} 的代揹「${clean(p.porter)}」看不出公斤數`); continue; }
    if (pt) sheetBuyers.push({ name: p.name, weight: pt.kg, days: pt.days || tripDays, src: "sheet" });
  }
  const porterBuyers = [...keepBuyers, ...sheetBuyers].map((b: any) => ({
    ...b, cost: Math.round(b.weight * porterPrice(b.weight, porterPricing) * (b.days || 1)),
  }));
  const porter = {
    weight: porterBuyers.reduce((s, b) => s + (b.weight || 0), 0),
    totalCost: porterBuyers.reduce((s, b) => s + (b.cost || 0), 0),
  };

  // 餐食需求（一日行程的報名表沒有葷素欄：diet 為 null，不統計葷素）
  const hasDiet = people.some((p) => p.diet != null);
  const diet = { meat: 0, veg: 0, other: 0, noDietCol: !hasDiet, notes: [] as { name: string; diet: string; avoid: string; allergy: string }[] };
  for (const p of people) {
    // 「無特殊需求」之類＝沒有限制，算葷食
    const k = dietKind(p.diet || "") || (p.diet != null && !meaningful(p.diet) ? "meat" : "");
    if (hasDiet) { if (k) diet[k]++; else diet.other++; }
    const avoid = meaningful(p.avoid), allergy = meaningful(p.allergy);
    // 「鍋邊素 Flexitarian」→「鍋邊素」；葷食不另外標
    // 一般「葷 Meat-eaters」不另外標；「牛肉」「雞肉」這類主餐選擇照樣列出（訂餐用）
    const dietText = clean(p.diet).replace(/\s*[A-Za-z].*$/, "");
    const vegLabel = !hasDiet || !meaningful(p.diet) || /^葷/.test(dietText) ? "" : dietText;
    if (isTestName(p.name)) continue;
    if (avoid || allergy || vegLabel) diet.notes.push({ name: p.name, diet: vegLabel, avoid, allergy });
  }

  // 出發地點：「台北出發」「台中高鐵站出發，回程台北」…，照報名表原文分組
  const spMap = new Map<string, string[]>();
  for (const p of people) {
    const place = clean(p.start) || "未填";
    if (!spMap.has(place)) spMap.set(place, []);
    spMap.get(place)!.push(p.name);
  }
  // 報名表沒有出發地點這題（例：富士山）就不記錄
  const startPoints = spMap.size === 1 && spMap.has("未填") ? [] : [...spMap.entries()]
    .map(([place, names]) => ({ place, count: names.length, names })).sort((a, b) => b.count - a.count);

  // 報名名單：每個人在回覆試算表的哪一列（團務列表按「延期／取消」時，寫回報名表用）
  const members = people.map((p) => ({ name: p.name, row: p.row ?? null, start: clean(p.start) }));
  // 成員備註：報名表「備註」欄（出團表 Word 的成員備註會帶入）
  const memberNotes = people.map((p) => ({ name: p.name, note: meaningful(p.note) })).filter((m) => m.note);

  return {
    patch: {
      registered: people.length, members, memberNotes, signupDates,
      equipRenters, equipment, porterBuyers, porter, diet, startPoints,
      sheetSync: { at: new Date().toISOString(), source, tab, count: people.length, removed: rows.filter((r) => r.struck).length, warnings },
    },
    warnings,
  };
}

// 寫進後台前補上：報名名單對應的試算表、待轉團名單
function finishPatch(patch: any, sheet: string, pending: Row[]) {
  patch.members = patch.members.map((m: any) => ({ ...m, sheet }));
  const byName = new Map<string, any>();
  for (const r of pending) {
    const name = clean(r.name);
    if (!name || r.struck || isTestName(name)) continue;
    byName.set(clean(r.pid) ? `id:${clean(r.pid)}` : `name:${name}`, { name, row: r.row ?? null, sheet, mark: clean(r.tripDate), from: clean(r.date), start: clean(r.start) });
  }
  // 待轉團的人如果也在這梯的名單（同名重填），以名單為準
  const inTrip = new Set(patch.members.map((m: any) => m.name));
  patch.transferPending = [...byName.values()].filter((p) => !inTrip.has(p.name));
  return patch;
}

// Google 表單「行程日期」選項 → 後台梯次（缺的就新增），並標出報名已截止、要從表單移除的選項
async function syncFormOptions(form: { title?: string; options?: string[] }, all: Trip[], names: string[], rules: any[], applyRules: Rule[], dryRun: boolean) {
  const title = clean(form.title);
  const today = todayTW();
  if (privateTitle(title)) return { ok: true, title, note: "包團表單：梯次由包團報名表建立", options: [] };
  const out: any[] = [];
  for (const raw of form.options || []) {
    const opt = clean(raw);
    if (!opt || /^❌/.test(opt) || /^(其他|Other)/i.test(opt)) continue;
    const prefix = opt.includes("｜") || opt.includes("|") ? opt.split(/[｜|]/)[0].trim() : "";
    const rest = opt.slice(prefix ? prefix.length + 1 : 0);
    let r = rowRange(rest, today);
    if (!r) { out.push({ option: raw, error: "看不出日期" }); continue; }
    // 寫的日期已經過了 60 天以上：多半是年份打錯（例：寫 2026/2/28，其實是 2027）→ 改用下一年
    let yearFix = false;
    if (daysBetween(r.start, today) > 60) {
      const next = (d: string) => `${+d.slice(0, 4) + 1}${d.slice(4)}`;
      r = { start: next(r.start), end: next(r.end) };
      yearFix = true;
    }
    // 「(交通天12/24)」：梯次從交通天開始（玉山、雪山主東）
    const tx = rest.match(/交通[天日]\s*[:：]?\s*(\d{1,2})\s*\/\s*(\d{1,2})/);
    let start = r.start;
    if (tx) {
      const y = +r.start.slice(0, 4);
      const cand = `${y}-${pad(+tx[1])}-${pad(+tx[2])}`;
      start = cand > r.start ? `${y - 1}-${pad(+tx[1])}-${pad(+tx[2])}` : cand;
    }
    const name = resolveRoute(names, prefix, titleRoute(title)) || prefix || titleRoute(title);
    const routeTrips = all.filter((t) => norm(baseName(t.name)) === norm(name) && !isPrivateTrip(t));
    let trip = findTrip(routeTrips, r.start, r.end) || findTrip(routeTrips, start, r.end);
    if (yearFix && !trip) {
      out.push({ option: raw, warning: "日期已過很久，可能是年份寫錯，後台也找不到隔年的梯次，先不動，請確認" });
      continue;
    }
    let created = false;
    if (!trip && r.end >= today) {
      const data = newTripData(name, start, r.end, rules, "reg", !!tx || routeTrips.some((t) => t.transport));
      if (!dryRun) {
        const { error } = await db.from("trips").insert({ id: data.id, data });
        if (error) { out.push({ option: raw, error: error.message }); continue; }
      }
      trip = data as Trip; created = true;
      all.push(trip);
    }
    const deadline = trip?.deadline || "";
    // 下架：要抽籤 → 抽籤日的隔天；不用抽籤 → 活動當天 0:00（交通日算活動第一天）
    const tripStart = trip?.date || start;
    const lottery = lotteryOf(name, tripStart, applyRules);
    const remove = lottery ? lottery < today : tripStart <= today;
    out.push({ option: raw, trip: trip ? `${trip.name} ${trip.date}` : "", deadline, lottery, created, remove,
      warning: yearFix ? `表單年份可能寫錯，已對到後台 ${trip!.date} 那梯，請把表單上的年份改正` : undefined });
  }
  return { ok: true, title, dryRun, options: out };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const key = Deno.env.get("TRIP_SYNC_KEY");
  if (!key || req.headers.get("x-sync-key") !== key) return json({ error: "unauthorized" }, 401);

  let body: { route?: string; source?: string; url?: string; rows?: Row[]; tabs?: unknown; dryRun?: boolean;
    form?: { title?: string; options?: string[] } };
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  // 舊版（讀日期分頁）的試算表程式：停用，避免和第一頁的資料互相覆蓋
  if (body.tabs) return json({ error: "舊版同步程式已停用，請改用集中版 apps-script/trip-sync-all.gs，並刪除這份試算表 Apps Script 的觸發條件" }, 410);
  const source = clean(body.source);
  const route = titleRoute(body.route || source);
  if (!body.form && !Array.isArray(body.rows)) return json({ error: "需要 rows" }, 400);

  const { data: tripRows, error } = await db.from("trips").select("id,data");
  if (error) return json({ error: error.message }, 500);
  const all: Trip[] = (tripRows || []).map((r: any) => ({ ...r.data, id: r.id }));
  // 路線名稱（包團的去掉「（包團）」）
  const names = [...new Set(all.map((t) => baseName(t.name)).filter(Boolean))];

  const { data: settingRows } = await db.from("settings").select("key,data").in("key", ["equipPricing", "porterPricing", "deadlineRules", "applyRules"]);
  const setting = (k: string) => (settingRows || []).find((r: any) => r.key === k)?.data || [];
  const equipPricing = setting("equipPricing"), porterPricing = setting("porterPricing");

  const today = todayTW();
  const isPrivate = isPrivateTrip;

  if (body.form) return json(await syncFormOptions(body.form, all, names, setting("deadlineRules"), setting("applyRules"), !!body.dryRun));

  // 包團報名表：整份表的人都算進標題日期那一團；只寫入包團梯次（名稱有「（包團）」）
  const pv = privateTitle(source);
  if (pv) {
    // 標題可能同時含好幾條路線（例：「玉山主峰/雪山主東峰」）→ 每條都試，找有包團梯次的那條
    const name = resolveRoute(names, pv.route, pv.route);
    const cands = names.filter((x) => norm(x) && (norm(pv.route).includes(norm(x)) || norm(x) === norm(name)));
    const routeTrips = all.filter((t) => cands.some((c) => norm(c) === norm(baseName(t.name))));
    let trip = findTrip(routeTrips.filter(isPrivate), pv.start, pv.end);
    const other = trip ? null : findTrip(routeTrips, pv.start, pv.end);
    if (pv.end < today) return json({ ok: true, route: pv.route, results: [], unmatched: [], note: "包團已結束" });
    let created = "";
    if (!trip && other) {
      return json({ ok: true, route: pv.route, results: [], unmatched: [
        `後台 ${other.name} ${other.date} 不是包團，先不寫；編輯活動勾「包團」後下次同步就會更新`] });
    }
    if (!trip) {
      // 後台還沒有這一團 → 自動新增一梯包團（名稱加「（包團）」、狀態等待出團）
      // 名稱：標題對到好幾個後台名稱（例：「玉山主峰」「玉山主峰2天2夜」）時，用梯次最多的那個
      const count = (c: string) => all.filter((t) => norm(baseName(t.name)) === norm(c)).length;
      const tname = [...cands].sort((a, b) => count(b) - count(a))[0] || name || titleRoute(pv.route) || pv.route;
      const transport = all.some((t) => norm(baseName(t.name)) === norm(tname) && t.transport);
      // 第一天是交通日的路線（玉山、雪山主東）：包團標題寫的是登山日，梯次從前一天（交通日）開始
      const start = transport ? ymd(new Date(Date.parse(pv.start) - 86400000)) : pv.start;
      const data = { ...newTripData(tname + PRIVATE_SUFFIX, start, pv.end, setting("deadlineRules"), "waiting", transport), private: true };
      if (!body.dryRun) {
        const { error: inErr } = await db.from("trips").insert({ id: data.id, data });
        if (inErr) return json({ ok: false, error: inErr.message }, 500);
      }
      trip = data as Trip;
      created = `已自動新增包團梯次：${tname}${PRIVATE_SUFFIX} ${start}～${pv.end}`;
    }
    const all0 = body.rows.filter((r) => clean(r.name));
    const pendingRows = all0.filter((r) => pendingYear(r.tripDate));
    const rows = all0.filter((r) => !pendingYear(r.tripDate));
    const { patch, warnings } = buildPatch(trip, rows, source, "表單回覆", equipPricing, porterPricing);
    const url = clean(body.url);
    finishPatch(patch, sheetIdOf(url), pendingRows);
    if (url && /^https:\/\/docs\.google\.com\//.test(url) && !clean(trip.excelLink)) (patch as any).excelLink = url;
    if (!body.dryRun) {
      const { error: upErr } = await db.from("trips")
        .update({ data: { ...trip, ...patch }, updated_at: new Date().toISOString() }).eq("id", trip.id);
      if (upErr) return json({ ok: false, error: upErr.message }, 500);
    }
    return json({ ok: true, dryRun: !!body.dryRun, route: pv.route, unmatched: [], results: [{
      trip: `${trip.name} ${trip.date}`, registered: `${trip.registered || 0} → ${patch.registered}`,
      removed: rows.filter((r) => r.struck).length,
      equipment: patch.equipment.map((e: any) => `${e.item}×${e.quantity}`).join("、"),
      porter: patch.porter.weight ? `${patch.porter.weight}kg` : "", warnings: created ? [created, ...warnings] : warnings, created: !!created }] });
  }

  // 一般報名表：每列分到對應梯次（包團梯次不寫，包團由包團報名表負責）
  const groups = new Map<string, { trip: Trip; rows: Row[]; notes: string[]; pending: Row[] }>();
  const group = (t: Trip) => {
    if (!groups.has(t.id)) groups.set(t.id, { trip: t, rows: [], notes: [], pending: [] });
    return groups.get(t.id)!;
  };
  const unmatched: string[] = [];
  for (const r of body.rows) {
    if (!clean(r.name)) continue;
    const text = clean(r.date);
    const prefix = text.includes("｜") || text.includes("|") ? text.split(/[｜|]/)[0] : "";
    const name = resolveRoute(names, prefix || nameInText(names, text), route);
    // 沒寫日期的「都參加」→ 這份報名表的每一梯都算
    if (!rowRange(text, r.ts || "") && !rowRange(clean(r.tripDate), r.ts || "") && ALL_TRIPS.test(text)) {
      const mine = all.filter((t) => !isPrivate(t) && (t.dateEnd || t.date) >= today &&
        source && (clean(t.formSource) === source || clean(t.sheetSync?.source) === source));
      if (mine.length) mine.forEach((t) => group(t).rows.push(r));
      else if (!r.struck) unmatched.push(`${text}（後台沒有標記這份報名表的梯次）`);
      continue;
    }
    // 出團日期優先；空白或看不出日期（例：0）才用行程日期。
    // 出團日期對不到梯次（多半是打錯，例：2027/12/31 應為 2026）→ 退回行程日期，並列進「需要確認」
    // 名稱比對忽略「&」「＆」等（例：「司馬庫斯&鎮西堡」＝「司馬庫斯＆鎮西堡」）
    const routeTrips = name ? all.filter((t) => norm(baseName(t.name)) === norm(name) && !isPrivate(t)) : [];
    const r2 = rowRange(text.slice(prefix ? prefix.length : 0), r.ts || "");
    // 待轉團（出團日期寫「2027?」）：掛在原本報名的那一梯（已結束的話掛在下一梯）讓後台看得到，但不算人數
    if (pendingYear(r.tripDate)) {
      if (r.struck) continue;
      let home = r2 ? findTrip(routeTrips, r2.start, r2.end) : null;
      if (!home || (home.dateEnd || home.date) < today)
        home = routeTrips.filter((t) => (t.dateEnd || t.date) >= today).sort((a, b) => a.date.localeCompare(b.date))[0] || null;
      if (home) group(home).pending.push(r);
      else unmatched.push(`${clean(r.name)} 待轉團（${clean(r.tripDate)}），但後台這條路線沒有尚未出發的梯次可以顯示`);
      continue;
    }
    const r1 = rowRange(clean(r.tripDate), r.ts || "");
    const d1 = r1?.start || null, d2 = r2?.start || null;
    let trip = r1 ? findTrip(routeTrips, r1.start, r1.end) : null;
    if (d1 && !trip && d1 < today) continue;   // 出團日期已經過了＝已出團，不用處理
    const fellBack = !!(d1 && !trip && !r.struck);
    if (!trip && r2) trip = findTrip(routeTrips, r2.start, r2.end);
    if (fellBack) unmatched.push(`${clean(r.name)} 的出團日期「${clean(r.tripDate)}」對不到梯次，改用行程日期`);
    const date = d1 || d2;
    if (!trip) { if (!r.struck && date && date >= today) unmatched.push(`${text || "（沒填日期）"}`); continue; }
    if ((trip.dateEnd || trip.date) < today) continue;   // 已結束的梯次不更新
    group(trip).rows.push(r);
    if (fellBack) group(trip).notes.push(`${clean(r.name)} 的出團日期「${clean(r.tripDate)}」對不到梯次，先用行程日期，請確認`);
  }

  // 之前從這份報名表同步過、這次沒人選的梯次（例：全部換梯或被槓掉）→ 歸零
  for (const t of all) {
    if (groups.has(t.id) || (t.dateEnd || t.date) < today || isPrivate(t)) continue;
    if (source && (clean(t.sheetSync?.source) === source || clean(t.formSource) === source)) group(t);
  }

  const results: any[] = [];
  for (const { trip, rows, notes, pending } of groups.values()) {
    const { patch, warnings } = buildPatch(trip, rows, source, "表單回覆", equipPricing, porterPricing);
    warnings.unshift(...notes);
    const url = clean(body.url);
    finishPatch(patch, sheetIdOf(url), pending);
    if (url && /^https:\/\/docs\.google\.com\//.test(url) && !clean(trip.excelLink)) (patch as any).excelLink = url;
    // 這梯只有待轉團的人、而且人數是別份報名表管的 → 只更新待轉團名單，其他不動
    if (!rows.length && pending.length && clean(trip.sheetSync?.source) && clean(trip.sheetSync?.source) !== source) {
      const only = { transferPending: (patch as any).transferPending };
      if (!body.dryRun) await db.from("trips").update({ data: { ...trip, ...only }, updated_at: new Date().toISOString() }).eq("id", trip.id);
      results.push({ trip: `${trip.name} ${trip.date}`, registered: "（不變）", removed: 0, equipment: "", porter: "", warnings: [], pending: only.transferPending.length });
      continue;
    }
    const before = trip.registered || 0;
    if (!body.dryRun) {
      const { error: upErr } = await db.from("trips")
        .update({ data: { ...trip, ...patch }, updated_at: new Date().toISOString() }).eq("id", trip.id);
      if (upErr) { results.push({ trip: `${trip.name} ${trip.date}`, error: upErr.message }); continue; }
    }
    results.push({
      trip: `${trip.name} ${trip.date}`, registered: `${before} → ${patch.registered}`,
      removed: rows.filter((r) => r.struck).length,
      equipment: patch.equipment.map((e: any) => `${e.item}×${e.quantity}`).join("、"),
      porter: patch.porter.weight ? `${patch.porter.weight}kg` : "", warnings,
      pending: (patch as any).transferPending.length,
    });
  }
  return json({ ok: true, dryRun: !!body.dryRun, route, results, unmatched: [...new Set(unmatched)] });
});
