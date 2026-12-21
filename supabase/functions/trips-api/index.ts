// 團務資料 API（Supabase Edge Function）
//
// trips（團務，含參加者名單）與 settings（各種規則設定）兩張表不開放匿名讀寫，
// 後台一律經過這支函式，並以 header x-admin-pw 驗證後台密碼。
//
// 後台密碼：比對 SHA-256，預設值與 member-api / guide-api 相同；可用 secret ADMIN_PW_HASH 覆蓋。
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

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

function must<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new HttpError(500, res.error.message);
  return res.data as T;
}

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

const DEFAULT_ADMIN_PW_HASH = "3f7cfd02d51d09c322fc3c27bdce98e87aabb9847683262e67be13710dfb90b7";
async function checkAdmin(req: Request) {
  const pw = (req.headers.get("x-admin-pw") || "").trim().normalize("NFKC");
  const want = (Deno.env.get("ADMIN_PW_HASH") || DEFAULT_ADMIN_PW_HASH).toLowerCase();
  if (!pw || !sameStr(await sha256hex(pw), want)) throw new HttpError(401, "後台密碼錯誤");
}

function tripId(v: unknown) {
  const s = String(v ?? "");
  if (!s || s.length > 100) throw new HttpError(400, "缺少團務 id");
  return s;
}
function obj(v: unknown, what: string) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, `${what}格式錯誤`);
  return v as Record<string, unknown>;
}

// 嚮導頁用（不需密碼）：已經找到嚮導、還沒出發的團。
// 只給團名、日期、狀態、人數，不給嚮導是誰、不給參加者名單。
function todayTW() {
  return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
}
async function publicFilled() {
  const rows: any[] = must(await db.from("trips").select("id,data").gte("data->>date", todayTW()));
  return {
    trips: rows
      .filter((r) => r.data?.date && String(r.data?.guide || "").trim() && !["collapsed", "weather", "lottery", "done"].includes(r.data?.status))
      .map((r) => ({
        id: r.id, name: String(r.data.name || ""), date: r.data.date, dateEnd: r.data.dateEnd || "",
        status: r.data.status || "", registered: r.data.registered ?? null, capacity: r.data.capacity ?? null,
      }))
      .sort((a, b) => a.date.localeCompare(b.date)),
  };
}

async function handle(action: string, b: Record<string, any>) {
  switch (action) {
    case "check":
      return { ok: true };

    case "load": {
      const [trips, settings] = await Promise.all([
        db.from("trips").select("id,data"),
        db.from("settings").select("key,data"),
      ]);
      return { trips: must(trips), settings: must(settings) };
    }

    case "trips:load":
      return { trips: must(await db.from("trips").select("id,data")) };

    case "settings:load":
      return { settings: must(await db.from("settings").select("key,data")) };

    case "trips:insert": {
      const id = tripId(b.id);
      must(await db.from("trips").insert({ id, data: obj(b.data, "團務資料") }));
      return { ok: true };
    }

    case "trips:update": {
      const id = tripId(b.id);
      must(await db.from("trips").update({ data: obj(b.data, "團務資料"), updated_at: new Date().toISOString() }).eq("id", id));
      return { ok: true };
    }

    case "trips:delete": {
      must(await db.from("trips").delete().eq("id", tripId(b.id)));
      return { ok: true };
    }

    case "settings:upsert": {
      const key = String(b.key ?? "");
      if (!/^[A-Za-z0-9_]{1,64}$/.test(key)) throw new HttpError(400, "設定名稱錯誤");
      if (b.data === undefined) throw new HttpError(400, "缺少設定內容");
      must(await db.from("settings").upsert({ key, data: b.data }));
      return { ok: true };
    }
  }
  throw new HttpError(400, "unknown action");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (req.method !== "POST") throw new HttpError(405, "POST only");
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");
    if (action === "public:filled") return json(await publicFilled());
    await checkAdmin(req);
    return json(await handle(action, body));
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
