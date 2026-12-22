const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { execFileSync } = require("child_process");
const { handleAuth } = require("./auth.js");
const { stored } = require("./store.js");
const visits = require("./lib/visits.js");

const PORT = Number(process.env.PORT) || 8787;
const PUBLIC_DIR = path.join(__dirname, "public");
const TIMBUS = "timbus.vn";
const VINBUS = "https://vbservice-api.vinbus.vn";
const VINBUS_REGION = "hn";
const VINBUS_KEY = Buffer.from("ViNbus2o21#K3(y)th3BUSNiElectric", "utf8");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

let cachedProxy;

function windowsProxy() {
  if (process.platform !== "win32") return null;
  try {
    const enable = execFileSync(
      "reg",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        "/v",
        "ProxyEnable",
      ],
      { encoding: "utf8" }
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(enable);
    if (!enabled || parseInt(enabled[1], 16) !== 1) return null;

    const server = execFileSync(
      "reg",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        "/v",
        "ProxyServer",
      ],
      { encoding: "utf8" }
    );
    const match = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(server);
    if (!match) return null;
    let raw = match[1];
    if (raw.includes("=")) {
      const map = Object.fromEntries(
        raw.split(";").map((part) => {
          const [key, value] = part.split("=");
          return [key.toLowerCase(), value];
        })
      );
      raw = map.http || map.https;
    }
    if (!raw) return null;
    if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
    return new URL(raw);
  } catch {
    return null;
  }
}

function getProxy() {
  if (cachedProxy !== undefined) return cachedProxy;
  const fromEnv = process.env.HTTP_PROXY || process.env.http_proxy;
  if (fromEnv) {
    cachedProxy = new URL(fromEnv);
    return cachedProxy;
  }
  cachedProxy = windowsProxy();
  return cachedProxy;
}

function timbusPost(pathname, formBody) {
  const body = Buffer.from(formBody, "utf8");
  const proxy = getProxy();
  const headers = {
    Accept: "application/json, text/javascript, */*; q=0.01",
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    "Content-Length": body.length,
    Host: TIMBUS,
    Origin: `http://${TIMBUS}`,
    Referer: `http://${TIMBUS}/`,
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "X-Requested-With": "XMLHttpRequest",
  };

  const options = proxy
    ? {
        hostname: proxy.hostname,
        port: Number(proxy.port) || 80,
        method: "POST",
        path: `http://${TIMBUS}${pathname}`,
        headers,
        timeout: 20000,
      }
    : {
        hostname: TIMBUS,
        port: 80,
        method: "POST",
        path: pathname,
        headers,
        timeout: 20000,
      };

  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode || 502,
          text: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error("Hết thời gian chờ timbus.vn"));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function decryptVinbus(payload) {
  const hex = String(payload).trim().replace(/^"|"$/g, "");
  const buf = Buffer.from(hex, "hex");
  if (buf.length <= 16) throw new Error("Dữ liệu VinBus không hợp lệ.");
  const decipher = crypto.createDecipheriv("aes-256-cbc", VINBUS_KEY, buf.subarray(0, 16));
  const text = Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString("utf8");
  return JSON.parse(text);
}

let vinbusPauseUntil = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function vinbusGet(pathname) {
  const wait = Math.max(0, vinbusPauseUntil - Date.now());
  return delay(wait).then(() => vinbusFetch(pathname));
}

function readBody(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on("data", (chunk) => {
      size += chunk.length;
      if (size > 12 * 1024 * 1024) {
        res.destroy();
        reject(new Error("Không kết nối được VinBus."));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    res.on("error", () => reject(new Error("Không kết nối được VinBus.")));
  });
}

// Gửi các trường dạng multipart/form-data (giống FormData của trang maps.vinbus.vn).
function vinbusPost(pathname, fields) {
  const boundary = `----busstop${crypto.randomBytes(8).toString("hex")}`;
  const parts = Object.entries(fields).map(
    ([name, value]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  );
  const body = Buffer.from(`${parts.join("")}--${boundary}--\r\n`, "utf8");
  const send = {
    method: "POST",
    body,
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": body.length,
    },
  };
  const wait = Math.max(0, vinbusPauseUntil - Date.now());
  return delay(wait).then(() => vinbusFetch(pathname, send));
}

function vinbusRequest(target, socket, send = {}) {
  const headers = {
    Accept: "application/json",
    Host: target.host,
    Origin: "https://maps.vinbus.vn",
    Referer: "https://maps.vinbus.vn/",
    ...(send.headers || {}),
  };
  const options = {
    hostname: target.hostname,
    port: 443,
    path: `${target.pathname}${target.search}`,
    method: send.method || "GET",
    headers,
    timeout: 25000,
  };
  if (socket) {
    options.socket = socket;
    options.agent = false;
  }
  return https.request(options);
}

function vinbusFetch(pathname, send = {}) {
  const target = new URL(`${VINBUS}${pathname}`);
  const proxy = getProxy();
  return new Promise((resolve, reject) => {
    const done = (error, raw) => {
      if (error) {
        reject(error);
        return;
      }
      const text = String(raw || "").trim();
      if (text.includes("Too many requests") || text.includes('"code":429')) {
        vinbusPauseUntil = Math.max(vinbusPauseUntil, Date.now() + 2000);
        reject(new Error("VinBus đang giới hạn tần suất."));
        return;
      }
      try {
        resolve(decryptVinbus(text));
      } catch {
        reject(new Error("Không đọc được lộ trình VinBus."));
      }
    };

    const onResponse = (res) => {
      readBody(res).then((raw) => done(null, raw), done);
    };

    if (!proxy) {
      const req = vinbusRequest(target, null, send);
      req.on("timeout", () => req.destroy(new Error("Không kết nối được VinBus.")));
      req.on("error", () => done(new Error("Không kết nối được VinBus.")));
      req.on("response", onResponse);
      req.end(send.body);
      return;
    }

    const connect = http.request({
      hostname: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: "CONNECT",
      path: `${target.hostname}:443`,
      timeout: 25000,
    });
    connect.on("timeout", () => connect.destroy(new Error("Không kết nối được VinBus.")));
    connect.on("error", () => done(new Error("Không kết nối được VinBus.")));
    connect.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error("Không kết nối được VinBus."));
        return;
      }
      const req = vinbusRequest(target, socket, send);
      req.on("timeout", () => req.destroy(new Error("Không kết nối được VinBus.")));
      req.on("error", () => done(new Error("Không kết nối được VinBus.")));
      req.on("response", onResponse);
      req.end(send.body);
    });
    connect.end();
  });
}

// Dữ liệu cố định (tuyến, lộ trình, điểm gộp) lưu trong RAM + DB (store.js),
// quá 1 giờ thì lấy lại ở nền; khởi động lại thì đọc từ DB.

function hanoiRouteList(opts) {
  return stored("vinbus-routes", VINBUS_REGION, async () => {
    const rows = await vinbusGet(`/client/route/list?regionCode=${VINBUS_REGION}`);
    if (!Array.isArray(rows)) throw new Error("Danh sách tuyến VinBus không hợp lệ.");
    return rows;
  }, opts);
}

async function findVinbusRoute(code) {
  const rows = await hanoiRouteList();
  return rows.find((row) => String(row.routeNo || "").toUpperCase() === code.toUpperCase()) || null;
}

const {
  MERGE_METERS,
  metersBetween,
  fold,
  searchEntries,
  isVinbusRoute,
  samePlace,
  clusterPlaces,
  groupPlaces,
} = require("./public/places.js");

// Phần lấy dữ liệu trực tiếp dùng chung với app điện thoại (lib/live.js).
const live = require("./lib/live.js")({
  region: VINBUS_REGION,
  vinbusGet,
  vinbusPost,
  timbusPost,
  stopPlaces,
  routeGeometry,
  timbusFleet,
  findVinbusRoute,
});
const {
  mergedArrivals,
  depotBuses,
  mapBuses,
  vinbusVehicles,
  routeShape,
  pooled,
} = live;

// Tìm đường A → B (đi thẳng hoặc đổi tuyến một lần) và điểm dừng quanh một vị trí.
const PLAN_ARRIVALS_TTL = 20 * 1000;
// Bản cũ hơn TTL nhưng chưa quá STALE: trả ngay bản cũ, lấy bản mới ở nền.
const PLAN_ARRIVALS_STALE = 90 * 1000;
const planArrivals = new Map(); // id trạm timbus → { at, ready, rows: Promise, job }
const loadPlanArrivals = (stop) =>
  mergedArrivals(stop.id, stop.lat, stop.lng, [], { depot: false }).then((data) => data.dt || []);
// Xe sắp tới một trạm cho tìm đường: cùng nguồn với màn "Xe sắp tới" (timbus + VinBus của điểm gộp).
function plannerArrivalsAt(stop) {
  const stationId = stop.id;
  const now = Date.now();
  const cached = planArrivals.get(stationId);
  if (cached && (!cached.ready || now - cached.at < PLAN_ARRIVALS_TTL)) return cached.rows;
  if (cached && now - cached.at < PLAN_ARRIVALS_STALE) {
    if (!cached.job) {
      cached.job = loadPlanArrivals(stop)
        .then(
          (rows) => {
            cached.rows = Promise.resolve(rows);
            cached.at = Date.now();
          },
          () => {} // lỗi thì giữ bản cũ, lần sau thử lại
        )
        .finally(() => {
          cached.job = null;
        });
    }
    return cached.rows;
  }
  if (planArrivals.size > 2000) planArrivals.clear();
  const entry = { at: now, ready: false, rows: null, job: null };
  entry.rows = loadPlanArrivals(stop).then(
    (rows) => {
      entry.ready = true;
      entry.at = Date.now();
      return rows;
    },
    () => {
      if (planArrivals.get(stationId) === entry) planArrivals.delete(stationId);
      return [];
    }
  );
  planArrivals.set(stationId, entry);
  return entry.rows;
}

const planner = require("./lib/planner.js")({
  catalogNow: () => catalogNow(),
  timbusFleet,
  metersBetween,
  pooled,
  arrivalsAt: plannerArrivalsAt,
});

// Tọa độ trong vùng Hà Nội mở rộng (chặn số lạ).
function hanoiPoint(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat > 20.3 && lat < 21.6 && lng > 105.2 && lng < 106.3;
}

function stationRow(row, lat, lng) {
  const routes = Array.isArray(row.arrRouteNo) ? row.arrRouteNo.map(String) : [];
  const place = {
    name: row.stationName || "",
    address: row.stationAddress || "",
    lat: Number(row.lat),
    lng: Number(row.lng),
    stationId: row.stationId,
    cityId: row.referCityStationId ? String(row.referCityStationId) : "",
    routes,
    kind: routes.length && routes.every(isVinbusRoute) ? "vinbus" : "city",
  };
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    place.meters = Math.round(metersBetween(lat, lng, place.lat, place.lng));
  }
  return place;
}

async function nearbyPlaces(lat, lng) {
  const rows = await vinbusGet(
    `/client/station/near?lat=${lat}&lng=${lng}&r=${MERGE_METERS + 50}&regionCode=${VINBUS_REGION}`
  );
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => stationRow(row, lat, lng))
    .filter((place) => Number.isFinite(place.meters) && place.meters <= MERGE_METERS)
    .sort((a, b) => a.meters - b.meters);
}

// ---- Gộp điểm: điểm dừng timbus là chuẩn, trạm VinBus gắn vào điểm timbus ----
// VinBus đặt trạm lệch, trùng nhau; nên mỗi trạm VinBus được gắn vào điểm timbus theo
// referCityStationId, nếu không có thì vào điểm timbus gần nhất trong ATTACH_METERS.
// Trạm VinBus không gần điểm timbus nào mới đứng riêng (gộp với nhau theo quy tắc cũ).
const TILE_DEG = 0.01;
const ATTACH_METERS = 70;
let catalogLast = null;

function tileKey(lat, lng) {
  return `${Math.floor(lat / TILE_DEG)}_${Math.floor(lng / TILE_DEG)}`;
}

function buildCatalog(stopList, fleets) {
  const stops = new Map();
  const grid = new Map();
  for (const stop of stopList) {
    stops.set(stop.id, stop);
    const key = tileKey(stop.lat, stop.lng);
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(stop);
  }
  return { stops, grid, fleets };
}

const catalogCodec = {
  encode: (catalog) => ({ fleets: catalog.fleets, stops: [...catalog.stops.values()] }),
  decode: (raw) => {
    if (!raw || !Array.isArray(raw.stops) || !raw.stops.length) throw new Error("danh mục rỗng");
    return buildCatalog(raw.stops, raw.fleets);
  },
};

// Danh mục mọi điểm dừng timbus, dựng từ danh sách trạm của từng tuyến.
function timbusCatalog(opts = {}) {
  const job = stored("timbus-catalog", "all", async () => {
    const list = await timbusSearchJson("act=searchfull&typ=1&key=");
    const fleets = (Array.isArray(list?.dt?.Data) ? list.dt.Data : []).filter((row) => row.ObjectType === 1);
    if (!fleets.length) throw new Error("Không lấy được danh sách tuyến timbus.");
    const details = await pooled(fleets, 6, (fleet) =>
      timbusSearchJson(`act=fleetdetail&fid=${Number(fleet.ObjectID)}`).catch(() => null)
    );
    const stops = new Map();
    let loaded = 0;
    details.forEach((detail, index) => {
      if (!detail?.st || !detail.dt) return;
      loaded += 1;
      const code = String(fleets[index].FleedCode || "").toUpperCase();
      for (const side of [detail.dt.Go, detail.dt.Re]) {
        for (const row of Array.isArray(side?.Station) ? side.Station : []) {
          const lat = Number(row.Geo?.Lat);
          const lng = Number(row.Geo?.Lng);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
          const id = String(row.ObjectID);
          let stop = stops.get(id);
          if (!stop) {
            stop = { id, name: String(row.Name || "").trim(), lat, lng, routes: new Set() };
            stops.set(id, stop);
          }
          for (const route of String(row.FleetOver || "").split(",")) {
            if (route.trim()) stop.routes.add(route.trim().toUpperCase());
          }
          if (code) stop.routes.add(code);
        }
      }
    });
    if (loaded < fleets.length / 2) throw new Error("Không đọc đủ lộ trình timbus.");
    const stopList = [...stops.values()].map((stop) => ({ ...stop, routes: [...stop.routes] }));
    return buildCatalog(stopList, fleets.length);
  }, { ...catalogCodec, ...opts });
  job.then((catalog) => {
    catalogLast = catalog;
  }, () => {});
  return job;
}

// Đợi danh mục tối đa waitMs; chưa xong thì dùng bản gần nhất (có thể null).
async function catalogNow(waitMs = 8000) {
  try {
    return await Promise.race([timbusCatalog(), delay(waitMs).then(() => catalogLast)]);
  } catch {
    return catalogLast;
  }
}

function nearestTimbus(catalog, lat, lng, maxMeters) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const row = Math.floor(lat / TILE_DEG);
  const col = Math.floor(lng / TILE_DEG);
  let best = null;
  let bestMeters = maxMeters;
  for (let dr = -1; dr <= 1; dr += 1) {
    for (let dc = -1; dc <= 1; dc += 1) {
      for (const stop of catalog.grid.get(`${row + dr}_${col + dc}`) || []) {
        const meters = metersBetween(lat, lng, stop.lat, stop.lng);
        if (meters <= bestMeters) {
          best = stop;
          bestMeters = meters;
        }
      }
    }
  }
  return best;
}

function attachTarget(catalog, station) {
  if (station.cityId && catalog.stops.has(station.cityId)) return catalog.stops.get(station.cityId);
  return nearestTimbus(catalog, station.lat, station.lng, ATTACH_METERS);
}

function timbusPlace(stop) {
  return {
    name: stop.name,
    address: "",
    lat: stop.lat,
    lng: stop.lng,
    stationId: "",
    cityId: stop.id,
    routes: stop.routes,
    kind: stop.routes.length && stop.routes.every(isVinbusRoute) ? "vinbus" : "city",
    source: "timbus",
  };
}

function groupShape(anchor, members) {
  const places = [anchor, ...members];
  return {
    id: anchor.cityId || "",
    name: anchor.name,
    address: anchor.address || "",
    lat: Number(anchor.lat),
    lng: Number(anchor.lng),
    routes: [...new Set(places.flatMap((place) => place.routes || []))],
    places,
  };
}

async function vinbusAround(lat, lng, meters) {
  const rows = await vinbusGet(
    `/client/station/near?lat=${lat.toFixed(6)}&lng=${lng.toFixed(6)}&r=${Math.round(meters)}&regionCode=${VINBUS_REGION}`
  );
  return Array.isArray(rows) ? rows.map((row) => stationRow(row)) : [];
}

// Điểm dừng đã gộp trong một ô 0,01° (~1,1 km) để vẽ lên bản đồ.
async function tileGroups(row, col) {
  const south = row * TILE_DEG;
  const west = col * TILE_DEG;
  const inTile = (place) =>
    place.lat >= south && place.lat < south + TILE_DEG && place.lng >= west && place.lng < west + TILE_DEG;
  const catalog = await catalogNow();
  if (!catalog) {
    // Chưa có danh mục timbus: tạm gộp trạm VinBus với nhau, không giữ lại.
    const stations = await vinbusAround(south + TILE_DEG / 2, west + TILE_DEG / 2, 800);
    return { groups: groupPlaces(stations.filter(inTile)), partial: true };
  }
  const timbusOnly = () => ({
    groups: (catalog.grid.get(`${row}_${col}`) || []).map((stop) => groupShape(timbusPlace(stop), [])),
    partial: true,
  });
  return stored("tile", `${row}_${col}`, async () => {
    // Bán kính 900 m quanh tâm ô: phủ cả ô và lề ~150 m để bắt trạm VinBus lệch sang ô bên.
    const stations = await vinbusAround(south + TILE_DEG / 2, west + TILE_DEG / 2, 900);
    const groups = new Map();
    for (const stop of catalog.grid.get(`${row}_${col}`) || []) {
      groups.set(stop.id, { anchor: timbusPlace(stop), members: [] });
    }
    const loose = [];
    for (const station of stations) {
      const target = attachTarget(catalog, station);
      if (target) {
        groups.get(target.id)?.members.push(station);
        continue;
      }
      if (inTile(station)) loose.push(station);
    }
    const out = [...groups.values()].map(({ anchor, members }) => groupShape(anchor, members));
    for (const group of groupPlaces(loose)) out.push(group);
    return { groups: out };
  }).catch(timbusOnly);
}

// Các trạm gộp vào điểm đang chọn: điểm timbus + trạm VinBus gắn vào nó.
async function stopPlaces(stationId, lat, lng) {
  const catalog = await catalogNow();
  const id = /^\d+$/.test(String(stationId || "")) ? String(stationId) : "";
  if (!catalog) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
    return clusterPlaces(await nearbyPlaces(lat, lng), id);
  }
  const anchor = (id && catalog.stops.get(id)) || nearestTimbus(catalog, lat, lng, 20);
  if (!anchor) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
    return clusterPlaces(await nearbyPlaces(lat, lng), id);
  }
  // VinBus lỗi thì vẫn trả điểm timbus (không giữ lại để lần sau hỏi lại VinBus).
  return stored("places", anchor.id, async () => {
    const stations = await vinbusAround(anchor.lat, anchor.lng, ATTACH_METERS + 150);
    const members = stations.filter((station) => attachTarget(catalog, station)?.id === anchor.id);
    return [timbusPlace(anchor), ...members];
  }).catch(() => Object.assign([timbusPlace(anchor)], { partial: true }));
}



// Danh mục và lộ trình tuyến cùng hết hạn mỗi giờ nên từng dồn vài chục lượt hỏi timbus một lúc
// (timbus đáp lại bằng trang lỗi thay vì JSON). Giới hạn số lượt hỏi đồng thời, phần còn lại xếp hàng.
const TIMBUS_SEARCH_MAX = 4;
let timbusSearchActive = 0;
const timbusSearchQueue = [];
function timbusSearchSlot() {
  if (timbusSearchActive < TIMBUS_SEARCH_MAX) {
    timbusSearchActive += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => timbusSearchQueue.push(resolve));
}
function timbusSearchDone() {
  const next = timbusSearchQueue.shift();
  if (next) next(); // giữ nguyên chỗ cho lượt kế tiếp
  else timbusSearchActive -= 1;
}

async function timbusSearchJson(body) {
  await timbusSearchSlot();
  let upstream;
  try {
    upstream = await timbusPost("/Engine/Business/Search/action.ashx", body);
  } finally {
    timbusSearchDone();
  }
  try {
    return JSON.parse(upstream.text);
  } catch {
    // Ghi mã HTTP và đoạn đầu để biết timbus đang chặn, lỗi máy chủ hay trả trang khác.
    const head = String(upstream.text || "").replace(/\s+/g, " ").trim().slice(0, 80);
    throw new Error(`Không đọc được dữ liệu tuyến timbus.vn (HTTP ${upstream.status}: ${head || "rỗng"}).`);
  }
}

function timbusFleet(code) {
  const key = code.toUpperCase();
  return stored("timbus-fleet", key, async () => {
    const found = await timbusSearchJson(`act=searchfull&typ=1&key=${encodeURIComponent(code)}`);
    const rows = Array.isArray(found?.dt?.Data) ? found.dt.Data : [];
    const match = rows.find(
      (row) => row.ObjectType === 1 && String(row.FleedCode || "").toUpperCase() === key
    );
    if (!match) return null;
    const detail = await timbusSearchJson(`act=fleetdetail&fid=${Number(match.ObjectID)}`);
    if (!detail?.st || !detail.dt) return null;
    const stations = (side) =>
      (Array.isArray(side?.Station) ? side.Station : []).map((stop) => ({
        id: String(stop.ObjectID),
        name: String(stop.Name || ""),
        lat: Number(stop.Geo?.Lat),
        lng: Number(stop.Geo?.Lng),
      }));
    return { code: key, go: stations(detail.dt.Go), re: stations(detail.dt.Re) };
  });
}


function routeGeometry(routeId, opts) {
  return stored("vinbus-route", String(routeId), async () => {
    const detail = await vinbusGet(
      `/client/route/detail?routeId=${encodeURIComponent(routeId)}&regionCode=${VINBUS_REGION}`
    );
    if (!detail || typeof detail !== "object") throw new Error("Không đọc được lộ trình VinBus.");
    return detail;
  }, opts);
}

// Danh sách trạm VinBus (để tìm theo tên): gom từ lộ trình mọi tuyến đã lưu.
// Có trạm chỉ VinBus có (vd "Cầu Ánh Sáng" của SMC1), timbus không tìm ra.
let vinbusStations = [];

async function buildVinbusStations(routes) {
  const byId = new Map();
  const details = await pooled(routes.filter((row) => row && row.routeId != null), 6, (row) =>
    routeGeometry(row.routeId).catch(() => null)
  );
  details.forEach((detail, index) => {
    if (!detail) return;
    const code = String(detail.routeNo || routes[index].routeNo || "").trim();
    for (const stop of Array.isArray(detail.stations) ? detail.stations : []) {
      const lat = Number(stop.lat);
      const lng = Number(stop.lng);
      if (stop.stationId == null || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      let entry = byId.get(stop.stationId);
      if (!entry) {
        const name = String(stop.stationName || "").trim();
        const address = String(stop.stationAddress || "").trim();
        entry = {
          id: String(stop.stationId),
          name,
          address,
          lat,
          lng,
          routes: new Set(),
          folded: fold(`${name} ${address}`),
        };
        byId.set(stop.stationId, entry);
      }
      if (code) entry.routes.add(code);
    }
  });
  if (byId.size) vinbusStations = [...byId.values()];
}

// ---- Dữ liệu cố định cho app điện thoại ----
// App tải một lần, lưu trong máy, chỉ tải lại khi `version` đổi. Gồm điểm timbus (đã có danh
// sách tuyến) và trạm VinBus (lấy từ lộ trình các tuyến), mỗi trạm VinBus ghi điểm timbus nó gắn
// vào (gần nhất trong ATTACH_METERS) để app tự gộp điểm như server.
let bundleMemo = null;

function staticBundle() {
  const catalog = catalogLast;
  if (!catalog) return null;
  if (bundleMemo && bundleMemo.catalog === catalog && bundleMemo.stations === vinbusStations) {
    return bundleMemo.value;
  }
  const round = (value) => Math.round(Number(value) * 1e6) / 1e6;
  const timbus = [...catalog.stops.values()].map((stop) => ({
    id: stop.id,
    name: stop.name,
    lat: round(stop.lat),
    lng: round(stop.lng),
    routes: stop.routes,
  }));
  const vinbus = vinbusStations.map((station) => ({
    id: station.id,
    name: station.name,
    address: station.address && station.address !== station.name ? station.address : "",
    lat: round(station.lat),
    lng: round(station.lng),
    routes: [...station.routes].sort((a, b) => a.localeCompare(b, "vi", { numeric: true })),
    attach: nearestTimbus(catalog, station.lat, station.lng, ATTACH_METERS)?.id || "",
  }));
  const data = { timbus, vinbus };
  const version = crypto.createHash("sha1").update(JSON.stringify(data)).digest("hex").slice(0, 12);
  const value = { version, fleets: catalog.fleets, ...data };
  bundleMemo = { catalog, stations: vinbusStations, value, body: JSON.stringify(value) };
  return value;
}

function searchVinbusStations(query, exclude) {
  const words = fold(query).split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return [];
  return vinbusStations
    .filter((stop) => words.every((word) => stop.folded.includes(word)))
    .filter((stop) => !exclude.has(fold(stop.name)))
    .slice(0, 20)
    .map((stop) => ({
      ObjectType: 2,
      ObjectID: "",
      Name: stop.name,
      Street: stop.address && stop.address !== stop.name ? stop.address : "",
      FleetOver: [...stop.routes].sort((a, b) => a.localeCompare(b, "vi", { numeric: true })).join(","),
      Geo: { Lat: stop.lat, Lng: stop.lng },
      Source: "vinbus",
    }));
}

// Đồng bộ định kỳ: danh mục điểm timbus, danh sách tuyến và lộ trình mọi tuyến VinBus.
// stored() chỉ hỏi nguồn khi bản lưu đã quá 1 giờ, nên kiểm tra mỗi 10 phút là đủ.
// Điểm gộp theo ô/điểm (tile, places) làm mới khi có người xem và bản lưu quá 1 giờ.
let syncing = null;

function syncStatic() {
  if (syncing) return syncing;
  syncing = (async () => {
    const started = Date.now();
    await timbusCatalog({ wait: true }).catch((error) => console.log(`Đồng bộ danh mục timbus lỗi: ${error.message}`));
    const routes = await hanoiRouteList({ wait: true }).catch((error) => {
      console.log(`Đồng bộ danh sách tuyến VinBus lỗi: ${error.message}`);
      return [];
    });
    let failed = 0;
    await pooled(routes.filter((row) => row && row.routeId != null), 3, (row) =>
      routeGeometry(row.routeId, { wait: true }).catch(() => {
        failed += 1;
      })
    );
    const catalog = catalogLast;
    await buildVinbusStations(routes);
    if (Date.now() - started < 2000 && !failed) return; // mọi thứ còn mới, không hỏi nguồn
    console.log(
      `Đồng bộ dữ liệu cố định xong (${Math.round((Date.now() - started) / 1000)} s): ` +
        `${catalog ? catalog.stops.size : 0} điểm timbus, ${routes.length} tuyến VinBus` +
        (failed ? `, ${failed} lộ trình lỗi` : "")
    );
  })().finally(() => {
    syncing = null;
  });
  return syncing;
}

// Chỉ trả khóa lộ trình; trình duyệt tự lấy hình lộ trình qua /api/route-shape và giữ trong ngày.

function directionStops(stations, direction) {
  return stations
    .filter((stop) => stop.stationDirection === direction)
    .sort((a, b) => a.stationOrder - b.stationOrder)
    .map((stop) => ({
      name: stop.stationName,
      address: stop.stationAddress || "",
      lat: stop.lat,
      lng: stop.lng,
      stationId: stop.stationId,
    }));
}

async function vinbusRouteInfo(code) {
  const match = await findVinbusRoute(code);
  if (!match) return null;
  const detail = await routeGeometry(match.routeId);
  const stations = Array.isArray(detail.stations) ? detail.stations : [];
  const directions = [0, 1]
    .map((id) => {
      const stops = directionStops(stations, id);
      if (!stops.length) return null;
      const from = stops[0].name;
      const to = stops[stops.length - 1].name;
      return { id, title: `${from} → ${to}`, stops };
    })
    .filter(Boolean);
  return {
    routeId: match.routeId,
    code: detail.routeNo || code,
    name: detail.routeName || match.routeName || code,
    operationTime: detail.operationTime || "",
    headway: detail.headway ?? null,
    directions,
  };
}


// ---- Đường đi thật cho chặng xe của tìm đường ----
// Planner chỉ biết thứ tự trạm (timbus), nên `path` là các trạm nối thẳng. Ở đây thay bằng đoạn
// hình tuyến VinBus (theo đường phố) nằm giữa trạm lên và trạm xuống. Chiều tuyến VinBus có thể
// đánh số khác timbus, nên thử cả hai chiều và lấy đoạn khớp nhất. Không khớp thì giữ `path` cũ.
const ROAD_NEAR_M = 200; // trạm phải cách hình tuyến không quá bấy nhiêu
const ROAD_WAIT_MS = 2500;

function sliceRoad(points, from, to, meters) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const toFrom = points.map(([lat, lng]) => metersBetween(lat, lng, from.lat, from.lng));
  const toTo = points.map(([lat, lng]) => metersBetween(lat, lng, to.lat, to.lng));
  const along = [0];
  for (let k = 1; k < points.length; k += 1) {
    along.push(along[k - 1] + metersBetween(points[k - 1][0], points[k - 1][1], points[k][0], points[k][1]));
  }
  // Tuyến vòng có thể đi qua gần một trạm hai lần: xét mọi điểm gần trạm lên là cực tiểu cục bộ.
  const starts = [];
  for (let i = 0; i < points.length; i += 1) {
    if (toFrom[i] > ROAD_NEAR_M) continue;
    if ((i > 0 && toFrom[i - 1] < toFrom[i]) || (i < points.length - 1 && toFrom[i + 1] < toFrom[i])) continue;
    starts.push(i);
  }
  let best = null;
  for (const i of starts) {
    for (let j = i + 1; j < points.length; j += 1) {
      if (toTo[j] > ROAD_NEAR_M) continue;
      const length = along[j] - along[i];
      const score = toFrom[i] + toTo[j] + 0.3 * Math.abs(length - (meters || length));
      if (!best || score < best.score) best = { i, j, score, length };
    }
  }
  if (!best) return null;
  // Đoạn dài/ngắn quá so với quãng theo trạm: có lẽ khớp nhầm.
  if (meters && (best.length > meters * 1.8 + 500 || best.length < meters * 0.5 - 300)) return null;
  const round = (value) => Math.round(value * 1e5) / 1e5;
  return [
    [round(from.lat), round(from.lng)],
    ...points.slice(best.i, best.j + 1),
    [round(to.lat), round(to.lng)],
  ];
}

async function roadPath(leg) {
  const match = await findVinbusRoute(String(leg.route));
  if (!match) return null;
  const shape = await live.routeShape(match.routeId);
  let best = null;
  for (const side of shape.directions || []) {
    const path = sliceRoad(side.points, leg.from, leg.to, leg.meters);
    if (!path) continue;
    const ends = metersBetween(path[1][0], path[1][1], leg.from.lat, leg.from.lng) +
      metersBetween(path[path.length - 2][0], path[path.length - 2][1], leg.to.lat, leg.to.lng);
    if (!best || ends < best.ends) best = { path, ends };
  }
  return best ? best.path : null;
}

async function roadPaths(result) {
  const legs = (result?.options || [])
    .flatMap((option) => option.legs || [])
    .filter((leg) => leg.type === "bus" && leg.mode !== "metro" && leg.from && leg.to);
  if (!legs.length) return result;
  let timer;
  const work = pooled(legs, 4, (leg) =>
    roadPath(leg)
      .then((path) => {
        if (path) {
          leg.stopPoints = leg.path; // tọa độ các trạm dọc chặng (app vẽ chấm trạm)
          leg.path = path;
          leg.road = true;
        }
      })
      .catch(() => {})
  );
  await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, ROAD_WAIT_MS); })]);
  clearTimeout(timer);
  return result;
}

function sendJson(res, status, payload, cache = "no-store") {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": status === 200 ? cache : "no-store",
  });
  res.end(body);
}

const STATIC_CACHE = "public, max-age=3600";

function readPoint(reqUrl) {
  const num = (name) => {
    const raw = reqUrl.searchParams.get(name);
    return raw == null || raw.trim() === "" ? NaN : Number(raw);
  };
  return { lat: num("lat"), lng: num("lng") };
}

// stationId và/hoặc tọa độ của điểm dừng: { stop } hoặc { error }.
function parseStop(reqUrl) {
  const { stationId } = readQuery(reqUrl);
  const { lat, lng } = readPoint(reqUrl);
  const hasPoint = Number.isFinite(lat) && Number.isFinite(lng);
  if (!hasPoint && !/^\d+$/.test(stationId)) return { error: "Cần mã điểm dừng hoặc tọa độ." };
  if (stationId && !/^\d+$/.test(stationId)) return { error: "Mã điểm dừng không hợp lệ." };
  return { stop: { stationId, lat, lng } };
}

// Như parseStop; trả null nếu đã báo lỗi.
function readStop(reqUrl, res) {
  const parsed = parseStop(reqUrl);
  if (parsed.error) {
    sendJson(res, 400, { error: parsed.error });
    return null;
  }
  return parsed.stop;
}

function mapFleet(value) {
  const fleet = String(value || "").trim().toUpperCase();
  return /^[A-Z0-9]{2,10}$/.test(fleet) ? fleet : "";
}

// Tham số theo dõi bản đồ gửi qua WebSocket (giống query của /api/map).
function parseMapWatch(message) {
  const params = new URLSearchParams();
  for (const name of ["stationId", "lat", "lng"]) {
    if (message[name] != null) params.set(name, String(message[name]).slice(0, 40));
  }
  const parsed = parseStop(new URL(`http://local/?${params}`));
  if (parsed.error) return parsed;
  return { stop: { ...parsed.stop, fleet: mapFleet(message.fleet) } };
}

function readCode(reqUrl, res) {
  const code = (reqUrl.searchParams.get("code") || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{2,10}$/.test(code)) {
    sendJson(res, 400, { error: "Mã tuyến VinBus không hợp lệ." });
    return null;
  }
  return code;
}

function readQuery(reqUrl) {
  const q = reqUrl.searchParams;
  return {
    stationId: (q.get("stationId") || "").trim(),
    fleet: (q.get("fleet") || "").trim(),
    q: (q.get("q") || "").trim(),
  };
}

const SEARCH_NOISE = new Set(["tower", "towers", "building", "plaza"]);

async function fetchStopSearch(key) {
  const upstream = await timbusPost(
    "/Engine/Business/Search/action.ashx",
    `act=searchfull&typ=2&key=${encodeURIComponent(key)}`
  );
  let data;
  try {
    data = JSON.parse(upstream.text);
  } catch {
    const error = new Error("Không đọc được kết quả tìm điểm dừng.");
    error.status = 502;
    throw error;
  }
  return data;
}

// Kết quả tìm điểm của timbus theo từ khóa: tên điểm ít đổi nên giữ 10 phút, gộp các lượt hỏi
// trùng đang chờ. Chờ tối đa SEARCH_WAIT_MS; quá giờ hoặc lỗi thì trả null để tìm trong danh mục
// (lượt hỏi vẫn chạy tiếp ở nền, xong thì vào bộ đệm cho lần tìm sau).
const SEARCH_TTL = 10 * 60 * 1000;
const SEARCH_WAIT_MS = 3000;
const stopSearchCache = new Map(); // từ khóa → { at, data, job }
function cachedStopSearch(key) {
  const now = Date.now();
  let entry = stopSearchCache.get(key);
  if (entry && entry.data && now - entry.at < SEARCH_TTL) return Promise.resolve(entry.data);
  if (!entry) {
    if (stopSearchCache.size > 1000) stopSearchCache.clear();
    entry = { at: 0, data: null, job: null };
    stopSearchCache.set(key, entry);
  }
  if (!entry.job) {
    entry.job = fetchStopSearch(key)
      .then(
        (data) => {
          entry.data = data;
          entry.at = Date.now();
          return data;
        },
        () => entry.data // lỗi: dùng bản cũ nếu có
      )
      .finally(() => {
        entry.job = null;
      });
  }
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(entry.data), SEARCH_WAIT_MS);
  });
  return Promise.race([entry.job, late]).finally(() => clearTimeout(timer));
}

function stopRows(data) {
  return Array.isArray(data?.dt?.Data) ? data.dt.Data : [];
}

// Tìm trong danh mục điểm timbus đã có (khi timbus.vn không tìm ra: viết liền "smartcity",
// hoặc có từ không nằm trong tên điểm như "vincom smartcity").
let catalogSearch = { catalog: null, list: [] };
function searchCatalog(query, limit = 30) {
  const catalog = catalogLast;
  if (!catalog) return [];
  if (catalogSearch.catalog !== catalog) {
    catalogSearch = {
      catalog,
      list: [...catalog.stops.values()].map((stop) => ({ stop, folded: fold(stop.name) })),
    };
  }
  return searchEntries(catalogSearch.list, query, (item) => item.folded, limit).map(({ entry: { stop } }) => ({
    ObjectType: 2,
    ObjectID: Number(stop.id),
    Name: stop.name,
    Street: "",
    FleetOver: [...stop.routes].sort((a, b) => a.localeCompare(b, "vi", { numeric: true })).join(","),
    Geo: { Lat: stop.lat, Lng: stop.lng },
  }));
}

async function searchStops(query) {
  // timbus không trả lời kịp (null) thì vẫn tìm tiếp trong danh mục, không báo lỗi 502.
  const first = await cachedStopSearch(query);
  let data = first || { success: true, dt: { Total: 0, Data: [] } };
  let rows = stopRows(data);
  const folded = fold(query);
  // timbus vừa quá giờ/lỗi thì không hỏi lại bằng từ khóa nới lỏng (lại chờ thêm 3 giây).
  if (!rows.length && first) {
    const words = folded
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 3 && !SEARCH_NOISE.has(word));
    const relaxed = words.join(" ");
    if (relaxed && relaxed !== folded.trim()) {
      data = (await cachedStopSearch(relaxed)) || data;
      rows = stopRows(data);
    }
  }
  if (!rows.length) {
    rows = searchCatalog(query);
    if (rows.length) data = { ...(data || {}), success: true, dt: { ...(data?.dt || {}), Total: rows.length, Data: rows } };
  }

  // Bổ sung trạm VinBus khớp tên mà timbus không có.
  if (!vinbusStations.length) syncStatic();
  const extra = searchVinbusStations(query, new Set(rows.map((row) => fold(row.Name || ""))));
  if (extra.length) {
    rows = [...rows, ...extra];
    data = { ...(data || {}), dt: { ...(data?.dt || {}), Data: rows } };
  }

  const wantsVincomTower = folded.includes("vincom") && folded.includes("tower");
  if (wantsVincomTower && rows.length) {
    rows.sort((a, b) => {
      const rank = (row) =>
        String(row.ObjectID) === "36" || fold(row.Name || "").includes("ba trieu") ? 0 : 1;
      return rank(a) - rank(b);
    });
    for (const row of rows) {
      if (String(row.ObjectID) === "36") {
        row.Name = "Vincom Tower — VinCom Center Bà Triệu";
      }
    }
    data.dt.Data = rows;
  }
  return data;
}

async function handleApi(req, res, reqUrl) {
  try {
    // ---- Thống kê lượt truy cập theo ngày (đặt STATS_KEY thì phải gửi ?key=...) ----
    if (reqUrl.pathname === "/api/stats/visits") {
      const key = process.env.STATS_KEY;
      if (key && reqUrl.searchParams.get("key") !== key) {
        sendJson(res, 403, { error: "Sai khóa xem thống kê." });
        return;
      }
      const days = await visits.report(reqUrl.searchParams.get("days"));
      sendJson(res, 200, { timezone: "Asia/Ho_Chi_Minh", days });
      return;
    }
    // ---- Dữ liệu cố định: trình duyệt giữ trong ngày ----
    if (reqUrl.pathname === "/api/static/version" || reqUrl.pathname === "/api/static/stops") {
      if (!catalogLast) await catalogNow();
      if (!vinbusStations.length) syncStatic();
      const bundle = staticBundle();
      if (!bundle) {
        sendJson(res, 503, { error: "Dữ liệu điểm dừng đang được tải, thử lại sau." });
        return;
      }
      if (reqUrl.pathname === "/api/static/version") {
        sendJson(res, 200, { version: bundle.version, vinbus: bundle.vinbus.length > 0 });
        return;
      }
      const gzip = /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""));
      if (gzip && !bundleMemo.gz) bundleMemo.gz = zlib.gzipSync(bundleMemo.body);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": STATIC_CACHE,
        ETag: `"${bundle.version}"`,
        Vary: "Accept-Encoding",
        ...(gzip ? { "Content-Encoding": "gzip" } : {}),
      });
      res.end(gzip ? bundleMemo.gz : bundleMemo.body);
      return;
    }

    if (reqUrl.pathname === "/api/places") {
      const stop = readStop(reqUrl, res);
      if (!stop) return;
      const places = await stopPlaces(stop.stationId, stop.lat, stop.lng);
      const routes = [...new Set(places.flatMap((place) => place.routes))];
      const partial = !catalogLast || Boolean(places.partial);
      sendJson(res, 200, { places, routes, partial }, partial ? "no-store" : STATIC_CACHE);
      return;
    }

    if (reqUrl.pathname === "/api/stops-tile") {
      const tile = /^(-?\d{1,5})_(-?\d{1,5})$/.exec(reqUrl.searchParams.get("tile") || "");
      if (!tile) {
        sendJson(res, 400, { error: "Ô bản đồ không hợp lệ." });
        return;
      }
      const data = await tileGroups(Number(tile[1]), Number(tile[2]));
      sendJson(res, 200, { tile: tile[0], ...data }, data.partial ? "no-store" : STATIC_CACHE);
      return;
    }

    if (reqUrl.pathname === "/api/route-shape") {
      const routeId = (reqUrl.searchParams.get("routeId") || "").trim();
      if (!/^[\w-]{1,40}$/.test(routeId)) {
        sendJson(res, 400, { error: "Mã lộ trình không hợp lệ." });
        return;
      }
      sendJson(res, 200, await routeShape(routeId), STATIC_CACHE);
      return;
    }

    if (reqUrl.pathname === "/api/vinbus/route") {
      const code = readCode(reqUrl, res);
      if (!code) return;
      const route = await vinbusRouteInfo(code);
      if (!route) {
        sendJson(res, 404, { error: `Không có lộ trình VinBus cho tuyến ${code}.` });
        return;
      }
      sendJson(res, 200, route, STATIC_CACHE);
      return;
    }

    // ---- Dữ liệu sống: vị trí, thời gian xe ----
    if (reqUrl.pathname === "/api/vinbus/vehicles") {
      const code = readCode(reqUrl, res);
      if (!code) return;
      const { lat, lng } = readPoint(reqUrl);
      const data = await vinbusVehicles(code, lat, lng);
      if (!data) {
        sendJson(res, 404, { error: `Không có lộ trình VinBus cho tuyến ${code}.` });
        return;
      }
      sendJson(res, 200, data);
      return;
    }

    if (reqUrl.pathname === "/api/depot") {
      const stop = readStop(reqUrl, res);
      if (!stop) return;
      const code = (reqUrl.searchParams.get("code") || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{1,10}$/.test(code)) {
        sendJson(res, 400, { error: "Mã tuyến không hợp lệ." });
        return;
      }
      const places = await stopPlaces(stop.stationId, stop.lat, stop.lng).catch(() => []);
      const cityIds = new Set(places.map((place) => place.cityId).filter(Boolean));
      if (stop.stationId) cityIds.add(stop.stationId);
      const depot = await depotBuses(code, cityIds, stop.lat, stop.lng);
      depot.sort((a, b) => Number(a.TimeRemained) - Number(b.TimeRemained));
      sendJson(res, 200, { code, depot });
      return;
    }

    if (reqUrl.pathname === "/api/arrivals") {
      const stop = readStop(reqUrl, res);
      if (!stop) return;
      const { stationId, lat, lng } = stop;
      const extraRoutes = String(reqUrl.searchParams.get("routes") || "")
        .split(",")
        .map((code) => code.trim().toUpperCase())
        .filter((code) => /^[A-Z0-9]{1,10}$/.test(code))
        .slice(0, 30);
      const data = await mergedArrivals(stationId, lat, lng, extraRoutes);
      sendJson(res, 200, data);
      return;
    }

    if (reqUrl.pathname === "/api/map") {
      const stop = readStop(reqUrl, res);
      if (!stop) return;
      const { stationId, lat, lng } = stop;
      const data = await mapBuses(stationId, lat, lng, mapFleet(reqUrl.searchParams.get("fleet")));
      sendJson(res, 200, data);
      return;
    }

    if (reqUrl.pathname === "/api/app") {
      const app = await latestApp();
      if (!app) sendJson(res, 404, { error: "Chưa có bản app để tải." });
      else sendJson(res, 200, app, "public, max-age=300");
      return;
    }

    // Một điểm theo mã timbus (cho link /stop/36).
    if (reqUrl.pathname === "/api/stop") {
      const id = String(reqUrl.searchParams.get("id") || "");
      if (!/^\d{1,8}$/.test(id)) {
        sendJson(res, 400, { error: "Mã điểm không hợp lệ." });
        return;
      }
      const catalog = await catalogNow();
      const stop = catalog?.stops.get(id);
      if (!stop) {
        sendJson(res, 404, { error: "Không tìm thấy điểm dừng này." });
        return;
      }
      sendJson(res, 200, { id: stop.id, name: stop.name, lat: stop.lat, lng: stop.lng, routes: stop.routes });
      return;
    }

    if (reqUrl.pathname === "/api/near") {
      const { lat, lng } = readPoint(reqUrl);
      if (!hanoiPoint(lat, lng)) {
        sendJson(res, 400, { error: "Vị trí ngoài Hà Nội." });
        return;
      }
      sendJson(res, 200, { stops: await planner.near(lat, lng) });
      return;
    }

    if (reqUrl.pathname === "/api/plan") {
      const num = (name) => {
        const raw = reqUrl.searchParams.get(name);
        return raw == null || raw.trim() === "" ? NaN : Number(raw);
      };
      const from = { lat: num("fromLat"), lng: num("fromLng") };
      const to = { lat: num("toLat"), lng: num("toLng") };
      if (!hanoiPoint(from.lat, from.lng) || !hanoiPoint(to.lat, to.lng)) {
        sendJson(res, 400, { error: "Điểm đi hoặc điểm đến không hợp lệ." });
        return;
      }
      sendJson(res, 200, await roadPaths(await planner.plan(from, to)));
      return;
    }

    if (reqUrl.pathname === "/api/stops") {
      const { q } = readQuery(reqUrl);
      if (q.length < 2) {
        sendJson(res, 400, { error: "Nhập ít nhất 2 ký tự để tìm điểm dừng." });
        return;
      }
      if (q.length > 80) {
        sendJson(res, 400, { error: "Từ khóa quá dài." });
        return;
      }
      const data = await searchStops(q);
      sendJson(res, 200, data);
      return;
    }

    sendJson(res, 404, { error: "Không có API này." });
  } catch (error) {
    sendJson(res, 502, {
      error: error.message || "Không kết nối được timbus.vn.",
    });
  }
}

// ---- Tải app Android ----
// APK không để trong repo (mỗi bản ~54 MB): đính kèm vào GitHub Release, server hỏi bản mới nhất
// (giữ 10 phút) để trang web hiện nút "Tải app" đúng phiên bản. /app chuyển thẳng tới file APK.
const APP_REPO = process.env.APP_REPO || "tunght88/bus-stop";
const APP_CACHE_MS = 10 * 60 * 1000;
const appRelease = { at: 0, data: null, pending: null };

function githubJson(pathname) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname: "api.github.com",
        path: pathname,
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "hanoi-bus-race-server",
          // Không có token thì GitHub chỉ cho 60 lần/giờ cho mỗi IP, mà IP của Render dùng chung.
          ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
        },
        timeout: 10000,
      },
      (res) => {
        readBody(res)
          .then((text) => {
            if (res.statusCode === 404) return resolve(null); // chưa có release nào
            if (res.statusCode !== 200) return reject(new Error(`GitHub trả lỗi ${res.statusCode}.`));
            resolve(JSON.parse(text));
          })
          .catch(reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error("Hết thời gian chờ GitHub.")));
    req.on("error", reject);
  });
}

// Trang github.com (không phải API, nên không bị giới hạn 60 lần/giờ). Không tự theo chuyển hướng.
function githubPage(pathname) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { hostname: "github.com", path: pathname, headers: { "User-Agent": "hanoi-bus-race-server" }, timeout: 10000 },
      (res) => {
        readBody(res)
          .then((text) => resolve({ status: res.statusCode, location: res.headers.location || "", text }))
          .catch(reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error("Hết thời gian chờ GitHub.")));
    req.on("error", reject);
  });
}

// Dự phòng khi API từ chối: /releases/latest chuyển tới /releases/tag/<tag>, rồi đọc danh sách file của bản đó.
async function latestReleaseFromPage() {
  const latest = await githubPage(`/${APP_REPO}/releases/latest`);
  const tag = decodeURIComponent((latest.location.match(/\/releases\/tag\/([^/?#]+)/) || [])[1] || "");
  if (!tag) return null; // chưa có release
  const page = await githubPage(`/${APP_REPO}/releases/expanded_assets/${encodeURIComponent(tag)}`);
  if (page.status !== 200) throw new Error(`GitHub trả lỗi ${page.status}.`);
  const assets = [];
  const linkPattern = /href="(\/[^"]+\/releases\/download\/[^"]+\/([^"/]+))"/g;
  for (let match; (match = linkPattern.exec(page.text)); ) {
    const after = page.text.slice(match.index, match.index + 3000);
    const sizeMatch = after.match(/([\d.]+)\s*(KB|MB|GB)\b/);
    const unit = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[sizeMatch?.[2]] || 0;
    assets.push({
      name: decodeURIComponent(match[2]),
      size: sizeMatch ? Math.round(Number(sizeMatch[1]) * unit) : 0,
      browser_download_url: `https://github.com${match[1]}`,
    });
  }
  return {
    tag_name: tag,
    html_url: `https://github.com/${APP_REPO}/releases/tag/${encodeURIComponent(tag)}`,
    published_at: null,
    assets,
  };
}

async function latestRelease() {
  try {
    return await githubJson(`/repos/${APP_REPO}/releases/latest`);
  } catch (error) {
    console.log(`API GitHub không trả bản app (${error.message}), đọc trang release.`);
    return latestReleaseFromPage();
  }
}

async function latestApp() {
  if (appRelease.at && Date.now() - appRelease.at < APP_CACHE_MS) return appRelease.data;
  if (!appRelease.pending) {
    appRelease.pending = latestRelease()
      .then((release) => {
        // Bỏ bản cho máy ảo (-emulator.apk), lấy bản cho điện thoại.
        const asset = (release?.assets || []).find((item) => /\.apk$/i.test(item.name) && !/emulator/i.test(item.name));
        appRelease.data = asset
          ? {
              version: String(release.tag_name || "").replace(/^v/i, ""),
              name: asset.name,
              size: asset.size,
              url: asset.browser_download_url,
              page: release.html_url,
              publishedAt: release.published_at,
            }
          : null;
        // Chưa có bản nào thì hỏi lại sau 1 phút, để bản vừa đăng hiện ra nhanh.
        appRelease.at = appRelease.data ? Date.now() : Date.now() - APP_CACHE_MS + 60 * 1000;
        return appRelease.data;
      })
      .catch((error) => {
        // Lỗi mạng: thử lại sau 1 phút, trong lúc đó giữ bản đã biết (nếu có).
        appRelease.at = Date.now() - APP_CACHE_MS + 60 * 1000;
        console.log(`Không hỏi được bản app mới nhất: ${error.message}`);
        return appRelease.data || null;
      })
      .finally(() => {
        appRelease.pending = null;
      });
  }
  return appRelease.pending;
}

// ---- Link vào thẳng một chức năng (deep link) ----
// Cùng đường dẫn cho web và app: /stop/36?route=32, /map?route=32, /plan?to=36, /search?q=…, /favorites.
// Web trả index.html rồi app.js đọc đường dẫn; Android mở app nếu đã cài (App Links, xác minh qua
// /.well-known/assetlinks.json bằng vân tay khóa ký APK).
const LINK_PATHS = /^\/(stop(\/[^/]+)?|map|plan|search|favorites|arrivals)\/?$/;
const ANDROID_PACKAGE = "vn.busstop.hanoi";
const ANDROID_CERT_SHA256 = (
  process.env.ANDROID_CERT_SHA256 ||
  "AF:B8:85:F7:41:B1:05:1E:95:38:90:F8:A0:37:CC:08:F9:00:77:5E:CD:AF:69:07:0D:79:D4:8D:BF:93:E3:11"
)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

function serveStatic(res, reqUrl) {
  if (reqUrl.pathname === "/.well-known/assetlinks.json") {
    sendJson(res, 200, [
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: { namespace: "android_app", package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: ANDROID_CERT_SHA256 },
      },
    ]);
    return;
  }
  let rel = decodeURIComponent(reqUrl.pathname);
  if (rel === "/" || LINK_PATHS.test(rel)) rel = "/index.html";
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Không tìm thấy trang.");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (reqUrl.pathname.startsWith("/api/")) {
    if (reqUrl.pathname === "/api/me" || reqUrl.pathname.startsWith("/api/me/") || reqUrl.pathname.startsWith("/api/auth/")) {
      handleAuth(req, res, reqUrl).then((handled) => {
        if (!handled) sendJson(res, 404, { error: "Không có API này." });
      });
      return;
    }
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "Chỉ hỗ trợ GET." });
      return;
    }
    if (reqUrl.pathname !== "/api/stats/visits") visits.track(req, "api");
    handleApi(req, res, reqUrl);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405);
    res.end();
    return;
  }
  // Link ngắn tải app: /app → file APK bản mới nhất (chưa có thì tới trang Releases).
  if (reqUrl.pathname === "/app" || reqUrl.pathname === "/app/") {
    if (req.method === "GET") visits.track(req, "download");
    latestApp().then((app) => {
      res.writeHead(302, { Location: app?.url || `https://github.com/${APP_REPO}/releases`, "Cache-Control": "no-store" });
      res.end();
    });
    return;
  }
  if (req.method === "GET" && (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html" || LINK_PATHS.test(reqUrl.pathname))) {
    visits.track(req, "page");
  }
  serveStatic(res, reqUrl);
});

require("./lib/map-socket.js")(server, {
  parseStop: parseMapWatch,
  mapBuses,
  log: (line) => console.log(line),
});

// Render gói free cho dịch vụ ngủ sau ~15 phút không có request từ ngoài vào.
// Tự gọi URL công khai của chính mình (đi qua proxy của Render nên được tính là có truy cập) mỗi ~10 phút.
// Chỉ chạy khi có RENDER_EXTERNAL_URL (Render tự đặt) hoặc KEEP_ALIVE_URL; đặt KEEP_ALIVE_MINUTES=0 để tắt.
function startKeepAlive() {
  const base = process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  const minutes = Number(process.env.KEEP_ALIVE_MINUTES || 10);
  if (!base || !(minutes > 0)) return;
  const target = new URL("/robots.txt", base);
  const client = target.protocol === "http:" ? http : https;
  const ping = () => {
    const req = client.get(target, { headers: { "User-Agent": "bus-stop-keepalive" }, timeout: 30 * 1000 }, (res) => {
      res.resume();
      if (res.statusCode >= 400) console.log(`Keep-alive: ${target.href} trả ${res.statusCode}`);
    });
    req.on("timeout", () => req.destroy(new Error("hết thời gian chờ")));
    req.on("error", (error) => console.log(`Keep-alive lỗi: ${error.message}`));
  };
  setInterval(ping, minutes * 60 * 1000);
  console.log(`Keep-alive: gọi ${target.href} mỗi ${minutes} phút`);
}

if (require.main === module) {
  const host = process.env.HOST || "0.0.0.0";
  server.listen(PORT, host, () => {
    const proxy = getProxy();
    // Nạp sẵn danh mục điểm (từ DB nếu có) để lần gọi đầu không phải chờ, rồi đồng bộ định kỳ.
    timbusCatalog().then(
      (catalog) => console.log(`Danh mục timbus: ${catalog.stops.size} điểm, ${catalog.fleets} tuyến`),
      (error) => console.log(`Chưa dựng được danh mục timbus: ${error.message}`)
    );
    setTimeout(syncStatic, 15 * 1000);
    setInterval(syncStatic, 10 * 60 * 1000).unref();
    startKeepAlive();
    visits.start();
    console.log(`Bus stop checker: http://127.0.0.1:${PORT}`);
    console.log(proxy ? `Proxy: ${proxy.href}` : "Proxy: direct");
  });
}

module.exports = { clusterPlaces, samePlace };
