// 圓餅圖 PNG（給 LINE 顯示）：不經過外部服務，直接在 Edge Function 裡畫
// GET ?pie=1&v=12,5,3 → 600×600 PNG；顏色依 PIE_COLORS 順序，最多 12 塊
export const PIE_COLORS = ["#2E7D32", "#F9A825", "#1565C0", "#C62828", "#6A1B9A", "#00838F",
  "#EF6C00", "#AD1457", "#558B2F", "#4527A0", "#795548", "#9E9E9E"];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
async function zlib(data: Uint8Array) {
  const cs = new CompressionStream("deflate");   // zlib 格式（PNG 用）
  const stream = new Blob([data]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
const hex = (c: string) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];

export async function piePng(values: number[], size = 600): Promise<Uint8Array> {
  const total = values.reduce((a, b) => a + b, 0) || 1;
  const ends: number[] = [];   // 每塊的結束角度（從 12 點鐘方向順時針）
  let acc = 0;
  for (const v of values) { acc += v / total; ends.push(acc * Math.PI * 2); }
  const cols = values.map((_, i) => hex(PIE_COLORS[i % PIE_COLORS.length]));
  const cx = size / 2, cy = size / 2, r = size / 2 - 8;
  const raw = new Uint8Array(size * (size * 3 + 1));
  const SS = 2;   // 2×2 超取樣，邊緣比較平滑
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      let R = 0, G = 0, B = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const px = x + (sx + 0.5) / SS - cx, py = y + (sy + 0.5) / SS - cy;
        if (px * px + py * py > r * r) { R += 255; G += 255; B += 255; continue; }
        let a = Math.atan2(px, -py); if (a < 0) a += Math.PI * 2;
        let k = ends.findIndex((e) => a <= e); if (k < 0) k = ends.length - 1;
        // 每塊之間留一條白線
        const prev = k > 0 ? ends[k - 1] : 0;
        const edge = Math.min(a - prev, ends[k] - a) * Math.sqrt(px * px + py * py);
        if (values.filter((v) => v > 0).length > 1 && edge < 1.5) { R += 255; G += 255; B += 255; continue; }
        R += cols[k][0]; G += cols[k][1]; B += cols[k][2];
      }
      const o = row + 1 + x * 3, n = SS * SS;
      raw[o] = R / n; raw[o + 1] = G / n; raw[o + 2] = B / n;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, size); dv.setUint32(4, size); ihdr[8] = 8; ihdr[9] = 2;   // 8-bit RGB
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", await zlib(raw)), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0; for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export async function pieImage(url: URL): Promise<Response | null> {
  if (!url.searchParams.get("pie")) return null;
  const v = (url.searchParams.get("v") || "").split(",").slice(0, 12).map((x) => Math.max(0, Math.min(100000, Number(x) || 0)));
  if (!v.length || !v.some((x) => x > 0)) return new Response("bad", { status: 400 });
  const png = await piePng(v);
  return new Response(png, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=31536000" } });
}
