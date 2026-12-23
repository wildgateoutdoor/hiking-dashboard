// 比對報名表單的「行程日期」選項與後台梯次，列出後台還沒有的梯次並產生新增的 SQL。
// 用法：node --experimental-strip-types form_dates.ts <forms.json> <trips.json> <settings.json> <out.sql>
//   forms.json：[{ "title": "表單標題", "options": ["合歡群峰｜2027/2/20-21 (六日)", ...] }]
//               （一般表單從公開作答頁讀；選項開頭有 ❌ 的會略過）
//   trips.json：SKILL.md 的後台現況查詢結果；settings.json 要含 deadlineRules
// 對梯次用的是後端同一份 rowRange／findTrip／resolveRoute，規則和同步一致。
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

const [formsF, tripsF, settingsF, outF] = process.argv.slice(2);
const here = path.dirname(url.fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "../../../../supabase/functions/trip-sync/index.ts"), "utf8");
const mod = src
  .replace(/^import \{ createClient \}.*$/m, "")
  .replace(/const db = createClient\([\s\S]*?\);/, "let db: any;")
  .replace(/^function (rowRange|findTrip|resolveRoute|titleRoute|capacityOf)\b/gm, "export function $1")
  .replace(/^const titleRoute/m, "export const titleRoute")
  .replace(/^Deno\.serve\([\s\S]*$/m, "");
const tmp = path.join(path.dirname(path.resolve(outF)), "_form-dates-local.ts");
fs.writeFileSync(tmp, "const Deno: any = { env: { get: () => '' } };\n" + mod);
const { rowRange, findTrip, resolveRoute, titleRoute, capacityOf } = await import(url.pathToFileURL(tmp).href);
fs.unlinkSync(tmp);

const forms = JSON.parse(fs.readFileSync(formsF, "utf8"));
const trips = JSON.parse(fs.readFileSync(tripsF, "utf8")).map((r: any) => ({ ...r.data, id: r.id }));
const settings = JSON.parse(fs.readFileSync(settingsF, "utf8"));
const rules = (settings.find((s: any) => s.key === "deadlineRules")?.data || []) as { months: number; days: number; names: string[] }[];
const names = [...new Set(trips.map((t: any) => String(t.name || "").trim()).filter(Boolean))] as string[];
const pad = (n: number) => String(n).padStart(2, "0");
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);   // 台灣日期

// 和網站 matchRuleIn 一樣：活動名稱包含的規則關鍵字取最長的
function deadlineOf(name: string, date: string): string {
  let best: any = null, len = -1;
  for (const r of rules) for (const n of r.names) if (n && name.includes(n) && n.length > len) { best = r; len = n.length; }
  if (!best) return "";
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setMonth(dt.getMonth() - (best.months || 0));
  dt.setDate(dt.getDate() - (best.days || 0));
  return iso(dt);
}

const created: any[] = [];
for (const f of forms) {
  console.log(`== ${f.title}`);
  for (const raw of f.options as string[]) {
    const opt = String(raw).trim();
    if (!opt || /^❌/.test(opt) || /^(其他|Other)/i.test(opt)) continue;
    const prefix = opt.includes("｜") || opt.includes("|") ? opt.split(/[｜|]/)[0].trim() : "";
    const rest = opt.slice(prefix ? prefix.length + 1 : 0);
    let r = rowRange(rest, today);
    if (!r) { console.log(`   ⚠ 看不出日期：${opt}`); continue; }
    // 「(交通天12/24)」：後台梯次從交通天開始（玉山、雪山）
    const tx = rest.match(/交通天\s*(\d{1,2})\s*\/\s*(\d{1,2})/);
    let start = r.start;
    if (tx) {
      let y = +r.start.slice(0, 4);
      const cand = `${y}-${pad(+tx[1])}-${pad(+tx[2])}`;
      start = cand > r.start ? `${y - 1}-${pad(+tx[1])}-${pad(+tx[2])}` : cand;
    }
    const name = resolveRoute(names, prefix, titleRoute(f.title)) || prefix || titleRoute(f.title);
    // 包團（名稱有「（包團）」、private: true，或舊資料狀態 private）不算
    const isPriv = (t: any) => t.private === true || t.status === "private" || /[（(]包團[)）]\s*$/.test(String(t.name));
    const routeTrips = trips.filter((t: any) => String(t.name).trim() === name && !isPriv(t));
    const hit = findTrip(routeTrips, r.start, r.end) || findTrip(routeTrips, start, r.end);
    if (hit) continue;
    if (r.end < today) continue;   // 已經過去的選項不補
    const nights = Math.round((Date.parse(r.end) - Date.parse(start)) / 86400000);
    const t = { name, date: start, dateEnd: r.end, deadline: deadlineOf(name, start), nights, from: opt, transport: !!tx };
    created.push(t);
    console.log(`   ＋ 後台沒有：${name} ${start}～${r.end}（報名截止 ${t.deadline || "無規則"}）  ← ${opt}`);
  }
}
const vals = created.map((t, i) => `('ff${t.date.replace(/-/g, "")}${i}${Math.random().toString(36).slice(2, 6)}','${t.name.replace(/'/g, "''")}','${t.date}','${t.dateEnd}','${t.deadline}',${t.nights},${t.transport},${capacityOf(t.name)})`).join(",\n");
const sql = created.length ? `with v(id,name,d,de,dl,nights,tx,cap) as (values\n${vals})
insert into trips (id, data)
select id, jsonb_build_object('id',id,'name',name,'date',d,'dateEnd',de,'deadline',dl,'transport',tx,'status','reg','capacity',cap,'registered',0,'applied',0,'promoted',0,
'meal',jsonb_build_object('pay','no','book','no'),'guide','','notes','','notesHtml','','porter',jsonb_build_object('weight',0,'totalCost',0),
'lodging',coalesce((select jsonb_agg(jsonb_build_object('pay','no','beds','','book','no','cost',0,'hutName','','lodgeDate','')) from generate_series(1,nights)),'[]'::jsonb),
'tripFee',0,'tripFees','[]'::jsonb,'guideFee',0,'mealCost',0,'createdAt',(extract(epoch from now())*1000)::bigint,
'departure',jsonb_build_object('time','','notes','','location',''),'equipment','[]'::jsonb,'excelLink','','lodgeCost',0,'mealNotes','',
'folderLink','','lodgeNotes','','applyStatus','notApplied','charterCost',0,'mealDetails','[]'::jsonb,'shuttleCost',0,
'equipRenters','[]'::jsonb,'porterBuyers','[]'::jsonb,'charterDetail',jsonb_build_object('qty','','contacts','[]'::jsonb),
'insuranceCost',0,'shuttleDetail',jsonb_build_object('qty','','contacts','[]'::jsonb),'insuranceNotes','','applyStatusNotes','')
from v returning data->>'name' as name, data->>'date' as date, data->>'deadline' as deadline;\n` : "";
fs.writeFileSync(outF, sql);
console.log(`\n後台缺 ${created.length} 梯${created.length ? `，新增 SQL 寫到 ${outF}` : ""}`);
