// Bộ đệm dữ liệu cố định (danh mục điểm, điểm gộp, lộ trình) trong RAM + bảng app_cache.
// - Có bản trong RAM/DB còn mới (< maxAge): dùng luôn, không hỏi timbus/VinBus.
// - Bản cũ hơn maxAge: trả bản cũ ngay, lấy bản mới ở nền (lỗi thì giữ bản cũ, thử lại sau).
// - Chưa có bản nào: chờ lấy từ nguồn.
// Máy chủ khởi động lại (Render ngủ dậy) thì đọc lại từ DB, không phải hỏi nguồn.
const { db, hasDb } = require("./db.js");

const HOUR = 3600 * 1000;
const RETRY_MS = 5 * 60 * 1000;
// Chưa có bản nào và lần lấy trước vừa lỗi: báo lỗi ngay trong bấy nhiêu, không hỏi nguồn lại
// mỗi lượt (một tuyến timbus lỗi từng làm mọi lượt tìm đường treo 20–40 giây).
const MISS_RETRY_MS = 60 * 1000;
const entries = new Map();

async function readRow(kind, key) {
  if (!hasDb()) return null;
  try {
    const pg = await db();
    const { rows } = await pg.query(
      "SELECT value, fetched_at FROM app_cache WHERE kind = $1 AND key = $2",
      [kind, key]
    );
    return rows[0] || null;
  } catch (error) {
    console.log(`Không đọc được bộ đệm ${kind}/${key}: ${error.message}`);
    return null;
  }
}

async function writeRow(kind, key, value) {
  if (!hasDb()) return;
  try {
    const pg = await db();
    await pg.query(
      `INSERT INTO app_cache (kind, key, value, fetched_at) VALUES ($1, $2, $3::jsonb, now())
       ON CONFLICT (kind, key) DO UPDATE SET value = EXCLUDED.value, fetched_at = now()`,
      [kind, key, JSON.stringify(value === undefined ? null : value)]
    );
  } catch (error) {
    console.log(`Không ghi được bộ đệm ${kind}/${key}: ${error.message}`);
  }
}

function refresh(entry, kind, key, load, encode) {
  if (entry.job) return entry.job;
  entry.job = Promise.resolve()
    .then(load)
    .then(
      (value) => {
        entry.value = value;
        entry.has = true;
        entry.at = Date.now();
        entry.failedAt = 0;
        writeRow(kind, key, encode(value));
        return value;
      },
      (error) => {
        entry.failedAt = Date.now();
        entry.lastError = error;
        throw error;
      }
    )
    .finally(() => {
      entry.job = null;
    });
  return entry.job;
}

// opts.wait: bản cũ thì chờ lấy bản mới (dùng cho đồng bộ định kỳ).
async function stored(kind, key, load, opts = {}) {
  const { maxAge = HOUR, encode = (v) => v, decode = (v) => v, wait = false } = opts;
  const id = `${kind}|${key}`;
  let entry = entries.get(id);
  if (!entry) {
    entry = { has: false, value: undefined, at: 0, job: null, failedAt: 0, dbRead: null };
    entries.set(id, entry);
  }
  if (!entry.has) {
    if (!entry.dbRead) {
      entry.dbRead = readRow(kind, key).then((row) => {
        if (row && !entry.has) {
          try {
            entry.value = decode(row.value);
            entry.has = true;
            entry.at = new Date(row.fetched_at).getTime();
          } catch (error) {
            console.log(`Bộ đệm ${kind}/${key} hỏng: ${error.message}`);
          }
        }
      });
    }
    await entry.dbRead;
  }
  if (!entry.has) {
    if (!entry.job && !wait && entry.failedAt && Date.now() - entry.failedAt < MISS_RETRY_MS) {
      throw entry.lastError || new Error(`Chưa lấy được ${kind}/${key}.`);
    }
    entry.dbRead = null; // lần sau (nếu lấy nguồn lỗi) đọc lại DB
    return refresh(entry, kind, key, load, encode);
  }
  if (Date.now() - entry.at < maxAge) return entry.value;
  if (Date.now() - entry.failedAt < RETRY_MS) return entry.value;
  const started = !entry.job; // lượt làm mới mới bắt đầu (không phải ghép vào lượt đang chạy)
  const job = refresh(entry, kind, key, load, encode);
  // Ghi lỗi một lần cho mỗi lượt làm mới, không phải một lần cho mỗi người đang chờ cùng lượt.
  if (started) job.catch((error) => console.log(`Làm mới ${kind}/${key} lỗi, dùng bản cũ: ${error.message}`));
  if (wait) return job.catch(() => entry.value);
  job.catch(() => {});
  return entry.value;
}

module.exports = { stored, HOUR };
