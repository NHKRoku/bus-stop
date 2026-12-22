// Đếm lượt truy cập theo ngày (giờ Việt Nam): lượt mở trang web, lượt bấm tải app (/app),
// số người khác nhau trên web và trên app Android.
// "Người khác nhau" = mã băm của IP + trình duyệt + ngày (kèm khóa bí mật): không lưu IP thật,
// và mã đổi mỗi ngày nên không lần ra một người qua nhiều ngày.
// Đếm trong RAM, ghi gộp vào DB mỗi phút; không có DB thì chỉ giữ trong RAM.
const crypto = require("crypto");
const { db, hasDb } = require("../db.js");

const FLUSH_MS = 60 * 1000;
const SALT = process.env.VISIT_SALT || process.env.DATABASE_URL || crypto.randomBytes(16).toString("hex");
const BOT = /bot|crawl|spider|slurp|preview|keepalive|curl|wget|python|go-http|java\/|node-fetch|axios|headless|lighthouse|uptime|monitor/i;
const APP = /okhttp|dalvik|react-?native|expo/i;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS app_visit_days (
  day DATE PRIMARY KEY,
  page_views INTEGER NOT NULL DEFAULT 0,
  app_downloads INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS app_visitors (
  day DATE NOT NULL,
  source TEXT NOT NULL,
  visitor TEXT NOT NULL,
  PRIMARY KEY (day, source, visitor)
);
ALTER TABLE app_visit_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_visitors ENABLE ROW LEVEL SECURITY;
`;

// Chưa ghi vào DB: day -> { views, downloads, visitors: Set("source|hash") }
let pending = new Map();
// Đã thấy (để đếm trong RAM khi không có DB, và để khỏi gửi lại cùng một người): day -> Set
const seen = new Map();
// Số liệu khi không có DB: day -> { views, downloads, web, app }
const memory = new Map();
let schemaReady = null;

function today(now = Date.now()) {
  return new Date(now + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket?.remoteAddress || "";
}

function bucket(map, day, make) {
  let item = map.get(day);
  if (!item) map.set(day, (item = make()));
  return item;
}

// kind: "page" (mở trang web), "download" (bấm /app), "api" (gọi API: chỉ đếm người).
function track(req, kind) {
  const ua = String(req.headers["user-agent"] || "");
  if (!ua || BOT.test(ua)) return;
  const day = today();
  const source = APP.test(ua) ? "app" : "web";
  const p = bucket(pending, day, () => ({ views: 0, downloads: 0, visitors: new Set() }));
  const m = bucket(memory, day, () => ({ views: 0, downloads: 0, web: 0, app: 0 }));
  if (kind === "page") { p.views++; m.views++; }
  if (kind === "download") { p.downloads++; m.downloads++; }
  const hash = crypto.createHash("sha256").update(`${SALT}|${day}|${clientIp(req)}|${ua}`).digest("hex").slice(0, 20);
  const id = `${source}|${hash}`;
  const daySeen = bucket(seen, day, () => new Set());
  if (!daySeen.has(id)) {
    daySeen.add(id);
    p.visitors.add(id);
    m[source]++;
  }
  // Chỉ giữ 2 ngày gần nhất trong bộ nhớ "đã thấy".
  if (seen.size > 2) for (const key of [...seen.keys()].sort().slice(0, seen.size - 2)) seen.delete(key);
}

async function ensureSchema() {
  if (!schemaReady) {
    schemaReady = db()
      .then((pg) => pg.query(SCHEMA).then(() => pg))
      .catch((error) => { schemaReady = null; throw error; });
  }
  return schemaReady;
}

async function flush() {
  if (!hasDb() || !pending.size) return;
  const batch = pending;
  pending = new Map();
  try {
    const pg = await ensureSchema();
    for (const [day, item] of batch) {
      if (item.views || item.downloads) {
        await pg.query(
          `INSERT INTO app_visit_days (day, page_views, app_downloads) VALUES ($1, $2, $3)
           ON CONFLICT (day) DO UPDATE SET page_views = app_visit_days.page_views + EXCLUDED.page_views,
             app_downloads = app_visit_days.app_downloads + EXCLUDED.app_downloads`,
          [day, item.views, item.downloads]
        );
      }
      if (item.visitors.size) {
        const sources = [], hashes = [];
        for (const id of item.visitors) { const [s, h] = id.split("|"); sources.push(s); hashes.push(h); }
        await pg.query(
          `INSERT INTO app_visitors (day, source, visitor)
           SELECT $1::date, s, v FROM unnest($2::text[], $3::text[]) AS t(s, v)
           ON CONFLICT DO NOTHING`,
          [day, sources, hashes]
        );
      }
    }
  } catch (error) {
    // Ghi lỗi: gộp lại để lần sau ghi tiếp, không mất số.
    for (const [day, item] of batch) {
      const p = bucket(pending, day, () => ({ views: 0, downloads: 0, visitors: new Set() }));
      p.views += item.views; p.downloads += item.downloads;
      for (const id of item.visitors) p.visitors.add(id);
    }
    console.log(`Không ghi được lượt truy cập: ${error.message}`);
  }
}

// Số liệu theo ngày, mới nhất trước.
async function report(days = 30) {
  days = Math.max(1, Math.min(365, Number(days) || 30));
  const from = today(Date.now() - (days - 1) * 86400 * 1000);
  if (!hasDb()) {
    return [...memory.entries()].filter(([d]) => d >= from).sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([day, m]) => ({ day, pageViews: m.views, appDownloads: m.downloads, webVisitors: m.web, appVisitors: m.app }));
  }
  await flush();
  const pg = await ensureSchema();
  const { rows } = await pg.query(
    `WITH v AS (
       SELECT day, count(*) FILTER (WHERE source = 'web') AS web, count(*) FILTER (WHERE source = 'app') AS app
       FROM app_visitors WHERE day >= $1 GROUP BY day
     )
     SELECT to_char(coalesce(d.day, v.day), 'YYYY-MM-DD') AS day,
            coalesce(d.page_views, 0) AS views, coalesce(d.app_downloads, 0) AS downloads,
            coalesce(v.web, 0) AS web, coalesce(v.app, 0) AS app
     FROM app_visit_days d FULL JOIN v ON v.day = d.day
     WHERE coalesce(d.day, v.day) >= $1
     ORDER BY 1 DESC`,
    [from]
  );
  return rows.map((r) => ({ day: r.day, pageViews: Number(r.views), appDownloads: Number(r.downloads), webVisitors: Number(r.web), appVisitors: Number(r.app) }));
}

function start() {
  if (!hasDb()) return;
  const timer = setInterval(() => flush().catch(() => {}), FLUSH_MS);
  timer.unref?.();
  // Render tắt máy (deploy mới, ngủ) thì ghi nốt.
  process.once("SIGTERM", () => { flush().finally(() => process.exit(0)); });
}

module.exports = { track, report, flush, start, today };
