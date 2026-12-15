// 嚮導管理 API（Supabase Edge Function）
//
// 嚮導前台（guide.html，用 Google 登入；第一次登入自動建檔，後台「確認加入」前不能報帳；停用的不能登入）：
//   { action:'me', id_token }                  → 自己的資料、證照、排班、可出團日期、報帳單、可選的團
//   { action:'me:profile', id_token, ... }     → 修改自己的基本資料與匯款帳戶
//   { action:'me:cert' | 'me:certDelete' }     → 新增／修改／刪除自己的證照
//   { action:'me:photo', photo_ok, photo_gear[], photo_skills[], photo_note } → 攝影能力
//   { action:'me:plan' | 'me:planDelete' }     → 新增／修改／刪除準備考取的證照
//   { action:'me:avail', days:[{day,status}], notify } → 標記可出團日期（status: ok / no / ''＝清除）；notify 時寄信告訴嚮導符合空檔的徵嚮導團
//   後台 admin:assign 排入時寄信並設定 2 天回覆期限；admin:remind 再寄一次
//   { action:'me:apply', trip_id, on }         → 報名／取消報名徵嚮導中的團
//   { action:'me:shift', id, status, note }    → 回覆排班（confirmed / declined）
//   { action:'me:upload', kind, type }         → 拿一個上傳單據／證照照片的短時效連結
//   { action:'me:claim' | 'me:claimDelete' }   → 送出／修改／撤回報帳單（只有待審核、已退回的可以改）
// 後台（index.html 的「嚮導管理」分頁）：{ action:'admin:*' } + header x-admin-pw
//
// 需要的 secrets（Supabase → Edge Functions → Secrets，和許願池共用）：
//   RESEND_API_KEY / NOTIFY_EMAIL  有新的報帳單時寄信到內部信箱（沒設定的話功能照常，只是不寄信）
//   GUIDE_MAIL_FROM                寄件者，預設用 MAIL_FROM，再沒有就是 onboarding@resend.dev
//   GOOGLE_CLIENT_ID               Google 登入用的 OAuth 用戶端 ID（預設與許願池相同）
//   ADMIN_PW_HASH                  後台密碼的 SHA-256，預設與團務系統相同
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 由 Supabase 自動提供。

import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-pw",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);
const BUCKET = "guide-files";
const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CLIENT_ID") || "22776721346-0ctm7jsjkmi0cjokhnm0r3t0cpoa0e2r.apps.googleusercontent.com";
// Google 登入跳轉模式登入完要回到的嚮導前台（只會轉回這個固定網址）
const GUIDE_SITE = Deno.env.get("GUIDE_SITE") || "https://admin.wildgateoutdoor.com/guide.html";
const TZ_OFFSET_H = 8; // 台灣時間
const FILE_URL_TTL = 60 * 60; // 照片檢視連結 1 小時有效

const CLAIM_CATEGORIES = ["交通", "餐費", "住宿", "門票／入園", "裝備", "雜支", "其他"];
const ROLES = ["lead", "assist", "trainee"];

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
async function maybe<T>(q: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T | null> {
  const r = await q;
  if (r.error) throw new HttpError(500, r.error.message);
  return r.data;
}
function must<T>(res: { data: T | null; error: { message: string; code?: string } | null }): NonNullable<T> {
  if (res.error) throw new HttpError(500, res.error.message);
  return res.data as NonNullable<T>;
}

// ── 輸入檢查 ──
const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);
const strOrNull = (v: unknown, max = 500) => { const s = str(v, max); return s || null; };
function reqStr(v: unknown, field: string, max = 100) {
  const s = str(v, max);
  if (!s) throw new HttpError(400, `請填寫${field}`);
  return s;
}
function email(v: unknown) {
  const s = str(v, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) throw new HttpError(400, "Email 格式不正確");
  return s;
}
function phone(v: unknown, field = "手機") {
  const s = str(v, 30);
  if (!s) return null;
  if (!/^[0-9+\-\s()#]{8,30}$/.test(s)) throw new HttpError(400, `${field}格式不正確`);
  return s;
}
function dateOrNull(v: unknown, field = "日期") {
  const s = str(v, 10);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(Date.parse(s))) throw new HttpError(400, `${field}格式不正確`);
  return s;
}
function reqDate(v: unknown, field = "日期") {
  const s = dateOrNull(v, field);
  if (!s) throw new HttpError(400, `請填寫${field}`);
  return s;
}
const uuid = (v: unknown) => {
  const s = str(v, 40);
  if (!/^[0-9a-f-]{36}$/i.test(s)) throw new HttpError(400, "資料不正確，請重新整理");
  return s;
};
const tripId = (v: unknown) => {
  const s = str(v, 80);
  if (!s) return null;
  if (!/^[A-Za-z0-9_\-:.]+$/.test(s)) throw new HttpError(400, "活動資料不正確，請重新整理");
  return s;
};
// 金額：正整數元（資料庫 numeric(12,0)），以字串或數字傳入
function amount(v: unknown, field = "金額") {
  const s = String(v ?? "").replace(/[,\s$元]/g, "");
  if (!/^[0-9]{1,9}$/.test(s) || Number(s) <= 0) throw new HttpError(400, `${field}請填正整數`);
  return Number(s);
}
function idNumber(v: unknown) {
  const s = str(v, 20).toUpperCase();
  if (!s) return null;
  if (!/^[A-Z][A-Z0-9][0-9]{8}$/.test(s)) throw new HttpError(400, "身分證字號（或居留證號）格式不正確");
  return s;
}
function bank(o: Record<string, unknown>) {
  const code = str(o.bank_code, 10);
  if (code && !/^[0-9]{3}$/.test(code)) throw new HttpError(400, "銀行代碼請填 3 碼數字（例：822）");
  const acct = str(o.bank_account, 30).replace(/[\s-]/g, "");
  if (acct && !/^[0-9]{6,20}$/.test(acct)) throw new HttpError(400, "銀行帳號請填數字");
  return { bank_code: code || null, bank_name: strOrNull(o.bank_name, 60), bank_account: acct || null, account_name: strOrNull(o.account_name, 60) };
}
function todayTW() {
  return new Date(Date.now() + TZ_OFFSET_H * 3600e3).toISOString().slice(0, 10);
}
function addDays(d: string, n: number) {
  const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10);
}
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const fmtMoney = (n: number) => "$" + Number(n || 0).toLocaleString("en-US");

// ── 檔案（私有 bucket）──
// 路徑一律是「嚮導 id / r(單據) 或 c(證照) / 隨機 id.副檔名」，伺服器檢查路徑屬於這位嚮導
const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "application/pdf": "pdf" };
const PATH_RE = /^([0-9a-f-]{36})\/(r|c)\/[0-9a-f-]{36}\.(jpg|png|webp|pdf)$/;
function filePath(v: unknown, guideId: string, kind: "r" | "c") {
  const s = str(v, 200);
  const m = s.match(PATH_RE);
  if (!m || m[1] !== guideId || m[2] !== kind) throw new HttpError(400, "照片資料不正確，請重新上傳");
  return s;
}
async function signedUrls(paths: string[]) {
  const uniq = [...new Set(paths.filter(Boolean))];
  if (!uniq.length) return {} as Record<string, string>;
  const { data, error } = await db.storage.from(BUCKET).createSignedUrls(uniq, FILE_URL_TTL);
  if (error) { console.error("signed urls", error); return {}; }
  const out: Record<string, string> = {};
  for (const x of data || []) if (x.path && x.signedUrl) out[x.path] = x.signedUrl;
  return out;
}
async function removeFiles(paths: string[]) {
  const uniq = [...new Set(paths.filter(Boolean))];
  if (!uniq.length) return;
  const { error } = await db.storage.from(BUCKET).remove(uniq);
  if (error) console.error("remove files", error);
}

// ── 寄信（Resend，和許願池共用設定）──
function mailConfigured() {
  return !!(Deno.env.get("RESEND_API_KEY") && Deno.env.get("NOTIFY_EMAIL"));
}
// toGuide：寄給嚮導本人（沒給就寄到內部信箱 NOTIFY_EMAIL）
async function sendMail(subject: string, rows: [string, unknown][], intro: string, replyTo?: string, toGuide?: string) {
  const key = Deno.env.get("RESEND_API_KEY");
  const to = toGuide ? [toGuide] : (Deno.env.get("NOTIFY_EMAIL") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!key || !to.length) { console.warn("mail not configured, skip:", subject); return false; }
  const html = `<div style="font-family:-apple-system,'PingFang TC','Microsoft JhengHei',sans-serif;color:#253D33;max-width:560px">
    <div style="background:#2e3c26;color:#F3EFE6;padding:14px 18px;border-radius:8px 8px 0 0;font-weight:700">${toGuide ? "入野門出團夥伴專區" : "入野門嚮導報帳"}</div>
    <div style="border:1px solid #E2DED5;border-top:none;padding:18px;border-radius:0 0 8px 8px">
      <p style="margin:0 0 14px;font-size:15px">${esc(intro)}</p>
      <table style="border-collapse:collapse;font-size:14px;width:100%">
        ${rows.map(([k, v]) => `<tr><td style="padding:6px 12px 6px 0;color:#8A9990;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:6px 0">${esc(v).replace(/\n/g, "<br>")}</td></tr>`).join("")}
      </table>
    </div></div>`;
  const text = intro + "\n\n" + rows.map(([k, v]) => `${k}：${v ?? ""}`).join("\n");
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: Deno.env.get("GUIDE_MAIL_FROM") || Deno.env.get("MAIL_FROM") || "入野門嚮導報帳 <onboarding@resend.dev>",
        to, subject, html, text, ...(replyTo ? { reply_to: replyTo } : {}),
      }),
    });
    if (!res.ok) { console.error("resend", res.status, await res.text()); return false; }
    return true;
  } catch (e) { console.error("resend", e); return false; }
}

// ── 團務系統連動 ──
type Trip = {
  id: string; name: string; date: string; dateEnd?: string; status?: string; registered?: number; capacity?: number;
  departure?: { location?: string; time?: string; notes?: string }; remindTrip?: string;
};
async function loadTrips(): Promise<Trip[]> {
  const rows = must(await db.from("trips").select("id,data"));
  return rows.map((r: any) => ({ ...r.data, id: r.id }));
}
// 排班回覆期限：排入後 2 天
const RESPOND_HOURS = 48;
const respondBy = () => new Date(Date.now() + RESPOND_HOURS * 3600e3).toISOString();
function fmtTW(iso: string) {
  const x = new Date(Date.parse(iso) + TZ_OFFSET_H * 3600e3);
  return `${x.getUTCMonth() + 1}/${x.getUTCDate()}（${"日一二三四五六"[x.getUTCDay()]}）${String(x.getUTCHours()).padStart(2, "0")}:${String(x.getUTCMinutes()).padStart(2, "0")}`;
}
const ROLE_NAME: Record<string, string> = { lead: "領隊嚮導", assist: "協作嚮導", trainee: "實習" };
// 寄排班通知信給嚮導（寄信失敗不影響排班），回傳是否寄出
async function mailAssign(g: any, tid: string, role: string, due: string, again = false) {
  if (!g?.email) return false;
  try {
    const t: any = await maybe(db.from("trips").select("data").eq("id", tid).maybeSingle());
    const d = t?.data || {};
    const date = `${d.date || ""}${d.dateEnd && d.dateEnd !== d.date ? " ~ " + d.dateEnd : ""}`;
    return await sendMail(`【入野門排班】${again ? "提醒：" : ""}請在 ${fmtTW(due)} 前確認：${d.name || tid}（${date}）`, [
      ["活動", d.name || tid], ["日期", date], ["角色", ROLE_NAME[role] || role], ["回覆期限", fmtTW(due)],
      ["下一步", `1. 到出團夥伴專區按「可以出團」或「無法出團」：${GUIDE_SITE}\n2. 到入野門官方 LINE 完成交接`],
    ], `${g.name || ""} 你好，入野門${again ? "再次提醒，" : "已"}將你排入這團帶隊。請在 ${fmtTW(due)} 前到出團夥伴專區回覆能否出團，並至入野門官方 LINE 完成交接，謝謝！`, undefined, g.email);
  } catch (e) { console.error("assign mail", e); return false; }
}

// 徵嚮導中的團：團務列表按了「找嚮導」、還沒排到嚮導、還沒出發
function isRecruiting(t: any, today: string) {
  return t.needGuide === true && !String(t.guide || "").trim() && !!t.date && t.date >= today && !["collapsed", "done"].includes(t.status);
}
function tripDays(t: Trip) {
  const out: string[] = [];
  for (let d = t.date; d <= (t.dateEnd || t.date) && out.length < 60; d = addDays(d, 1)) out.push(d);
  return out;
}
const tripBrief = (t: Trip) => ({ id: t.id, name: t.name, date: t.date, dateEnd: t.dateEnd || null, status: t.status || null });

// ── Google 登入 ──
async function googleIdentity(token: unknown) {
  const t = str(token, 4000);
  if (!t) throw new HttpError(401, "請先登入");
  let info: any = null;
  try {
    const res = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(t));
    if (res.ok) info = await res.json();
  } catch (e) { console.error("tokeninfo", e); }
  const ok = info && info.aud === GOOGLE_CLIENT_ID && ["accounts.google.com", "https://accounts.google.com"].includes(info.iss) &&
    String(info.email_verified) === "true" && Number(info.exp) * 1000 > Date.now() && info.email;
  if (!ok) throw new HttpError(401, "登入已過期，請重新登入");
  return { email: String(info.email).toLowerCase(), name: String(info.name || "").trim().slice(0, 50) };
}
// Google 登入「跳轉模式」：Google 把登入結果（credential）用表單 POST 到這裡，確認後放在網址 # 後面帶回嚮導前台
async function googleRedirect(req: Request) {
  let cred = "";
  try { cred = String((await req.formData()).get("credential") || ""); } catch { /* 表單格式不對 */ }
  let to = GUIDE_SITE + "#login";
  if (cred) {
    try { await googleIdentity(cred); to = GUIDE_SITE + "#cred=" + encodeURIComponent(cred); }
    catch { to = GUIDE_SITE + "#login-err"; }
  }
  return new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
// 第一次登入的人自動建檔（pending），後台確認加入前只能填自己的資料
async function currentGuide(token: unknown) {
  const id = await googleIdentity(token);
  const me = id.email;
  let g: any = await maybe(db.from("guides").select("*").eq("email", me).maybeSingle());
  if (!g) {
    const r = await db.from("guides").insert({ email: me, name: id.name || me.split("@")[0], pending: true, active: true }).select("*").single();
    if (r.error?.code === "23505") g = await maybe(db.from("guides").select("*").eq("email", me).maybeSingle());
    else {
      g = must(r);
      await sendMail(`【嚮導專區】新嚮導加入：${g.name}`, [["姓名", g.name], ["Gmail", me]],
        "有新的嚮導用 Google 登入嚮導專區。請到團務系統「嚮導管理 → 嚮導名單」看他的資料，確認後按「確認加入」。", me);
    }
  }
  if (!g.active) throw new HttpError(403, "你的嚮導帳號已停用，請聯絡入野門");
  return g;
}

// ── 嚮導前台 ──
const PUBLIC_GUIDE_FIELDS = "id,email,name,phone,birthday,id_number,address,emergency_name,emergency_phone,bank_code,bank_name,bank_account,account_name,level,photo_ok,photo_gear,photo_skills,photo_note";
const PHOTO_GEAR = ["手機", "相機（單眼／微單）", "運動攝影機（GoPro 等）", "空拍機", "360 相機", "穩定器"];
const PHOTO_SKILLS = ["拍照", "錄影", "剪輯短影音", "空拍"];
const pickList = (v: unknown, allow: string[]) => (Array.isArray(v) ? v : []).map((x) => str(x, 30)).filter((x, i, a) => allow.includes(x) && a.indexOf(x) === i);

async function claimsWithItems(filter: { guideId?: string }) {
  let q = db.from("guide_claims").select("*").order("submitted_at", { ascending: false });
  if (filter.guideId) q = q.eq("guide_id", filter.guideId);
  const claims: any[] = must(await q);
  if (!claims.length) return [];
  const items: any[] = [];
  const ids = claims.map((c) => c.id);
  for (let i = 0; i < ids.length; i += 200) {
    items.push(...must(await db.from("guide_claim_items").select("*").in("claim_id", ids.slice(i, i + 200)).order("sort")));
  }
  const by = new Map<string, any[]>();
  for (const it of items) { const a = by.get(it.claim_id) || []; a.push(it); by.set(it.claim_id, a); }
  return claims.map((c) => ({ ...c, items: by.get(c.id) || [] }));
}

async function me(b: Record<string, any>) {
  const g = await currentGuide(b.id_token);
  must(await db.from("guides").update({ last_login_at: new Date().toISOString() }).eq("id", g.id));
  const today = todayTW();
  const [certs, shifts, avail, claims, allTrips, plans, apps] = await Promise.all([
    db.from("guide_certs").select("*").eq("guide_id", g.id).order("expires_on", { ascending: true, nullsFirst: false }).then(must),
    db.from("guide_shifts").select("*").eq("guide_id", g.id).then(must),
    db.from("guide_availability").select("day,status").eq("guide_id", g.id).gte("day", addDays(today, -31)).then(must),
    claimsWithItems({ guideId: g.id }),
    loadTrips(),
    db.from("guide_cert_plans").select("id,name,planned_month,note").eq("guide_id", g.id).order("planned_month", { ascending: true, nullsFirst: false }).then(must),
    db.from("guide_applications").select("trip_id").eq("guide_id", g.id).then(must),
  ]) as [any[], any[], any[], any[], Trip[], any[], any[]];
  const tripMap = new Map(allTrips.map((t) => [t.id, t]));

  // 同一團的其他嚮導（名字、角色、電話，方便聯絡）
  const myTripIds = shifts.map((s) => s.trip_id);
  const mates: any[] = myTripIds.length
    ? must(await db.from("guide_shifts").select("trip_id,role,status,guide_id,guides(name,phone)").in("trip_id", myTripIds).neq("guide_id", g.id))
    : [];
  const shiftOut = shifts.map((s) => {
    const t = tripMap.get(s.trip_id);
    return {
      id: s.id, role: s.role, status: s.status, guide_note: s.guide_note, respond_by: s.respond_by,
      trip: t ? { ...tripBrief(t), registered: t.registered || 0, departure: t.departure || null, remind: t.remindTrip || "" } : { id: s.trip_id, name: "（活動已刪除）", date: null },
      mates: mates.filter((m) => m.trip_id === s.trip_id && m.status !== "declined")
        .map((m) => ({ name: m.guides?.name || "", phone: m.guides?.phone || "", role: m.role })),
    };
  }).sort((a, c) => String(a.trip.date || "").localeCompare(String(c.trip.date || "")));

  // 報帳可選的團：自己有排班的 ＋ 前後一段時間內的活動（倒團除外）
  const lo = addDays(today, -120), hi = addDays(today, 30);
  const pick = new Map<string, Trip>();
  for (const t of allTrips) if (t.date && t.date >= lo && t.date <= hi && t.status !== "collapsed") pick.set(t.id, t);
  for (const id of myTripIds) { const t = tripMap.get(id); if (t) pick.set(id, t); }
  const tripsOut = g.pending ? [] : [...pick.values()].map(tripBrief).sort((a, c) => String(c.date).localeCompare(String(a.date)));

  const applied = new Set(apps.map((a) => a.trip_id)), mine = new Set(myTripIds);
  const recruit = allTrips.filter((t) => isRecruiting(t, today) && !mine.has(t.id))
    .map((t) => ({ ...tripBrief(t), registered: t.registered || 0, capacity: t.capacity || 0, applied: applied.has(t.id) }))
    .sort((a, c) => String(a.date).localeCompare(String(c.date)));

  const paths = [...certs.map((c) => c.photo_path), ...claims.flatMap((c) => c.items.flatMap((i: any) => i.receipts))];
  const urls = await signedUrls(paths);
  const pub: Record<string, unknown> = {};
  for (const k of PUBLIC_GUIDE_FIELDS.split(",")) pub[k] = g[k];
  return {
    today, guide: pub, pending: !!g.pending, certs, plans, recruit, shifts: shiftOut, availability: avail, trips: tripsOut, urls, categories: CLAIM_CATEGORIES,
    claims: claims.map(({ guide_id: _g, ...c }) => c),
  };
}

function profileFields(b: Record<string, any>) {
  return {
    name: reqStr(b.name, "姓名", 50),
    phone: phone(b.phone),
    birthday: dateOrNull(b.birthday, "生日"),
    id_number: idNumber(b.id_number),
    address: strOrNull(b.address, 200),
    emergency_name: strOrNull(b.emergency_name, 50),
    emergency_phone: phone(b.emergency_phone, "緊急聯絡人電話"),
    ...bank(b),
    updated_at: new Date().toISOString(),
  };
}

function certFields(b: Record<string, any>, guideId: string) {
  const f = {
    name: reqStr(b.name, "證照名稱", 60),
    cert_no: strOrNull(b.cert_no, 60),
    issuer: strOrNull(b.issuer, 60),
    issued_on: dateOrNull(b.issued_on, "發證日期"),
    expires_on: dateOrNull(b.expires_on, "到期日"),
    photo_path: b.photo_path ? filePath(b.photo_path, guideId, "c") : null,
    updated_at: new Date().toISOString(),
  };
  if (f.issued_on && f.expires_on && f.expires_on < f.issued_on) throw new HttpError(400, "到期日不能早於發證日期");
  return f;
}
async function saveCert(guideId: string, b: Record<string, any>, needExpiry = false) {
  const f = certFields(b, guideId);
  if (needExpiry && !f.expires_on && !b.permanent) throw new HttpError(400, "請填寫到期日；沒有期限的證照請勾選「永久有效」");
  if (b.id) {
    const id = uuid(b.id);
    const old: any = await maybe(db.from("guide_certs").select("photo_path").eq("id", id).eq("guide_id", guideId).maybeSingle());
    if (!old) throw new HttpError(404, "找不到這張證照，請重新整理");
    must(await db.from("guide_certs").update(f).eq("id", id));
    if (old.photo_path && old.photo_path !== f.photo_path) await removeFiles([old.photo_path]);
  } else {
    const { count } = await db.from("guide_certs").select("id", { count: "exact", head: true }).eq("guide_id", guideId);
    if ((count || 0) >= 30) throw new HttpError(400, "證照最多 30 張");
    must(await db.from("guide_certs").insert({ ...f, guide_id: guideId }));
  }
}
async function deleteCert(guideId: string, id: string) {
  const old: any = await maybe(db.from("guide_certs").select("photo_path").eq("id", id).eq("guide_id", guideId).maybeSingle());
  if (!old) throw new HttpError(404, "找不到這張證照，請重新整理");
  must(await db.from("guide_certs").delete().eq("id", id));
  if (old.photo_path) await removeFiles([old.photo_path]);
}

// 準備考取的證照
function monthOrNull(v: unknown) {
  const s = str(v, 10);
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})(-\d{2})?$/);
  if (!m || +m[2] < 1 || +m[2] > 12) throw new HttpError(400, "預計報考時間請選年月");
  return `${m[1]}-${m[2]}-01`;
}
async function savePlan(guideId: string, b: Record<string, any>) {
  const f = { name: reqStr(b.name, "證照名稱", 60), planned_month: monthOrNull(b.planned_month), note: strOrNull(b.note, 200), updated_at: new Date().toISOString() };
  if (b.id) {
    const r: any[] = must(await db.from("guide_cert_plans").update(f).eq("id", uuid(b.id)).eq("guide_id", guideId).select("id"));
    if (!r.length) throw new HttpError(404, "找不到這筆資料，請重新整理");
  } else {
    const { count } = await db.from("guide_cert_plans").select("id", { count: "exact", head: true }).eq("guide_id", guideId);
    if ((count || 0) >= 20) throw new HttpError(400, "最多 20 筆");
    must(await db.from("guide_cert_plans").insert({ ...f, guide_id: guideId }));
  }
}

async function setAvail(guideId: string, days: unknown) {
  if (!Array.isArray(days) || !days.length) return;
  if (days.length > 400) throw new HttpError(400, "一次最多 400 天");
  const today = todayTW();
  const up: any[] = [], del: string[] = [];
  for (const x of days) {
    const day = reqDate(x?.day);
    if (day < today) continue; // 過去的日期不能改
    const st = str(x?.status, 5);
    if (st === "ok" || st === "no") up.push({ guide_id: guideId, day, status: st, updated_at: new Date().toISOString() });
    else del.push(day);
  }
  if (up.length) must(await db.from("guide_availability").upsert(up));
  if (del.length) must(await db.from("guide_availability").delete().eq("guide_id", guideId).in("day", del));
}

// 符合嚮導空檔（整團每一天都標「可以」）的徵嚮導團，寄信通知嚮導本人；10 分鐘內只寄一次
async function mailMatches(g: any) {
  const today = todayTW();
  const [avail, trips, apps, shifts] = await Promise.all([
    db.from("guide_availability").select("day").eq("guide_id", g.id).eq("status", "ok").gte("day", today).then(must),
    loadTrips(),
    db.from("guide_applications").select("trip_id").eq("guide_id", g.id).then(must),
    db.from("guide_shifts").select("trip_id").eq("guide_id", g.id).then(must),
  ]) as [any[], Trip[], any[], any[]];
  const ok = new Set(avail.map((a) => a.day));
  const skip = new Set([...apps, ...shifts].map((x) => x.trip_id));
  const hits = trips.filter((t) => isRecruiting(t, today) && !skip.has(t.id) && tripDays(t).every((d) => ok.has(d)))
    .sort((a, c) => a.date.localeCompare(c.date));
  if (!hits.length) return { matches: 0, mailed: false };
  if (g.match_mail_at && Date.now() - Date.parse(g.match_mail_at) < 10 * 60e3) return { matches: hits.length, mailed: false };
  const fmt = (d: string) => { const x = new Date(d + "T00:00:00Z"); return `${x.getUTCMonth() + 1}/${x.getUTCDate()}（${"日一二三四五六"[x.getUTCDay()]}）`; };
  const mailed = await sendMail(`【入野門】符合你空檔的團有 ${hits.length} 團`, [
    ...hits.map((t, i) => [`${i + 1}.`, `${t.name}　${fmt(t.date)}${t.dateEnd && t.dateEnd !== t.date ? " ~ " + fmt(t.dateEnd) : ""}`] as [string, unknown]),
    ["出團夥伴專區", GUIDE_SITE],
  ], `${g.name} 你好，謝謝你填寫可出團日期！目前正在徵嚮導、而且整團日期都在你空檔內的團有 ${hits.length} 團。想帶的團，請到出團夥伴專區「可出團日 → 徵嚮導的團」按「我想帶這團」。`, undefined, g.email);
  if (mailed) must(await db.from("guides").update({ match_mail_at: new Date().toISOString() }).eq("id", g.id));
  return { matches: hits.length, mailed };
}

// 團務列表的「嚮導」欄＝這團沒回覆無法出團的嚮導（領隊、協作、實習排序）
const ROLE_ORDER: Record<string, number> = { lead: 0, assist: 1, trainee: 2 };
async function syncTripGuide(tid: string) {
  const ss: any[] = must(await db.from("guide_shifts").select("role,status,guides(name)").eq("trip_id", tid));
  const t: any = await maybe(db.from("trips").select("data").eq("id", tid).maybeSingle());
  if (!t) return;
  const shifted = new Set(ss.map((s) => s.guides?.name || ""));
  // 手動填在「嚮導」欄、沒有排班紀錄的名字保留
  const legacy = String(t.data?.guide || "").split(/[、,，\/]+/).map((x) => x.trim()).filter((x) => x && !shifted.has(x));
  const live = ss.filter((s) => s.status !== "declined").sort((a, c) => (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[c.role] ?? 9)).map((s) => s.guides?.name || "").filter(Boolean);
  const txt = [...new Set([...live, ...legacy])].join("、");
  if (String(t.data?.guide || "") !== txt) must(await db.from("trips").update({ data: { ...t.data, guide: txt } }).eq("id", tid));
}

async function apply(g: any, b: Record<string, any>) {
  const tid = tripId(b.trip_id);
  if (!tid) throw new HttpError(400, "請選擇活動");
  if (b.on === false) {
    must(await db.from("guide_applications").delete().eq("trip_id", tid).eq("guide_id", g.id));
    return { ok: true };
  }
  if (g.pending) throw new HttpError(403, "入野門確認你的嚮導資料後，就可以報名帶團");
  const r: any = await maybe(db.from("trips").select("id,data").eq("id", tid).maybeSingle());
  if (!r || !isRecruiting({ ...r.data, id: r.id }, todayTW())) throw new HttpError(409, "這團已經不在徵嚮導了，請重新整理");
  const ins = await db.from("guide_applications").insert({ trip_id: tid, guide_id: g.id, note: strOrNull(b.note, 300) });
  if (ins.error?.code === "23505") return { ok: true };
  must(ins);
  await sendMail(`【嚮導報名】${g.name} 想帶：${r.data?.name || tid}`, [
    ["嚮導", `${g.name}（${g.email}）`], ["活動", `${r.data?.name || ""}（${r.data?.date || ""}${r.data?.dateEnd && r.data.dateEnd !== r.data.date ? " ~ " + r.data.dateEnd : ""}）`],
  ], "有嚮導報名帶團，請到團務系統「嚮導管理 → 排班」安排。", g.email);
  return { ok: true };
}

async function uploadUrl(guideId: string, b: Record<string, any>) {
  const kind = b.kind === "c" ? "c" : "r";
  const ext = EXT[str(b.type, 40)];
  if (!ext) throw new HttpError(400, "只能上傳 JPG、PNG、WebP 照片或 PDF");
  const path = `${guideId}/${kind}/${crypto.randomUUID()}.${ext}`;
  const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path);
  if (error || !data) throw new HttpError(500, "無法上傳：" + (error?.message || ""));
  return { path, url: data.signedUrl };
}

// 報帳單：新增或修改（只有待審核、已退回的可以改；改完回到待審核）
async function saveClaim(g: any, b: Record<string, any>) {
  const rawItems = Array.isArray(b.items) ? b.items : [];
  if (!rawItems.length) throw new HttpError(400, "請至少填一筆費用");
  if (rawItems.length > 50) throw new HttpError(400, "一張報帳單最多 50 筆費用");
  const items = rawItems.map((x: any, i: number) => {
    const receipts = (Array.isArray(x?.receipts) ? x.receipts : []).slice(0, 10).map((p: unknown) => filePath(p, g.id, "r"));
    const category = CLAIM_CATEGORIES.includes(str(x?.category, 20)) ? str(x.category, 20) : "其他";
    return {
      sort: i, category, spent_on: dateOrNull(x?.spent_on, `第 ${i + 1} 筆的日期`),
      description: strOrNull(x?.description, 200), amount: amount(x?.amount, `第 ${i + 1} 筆的金額`), receipts,
    };
  });
  const total = items.reduce((s: number, x: any) => s + x.amount, 0);
  if (total > 999_999_999) throw new HttpError(400, "金額太大");

  // 對應的團
  const tid = tripId(b.trip_id);
  let trip_name: string | null = null, trip_date: string | null = null;
  if (tid) {
    const r: any = await maybe(db.from("trips").select("id,data").eq("id", tid).maybeSingle());
    if (!r) throw new HttpError(400, "找不到這個活動，請重新整理");
    trip_name = str(r.data?.name, 100) || null; trip_date = r.data?.date || null;
  }
  const bk = bank(b);
  if (!bk.bank_code || !bk.bank_account || !bk.account_name) throw new HttpError(400, "請填寫匯款帳戶（銀行代碼、帳號、戶名）");
  const head = {
    trip_id: tid, trip_name, trip_date, total, note: strOrNull(b.note, 500), ...bk,
    status: "pending", reject_reason: null, updated_at: new Date().toISOString(),
  };

  let claimId: string, oldReceipts: string[] = [], resubmit = false;
  if (b.id) {
    claimId = uuid(b.id);
    const old: any = await maybe(db.from("guide_claims").select("id,status").eq("id", claimId).eq("guide_id", g.id).maybeSingle());
    if (!old) throw new HttpError(404, "找不到這張報帳單，請重新整理");
    if (!["pending", "rejected"].includes(old.status)) throw new HttpError(409, "這張報帳單已經核准或付款，不能再修改；有問題請聯絡入野門");
    resubmit = old.status === "rejected";
    oldReceipts = (must(await db.from("guide_claim_items").select("receipts").eq("claim_id", claimId)) as any[]).flatMap((x) => x.receipts || []);
    // 只在狀態還沒被後台改掉時更新（避免和後台審核同時發生）
    const upd: any[] = must(await db.from("guide_claims").update({ ...head, submitted_at: resubmit ? new Date().toISOString() : undefined })
      .eq("id", claimId).in("status", ["pending", "rejected"]).select("id"));
    if (!upd.length) throw new HttpError(409, "這張報帳單剛被審核，請重新整理");
    must(await db.from("guide_claim_items").delete().eq("claim_id", claimId));
  } else {
    const row: any = must(await db.from("guide_claims").insert({ ...head, guide_id: g.id }).select("id").single());
    claimId = row.id;
  }
  must(await db.from("guide_claim_items").insert(items.map((x: any) => ({ ...x, claim_id: claimId }))));
  const kept = new Set(items.flatMap((x: any) => x.receipts));
  await removeFiles(oldReceipts.filter((p) => !kept.has(p)));

  if (b.save_bank) must(await db.from("guides").update({ ...bk, updated_at: new Date().toISOString() }).eq("id", g.id));

  if (!b.id || resubmit) {
    await sendMail(`【嚮導報帳】${g.name} ${fmtMoney(total)}${trip_name ? "・" + trip_name : ""}`, [
      ["嚮導", `${g.name}（${g.email}）`],
      ["活動", trip_name ? `${trip_name}${trip_date ? "（" + trip_date + "）" : ""}` : "不屬於特定團"],
      ["金額", `${fmtMoney(total)}（${items.length} 筆）`],
      ["明細", items.map((x: any) => `${x.category}${x.description ? " " + x.description : ""}　${fmtMoney(x.amount)}${x.receipts.length ? "（單據 " + x.receipts.length + " 張）" : ""}`).join("\n")],
      ["備註", head.note || ""],
    ], resubmit ? "嚮導修改後重新送出報帳單，請到團務系統「嚮導管理 → 報帳審核」處理。" : "有一張新的嚮導報帳單，請到團務系統「嚮導管理 → 報帳審核」處理。", g.email);
  }
  return { ok: true, id: claimId };
}
async function deleteClaim(guideId: string, id: string) {
  const old: any = await maybe(db.from("guide_claims").select("id,status").eq("id", id).eq("guide_id", guideId).maybeSingle());
  if (!old) throw new HttpError(404, "找不到這張報帳單，請重新整理");
  if (!["pending", "rejected"].includes(old.status)) throw new HttpError(409, "已核准或付款的報帳單不能撤回");
  const receipts = (must(await db.from("guide_claim_items").select("receipts").eq("claim_id", id)) as any[]).flatMap((x) => x.receipts || []);
  const del: any[] = must(await db.from("guide_claims").delete().eq("id", id).in("status", ["pending", "rejected"]).select("id"));
  if (!del.length) throw new HttpError(409, "這張報帳單剛被審核，請重新整理");
  await removeFiles(receipts);
}

async function guideAction(action: string, b: Record<string, any>) {
  if (action === "me") return await me(b);
  const g = await currentGuide(b.id_token);
  switch (action) {
    case "me:profile":
      must(await db.from("guides").update(profileFields(b)).eq("id", g.id));
      return { ok: true };
    case "me:cert":
      await saveCert(g.id, b, true);
      return { ok: true };
    case "me:certDelete":
      await deleteCert(g.id, uuid(b.id));
      return { ok: true };
    case "me:photo": {
      const ok = b.photo_ok === true ? true : b.photo_ok === false ? false : null;
      must(await db.from("guides").update({
        photo_ok: ok, photo_gear: ok ? pickList(b.photo_gear, PHOTO_GEAR) : [], photo_skills: ok ? pickList(b.photo_skills, PHOTO_SKILLS) : [],
        photo_note: ok ? strOrNull(b.photo_note, 300) : null, updated_at: new Date().toISOString(),
      }).eq("id", g.id));
      return { ok: true };
    }
    case "me:plan":
      await savePlan(g.id, b);
      return { ok: true };
    case "me:planDelete":
      must(await db.from("guide_cert_plans").delete().eq("id", uuid(b.id)).eq("guide_id", g.id));
      return { ok: true };
    case "me:avail":
      await setAvail(g.id, b.days);
      return b.notify ? { ok: true, ...(await mailMatches(g)) } : { ok: true };
    case "me:apply":
      return await apply(g, b);
    case "me:shift": {
      const st = str(b.status, 12);
      if (!["confirmed", "declined"].includes(st)) throw new HttpError(400, "請選擇可以或不行");
      const note = strOrNull(b.note, 300);
      if (st === "declined" && !note) throw new HttpError(400, "請簡單說明無法出團的原因");
      const r: any[] = must(await db.from("guide_shifts").update({ status: st, guide_note: note, responded_at: new Date().toISOString() })
        .eq("id", uuid(b.id)).eq("guide_id", g.id).select("id"));
      if (!r.length) throw new HttpError(404, "找不到這個排班，請重新整理");
      // 嚮導回覆後，團務列表「嚮導」欄跟著更新（回覆無法出團的人拿掉，這團會回到徵嚮導）
      try { const x: any = must(await db.from("guide_shifts").select("trip_id").eq("id", uuid(b.id)).single()); await syncTripGuide(x.trip_id); }
      catch (e) { console.error("sync guide", e); }
      if (st === "declined") {
        const s: any = must(await db.from("guide_shifts").select("trip_id").eq("id", uuid(b.id)).single());
        const t: any = (await db.from("trips").select("data").eq("id", s.trip_id).maybeSingle()).data;
        await sendMail(`【嚮導排班】${g.name} 無法出團${t?.data?.name ? "：" + t.data.name : ""}`, [
          ["嚮導", g.name], ["活動", t?.data ? `${t.data.name}（${t.data.date || ""}）` : s.trip_id], ["原因", note],
        ], "嚮導回覆無法出團，請到團務系統「嚮導管理 → 排班」重新安排。", g.email);
      }
      return { ok: true };
    }
    case "me:upload":
      return await uploadUrl(g.id, b);
    case "me:claim":
      if (g.pending) throw new HttpError(403, "入野門確認你的嚮導資料後，就可以開始報帳");
      return await saveClaim(g, b);
    case "me:claimDelete":
      await deleteClaim(g.id, uuid(b.id));
      return { ok: true };
  }
  throw new HttpError(400, "unknown action");
}

// ── 後台 ──
const DEFAULT_ADMIN_PW_HASH = "3f7cfd02d51d09c322fc3c27bdce98e87aabb9847683262e67be13710dfb90b7";
async function sha256hex(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function sameStr(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function checkAdmin(req: Request) {
  const pw = (req.headers.get("x-admin-pw") || "").trim().normalize("NFKC");
  const want = (Deno.env.get("ADMIN_PW_HASH") || DEFAULT_ADMIN_PW_HASH).toLowerCase();
  if (!pw || !sameStr(await sha256hex(pw), want)) throw new HttpError(401, "後台密碼錯誤");
}

// 報帳單狀態可以怎麼改
const NEXT: Record<string, string[]> = {
  pending: ["approved", "rejected"],
  approved: ["paid", "pending", "rejected"],
  rejected: ["pending"],
  paid: ["approved"],
};

async function admin(action: string, b: Record<string, any>) {
  switch (action) {
    case "admin:check":
      return { ok: true };

    case "admin:list": {
      const today = todayTW();
      const [guides, certs, shifts, availability, claims, plans, applications] = await Promise.all([
        db.from("guides").select("*").order("active", { ascending: false }).order("name").then(must),
        db.from("guide_certs").select("*").order("expires_on", { ascending: true, nullsFirst: false }).then(must),
        db.from("guide_shifts").select("*").then(must),
        db.from("guide_availability").select("guide_id,day,status").gte("day", addDays(today, -62)).lte("day", addDays(today, 400)).then(must),
        claimsWithItems({}),
        db.from("guide_cert_plans").select("*").order("planned_month", { ascending: true, nullsFirst: false }).then(must),
        db.from("guide_applications").select("*").order("created_at").then(must),
      ]);
      return { today, mail: mailConfigured(), categories: CLAIM_CATEGORIES, guides, certs, shifts, availability, claims, plans, applications };
    }

    case "admin:saveGuide": {
      const f: Record<string, unknown> = {
        ...profileFields(b),
        level: strOrNull(b.level, 30),
        active: b.active !== false,
        admin_note: strOrNull(b.admin_note, 1000),
        email: email(b.email),
      };
      if (b.id) {
        const r = await db.from("guides").update(f).eq("id", uuid(b.id));
        if (r.error?.code === "23505") throw new HttpError(409, "這個 Email 已經是另一位嚮導");
        must(r);
      } else {
        const r = await db.from("guides").insert(f).select("id").single();
        if (r.error?.code === "23505") throw new HttpError(409, "這個 Email 已經在嚮導名單裡");
        return { ok: true, id: must(r).id };
      }
      return { ok: true };
    }
    case "admin:approveGuide":
      must(await db.from("guides").update({ pending: false, active: true }).eq("id", uuid(b.id)));
      return { ok: true };
    case "admin:deleteGuide": {
      const id = uuid(b.id);
      const { count } = await db.from("guide_claims").select("id", { count: "exact", head: true }).eq("guide_id", id);
      if (count) throw new HttpError(400, `這位嚮導有 ${count} 張報帳單，為了保留帳務不能刪除，請改成「停用」`);
      const certs: any[] = must(await db.from("guide_certs").select("photo_path").eq("guide_id", id));
      must(await db.from("guides").delete().eq("id", id));
      await removeFiles(certs.map((c) => c.photo_path));
      return { ok: true };
    }

    case "admin:saveCert": {
      const gid = uuid(b.guide_id);
      await saveCert(gid, b);
      return { ok: true };
    }
    case "admin:deleteCert":
      await deleteCert(uuid(b.guide_id), uuid(b.id));
      return { ok: true };
    case "admin:upload":
      return await uploadUrl(uuid(b.guide_id), b);

    case "admin:assign": {
      const tid = tripId(b.trip_id);
      if (!tid) throw new HttpError(400, "請選擇活動");
      const role = ROLES.includes(str(b.role, 10)) ? str(b.role, 10) : "lead";
      const gid = uuid(b.guide_id);
      const g: any = must(await db.from("guides").select("id,active,name,email").eq("id", gid).single());
      if (!g.active) throw new HttpError(400, "這位嚮導已停用");
      const due = respondBy();
      const r = await db.from("guide_shifts").insert({ trip_id: tid, guide_id: gid, role, respond_by: due }).select("id").single();
      if (r.error?.code === "23505") throw new HttpError(409, "這位嚮導已經在這團了");
      const sid = must(r).id;
      const mailed = await mailAssign(g, tid, role, due);
      if (mailed) must(await db.from("guide_shifts").update({ notified_at: new Date().toISOString() }).eq("id", sid));
      return { ok: true, mailed };
    }
    // 再寄一次排班通知，回覆期限重新算 2 天
    case "admin:remind": {
      const s: any = must(await db.from("guide_shifts").select("id,trip_id,role,status,guide_id,guides(name,email)").eq("id", uuid(b.id)).single());
      if (s.status !== "assigned") throw new HttpError(409, "這位嚮導已經回覆了");
      const due = respondBy();
      const mailed = await mailAssign(s.guides, s.trip_id, s.role, due, true);
      must(await db.from("guide_shifts").update({ respond_by: due, ...(mailed ? { notified_at: new Date().toISOString() } : {}) }).eq("id", s.id));
      return { ok: true, mailed };
    }
    // 寄信給這團日期都標「可以」、還沒排進這團的嚮導，邀請他們報名
    case "admin:notifyFree": {
      const tid = tripId(b.trip_id);
      if (!tid) throw new HttpError(400, "請選擇活動");
      const r: any = await maybe(db.from("trips").select("id,data").eq("id", tid).maybeSingle());
      if (!r) throw new HttpError(404, "找不到這個活動，請重新整理");
      const t: Trip = { ...r.data, id: r.id };
      if (!t.date) throw new HttpError(400, "這團沒有日期");
      const days = tripDays(t);
      const [guides, avail, shifts] = await Promise.all([
        db.from("guides").select("id,name,email,active,pending").eq("active", true).then(must),
        db.from("guide_availability").select("guide_id,day").eq("status", "ok").in("day", days).then(must),
        db.from("guide_shifts").select("guide_id").eq("trip_id", tid).then(must),
      ]) as [any[], any[], any[]];
      const okDays = new Map<string, Set<string>>();
      for (const a of avail) { const x = okDays.get(a.guide_id) || new Set(); x.add(a.day); okDays.set(a.guide_id, x); }
      const skip = new Set(shifts.map((x) => x.guide_id));
      const free = guides.filter((g) => !g.pending && g.email && !skip.has(g.id) && days.every((d) => okDays.get(g.id)?.has(d)));
      const date = `${t.date}${t.dateEnd && t.dateEnd !== t.date ? " ~ " + t.dateEnd : ""}`;
      let sent = 0;
      for (const g of free) {
        const ok = await sendMail(`【入野門徵嚮導】${t.name}（${date}）`, [
          ["活動", t.name], ["日期", date], ["目前報名", `${t.registered || 0} 人`],
          ["出團夥伴專區", GUIDE_SITE],
        ], `${g.name} 你好，入野門「${t.name}」正在找嚮導，你在出團夥伴專區標記這幾天可以出團。想帶這團的話，請到出團夥伴專區按「我想帶這團」，或直接到入野門官方 LINE 跟我們說，謝謝！`, undefined, g.email);
        if (ok) sent++;
        await new Promise((res) => setTimeout(res, 600)); // Resend 每秒限制
      }
      return { ok: true, total: free.length, sent, names: free.map((g) => g.name) };
    }
    case "admin:updateShift": {
      const f: Record<string, unknown> = {};
      if (b.role !== undefined) { if (!ROLES.includes(str(b.role, 10))) throw new HttpError(400, "角色不正確"); f.role = str(b.role, 10); }
      if (b.status !== undefined) {
        const st = str(b.status, 12);
        if (!["assigned", "confirmed", "declined"].includes(st)) throw new HttpError(400, "狀態不正確");
        f.status = st; if (st === "assigned") { f.guide_note = null; f.responded_at = null; f.respond_by = respondBy(); }
      }
      must(await db.from("guide_shifts").update(f).eq("id", uuid(b.id)));
      return { ok: true };
    }
    case "admin:unassign":
      must(await db.from("guide_shifts").delete().eq("id", uuid(b.id)));
      return { ok: true };

    case "admin:claimStatus": {
      const id = uuid(b.id);
      const to = str(b.to, 12);
      const cur: any = must(await db.from("guide_claims").select("status").eq("id", id).single());
      if (!(NEXT[cur.status] || []).includes(to)) throw new HttpError(409, "這張報帳單的狀態已經變了，請重新整理");
      const now = new Date().toISOString();
      const f: Record<string, unknown> = { status: to, updated_at: now };
      if (to === "approved") { f.reviewed_at = now; f.reject_reason = null; f.paid_on = null; f.paid_note = null; f.paid_at = null; }
      if (to === "rejected") { f.reviewed_at = now; f.reject_reason = reqStr(b.reason, "退回原因", 300); }
      if (to === "pending") { f.reviewed_at = null; f.reject_reason = null; }
      if (to === "paid") { f.paid_on = reqDate(b.paid_on || todayTW(), "付款日期"); f.paid_note = strOrNull(b.paid_note, 100); f.paid_at = now; }
      const r: any[] = must(await db.from("guide_claims").update(f).eq("id", id).eq("status", cur.status).select("id"));
      if (!r.length) throw new HttpError(409, "這張報帳單的狀態已經變了，請重新整理");
      return { ok: true };
    }
    // 一次把多張已核准的報帳單標成已付款（例如月底一起匯款）
    case "admin:payMany": {
      const ids = (Array.isArray(b.ids) ? b.ids : []).slice(0, 500).map(uuid);
      if (!ids.length) throw new HttpError(400, "請選擇報帳單");
      const now = new Date().toISOString();
      const r: any[] = must(await db.from("guide_claims").update({
        status: "paid", paid_on: reqDate(b.paid_on || todayTW(), "付款日期"), paid_note: strOrNull(b.paid_note, 100), paid_at: now, updated_at: now,
      }).in("id", ids).eq("status", "approved").select("id"));
      return { ok: true, count: r.length };
    }
    // 後台檢視單據／證照照片（只接受 guide-files 的路徑格式）
    case "admin:files": {
      const paths = (Array.isArray(b.paths) ? b.paths : []).slice(0, 200).map((p: unknown) => str(p, 200)).filter((p: string) => PATH_RE.test(p));
      return { urls: await signedUrls(paths) };
    }

    case "admin:testMail": {
      if (!mailConfigured()) throw new HttpError(400, "還沒設定 RESEND_API_KEY 或 NOTIFY_EMAIL");
      const ok = await sendMail("【嚮導報帳】測試信", [["時間", new Date().toISOString()]], "這是一封測試信，收到代表嚮導報帳的通知設定成功。");
      if (!ok) throw new HttpError(500, "寄送失敗，請到 Supabase 的 Edge Function 紀錄查看原因");
      return { ok: true };
    }
  }
  throw new HttpError(400, "unknown action");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method === "POST" && (req.headers.get("content-type") || "").includes("application/x-www-form-urlencoded")) return googleRedirect(req);
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");
    if (action === "config") return json({ google_client_id: GOOGLE_CLIENT_ID, categories: CLAIM_CATEGORIES, photo_gear: PHOTO_GEAR, photo_skills: PHOTO_SKILLS });
    if (action === "me" || action.startsWith("me:")) return json(await guideAction(action, body));
    if (action.startsWith("admin:")) {
      await checkAdmin(req);
      return json(await admin(action, body));
    }
    throw new HttpError(400, "unknown action");
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
