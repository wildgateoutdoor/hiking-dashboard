// 團務未完成事項 → LINE 群組自動提醒（Supabase Edge Function）
//
// 每天 07:00（台灣時間）由 pg_cron 呼叫一次，讀取後台 trips 與 settings，
// 列出還沒完成的事：已逾期（還沒出發的活動）、今天到期、明天到期，推播到已開啟的 LINE 群組。都沒有就不傳。群組打「全部待辦」可看跟後台「時程提醒」一樣的 7天內／14天內清單。
//
// 四種呼叫方式：
//   1. pg_cron：{ action:'cron' }（每天 07:00 一次推播：昨日新增報名＋待辦；每月 1 號加上個月報）
//      + header x-cron-key（= line_remind_config.cron_key，migration 自動產生）
//   2. LINE webhook：header x-line-signature（用 LINE_CHANNEL_SECRET 驗證）
//        - 只處理群組；客人私訊、加好友不理會
//        - 機器人被加進群組 → 記下來但預設不提醒，要在後台開啟
//        - 已開啟的群組打「報名」→ 各團報名人數；「昨日」「新增」「12新增」「202612新增」「2026新增」→ 報名新增統計；「待辦」→ 已逾期＋今明兩天的待辦；「全部待辦」→ 14 天內清單（回覆訊息不計入每月推播則數）；打「解除提醒」→ 停止
//        - 有待回覆的入園申請驗證碼時，群組回覆的英數字會當成驗證碼（見 permit.ts）
//   3. 後台（index.html → 規則設定 → LINE 提醒）：{ action:'admin:*' } + header x-admin-pw
//   4. 入園申請腳本：{ action:'permit:*' } + header x-permit-key；GET ?img=&t= 提供驗證碼圖片給 LINE（見 permit.ts）
//
// LINE 金鑰：Secrets LINE_CHANNEL_ACCESS_TOKEN、LINE_CHANNEL_SECRET，或存在 line_remind_config.line_token／line_secret（優先）
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 由 Supabase 自動提供。

import { createClient } from "jsr:@supabase/supabase-js@2";
import { permitAction, permitAuthOk, permitImage, permitOnText } from "./permit.ts";
import { PIE_COLORS, pieImage } from "./chart.ts";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);
// LINE 金鑰：line_remind_config.line_token／line_secret 有值就用資料庫的，否則用 Edge Function secrets
// 貼金鑰時常多帶空白或換行，一律去掉
const strip = (v: unknown) => String(v ?? "").replace(/\s+/g, "");
let LINE_TOKEN = strip(Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN"));
let LINE_SECRET = strip(Deno.env.get("LINE_CHANNEL_SECRET"));
async function loadCreds() {
  const { data } = await db.from("line_remind_config").select("line_token,line_secret").eq("id", 1).maybeSingle();
  if (data?.line_token) LINE_TOKEN = strip(data.line_token);
  if (data?.line_secret) LINE_SECRET = strip(data.line_secret);
}
const DASHBOARD_URL = "https://admin.wildgateoutdoor.com";
// 與 wish-api 相同的後台密碼
const DEFAULT_ADMIN_PW_HASH = "3f7cfd02d51d09c322fc3c27bdce98e87aabb9847683262e67be13710dfb90b7";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-pw",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ───────── 日期（一律用台灣日期，存成 UTC 午夜） ─────────
const DAYS = ["日", "一", "二", "三", "四", "五", "六"];
const pad = (n: number) => String(n).padStart(2, "0");
const todayStr = () => { const d = new Date(Date.now() + 8 * 3600000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const parseD = (s: string) => new Date(s + "T00:00:00Z");
const dateStr = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const fmtShort = (s: string) => { const d = parseD(s); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };
const fmtDate = (s: string) => `${fmtShort(s)}（${DAYS[parseD(s).getUTCDay()]}）`;
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; };

type Trip = Record<string, any> & { id: string; name: string; date: string; dateEnd?: string };
type Rule = { names: string[]; months?: number; days?: number; minPax?: number };
type TaskRem = { id: string; name: string; daysBefore: number[] };
type Reason = { icon: string; text: string };

const DEF_TASK_REMINDERS: TaskRem[] = [
  { id: "tr1", name: "訂包車時間", daysBefore: [14] },
  { id: "tr2", name: "保險處理", daysBefore: [2] },
  { id: "tr3", name: "天氣提醒", daysBefore: [7, 3, 1] },
  { id: "tr4", name: "行前手冊發放", daysBefore: [7] },
];

// settings 沒有 minGroupRules 時，後台用這組預設值（同 index.html DEF_MINGROUP）
const DEF_MINGROUP: Rule[] = [
  { minPax: 3, names: ["合歡群峰", "戒茂斯上嘉明湖", "高島縱走", "加里山", "水漾森林", "郡大山", "玉山", "嘉明湖", "北大武", "奇萊南華", "眠月線", "大小霸", "雪山主東"] },
];

// ───────── 待辦事項（與 index.html renderTimeReminders 相同的規則） ─────────
function buildReminders(trips: Trip[], s: Record<string, any>) {
  const now = parseD(todayStr());
  const daysUntil = (ds: string) => Math.ceil((parseD(ds).getTime() - now.getTime()) / 864e5);
  const applyRules: Rule[] = s.applyRules || [];
  const lodgeRules: Rule[] = s.lodgeRules || [];
  const mealRules: Rule[] = s.mealRules || [];
  const minGroupRules: Rule[] = s.minGroupRules || DEF_MINGROUP;
  const taskReminders: TaskRem[] = s.taskReminders || DEF_TASK_REMINDERS;

  function matchRuleIn(rules: Rule[], name: string): Rule | null {
    if (!name) return null; const n = name.trim();
    let best: Rule | null = null, bestLen = -1;
    for (const r of rules) for (const rn of r.names || []) if (rn && n.includes(rn) && rn.length > bestLen) { best = r; bestLen = rn.length; }
    if (best) return best;
    let fb: Rule | null = null, fbLen = Infinity;
    for (const r of rules) for (const rn of r.names || []) if (rn && rn.includes(n) && rn.length < fbLen) { fb = r; fbLen = rn.length; }
    return fb;
  }
  function calcDateBefore(tripDate: string, months = 0, days = 0) {
    const d = parseD(tripDate); d.setUTCMonth(d.getUTCMonth() - (months || 0)); d.setUTCDate(d.getUTCDate() - (days || 0)); return d;
  }
  function ruleInfo(rules: Rule[], t: Trip) {
    const r = matchRuleIn(rules, t.name);
    if (!r) return { state: "unset" as const };
    if ((r.months || 0) < 0) return { state: "none" as const };
    const d = calcDateBefore(t.date, r.months, r.days);
    return { state: "dated" as const, ds: dateStr(d), days: Math.ceil((d.getTime() - now.getTime()) / 864e5) };
  }
  const nightsOf = (t: Trip) => !t.dateEnd || t.dateEnd === t.date ? 0 : Math.max(0, Math.round((parseD(t.dateEnd).getTime() - parseD(t.date).getTime()) / 864e5));
  const lodgeUnbooked = (t: Trip) => { const n = nightsOf(t); const L = t.lodging || []; for (let i = 0; i < n; i++) { const e = L[i]; if (!e || e.book === "no") return true; } return false; };
  const lodgeUnpaid = (t: Trip) => { const n = nightsOf(t); const L = t.lodging || []; for (let i = 0; i < n; i++) { const e = L[i]; if (e && e.book === "yes" && e.pay !== "yes") return true; } return false; };
  const meal = (t: Trip) => t.meal || { book: "no", pay: "no" };
  const getMinGroup = (t: Trip) => matchRuleIn(minGroupRules, t.name)?.minPax ?? null;
  const taskDueDates = (t: Trip, tr: TaskRem) => tr.daysBefore.slice().sort((a, b) => b - a).map((db) => addDays(parseD(t.date), -db));
  const taskDueLabel = (t: Trip, tr: TaskRem) => {
    const ds = taskDueDates(t, tr);
    return ds.length <= 1 ? `需於 ${fmtShort(dateStr(ds[0]))} 前完成` : `請於 ${ds.map((d) => fmtShort(dateStr(d))).join("、")} 完成`;
  };

  function collectReasons(t: Trip, endDate: Date): Reason[] {
    const reasons: Reason[] = [];
    const tripInWin = parseD(t.date) <= endDate;
    const ai = ruleInfo(applyRules, t);
    if (ai.state === "dated" && t.applyStatus !== "applied" && t.applyStatus !== "waitlist") {
      const dd = parseD(ai.ds);
      if (dd <= endDate || dd < now) {
        reasons.push({ icon: "📋", text: ai.days < 0 ? `入園申請已逾期（${fmtShort(ai.ds)}）` : `入園申請截止 ${fmtShort(ai.ds)}（剩 ${ai.days} 天）` });
      }
    }
    const dl = (info: ReturnType<typeof ruleInfo>) => {
      if (info.state === "dated") { const d = parseD(info.ds); if (d <= endDate || d < now || tripInWin) return info.days >= 0 ? `需於 ${fmtShort(info.ds)} 前完成` : "已逾期"; return null; }
      // 沒有住宿／餐食規則：以入園申請截止日為期限，再沒有就以出發日為期限；期限在區間內（或已逾期）才提醒
      // （後台畫面不看區間，但 LINE 只提醒近期要做的事，避免幾個月後的行程每天洗版）
      if (ai.state === "dated") { const d = parseD(ai.ds); if (d <= endDate || d < now) return ai.days >= 0 ? `需於 ${fmtShort(ai.ds)} 前完成` : "已逾期"; return null; }
      return tripInWin ? `出發日 ${fmtShort(t.date)}` : null;
    };
    const li = ruleInfo(lodgeRules, t), mi = ruleInfo(mealRules, t);
    let x: string | null;
    if (lodgeUnbooked(t) && (x = dl(li))) reasons.push({ icon: "🏨", text: `住宿尚未預訂（${x}）` });
    if (lodgeUnpaid(t) && (x = dl(li))) reasons.push({ icon: "🏨", text: `住宿未付款（${x}）` });
    if (meal(t).book === "no" && (x = dl(mi))) reasons.push({ icon: "🍽", text: `餐食尚未預訂（${x}）` });
    if (meal(t).book === "yes" && meal(t).pay !== "yes" && (x = dl(mi))) reasons.push({ icon: "🍽", text: `餐食未付款（${x}）` });
    const ch = t.charter || {}, ins = t.insurance || {};
    for (const tr of taskReminders) {
      if (!tr.daysBefore?.length) continue;
      const isDone = (tr.name === "訂包車時間" && ch.book === "yes" && ch.pay === "yes") ||
        (tr.name === "保險處理" && ins.done === "yes" && ins.pay === "yes") ||
        (tr.name === "天氣提醒" && t.weatherDone === "yes") ||
        (tr.name === "行前手冊發放" && t.preNoticeDone === "yes");
      if (isDone) continue;
      let label = tr.name;
      if (tr.name === "保險處理" && ins.done === "yes" && ins.pay !== "yes") label = "保險付款";
      if (tr.name === "訂包車時間" && ch.book === "yes" && ch.pay !== "yes") label = "包車付款";
      const dd = addDays(parseD(t.date), -Math.max(...tr.daysBefore));
      if (dd <= endDate || dd < now || tripInWin) reasons.push({ icon: "⚡", text: `${label}（${taskDueLabel(t, tr)}）` });
    }
    return reasons;
  }
  function applyMinGroup(t: Trip, reasons: Reason[]): Reason[] {
    const mg = getMinGroup(t);
    if (!mg || (t.registered || 0) >= mg) return reasons;
    if ((t.registered || 0) === 0) return [];
    const ai = ruleInfo(applyRules, t);
    if (ai.state === "dated") { if (ai.days >= 0) return []; }
    else if (daysUntil(t.date) > 7) return [];
    return [{ icon: "⚠️", text: `未達最低 ${mg} 人成團，處理未成團後續事項` }];
  }

  // 每項待辦的到期日（給每日 LINE 提醒用）
  //   訂包車、住宿、餐食、保險（含付款）：有入園申請的路線＝申請截止日；沒有的（免申請／沒設定）＝出發前 7 天
  //   天氣提醒、行前手冊與其他「團務提醒」項目：照設定的出發前 N 天
  //   未成團：入園申請截止日（沒有的話出發前 7 天）
  type Due = { icon: string; text: string; dates: string[] };
  const PREP_TASKS = ["訂包車時間", "保險處理"];
  function dueItems(t: Trip): Due[] {
    const ai = ruleInfo(applyRules, t);
    const prepDue = ai.state === "dated" ? ai.ds : dateStr(addDays(parseD(t.date), -7));
    const mg = getMinGroup(t), reg = t.registered || 0;
    if (mg && reg < mg) {
      if (reg === 0) return [];
      return [{ icon: "⚠️", text: `未達最低 ${mg} 人成團，處理未成團後續事項`, dates: [prepDue] }];
    }
    const out: Due[] = [];
    if (ai.state === "dated" && t.applyStatus !== "applied" && t.applyStatus !== "waitlist") out.push({ icon: "📋", text: "入園申請", dates: [ai.ds] });
    if (lodgeUnbooked(t)) out.push({ icon: "🏨", text: "住宿預訂", dates: [prepDue] });
    if (lodgeUnpaid(t)) out.push({ icon: "🏨", text: "住宿付款", dates: [prepDue] });
    if (meal(t).book === "no") out.push({ icon: "🍽", text: "餐食預訂", dates: [prepDue] });
    if (meal(t).book === "yes" && meal(t).pay !== "yes") out.push({ icon: "🍽", text: "餐食付款", dates: [prepDue] });
    const ch = t.charter || {}, ins = t.insurance || {};
    if (!(ch.book === "yes" && ch.pay === "yes")) out.push({ icon: "🚐", text: ch.book === "yes" ? "包車付款" : "訂包車", dates: [prepDue] });
    if (!(ins.done === "yes" && ins.pay === "yes")) out.push({ icon: "🛡", text: ins.done === "yes" ? "保險付款" : "保險處理", dates: [prepDue] });
    for (const tr of taskReminders) {
      if (!tr.daysBefore?.length || PREP_TASKS.includes(tr.name)) continue;
      if (tr.name === "天氣提醒" && t.weatherDone === "yes") continue;
      if (tr.name === "行前手冊發放" && t.preNoticeDone === "yes") continue;
      out.push({ icon: "⚡", text: tr.name, dates: tr.daysBefore.map((db) => dateStr(addDays(parseD(t.date), -db))) });
    }
    return out;
  }

  // 已結束／倒團／未成團／申請中的梯次不提醒
  const future = trips.filter((t) => t.date && daysUntil(t.date) >= 0 && !["done", "collapsed", "notFormed", "apply"].includes(t.status));
  const win7 = addDays(now, 6), win14 = addDays(now, 13);
  function section(end: Date, prev: Date | null) {
    const cards: { t: Trip; reasons: Reason[]; days: number }[] = [];
    for (const t of future) {
      let reasons = collectReasons(t, end);
      if (prev) { const seen = new Set(collectReasons(t, prev).map((r) => r.text)); reasons = reasons.filter((r) => !seen.has(r.text)); }
      reasons = applyMinGroup(t, reasons);
      if (reasons.length) cards.push({ t, reasons, days: daysUntil(t.date) });
    }
    return cards.sort((a, b) => a.days - b.days);
  }
  // 每日提醒：已逾期（還沒出發的活動）、今天、明天
  const today = todayStr(), tomorrow = dateStr(addDays(now, 1));
  type Card = { t: Trip; reasons: Reason[]; days: number };
  const overdue: Card[] = [], dueToday: Card[] = [], dueTomorrow: Card[] = [];
  for (const t of future) {
    const days = daysUntil(t.date);
    const od: Reason[] = [], td: Reason[] = [], tm: Reason[] = [];
    for (const x of dueItems(t)) {
      if (x.dates.includes(today)) td.push({ icon: x.icon, text: x.text });
      else if (x.dates.includes(tomorrow)) tm.push({ icon: x.icon, text: x.text });
      else if (days > 0) {   // 正在進行／已結束的活動不列逾期
        const past = x.dates.filter((d) => d < today).sort();
        if (past.length) od.push({ icon: x.icon, text: `${x.text}（${fmtShort(past[past.length - 1])} 到期）` });
      }
    }
    if (od.length) overdue.push({ t, reasons: od, days });
    if (td.length) dueToday.push({ t, reasons: td, days });
    if (tm.length) dueTomorrow.push({ t, reasons: tm, days });
  }
  return {
    today, tomorrow,
    week: section(win7, null), fortnight: section(win14, win7),
    overdue, dueToday, dueTomorrow,
  };
}

function formatMessage(r: ReturnType<typeof buildReminders>, header = "⛰ 入野門團務提醒"): string | null {
  if (!r.week.length && !r.fortnight.length) return null;
  const card = (c: { t: Trip; reasons: Reason[]; days: number }) => {
    const t = c.t;
    const range = t.dateEnd && t.dateEnd !== t.date ? `${fmtShort(t.date)}~${fmtShort(t.dateEnd)}` : fmtDate(t.date);
    const when = c.days === 0 ? "今天出發" : `${c.days} 天後出發`;
    return `▍${t.name} ${range}（${when}）\n` + c.reasons.map((x) => `　${x.icon} ${x.text}`).join("\n");
  };
  const parts = [`${header}｜${fmtDate(r.today)}`];
  if (r.week.length) parts.push(`【7天內待辦事項】\n` + r.week.map(card).join("\n\n"));
  if (r.fortnight.length) parts.push(`【14天內待辦事項】\n` + r.fortnight.map(card).join("\n\n"));
  parts.push(`完成後請到後台打勾 👉 ${DASHBOARD_URL}`);
  let text = parts.join("\n\n");
  if (text.length > 4900) text = text.slice(0, 4850) + `\n…（太長了，其餘請看後台）\n${DASHBOARD_URL}`;
  return text;
}

type Rem = ReturnType<typeof buildReminders>;
// 每日提醒：已逾期、今天、明天
function formatDaily(r: Rem, header = "⛰ 入野門團務提醒"): string | null {
  if (!r.overdue.length && !r.dueToday.length && !r.dueTomorrow.length) return null;
  const card = (c: { t: Trip; reasons: Reason[]; days: number }) => {
    const t = c.t;
    const range = t.dateEnd && t.dateEnd !== t.date ? `${fmtShort(t.date)}~${fmtShort(t.dateEnd)}` : fmtShort(t.date);
    return `▍${t.name} ${range} 出發\n` + c.reasons.map((x) => `　${x.icon} ${x.text}`).join("\n");
  };
  const parts = [`${header}｜${fmtDate(r.today)}`];
  if (r.overdue.length) parts.push(`【⚠️ 已逾期】\n` + r.overdue.map(card).join("\n\n"));
  if (r.dueToday.length) parts.push(`【今天要做】\n` + r.dueToday.map(card).join("\n\n"));
  if (r.dueTomorrow.length) parts.push(`【明天要做】${fmtDate(r.tomorrow)}\n` + r.dueTomorrow.map(card).join("\n\n"));
  parts.push(`完成後請到後台打勾 👉 ${DASHBOARD_URL}`);
  let text = parts.join("\n\n");
  if (text.length > 4900) text = text.slice(0, 4850) + `\n…（太長了，其餘請看後台）\n${DASHBOARD_URL}`;
  return text;
}

// 每日提醒的 LINE Flex 卡片：「已逾期」紅字粗體、「今天要做」「明天要做」粗體（一般文字訊息不能上色／加粗）
const RED = "#D93025", INK = "#1F2937", SUB = "#4B5563", MUTED = "#9CA3AF";
function flexDaily(r: Rem, header = "⛰ 入野門團務提醒"): any | null {
  if (!r.overdue.length && !r.dueToday.length && !r.dueTomorrow.length) return null;
  const txt = (text: string, o: Record<string, unknown> = {}) => ({ type: "text", text, wrap: true, size: "sm", color: SUB, ...o });
  const tripBox = (c: { t: Trip; reasons: Reason[] }) => {
    const t = c.t;
    const range = t.dateEnd && t.dateEnd !== t.date ? `${fmtShort(t.date)}~${fmtShort(t.dateEnd)}` : fmtShort(t.date);
    return {
      type: "box", layout: "vertical", spacing: "xs", margin: "md",
      contents: [txt(`▍${t.name} ${range} 出發`, { color: INK, weight: "bold" }), ...c.reasons.map((x) => txt(`${x.icon} ${x.text}`, { margin: "none", offsetStart: "12px" }))],
    };
  };
  const section = (title: string, cards: { t: Trip; reasons: Reason[] }[], color: string) => ({
    type: "box", layout: "vertical", margin: "xl",
    contents: [{ type: "text", text: title, weight: "bold", size: "md", color }, ...cards.map(tripBox)],
  });
  const body: any[] = [
    { type: "text", text: `${header}｜${fmtDate(r.today)}`, weight: "bold", size: "md", color: INK, wrap: true },
    { type: "separator", margin: "md" },
  ];
  if (r.overdue.length) body.push(section("⚠️ 已逾期", r.overdue, RED));
  if (r.dueToday.length) body.push(section("今天要做", r.dueToday, INK));
  if (r.dueTomorrow.length) body.push(section(`明天要做 ${fmtDate(r.tomorrow)}`, r.dueTomorrow, INK));
  body.push({ type: "text", text: "完成後請到後台打勾", size: "xs", color: MUTED, margin: "xl" });
  const n = (cs: { reasons: Reason[] }[]) => cs.reduce((a, c) => a + c.reasons.length, 0);
  const alt = [r.overdue.length && `已逾期 ${n(r.overdue)} 件`, r.dueToday.length && `今天 ${n(r.dueToday)} 件`, r.dueTomorrow.length && `明天 ${n(r.dueTomorrow)} 件`].filter(Boolean).join("、");
  const msg = {
    type: "flex",
    altText: `${header}｜${alt}`.slice(0, 400),
    contents: {
      type: "bubble", size: "giga",
      body: { type: "box", layout: "vertical", contents: body },
      footer: { type: "box", layout: "vertical", contents: [{ type: "button", style: "primary", color: "#2E3C26", height: "sm", action: { type: "uri", label: "開啟後台", uri: DASHBOARD_URL } }] },
    },
  };
  // Flex 單則上限約 30KB；太長就退回一般文字
  return JSON.stringify(msg).length > 28000 ? null : msg;
}
// 每日提醒訊息：優先用 Flex 卡片，太長或沒有內容時用文字
function dailyMessages(r: Rem, header?: string): any[] | null {
  const f = flexDaily(r, header);
  if (f) return [f];
  const text = formatDaily(r, header);
  return text ? [{ type: "text", text }] : null;
}

async function loadReminders(): Promise<Rem> {
  const [{ data: tripRows, error: e1 }, { data: setRows, error: e2 }] = await Promise.all([
    db.from("trips").select("id,data"),
    db.from("settings").select("key,data"),
  ]);
  if (e1 || e2) throw new Error((e1 || e2)!.message);
  const trips = (tripRows || []).map((r: any) => ({ id: r.id, ...r.data })) as Trip[];
  const s: Record<string, any> = {};
  for (const r of setRows || []) s[(r as any).key] = (r as any).data;
  return buildReminders(trips, s);
}
// mode daily：已逾期＋今天＋明天（每日推播、群組打「待辦」）；all：7天內／14天內（群組打「全部待辦」）
async function currentMessage(mode: "daily" | "all" = "daily", header?: string) {
  const rem = await loadReminders();
  return mode === "daily"
    ? { text: formatDaily(rem, header), count: rem.overdue.length + rem.dueToday.length + rem.dueTomorrow.length }
    : { text: formatMessage(rem, header), count: rem.week.length + rem.fortnight.length };
}

// 群組打「報名」：還沒結束、有人報名的梯次人數（倒團／未成團／已結束不列）
async function signupMessage(): Promise<string> {
  const { data, error } = await db.from("trips").select("id,data");
  if (error) throw new Error(error.message);
  const today = todayStr();
  const list = (data || []).map((r: any) => ({ id: r.id, ...r.data }) as Trip)
    .filter((t) => t.date && (t.dateEnd || t.date) >= today && (Number(t.registered) || 0) > 0 &&
      !["done", "collapsed", "notFormed"].includes(t.status))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.name).localeCompare(String(b.name)));
  if (!list.length) return "目前沒有已報名的團";
  const range = (t: Trip) => {
    const s = parseD(t.date);
    if (!t.dateEnd || t.dateEnd === t.date) return `${s.getUTCMonth() + 1}/${s.getUTCDate()}`;
    const e = parseD(t.dateEnd);
    return e.getUTCMonth() === s.getUTCMonth()
      ? `${s.getUTCMonth() + 1}/${s.getUTCDate()}-${e.getUTCDate()}`
      : `${s.getUTCMonth() + 1}/${s.getUTCDate()}-${e.getUTCMonth() + 1}/${e.getUTCDate()}`;
  };
  const lines = list.map((t) => {
    const name = (t.status === "private" || (t as any).private === true) && !String(t.name).includes("包團") ? `${t.name}包團` : t.name;
    return `${range(t)} ${name} ${Number(t.registered)}位`;
  });
  const total = list.reduce((a, t) => a + (Number(t.registered) || 0), 0);
  return `📝 報名人數｜${fmtDate(today)}\n\n${lines.join("\n")}\n\n共 ${list.length} 團、${total} 位`;
}

// ───────── 報名新增統計 ─────────
// 資料來源：trip-sync 寫入的 signupDates（每人第一次填表的時間「YYYY-MM-DD HH:MM」，只有時間沒有姓名）；
// 被槓掉／取消的人不算（淨人數）；倒團、未成團的梯次不算。時間一律是台灣時間、以 00:00 為一天的開始。
//   每天 07:00（跟待辦同一次推播）：前一天 00:00～23:59 新增（群組打「昨日」也一樣）
//   每月 1 號 07:00：另外推上個月各梯次累積新增＋各行程圓餅圖（群組打「12新增」「202612新增」）
//   群組打「新增」：本週（週一起）、本月累積到現在；「2026新增」：整年累計＋圓餅圖
type Cnt = { t: Trip; n: number };
const stampOf = (x: unknown) => { const s = String(x); return s.length === 10 ? `${s} 00:00` : s; };
async function signupTrips(): Promise<Trip[]> {
  const { data, error } = await db.from("trips").select("id,data");
  if (error) throw new Error(error.message);
  return (data || []).map((r: any) => ({ id: r.id, ...r.data }) as Trip)
    .filter((t) => Array.isArray(t.signupDates) && t.signupDates.length && !["collapsed", "notFormed"].includes(t.status));
}
// [from, to) 之間的新增，依出發日排序
function countIn(trips: Trip[], from: string, to: string): Cnt[] {
  return trips.map((t) => ({ t, n: (t.signupDates as unknown[]).map(stampOf).filter((d) => d >= from && d < to).length }))
    .filter((x) => x.n > 0).sort((a, b) => a.t.date.localeCompare(b.t.date) || String(a.t.name).localeCompare(String(b.t.name)));
}
const tripLabel = (t: Trip) => {
  const s = parseD(t.date);
  let r = `${s.getUTCMonth() + 1}/${s.getUTCDate()}`;
  if (t.dateEnd && t.dateEnd !== t.date) {
    const e = parseD(t.dateEnd);
    r += e.getUTCMonth() === s.getUTCMonth() ? `-${e.getUTCDate()}` : `-${e.getUTCMonth() + 1}/${e.getUTCDate()}`;
  }
  const yr = s.getUTCFullYear() !== parseD(todayStr()).getUTCFullYear() ? `${s.getUTCFullYear()}/` : "";
  const nm = (t.status === "private" || (t as any).private === true) && !String(t.name).includes("包團") ? `${t.name}包團` : t.name;
  return `${yr}${r} ${nm}`;
};
// 相同行程一起算：去掉「包團」，＆／& 視為相同；幾天幾夜不同算不同行程
// 名稱沒寫幾天幾夜的（例如「眠月線」）用出團日期補上，才會跟「眠月線2天1夜」算同一個；「兩天一夜」也視為 2天1夜
const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 兩: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const toNum = (x: string) => /^\d+$/.test(x) ? +x : (CN_NUM[x] ?? NaN);
const routeOf = (t: Trip) => {
  let base = String(t.name).replace(/[（(]?包團[)）]?/g, "").replace(/[&＆]/g, "＆").replace(/\s+/g, "").trim() || String(t.name);
  const m = base.match(/([0-9一二兩两三四五六七八九十]+)天([0-9一二兩两三四五六七八九十]+)夜/);
  if (m && !isNaN(toNum(m[1])) && !isNaN(toNum(m[2]))) return base.replace(m[0], "") + `${toNum(m[1])}天${toNum(m[2])}夜`;
  if (t.dateEnd && t.dateEnd > t.date) {
    const span = Math.round((parseD(t.dateEnd).getTime() - parseD(t.date).getTime()) / 864e5) + 1;
    base += `${span}天${span - 1}夜`;
  }
  return base;
};
const sumN = (cs: Cnt[]) => cs.reduce((a, c) => a + c.n, 0);
const ymdZh = (d: string) => `${+d.slice(0, 4)}年${+d.slice(5, 7)}月${+d.slice(8, 10)}日（${DAYS[parseD(d).getUTCDay()]}）`;
const nextDay = (d: string) => dateStr(addDays(parseD(d), 1));
// ISO 週次（週一開始）
function isoWeek(d: string): { year: number; week: number } {
  const x = parseD(d); const dow = (x.getUTCDay() + 6) % 7;
  const th = addDays(x, 3 - dow);   // 同一週的週四
  const y = th.getUTCFullYear();
  const jan4 = parseD(`${y}-01-04`);
  return { year: y, week: 1 + Math.round((th.getTime() - addDays(jan4, -((jan4.getUTCDay() + 6) % 7)).getTime()) / (7 * 864e5)) };
}
const nowStampTW = () => { const n = new Date(Date.now() + 8 * 3600000); return `${dateStr(n)} ${pad(n.getUTCHours())}:${pad(n.getUTCMinutes())}`; };

// 每天：某一天 00:00～23:59 的新增
async function dayReport(day: string, header = "📅 昨日新增報名"): Promise<string> {
  const cs = countIn(await signupTrips(), `${day} 00:00`, `${nextDay(day)} 00:00`);
  const head = `${header}｜${ymdZh(day)}\n（${fmtShort(day)} 00:00～23:59 填表）`;
  if (!cs.length) return `${head}\n\n這天沒有新增報名`;
  return `${head}\n\n共 ${sumN(cs)} 位\n\n${cs.map((c) => `▍${tripLabel(c.t)} +${c.n}`).join("\n")}`.slice(0, 4900);
}

// 「新增」：本週（週一 00:00 起）與本月（1 號 00:00 起）累積到現在
async function weekMonthReport(): Promise<string> {
  const trips = await signupTrips();
  const today = todayStr(), now = nowStampTW(), D = parseD(today);
  const weekStart = dateStr(addDays(D, -((D.getUTCDay() + 6) % 7)));
  const monthStart = today.slice(0, 8) + "01";
  const w = countIn(trips, `${weekStart} 00:00`, now), m = countIn(trips, `${monthStart} 00:00`, now);
  const { year, week } = isoWeek(today);
  const wk = new Map(w.map((c) => [c.t.id, c.n]));
  const head = [
    `📈 報名新增｜統計到 ${fmtShort(today)} ${now.slice(11)}`,
    `本週：${year}年第${week}週（${fmtShort(weekStart)}～${fmtShort(dateStr(addDays(parseD(weekStart), 6)))}）共 ${sumN(w)} 位`,
    `本月：${+today.slice(0, 4)}年${+today.slice(5, 7)}月 共 ${sumN(m)} 位`,
  ].join("\n");
  if (!m.length && !w.length) return `${head}\n\n本月還沒有新增報名`;
  const ids = new Set([...m, ...w].map((c) => c.t.id));
  const rows = [...m, ...w.filter((c) => !m.some((x) => x.t.id === c.t.id))].filter((c) => ids.has(c.t.id))
    .sort((a, b) => a.t.date.localeCompare(b.t.date));
  const mm = new Map(m.map((c) => [c.t.id, c.n]));
  return `${head}\n\n${rows.map((c) => `▍${tripLabel(c.t)}\n　本週 ${wk.get(c.t.id) || 0}｜本月 ${mm.get(c.t.id) || 0}`).join("\n")}`.slice(0, 4900);
}

// 月／年累計：各行程圓餅圖＋佔比（Flex 卡片）；月報另外列各梯次
async function summaryReport(from: string, to: string, title: string, perTrip: boolean): Promise<any[]> {
  const cs = countIn(await signupTrips(), `${from} 00:00`, `${to} 00:00`);
  const total = sumN(cs);
  const period = `${fmtShort(from)}～${fmtShort(dateStr(addDays(parseD(to), -1)))}`;
  if (!total) return [{ type: "text", text: `${title}\n（${period}）\n\n沒有新增報名` }];
  const byRoute = new Map<string, number>();
  for (const c of cs) byRoute.set(routeOf(c.t), (byRoute.get(routeOf(c.t)) || 0) + c.n);
  let routes = [...byRoute.entries()].sort((a, b) => b[1] - a[1]);
  if (routes.length > PIE_COLORS.length) {
    const keep = routes.slice(0, PIE_COLORS.length - 1);
    routes = [...keep, ["其他", routes.slice(PIE_COLORS.length - 1).reduce((a, r) => a + r[1], 0)]];
  }
  const pct = (n: number) => `${(Math.round((n / total) * 1000) / 10).toFixed(1)}%`;
  const imgUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/line-remind?pie=1&v=${routes.map((r) => r[1]).join(",")}`;
  const legend = routes.map(([name, n], i) => ({
    type: "box", layout: "horizontal", spacing: "sm", margin: "sm", alignItems: "center",
    contents: [
      { type: "box", layout: "vertical", width: "12px", height: "12px", cornerRadius: "2px", backgroundColor: PIE_COLORS[i], contents: [] },
      { type: "text", text: name, size: "sm", color: INK, flex: 5, wrap: true },
      { type: "text", text: `${n} 位`, size: "sm", color: SUB, flex: 2, align: "end" },
      { type: "text", text: pct(n), size: "sm", color: INK, weight: "bold", flex: 2, align: "end" },
    ],
  }));
  const body: any[] = [
    { type: "text", text: title, weight: "bold", size: "md", color: INK, wrap: true },
    { type: "text", text: `${period}｜共 ${total} 位`, size: "sm", color: SUB, margin: "xs" },
    { type: "separator", margin: "md" },
    { type: "text", text: "各行程佔比", weight: "bold", size: "sm", color: INK, margin: "md" },
    ...legend,
  ];
  if (perTrip) {
    body.push({ type: "separator", margin: "lg" }, { type: "text", text: "各梯次新增", weight: "bold", size: "sm", color: INK, margin: "md" });
    for (const c of cs) body.push({ type: "text", text: `${tripLabel(c.t)} +${c.n}`, size: "xs", color: SUB, wrap: true, margin: "xs" });
  }
  const bubble = (b: any[]) => ({
    type: "flex", altText: `${title}｜共 ${total} 位`.slice(0, 400),
    contents: {
      type: "bubble", size: "giga",
      hero: { type: "image", url: imgUrl, size: "full", aspectRatio: "1:1", aspectMode: "fit", backgroundColor: "#FFFFFF" },
      body: { type: "box", layout: "vertical", contents: b },
    },
  });
  let msg = bubble(body);
  if (JSON.stringify(msg).length > 28000) msg = bubble(body.slice(0, 5 + legend.length));   // 太長就只留圓餅圖與佔比
  return [msg];
}
const monthRange = (y: number, m: number) => {
  const from = `${y}-${pad(m)}-01`;
  const to = m === 12 ? `${y + 1}-01-01` : `${y}-${pad(m + 1)}-01`;
  return { from, to };
};
async function monthReport(y: number, m: number, header = "📊 月報名新增") {
  const { from, to } = monthRange(y, m);
  return summaryReport(from, to, `${header}｜${y}年${m}月`, true);
}
async function yearReport(y: number) {
  return summaryReport(`${y}-01-01`, `${y + 1}-01-01`, `📊 年度報名新增｜${y}年`, false);
}

// 每天 07:00 的報名部分：昨日新增；每月 1 號另外附上個月報（跟待辦放在同一次推播，省推播額度）
async function signupReportMessages(): Promise<any[]> {
  const today = todayStr();
  const msgs: any[] = [{ type: "text", text: await dayReport(dateStr(addDays(parseD(today), -1))) }];
  if (today.endsWith("-01")) {
    const lm = addDays(parseD(today), -1);
    msgs.push(...await monthReport(lm.getUTCFullYear(), lm.getUTCMonth() + 1, "📊 上個月報名新增"));
  }
  return msgs;
}

// ───────── LINE API ─────────
async function lineApi(path: string, body?: unknown) {
  const res = await fetch(`https://api.line.me${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${LINE_TOKEN}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const txt = await res.text();
  if (!res.ok) throw new Error(`LINE ${res.status}: ${txt.slice(0, 300)}`);
  return txt ? JSON.parse(txt) : {};
}
const asMsgs = (m: string | any[]) => typeof m === "string" ? [{ type: "text", text: m }] : m;
const push = (to: string, m: string | any[]) => lineApi("/v2/bot/message/push", { to, messages: asMsgs(m) });
const reply = (token: string, m: string | any[]) => lineApi("/v2/bot/message/reply", { replyToken: token, messages: asMsgs(m) });

async function targetName(src: any): Promise<string> {
  try {
    if (src.type === "group") return (await lineApi(`/v2/bot/group/${src.groupId}/summary`)).groupName || "";
  } catch (e) { console.error(e); }
  return "";
}

async function setEnabled(id: string, enabled: boolean) {
  const { error } = await db.from("line_targets").update({ enabled, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) throw new Error(error.message);
}

// withSignup：每天 07:00 排程用，報名日報（＋月報）和待辦合成一次推播（一次推播最多 5 則訊息，這裡最多 3 則）
async function sendAll(withSignup = false) {
  const rem = await loadReminders();
  const todo = dailyMessages(rem);
  let signup: any[] = [];
  if (withSignup) {
    try { signup = await signupReportMessages(); } catch (e) { console.error("signup report", e); }
  }
  const all = [...signup, ...(todo || [])];
  const msgs = all.length ? all : null;
  const count = rem.overdue.length + rem.dueToday.length + rem.dueTomorrow.length;
  const { data: targets, error } = await db.from("line_targets").select("id,name").eq("enabled", true).eq("kind", "group");
  if (error) throw new Error(error.message);
  const results: { id: string; name: string; ok: boolean; error?: string }[] = [];
  if (msgs) {
    for (const t of targets || []) {
      try { await push(t.id, msgs); results.push({ id: t.id, name: t.name, ok: true }); }
      catch (e) { results.push({ id: t.id, name: t.name, ok: false, error: String((e as Error).message || e) }); }
    }
  }
  const result = { at: new Date().toISOString(), trips: count, sent: !!msgs, messages: msgs?.length || 0, targets: results };
  await db.from("line_remind_config").update({ last_run: result }).eq("id", 1);
  return result;
}

// ───────── 驗證 ─────────
async function sha256hex(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function sameStr(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function lineSignatureOk(body: string, sig: string) {
  if (!LINE_SECRET || !sig) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(LINE_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return sameStr(btoa(String.fromCharCode(...mac)), sig);
}

// ───────── LINE webhook ─────────
// 這個官方帳號也對客人開放，所以：
//   - 只處理「群組」；客人的一對一私訊、加好友一律不理會，也不綁定
//   - 機器人被拉進任何群組只會記下來、預設「不提醒」，要在後台「LINE 提醒」按開啟（避免客人把機器人拉進自己的群組就收到團務資料）
//   - 「待辦」「解除提醒」只在已開啟的群組有作用
const HELP = "可用指令：\n・待辦：已逾期、今天、明天要做的事\n・全部待辦：14 天內的待辦清單\n・報名：各團目前報名人數\n・昨日：昨天新增的報名\n・新增：本週、本月累積新增\n・12新增／202612新增：某個月累積新增＋圓餅圖\n・2026新增：整年累計新增＋圓餅圖\n・解除提醒：停止每日提醒（要再開啟請到後台「規則設定 → LINE 提醒」）";
// 「12新增」「202612新增」（也接受「12月新增」「2026年12月新增」）；「2026新增」是年度
const MONTH_CMD = /^(?:(\d{4})\s*年?\s*)?(\d{1,2})\s*月?\s*新增$/;
async function onLineEvent(ev: any) {
  const src = ev.source || {};
  if (src.type !== "group" || !src.groupId) return;
  const id = src.groupId;
  if (ev.type === "join") {
    const { data: row } = await db.from("line_targets").select("id").eq("id", id).maybeSingle();
    if (!row) {
      const { error } = await db.from("line_targets").insert({ id, kind: "group", name: await targetName(src), enabled: false });
      if (error) throw new Error(error.message);
    }
    return;
  }
  if (ev.type === "leave") { await setEnabled(id, false); return; }
  if (ev.type !== "message" || ev.message?.type !== "text") return;
  const { data: row } = await db.from("line_targets").select("id,name,enabled").eq("id", id).maybeSingle();
  if (!row?.enabled) return;
  if (!row.name) { const name = await targetName(src); if (name) await db.from("line_targets").update({ name }).eq("id", id); }
  const msg = String(ev.message.text || "").trim();
  if (await permitOnText(db, reply, id, msg, ev.replyToken)) return;
  if (/^(待辦|待办)$/.test(msg)) {
    const msgs = dailyMessages(await loadReminders(), "📋 目前待辦");
    await reply(ev.replyToken, msgs || "🎉 沒有逾期、今天或明天到期的待辦事項\n（打「全部待辦」看 14 天內的清單）");
  } else if (/^(昨日|昨天)(新增)?$/.test(msg)) {
    await reply(ev.replyToken, await dayReport(dateStr(addDays(parseD(todayStr()), -1))));
  } else if (/^(新增|新增報名|新增报名)$/.test(msg)) {
    await reply(ev.replyToken, await weekMonthReport());
  } else if (MONTH_CMD.test(msg)) {
    const m = msg.match(MONTH_CMD)!;
    const mon = +m[2], today = todayStr();
    if (mon < 1 || mon > 12) return;
    // 沒寫年份：今年；這個月份今年還沒到就用去年
    const y = m[1] ? +m[1] : (mon > +today.slice(5, 7) ? +today.slice(0, 4) - 1 : +today.slice(0, 4));
    await reply(ev.replyToken, await monthReport(y, mon));
  } else if (/^(\d{4})\s*年?\s*新增$/.test(msg)) {
    await reply(ev.replyToken, await yearReport(+msg.match(/^(\d{4})/)![1]));
  } else if (/^(報名|报名|報名人數|报名人数)$/.test(msg)) {
    await reply(ev.replyToken, await signupMessage());
  } else if (/^(全部待辦|全部待办)$/.test(msg)) {
    const { text } = await currentMessage("all", "📋 14 天內待辦事項");
    await reply(ev.replyToken, text || "🎉 目前 14 天內沒有待辦事項");
  } else if (/^(解除|關閉|关闭|停止)提醒$/.test(msg)) {
    await setEnabled(id, false);
    await reply(ev.replyToken, "已停止每日提醒。要再開啟請到後台「規則設定 → LINE 提醒」。");
  } else if (/^(團務說明|團務指令)$/.test(msg)) {
    await reply(ev.replyToken, HELP);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  // 驗證碼圖片、圓餅圖給 LINE 下載
  if (req.method === "GET") {
    const u = new URL(req.url);
    const pie = await pieImage(u);
    if (pie) return pie;
    const r = await permitImage(db, u);
    return r || json({ error: "POST only" }, 405);
  }
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const raw = await req.text();
  try {
    await loadCreds();
    // LINE webhook
    const sig = req.headers.get("x-line-signature");
    if (sig !== null) {
      if (!(await lineSignatureOk(raw, sig))) return json({ error: "bad signature" }, 401);
      const body = JSON.parse(raw || "{}");
      for (const ev of body.events || []) {
        try { await onLineEvent(ev); } catch (e) { console.error("line event", e); }
      }
      return json({ ok: true });
    }

    const b = JSON.parse(raw || "{}");
    const action = String(b.action || "");

    if (action === "cron_signup" || action === "test_signup") {
      const { data: cfg } = await db.from("line_remind_config").select("cron_key").eq("id", 1).single();
      const key = req.headers.get("x-cron-key") || "";
      if (!cfg?.cron_key || !sameStr(key, cfg.cron_key)) return json({ error: "bad key" }, 401);
      if (action === "test_signup") {   // 只算、不傳
        const today = todayStr(), y = +today.slice(0, 4), m = +today.slice(5, 7);
        return json({ yesterday: await dayReport(dateStr(addDays(parseD(today), -1))), weekMonth: await weekMonthReport(),
          month: await monthReport(b.y || y, b.m || m), year: await yearReport(b.y || y) });
      }
      // 已併入 07:00 的 cron（報名日報＋待辦一次推播）；保留這個 action 以免舊排程呼叫時重複推播
      return json({ skipped: "merged into cron" });
    }

    if (action === "cron") {
      const { data: cfg } = await db.from("line_remind_config").select("cron_key").eq("id", 1).single();
      const key = req.headers.get("x-cron-key") || "";
      if (!cfg?.cron_key || !sameStr(key, cfg.cron_key)) return json({ error: "bad key" }, 401);
      if (!LINE_TOKEN) return json({ error: "LINE_CHANNEL_ACCESS_TOKEN 未設定" }, 500);
      return json(await sendAll(true));
    }

    if (action.startsWith("permit:")) {
      if (!(await permitAuthOk(db, req.headers.get("x-permit-key") || ""))) return json({ error: "bad key" }, 401);
      if (!LINE_TOKEN) return json({ error: "LINE_CHANNEL_ACCESS_TOKEN 未設定" }, 500);
      return json(await permitAction(db, push, action, b));
    }

    if (action.startsWith("admin:")) {
      const pw = (req.headers.get("x-admin-pw") || "").trim().normalize("NFKC");
      const want = (Deno.env.get("WISH_ADMIN_PW_HASH") || DEFAULT_ADMIN_PW_HASH).toLowerCase();
      if (!pw || !sameStr(await sha256hex(pw), want)) return json({ error: "後台密碼錯誤" }, 401);
      switch (action) {
        case "admin:status": {
          const { data: targets } = await db.from("line_targets").select("id,kind,name,enabled,updated_at").order("created_at");
          const { data: cfg } = await db.from("line_remind_config").select("last_run").eq("id", 1).single();
          const { text } = await currentMessage();
          return json({ configured: !!(LINE_TOKEN && LINE_SECRET), targets: targets || [], lastRun: cfg?.last_run || null, preview: text });
        }
        case "admin:send":
          if (!LINE_TOKEN) return json({ error: "還沒設定 LINE_CHANNEL_ACCESS_TOKEN" }, 400);
          return json(await sendAll());
        case "admin:toggle":
          await setEnabled(String(b.id || ""), !!b.enabled);
          return json({ ok: true });
        case "admin:remove": {
          const { error } = await db.from("line_targets").delete().eq("id", String(b.id || ""));
          if (error) throw new Error(error.message);
          return json({ ok: true });
        }
        case "admin:notify": {
          if (!LINE_TOKEN) return json({ error: "還沒設定 LINE_CHANNEL_ACCESS_TOKEN" }, 400);
          const text = String(b.text || "").slice(0, 4900);
          if (!text) return json({ error: "text is required" }, 400);
          const { data: targets } = await db.from("line_targets").select("id,name").eq("enabled", true).eq("kind", "group");
          const results: { id: string; name: string; ok: boolean; error?: string }[] = [];
          for (const t of targets || []) {
            try { await push(t.id, text); results.push({ id: t.id, name: t.name, ok: true }); }
            catch (e) { results.push({ id: t.id, name: t.name, ok: false, error: String((e as Error).message || e) }); }
          }
          return json({ ok: true, targets: results });
        }
      }
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
