// 入野門戰情室 API（Supabase Edge Function）
//
// 後台戰情室分頁呼叫：POST { action:'all' } + header x-dash-pw
//   → 先用資料庫函式 dash_check_pw 驗證戰情室密碼（bcrypt 雜湊存在 dash_settings，不在 repo 裡），
//     再並行呼叫 7 個 dash_* 函式，每個區塊各自回傳 { data } 或 { error }。
// 所有數字只在 dash_* 函式裡算；任何網站要顯示戰情室，都打這支 API，數字自然一致。
// dash_* 函式只開放給 service_role，匿名與一般登入會員都無法直接呼叫。
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 由 Supabase 自動提供。

import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-dash-pw",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const SECTIONS = ["kpi", "alerts", "upcoming", "monthly", "routes", "finance", "wishes"] as const;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  try {
    const pw = (req.headers.get("x-dash-pw") || "").trim().normalize("NFKC");
    if (!pw) return json({ error: "請輸入戰情室密碼" }, 401);
    const { data: ok, error } = await db.rpc("dash_check_pw", { pw });
    if (error) throw error;
    if (!ok) {
      await new Promise((r) => setTimeout(r, 800)); // 拖慢暴力猜測
      return json({ error: "戰情室密碼錯誤" }, 401);
    }
    const body = await req.json().catch(() => ({}));
    const action = body?.action || "all";
    if (action === "check") return json({ ok: true });
    if (action !== "all") return json({ error: "unknown action" }, 400);

    const results = await Promise.all(SECTIONS.map(async (s) => {
      const { data, error } = await db.rpc("dash_" + s);
      if (error) { console.error("dash_" + s, error); return [s, { error: "載入失敗" }] as const; }
      return [s, { data: data ?? [] }] as const;
    }));
    return json({ ok: true, fetched_at: new Date().toISOString(), sections: Object.fromEntries(results) });
  } catch (e) {
    console.error(e);
    return json({ error: "伺服器錯誤" }, 500);
  }
});
