// 入園申請「送件驗證碼」轉發（line-remind 的附加功能）
//
// 流程：
//   1. 申請腳本填好資料，把驗證碼圖片送到 { action:'permit:captcha', image_b64, label }（header x-permit-key）
//   2. 守門人MAX 把圖片推到團務群組（預設「入野門團務群」，要是已開啟提醒的群組）
//   3. 群組成員直接回覆驗證碼（4～6 碼英數字，可加「驗證碼」字樣）→ 存回 permit_captcha
//   4. 腳本用 { action:'permit:poll', id } 取回驗證碼，儲存草稿後用 { action:'permit:notify', text } 回報結果
//
// 驗證碼圖片由 GET ?img=<id>&t=<token> 提供給 LINE 下載（token 隨機、2 小時後失效）。
// 群組裡只有「有待回覆的驗證碼」且在 60 分鐘內時，才會把英數字訊息當成驗證碼。

const PENDING_MIN = 60;
const IMG_HOURS = 2;
const DEFAULT_GROUP = "入野門團務群";

type Db = any;
type PushFn = (to: string, m: string | any[]) => Promise<unknown>;
type ReplyFn = (token: string, m: string | any[]) => Promise<unknown>;

async function sha256hex(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function permitAuthOk(db: Db, key: string) {
  if (!key) return false;
  const { data } = await db.from("line_remind_config").select("permit_key_hash").eq("id", 1).maybeSingle();
  const want = String(data?.permit_key_hash || "");
  const got = await sha256hex(key);
  if (!want || want.length !== got.length) return false;
  let d = 0; for (let i = 0; i < got.length; i++) d |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return d === 0;
}

async function findGroup(db: Db, name?: string) {
  const { data } = await db.from("line_targets").select("id,name").eq("enabled", true).eq("kind", "group");
  const list = data || [];
  return list.find((t: any) => t.name === (name || DEFAULT_GROUP)) || (name ? null : list[0]) || null;
}

const imgUrl = (id: string, token: string) =>
  `${Deno.env.get("SUPABASE_URL")}/functions/v1/line-remind?img=${id}&t=${token}`;

// GET ?img=&t= → PNG（給 LINE 下載）
export async function permitImage(db: Db, url: URL): Promise<Response | null> {
  const id = url.searchParams.get("img"), t = url.searchParams.get("t");
  if (!id) return null;
  const { data } = await db.from("permit_captcha").select("image_b64,img_token,created_at").eq("id", id).maybeSingle();
  if (!data || !t || data.img_token !== t || Date.now() - new Date(data.created_at).getTime() > IMG_HOURS * 3600e3) {
    return new Response("not found", { status: 404 });
  }
  const bin = Uint8Array.from(atob(data.image_b64), (c) => c.charCodeAt(0));
  return new Response(bin, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
}

export async function permitAction(db: Db, push: PushFn, action: string, b: any) {
  switch (action) {
    case "permit:captcha": {
      const g = await findGroup(db, b.group);
      if (!g) throw new Error("找不到已開啟提醒的團務群組");
      const img = String(b.image_b64 || "").replace(/^data:image\/png;base64,/, "");
      if (!img || img.length > 1_000_000) throw new Error("image_b64 缺少或太大");
      await db.from("permit_captcha").update({ status: "expired" }).eq("group_id", g.id).eq("status", "pending");
      const { data: row, error } = await db.from("permit_captcha")
        .insert({ group_id: g.id, label: String(b.label || "").slice(0, 200), image_b64: img })
        .select("id,img_token").single();
      if (error) throw new Error(error.message);
      const u = imgUrl(row.id, row.img_token);
      await push(g.id, [
        { type: "text", text: `🔐 入園申請驗證碼${b.label ? `｜${b.label}` : ""}\n請直接在群組回覆圖中的驗證碼（英數字），${PENDING_MIN} 分鐘內有效` },
        { type: "image", originalContentUrl: u, previewImageUrl: u },
      ]);
      return { id: row.id, group: g.name };
    }
    case "permit:poll": {
      const { data } = await db.from("permit_captcha").select("status,code").eq("id", String(b.id || "")).maybeSingle();
      if (!data) return { status: "missing" };
      if (data.status === "answered") await db.from("permit_captcha").update({ status: "done" }).eq("id", b.id);
      return { status: data.status, code: data.status === "answered" ? data.code : null };
    }
    case "permit:notify": {
      const g = await findGroup(db, b.group);
      if (!g) throw new Error("找不到已開啟提醒的團務群組");
      await push(g.id, String(b.text || "").slice(0, 4900));
      return { ok: true };
    }
  }
  throw new Error("unknown permit action");
}

// 群組訊息：有待回覆的驗證碼時，把 4～6 碼英數字當成驗證碼。回傳 true 表示已處理。
export async function permitOnText(db: Db, reply: ReplyFn, groupId: string, msg: string, replyToken: string) {
  const m = msg.replace(/\s+/g, "").replace(/^(驗證碼|验证码|code)[:：]?/i, "").match(/^[A-Za-z0-9]{4,6}$/);
  if (!m) return false;
  const since = new Date(Date.now() - PENDING_MIN * 60e3).toISOString();
  const { data: row } = await db.from("permit_captcha").select("id,label")
    .eq("group_id", groupId).eq("status", "pending").gte("created_at", since)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!row) return false;
  const code = m[0];
  await db.from("permit_captcha").update({ status: "answered", code, answered_at: new Date().toISOString() }).eq("id", row.id);
  await reply(replyToken, `✅ 收到驗證碼 ${code}，儲存草稿中…`);
  return true;
}
