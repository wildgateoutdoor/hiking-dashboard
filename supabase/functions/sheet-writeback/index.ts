// 入野門｜團務列表 → 報名回覆試算表 寫回（雙向同步）
//
// 後台（團務列表 → 編輯活動 → 參加者名單）：POST + header x-admin-pw
//   { action:'queue', trip_id, sheet, row, name, op:'transfer'|'pending'|'cancel', value }
//     → 記進 sheet_ops，馬上請 Apps Script 寫進試算表（有設定 WRITEBACK_URL 的話），回傳結果
//   { action:'list', trip_id } → 這一梯還沒寫回／寫回失敗的動作（顯示「⏳ 等待寫回」）
// Apps Script（入野門 Google 帳號）：POST + header x-sync-key（= TRIP_SYNC_KEY）
//   { action:'pending' } → 還沒寫回的動作
//   { action:'done', results:[{id, ok, error}] } → 回報寫回結果
//
// 寫進試算表的內容：
//   transfer → 那一列「出團日期」填新梯次日期（例：2027/1/14-16）
//   pending  → 「出團日期」填「2027?」（確定轉團、還沒決定哪一梯）
//   cancel   → 那一列加刪除線（取消／退費）
// 試算表改好後 Apps Script 會重新同步那份試算表，後台名單、人數、租借、餐食跟著更新。

import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-admin-pw, x-sync-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const clean = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

// 後台密碼（和 member-api 同一組）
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
async function isAdmin(req: Request) {
  const pw = (req.headers.get("x-admin-pw") || "").trim().normalize("NFKC");
  const want = (Deno.env.get("ADMIN_PW_HASH") || DEFAULT_ADMIN_PW_HASH).toLowerCase();
  return !!pw && sameStr(await sha256hex(pw), want);
}

const FIELDS = "id,created_at,trip_id,sheet_id,row_no,name,op,value,status,error,attempts";
const DATE_VALUE = /^\d{4}\/\d{1,2}\/\d{1,2}(-(\d{4}\/)?(\d{1,2}\/)?\d{1,2})?$/;
const PENDING_VALUE = /^\d{4}\?$/;

// 請 Apps Script（網頁應用程式）馬上寫進試算表；沒設定或逾時就留在佇列，Apps Script 每 10 分鐘會再補寫
async function push(op: any): Promise<{ ok: boolean; error?: string } | null> {
  const url = Deno.env.get("WRITEBACK_URL"), key = Deno.env.get("TRIP_SYNC_KEY");
  if (!url || !key) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 45000);
  try {
    const res = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, redirect: "follow", signal: ctl.signal,
      body: JSON.stringify({ key, ops: [op] }),
    });
    const j = await res.json().catch(() => null);
    const r = j?.results?.find((x: any) => x.id === op.id);
    return r ? { ok: !!r.ok, error: r.error || undefined } : null;
  } catch (e) {
    console.error("push", e);
    return null;
  } finally { clearTimeout(timer); }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const b = await req.json().catch(() => ({})) as Record<string, any>;
  const action = clean(b.action);
  try {
    // ── Apps Script ──
    if (req.headers.get("x-sync-key")) {
      const key = Deno.env.get("TRIP_SYNC_KEY");
      if (!key || req.headers.get("x-sync-key") !== key) return json({ error: "unauthorized" }, 401);
      if (action === "pending") {
        const { data, error } = await db.from("sheet_ops").select(FIELDS).eq("status", "pending").order("id").limit(200);
        if (error) throw error;
        return json({ ok: true, ops: data });
      }
      if (action === "done") {
        for (const r of Array.isArray(b.results) ? b.results : []) {
          const id = Number(r.id);
          if (!id) continue;
          const { data: cur } = await db.from("sheet_ops").select("attempts").eq("id", id).single();
          await db.from("sheet_ops").update(r.ok
            ? { status: "done", error: null, done_at: new Date().toISOString(), attempts: (cur?.attempts || 0) + 1 }
            : { status: "failed", error: clean(r.error).slice(0, 500) || "寫回失敗", attempts: (cur?.attempts || 0) + 1 }).eq("id", id);
        }
        return json({ ok: true });
      }
      return json({ error: "unknown action" }, 400);
    }

    // ── 後台 ──
    if (!(await isAdmin(req))) {
      await new Promise((r) => setTimeout(r, 800));
      return json({ error: "後台密碼錯誤" }, 401);
    }
    if (action === "list") {
      const { data, error } = await db.from("sheet_ops").select(FIELDS).eq("trip_id", clean(b.trip_id))
        .neq("status", "done").order("id");
      if (error) throw error;
      return json({ ok: true, ops: data });
    }
    if (action === "dismiss") {   // 寫回失敗、已經手動改好試算表 → 從清單移除
      const { error } = await db.from("sheet_ops").update({ status: "done", error: "手動處理", done_at: new Date().toISOString() })
        .eq("id", Number(b.id)).eq("status", "failed");
      if (error) throw error;
      return json({ ok: true });
    }
    if (action !== "queue") return json({ error: "unknown action" }, 400);

    const op = clean(b.op), name = clean(b.name), sheet = clean(b.sheet), value = clean(b.value);
    if (!["transfer", "pending", "cancel"].includes(op)) return json({ error: "op 不對" }, 400);
    if (!name || !/^[\w-]{20,}$/.test(sheet)) return json({ error: "找不到這個人在哪份報名表" }, 400);
    if (op === "transfer" && !DATE_VALUE.test(value)) return json({ error: "轉團日期格式不對" }, 400);
    if (op === "pending" && !PENDING_VALUE.test(value)) return json({ error: "待轉團請填年份加問號，例：2027?" }, 400);
    const row = Number(b.row) > 1 ? Math.floor(Number(b.row)) : null;

    const { data: ins, error } = await db.from("sheet_ops").insert({
      trip_id: clean(b.trip_id) || null, sheet_id: sheet, row_no: row, name, op, value: op === "cancel" ? null : value,
    }).select(FIELDS).single();
    if (error) throw error;

    const r = await push(ins);
    if (!r) return json({ ok: true, id: ins.id, status: "pending" });
    return json({ ok: r.ok, id: ins.id, status: r.ok ? "done" : "failed", error: r.error });
  } catch (e) {
    console.error(e);
    return json({ error: "伺服器錯誤" }, 500);
  }
});
