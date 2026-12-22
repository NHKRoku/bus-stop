const queryInput = document.querySelector("#query");
const stopList = document.querySelector("#stop-list");
const watch = document.querySelector("#watch");
const stopStreet = document.querySelector("#stop-street");
const stopName = document.querySelector("#stop-name");
const stopMeta = document.querySelector("#stop-meta");
const placesEl = document.querySelector("#places");
const routesEl = document.querySelector("#routes");
const statusEl = document.querySelector("#status");
const busesEl = document.querySelector("#buses");
const refreshBtn = document.querySelector("#refresh");
const favoriteBtn = document.querySelector("#favorite");
const favoritesNav = document.querySelector("#favorites-nav");
const favoriteList = document.querySelector("#favorite-list");
const favoritesEmpty = document.querySelector("#favorites-empty");
const favRouteForm = document.querySelector("#fav-route-form");
const favRouteInput = document.querySelector("#fav-route-input");
const favRouteList = document.querySelector("#fav-route-list");
const favRoutesEmpty = document.querySelector("#fav-routes-empty");
const viewButtons = document.querySelectorAll(".menu button");
const viewPanels = document.querySelectorAll(".view");
const mapTitle = document.querySelector("#map-title");
const mapStatus = document.querySelector("#map-status");
const mapFleets = document.querySelector("#map-fleets");
const mapRefresh = document.querySelector("#map-interval");
const pathForm = document.querySelector("#path-form");
const vinbusInput = document.querySelector("#vinbus-code");
const pathPanel = document.querySelector("#path");
const pathCode = document.querySelector("#path-code");
const pathName = document.querySelector("#path-name");
const pathMeta = document.querySelector("#path-meta");
const pathDirs = document.querySelector("#path-dirs");
const pathStatus = document.querySelector("#path-status");
const pathBuses = document.querySelector("#path-buses");
const pathStops = document.querySelector("#path-stops");

// Icon từ bộ SVG nhúng trong index.html (#i-<name>).
function iconSvg(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

const REFRESH_MS = 20000;
const FAVORITES_KEY = "bus-favorites";
const FAV_ROUTES_KEY = "bus-fav-routes";
const MAP_INTERVAL_KEY = "bus-map-interval";
const MAP_THEME_KEY = "bus-map-theme";
const mapThemeToggle = document.querySelector("#map-theme-toggle");
let mapTheme = "dark";
try {
  mapTheme = localStorage.getItem(MAP_THEME_KEY) === "light" ? "light" : "dark";
} catch {}
const MAP_INTERVALS = [1000, 3000, 5000, 10000, 15000];

const state = {
  stop: null,
  buses: [],
  depot: [],
  routeFilters: [], // các tuyến đang lọc ở màn Xe sắp tới; rỗng = tất cả
  arrivalsAt: null,
  vinbus: null,
  vinbusCode: "",
  vinbusAnchor: "",
  vinbusDirection: 0,
  favorites: loadFavorites(),
  favRoutes: loadFavRoutes(),
  view: "arrivals",
  map: null,
  baseMapLayer: null,
  mapMarkers: null,
  busMarkers: new Map(),
  stopMarker: null,
  routeSignature: "",
  stopsLayer: null,
  stopsTimer: null,
  mapFittedFor: "",
  mapRequest: 0,
  mapMs: loadMapInterval(),
  mapLoading: false,
  mapTimer: null,
  busPositions: new Map(),
  busStopKey: "",
  routeLines: new Map(),
  routeLayer: null,
  mapHidden: new Set(),
  mapFleet: "",
  mapData: null,
  timer: null,
  searchTimer: null,
  loading: false,
};

function formatDistance(meters) {
  const n = Number(meters);
  if (!Number.isFinite(n)) return "—";
  if (n < 1000) return `${Math.round(n)} m`;
  const km = n / 1000;
  return `${km.toFixed(km < 10 ? 1 : 0)} km`;
}

function formatEta(seconds, meters) {
  const n = Number(seconds);
  const d = Number(meters);
  if (Number.isFinite(n) && n <= 45 && Number.isFinite(d) && d <= 40) {
    return "Đang tới";
  }
  if (!Number.isFinite(n)) return "—";
  if (n < 60) return `${Math.max(1, Math.round(n))} giây`;
  const minutes = Math.round(n / 60);
  if (minutes < 60) return `${minutes} phút`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} giờ ${rest} phút` : `${hours} giờ`;
}

function urgency(seconds, meters) {
  const n = Number(seconds);
  const d = Number(meters);
  if ((Number.isFinite(n) && n <= 60) || (Number.isFinite(d) && d <= 80)) return "now";
  if (Number.isFinite(n) && n <= 300) return "soon";
  return "";
}

function formatPlate(raw) {
  const text = String(raw || "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
  const match = /^(\d{2})([A-Z]{1,2})(\d{3})(\d{2})$/.exec(text);
  if (!match) return raw || "—";
  return `${match[1]}${match[2]}-${match[3]}.${match[4]}`;
}

function formatClock(date) {
  return date.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function setStatus(message, isError) {
  statusEl.textContent = message;
  statusEl.classList.toggle("error", Boolean(isError));
}

async function getJson(url) {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    throw new Error(data.error || "Không lấy được dữ liệu.");
  }
  return data;
}

// Dữ liệu cố định (lộ trình, điểm gộp, tuyến) giữ trong trình duyệt tới hết ngày.
const STATIC_PREFIX = "bus-static:";
const staticMemory = new Map();
const staticInflight = new Map();

function localDay() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function pruneStatic(all = false) {
  const day = localDay();
  for (let index = localStorage.length - 1; index >= 0; index -= 1) {
    const key = localStorage.key(index);
    if (!key || !key.startsWith(STATIC_PREFIX)) continue;
    if (all) {
      localStorage.removeItem(key);
      continue;
    }
    try {
      if (JSON.parse(localStorage.getItem(key)).day !== day) localStorage.removeItem(key);
    } catch {
      localStorage.removeItem(key);
    }
  }
}

function saveStatic(key, entry) {
  const text = JSON.stringify(entry);
  try {
    localStorage.setItem(key, text);
  } catch {
    try {
      pruneStatic(true);
      localStorage.setItem(key, text);
    } catch {
      // Hết chỗ: chỉ giữ trong bộ nhớ của trang.
    }
  }
}

function peekStatic(url) {
  const key = STATIC_PREFIX + url;
  const day = localDay();
  const memo = staticMemory.get(key);
  if (memo && memo.day === day) return memo.data;
  try {
    const entry = JSON.parse(localStorage.getItem(key) || "null");
    if (entry && entry.day === day) {
      staticMemory.set(key, entry);
      return entry.data;
    }
  } catch {
    // Bỏ qua bản lưu hỏng.
  }
  return undefined;
}

function getStatic(url) {
  const cached = peekStatic(url);
  if (cached !== undefined) return Promise.resolve(cached);
  const key = STATIC_PREFIX + url;
  if (staticInflight.has(key)) return staticInflight.get(key);
  const day = localDay();
  const job = getJson(url)
    .then((data) => {
      // Dữ liệu tạm (server chưa có danh mục timbus) thì không giữ lại.
      if (data && data.partial) return data;
      const entry = { day, data };
      staticMemory.set(key, entry);
      saveStatic(key, entry);
      return data;
    })
    .finally(() => staticInflight.delete(key));
  staticInflight.set(key, job);
  return job;
}

function stopParams(stop) {
  const params = new URLSearchParams();
  if (stop?.id) params.set("stationId", stop.id);
  const hasPoint =
    stop?.lat != null && stop?.lng != null && Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lng));
  if (hasPoint) {
    params.set("lat", stop.lat);
    params.set("lng", stop.lng);
  }
  return params;
}

pruneStatic();

function renderStops(stops) {
  stopList.innerHTML = "";
  if (!stops.length) {
    stopList.hidden = false;
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = "Không thấy điểm dừng phù hợp.";
    stopList.append(item);
    return;
  }
  stopList.hidden = false;
  for (const stop of stops) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    if (state.stop && stopKey(state.stop) === stopKey(stop)) button.setAttribute("aria-current", "true");
    const title = document.createElement("strong");
    title.textContent = stop.name;
    const detail = document.createElement("small");
    detail.textContent = [stop.street, `tuyến ${stop.routes.join(", ") || "—"}`].filter(Boolean).join(" · ");
    button.append(title, detail);
    button.addEventListener("click", () => selectStop(stop));
    item.append(button);
    stopList.append(item);
  }
}

function parseStops(payload) {
  const rows = payload?.dt?.Data;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => ({
    // Trạm chỉ VinBus có (không có mã timbus): chọn theo tọa độ.
    id: row.ObjectID != null && row.ObjectID !== "" ? String(row.ObjectID) : "",
    name: row.Name || row.PrivateName || "Điểm dừng",
    street: row.Street || "",
    routes: String(row.FleetOver || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    lat: row.Geo?.Lat,
    lng: row.Geo?.Lng,
  }));
}

async function searchStops(keyword) {
  const data = await getJson(`/api/stops?q=${encodeURIComponent(keyword)}`);
  if (queryInput.value.trim() !== keyword) return; // ô tìm đã đổi trong lúc chờ
  renderStops(parseStops(data));
}

// Lọc theo nhiều tuyến: rỗng = tất cả.
function routeList(value) {
  const items = Array.isArray(value) ? value : String(value || "").split(",");
  return [...new Set(items.map(routeCode).filter(Boolean))];
}
const inRouteFilter = (fleet) => !state.routeFilters.length || state.routeFilters.includes(String(fleet || "").toUpperCase());

function setRouteFilters(list) {
  state.routeFilters = routeList(list);
  renderRoutes();
  renderBuses();
  if (state.buses.length) setStatus(arrivalsCount());
}

function renderRoutes() {
  routesEl.innerHTML = "";
  const routes = state.stop?.routes || [];
  if (!routes.length) return;
  const all = document.createElement("button");
  all.type = "button";
  all.className = `chip${state.routeFilters.length ? "" : " active"}`;
  all.textContent = "Tất cả";
  all.addEventListener("click", () => setRouteFilters([]));
  routesEl.append(all);
  for (const route of routes) {
    const code = routeCode(route);
    const on = state.routeFilters.includes(code);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `chip${on ? " active" : ""}`;
    chip.textContent = route;
    chip.title = on ? `Bỏ lọc tuyến ${route}` : `Lọc thêm tuyến ${route}`;
    chip.setAttribute("aria-pressed", on ? "true" : "false");
    chip.addEventListener("click", () => {
      setRouteFilters(on ? state.routeFilters.filter((item) => item !== code) : [...state.routeFilters, code]);
      if (on) return;
      // Mở tab Lộ trình sau đó sẽ tải tuyến này.
      vinbusInput.value = route;
      if (state.vinbusCode !== route) {
        state.vinbusCode = route;
        state.vinbusAnchor = "";
        state.vinbus = null;
      }
    });
    routesEl.append(chip);
  }
}

function normalizeBus(row) {
  return {
    plate: row.plate || row.BienKiemSoat || "",
    fleet: row.fleet || row.Fleet || "",
    direction: row.direction || row.FleetCode || "",
    meters: row.meters ?? row.PartRemained,
    seconds: row.seconds ?? row.TimeRemained,
    directionId: Number.isFinite(Number(row.directionId)) ? Number(row.directionId) : null,
    stationId: Number.isFinite(Number(row.stationId)) ? Number(row.stationId) : null,
    currentStationId: Number.isFinite(Number(row.currentStationId)) ? Number(row.currentStationId) : null,
    passed: Boolean(row.passed),
  };
}

function isVinbusFleet(fleet) {
  return /^(E\d|OCT|GRP|HP\d|BRT)/i.test(String(fleet || ""));
}

function renderBusCards(target, buses) {
  target.innerHTML = "";
  for (const bus of buses) {
    const card = document.createElement("article");
    card.className = `bus ${urgency(bus.seconds, bus.meters)}`;
    const badge = document.createElement("div");
    badge.className = `route-badge${isVinbusFleet(bus.fleet) ? " vinbus" : ""}`;
    badge.textContent = bus.fleet || "—";
    const info = document.createElement("div");
    const heading = document.createElement("h3");
    heading.textContent = bus.direction || "Chiều không rõ";
    const plate = document.createElement("p");
    plate.className = "plate";
    plate.textContent = formatPlate(bus.plate);
    info.append(heading, plate);
    const eta = document.createElement("div");
    eta.className = "eta";
    const time = document.createElement("strong");
    time.textContent = formatEta(bus.seconds, bus.meters);
    const distance = document.createElement("span");
    distance.textContent = formatDistance(bus.meters);
    eta.append(time, distance);
    card.append(badge, info, eta);
    target.append(card);
  }
}

function groupByFleet(buses) {
  const groups = new Map();
  for (const bus of buses) {
    const key = bus.fleet || "—";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(bus);
  }
  return [...groups.values()]
    .map((items) => items.sort((a, b) => Number(a.seconds) - Number(b.seconds)))
    .sort((a, b) => Number(a[0].seconds) - Number(b[0].seconds));
}

function renderGroupedBuses(target, buses, append = false) {
  if (!append) target.innerHTML = "";
  for (const items of groupByFleet(buses)) {
    const first = items[0];
    const group = document.createElement("section");
    group.className = "fleet";
    const head = document.createElement("header");
    const badge = document.createElement("div");
    badge.className = `route-badge${isVinbusFleet(first.fleet) ? " vinbus" : ""}`;
    badge.textContent = first.fleet || "—";
    const summary = document.createElement("div");
    const title = document.createElement("h3");
    title.textContent = first.direction || "Chiều không rõ";
    const meta = document.createElement("p");
    meta.textContent = `${items.length} xe · gần nhất ${formatEta(first.seconds, first.meters)}`;
    summary.append(title, meta);
    const go = document.createElement("span");
    go.className = "fleet-map";
    go.append(iconSvg("map"));
    // Bấm phần đầu nhóm (tuyến) thì mở bản đồ của tuyến đó.
    const fleet = first.fleet || "—";
    const tools = document.createElement("div");
    tools.className = "fleet-tools";
    if (routeCode(fleet)) {
      const star = document.createElement("button");
      star.type = "button";
      star.className = "fleet-star";
      star.dataset.fleet = routeCode(fleet);
      star.append(iconSvg("star"));
      renderFleetStar(star);
      star.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleFavRoute(fleet);
      });
      star.addEventListener("keydown", (event) => event.stopPropagation());
      tools.append(star);
      const commute = document.createElement("button");
      commute.type = "button";
      commute.className = "fleet-star fleet-commute";
      commute.dataset.fleet = routeCode(fleet);
      commute.append(iconSvg("clock"));
      renderCommuteButton(commute);
      commute.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleCommute(state.stop, fleet);
      });
      commute.addEventListener("keydown", (event) => event.stopPropagation());
      tools.append(commute);
    }
    tools.append(go);
    head.append(badge, summary, tools);
    head.className = "focusable";
    head.tabIndex = 0;
    head.setAttribute("role", "button");
    head.title = `Xem tuyến ${fleet} trên bản đồ`;
    head.setAttribute("aria-label", `Xem tuyến ${fleet} trên bản đồ`);
    // Không đổi bộ lọc của màn "Xe sắp tới": quay lại vẫn thấy như trước khi bấm.
    const openRoute = () => openMapFor(fleet);
    head.addEventListener("click", openRoute);
    head.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openRoute();
      }
    });
    const list = document.createElement("ul");
    for (const bus of items) {
      const item = document.createElement("li");
      item.className = `${urgency(bus.seconds, bus.meters)} focusable`;
      item.tabIndex = 0;
      item.setAttribute("role", "button");
      item.title = "Xem xe này trên bản đồ";
      const focus = () => openMapFor(bus.fleet || "—", bus.plate);
      item.addEventListener("click", focus);
      item.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          focus();
        }
      });
      const plate = document.createElement("strong");
      plate.textContent = formatPlate(bus.plate);
      const catchNow = catchState(bus.seconds, stopWalkMeters());
      if (catchNow) {
        const tag = document.createElement("em");
        tag.className = `catch ${catchNow}`;
        tag.textContent = CATCH_TEXT[catchNow];
        plate.append(" ", tag);
      }
      const eta = document.createElement("span");
      eta.textContent = `${formatEta(bus.seconds, bus.meters)} · ${formatDistance(bus.meters)} · ${arriveAt(bus.seconds)}`;
      item.append(plate, eta);
      list.append(item);
    }
    group.append(head, list);
    target.append(group);
  }
}

function arrivalsCount() {
  const inFilter = (bus) => inRouteFilter(bus.fleet);
  const shown = state.buses.filter(inFilter).length;
  const count = state.routeFilters.length ? `${shown}/${state.buses.length} xe` : `${state.buses.length} xe`;
  const depotCount = shown ? 0 : state.depot.filter(inFilter).length;
  const depotText = depotCount ? ` · ${depotCount} xe sắp về bến` : "";
  return `${count}${depotText} · cập nhật ${formatClock(state.arrivalsAt || new Date())}`;
}

function renderBuses() {
  const buses = state.buses.filter((bus) => inRouteFilter(bus.fleet));
  if (!buses.length) {
    busesEl.innerHTML = "";
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = state.routeFilters.length
      ? `Không có xe tuyến ${state.routeFilters.join(", ")} sắp tới.`
      : "Chưa có xe nào sắp tới điểm này.";
    busesEl.append(empty);
    const depot = state.depot.filter((bus) => inRouteFilter(bus.fleet));
    if (depot.length) {
      const block = document.createElement("section");
      block.className = "depot";
      const title = document.createElement("h3");
      title.className = "depot-title";
      title.textContent = "Xe sắp về bến — quay đầu sẽ chạy qua điểm này";
      block.append(title);
      renderGroupedBuses(block, depot, true);
      busesEl.append(block);
    }
    return;
  }
  renderGroupedBuses(busesEl, buses);
}

function parseBuses(payload) {
  const rows = Array.isArray(payload?.dt) ? payload.dt : [];
  return rows
    .map((row) => ({
      plate: row.BienKiemSoat,
      fleet: String(row.Fleet || ""),
      direction: row.FleetCode || "",
      meters: row.PartRemained,
      seconds: row.TimeRemained,
      directionId: Number.isFinite(Number(row.directionId)) ? Number(row.directionId) : null,
    }))
    .sort((a, b) => Number(a.seconds) - Number(b.seconds));
}

function renderPlaces(places) {
  if (!places || places.length < 2) {
    placesEl.textContent = "";
    return;
  }
  const names = places.map((place) => {
    const source = place.source === "timbus" ? "timbus" : `VinBus${place.kind === "vinbus" ? "" : ", xe thường"}`;
    return `${place.name} (${source})`;
  });
  const lead = places[0]?.source === "timbus" ? "Điểm timbus kèm trạm VinBus gần đó" : "Gộp các trạm cùng phía";
  placesEl.textContent = `${lead} (${places.length}): ${names.join(" · ")}`;
}

function mergeRoutes(extra) {
  const current = state.stop?.routes || [];
  const next = [...new Set([...current, ...(extra || [])])];
  if (next.join("|") === current.join("|")) return;
  state.stop.routes = next;
  renderRoutes();
}

async function loadPlaces() {
  const stop = state.stop;
  const params = stopParams(stop);
  if (!params.has("lat")) return;
  try {
    const info = await getStatic(`/api/places?${params.toString()}`);
    if (state.stop !== stop) return;
    renderPlaces(info.places);
    mergeRoutes(info.routes);
  } catch {
    // Không có điểm gộp thì vẫn xem xe theo mã điểm.
  }
}

// Mỗi lần hỏi có một số vé: đổi điểm giữa chừng (vd mở bằng link) thì bỏ kết quả của điểm cũ,
// không để xe của điểm cũ hiện dưới tên điểm mới.
let arrivalsTicket = 0;
async function loadArrivals() {
  if (!state.stop) return;
  const stop = state.stop;
  const key = stopKey(stop);
  if (state.loading && state.loadingKey === key) return; // đang hỏi đúng điểm này rồi
  const ticket = ++arrivalsTicket;
  state.loading = true;
  state.loadingKey = key;
  refreshBtn.classList.add("loading");
  setStatus("Đang cập nhật…");
  try {
    await loadPlaces();
    const params = stopParams(stop);
    if (stop.routes?.length) params.set("routes", stop.routes.slice(0, 30).join(","));
    const data = await getJson(`/api/arrivals?${params.toString()}`);
    if (ticket !== arrivalsTicket) return;
    if (data.success === false) {
      throw new Error(data.msg || "timbus.vn từ chối yêu cầu.");
    }
    state.buses = parseBuses(data);
    state.depot = parseBuses({ dt: data.depot });
    renderBuses();
    state.arrivalsAt = new Date();
    setStatus(arrivalsCount());
  } catch (error) {
    if (ticket === arrivalsTicket) setStatus(error.message, true);
  } finally {
    if (ticket === arrivalsTicket) {
      state.loading = false;
      refreshBtn.classList.remove("loading");
    }
  }
}

function stopKey(stop) {
  return [stop?.id || "", stop?.lat || "", stop?.lng || "", stop?.name || ""].join("|");
}

function loadFavorites() {
  try {
    const rows = JSON.parse(localStorage.getItem(FAVORITES_KEY) || "[]");
    if (!Array.isArray(rows)) return [];
    return rows.filter((stop) => stop && stop.name);
  } catch {
    return [];
  }
}

// Điểm xem/tìm gần đây (mới nhất trước), hiện ở màn Tìm điểm khi ô tìm còn trống.
const RECENT_KEY = "bus-recent";
const RECENT_MAX = 10;

function loadRecent() {
  try {
    const rows = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    return Array.isArray(rows) ? rows.filter((stop) => stop && stop.name).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function rememberRecent(stop) {
  const entry = {
    id: stop.id || "",
    name: stop.name,
    street: stop.street || "",
    routes: stop.routes || [],
    lat: stop.lat,
    lng: stop.lng,
  };
  const key = stopKey(entry);
  const next = [entry, ...loadRecent().filter((item) => stopKey(item) !== key)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {}
}

function renderRecent() {
  const recent = loadRecent();
  stopList.innerHTML = "";
  stopList.hidden = !recent.length;
  if (!recent.length) return;
  renderStops(recent);
  const head = document.createElement("li");
  head.className = "stop-list-head";
  const label = document.createElement("span");
  label.textContent = "Gần đây";
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "link";
  clear.append(iconSvg("trash"), "Xóa");
  clear.addEventListener("click", () => {
    localStorage.removeItem(RECENT_KEY);
    renderRecent();
  });
  head.append(label, clear);
  stopList.prepend(head);
}

// Tuyến yêu thích: danh sách mã tuyến (chữ hoa), lưu trong máy (FAV_ROUTES_KEY ở đầu file).

function routeCode(value) {
  const code = String(value || "").trim().toUpperCase();
  return /^[A-Z0-9]{1,10}$/.test(code) ? code : "";
}

function loadFavRoutes() {
  try {
    const rows = JSON.parse(localStorage.getItem(FAV_ROUTES_KEY) || "[]");
    return Array.isArray(rows) ? [...new Set(rows.map(routeCode).filter(Boolean))] : [];
  } catch {
    return [];
  }
}

function isFavRoute(code) {
  return state.favRoutes.includes(routeCode(code));
}

function toggleFavRoute(code) {
  const key = routeCode(code);
  if (!key) return;
  state.favRoutes = isFavRoute(key)
    ? state.favRoutes.filter((item) => item !== key)
    : [...state.favRoutes, key];
  try {
    localStorage.setItem(FAV_ROUTES_KEY, JSON.stringify(state.favRoutes));
  } catch {}
  renderFavorites();
  for (const button of document.querySelectorAll(".fleet-star")) {
    renderFleetStar(button);
  }
}

function renderFleetStar(button) {
  const on = isFavRoute(button.dataset.fleet);
  button.classList.toggle("on", on);
  button.setAttribute("aria-pressed", on ? "true" : "false");
  const label = `${on ? "Bỏ" : "Lưu"} tuyến ${button.dataset.fleet} ${on ? "khỏi" : "vào"} yêu thích`;
  button.setAttribute("aria-label", label);
  button.title = label;
}

function renderFavRoutes() {
  favRouteList.innerHTML = "";
  favRoutesEmpty.hidden = state.favRoutes.length > 0;
  for (const code of state.favRoutes) {
    const item = document.createElement("li");
    const open = document.createElement("button");
    open.type = "button";
    open.className = `route-badge${isVinbusFleet(code) ? " vinbus" : ""}`;
    open.textContent = code;
    open.title = `Xem tuyến ${code} trên bản đồ`;
    open.setAttribute("aria-label", `Xem tuyến ${code} trên bản đồ`);
    open.addEventListener("click", () => openMapFor(code));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "favorite-remove";
    remove.append(iconSvg("close"));
    remove.setAttribute("aria-label", `Bỏ tuyến ${code} khỏi yêu thích`);
    remove.title = "Bỏ khỏi yêu thích";
    remove.addEventListener("click", () => toggleFavRoute(code));
    item.append(open, remove);
    favRouteList.append(item);
  }
}

function saveFavorites() {
  localStorage.setItem(FAVORITES_KEY, JSON.stringify(state.favorites));
  queueFavoritesSync();
}

// ---- Tài khoản: đăng nhập Google, đồng bộ điểm yêu thích lên máy chủ ----
const account = {
  box: document.querySelector("#account"),
  signin: document.querySelector("#g-signin"),
  user: document.querySelector("#account-user"),
  avatar: document.querySelector("#account-avatar"),
  name: document.querySelector("#account-name"),
  logout: document.querySelector("#logout"),
  syncNote: document.querySelector("#favorites-sync"),
  current: null,
  clientId: "",
  timer: 0,
};

async function sendJsonTo(url, method, payload) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Lỗi ${res.status}`);
  return data;
}

function queueFavoritesSync() {
  if (!account.current) return;
  clearTimeout(account.timer);
  account.timer = setTimeout(pushFavorites, 600);
}

async function pushFavorites() {
  if (!account.current) return;
  try {
    await sendJsonTo("/api/me/favorites", "PUT", { favorites: state.favorites });
    setSyncNote(`Đã đồng bộ với tài khoản ${account.current.email}.`);
  } catch (error) {
    setSyncNote(`Chưa đồng bộ được: ${error.message}`);
  }
}

function setSyncNote(text) {
  account.syncNote.textContent = text;
  account.syncNote.hidden = !text;
}

function mergeFavorites(server, local) {
  const seen = new Set(server.map(stopKey));
  return [...server, ...local.filter((stop) => !seen.has(stopKey(stop)))];
}

function applyAccount(user, favorites, mergeLocal) {
  account.current = user;
  account.user.hidden = !user;
  account.signin.hidden = Boolean(user);
  if (user) {
    account.name.textContent = user.name;
    account.name.title = user.email;
    account.avatar.hidden = !user.picture;
    if (user.picture) account.avatar.src = user.picture;
    const server = Array.isArray(favorites) ? favorites.filter((stop) => stop && stop.name) : [];
    const next = mergeLocal ? mergeFavorites(server, state.favorites) : server;
    const changed = JSON.stringify(next) !== JSON.stringify(server);
    state.favorites = next;
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(state.favorites));
    renderFavorites();
    renderFavoriteButton();
    if (changed) pushFavorites();
    else setSyncNote(`Đã đồng bộ với tài khoản ${user.email}.`);
  } else {
    setSyncNote("");
    renderGoogleButton();
  }
}

function renderGoogleButton() {
  if (!window.google?.accounts?.id || account.current) return;
  account.signin.innerHTML = "";
  google.accounts.id.renderButton(account.signin, {
    type: window.innerWidth < 680 ? "icon" : "standard",
    theme: "outline",
    size: "medium",
    text: "signin_with",
    shape: "pill",
    locale: "vi",
  });
}

async function onGoogleCredential(response) {
  try {
    const data = await sendJsonTo("/api/auth/google", "POST", { credential: response.credential });
    applyAccount(data.user, data.favorites, true);
  } catch (error) {
    setSyncNote(`Đăng nhập thất bại: ${error.message}`);
    alert(`Đăng nhập thất bại: ${error.message}`);
  }
}

function loadGoogleScript() {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Không tải được Google Sign-In."));
    document.head.append(script);
  });
}

async function initAccount() {
  let config;
  try {
    config = await (await fetch("/api/auth/config")).json();
  } catch {
    return;
  }
  if (!config.enabled) return;
  account.clientId = config.googleClientId;
  account.box.hidden = false;
  try {
    const me = await (await fetch("/api/me", { credentials: "same-origin" })).json();
    if (me.user) applyAccount(me.user, me.favorites, false);
  } catch {
    // Máy chủ DB lỗi: vẫn dùng yêu thích trong máy.
  }
  try {
    await loadGoogleScript();
    google.accounts.id.initialize({
      client_id: account.clientId,
      callback: onGoogleCredential,
      ux_mode: "popup",
    });
    renderGoogleButton();
  } catch (error) {
    account.signin.textContent = error.message;
  }
}

account.logout.addEventListener("click", async () => {
  try {
    await sendJsonTo("/api/auth/logout", "POST", {});
  } catch {
    // Vẫn coi như đã đăng xuất trên máy này.
  }
  window.google?.accounts?.id?.disableAutoSelect();
  applyAccount(null);
});

function favoriteIndex(stop) {
  const key = stopKey(stop);
  return state.favorites.findIndex((item) => stopKey(item) === key);
}

function renderFavoriteButton() {
  const saved = favoriteIndex(state.stop) >= 0;
  const label = saved ? "Bỏ lưu điểm" : "Lưu điểm";
  favoriteBtn.setAttribute("aria-label", label);
  favoriteBtn.title = label;
  favoriteBtn.classList.toggle("saved", saved);
  favoriteBtn.setAttribute("aria-pressed", saved ? "true" : "false");
}

function showView(name) {
  state.view = name;
  viewButtons.forEach((button) => {
    if (button.dataset.view === name) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  viewPanels.forEach((panel) => {
    panel.hidden = panel.dataset.view !== name;
  });
  clearTimeout(state.mapTimer);
  state.mapTimer = null;
  if (name !== "map") unwatchMapSocket();
  if (name === "route" && state.vinbusCode && state.vinbusAnchor !== stopKey(state.stop)) {
    loadVinbus(state.vinbusCode);
    return;
  }
  if (name === "route" && state.vinbus) renderVinbus();
  if (name === "search" && queryInput.value.trim().length < 2) renderRecent();
  if (name === "map") {
    requestAnimationFrame(() => {
      ensureMap();
      loadMap();
      armMapTimer();
      scheduleAreaStops();
    });
  }
}

function loadMapInterval() {
  const saved = Number(localStorage.getItem(MAP_INTERVAL_KEY));
  return MAP_INTERVALS.includes(saved) ? saved : 5000;
}

function renderMapInterval() {
  mapRefresh.value = String(state.mapMs);
}

function armMapTimer() {
  clearTimeout(state.mapTimer);
  state.mapTimer = null;
  if (state.view !== "map") return;
  state.mapTimer = setTimeout(() => {
    if (state.view === "map" && !state.mapLoading && !document.hidden) loadMap();
    armMapTimer();
  }, state.mapMs);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

function setMapStatus(message, isError) {
  mapStatus.textContent = message;
  mapStatus.classList.toggle("error", Boolean(isError));
}

// Basemap vector CARTO chạy qua bridge MapLibre-GL-Leaflet.
// Giữ Leaflet làm map engine cho các lớp tuyến, xe, điểm dừng và popup hiện có.
function getBaseMapStyleUrl(theme = mapTheme) {
  const styleName = theme === "light" ? "voyager-gl-style" : "dark-matter-gl-style";
  const key = window.CARTO_API_KEY || "";
  return `https://basemaps.cartocdn.com/gl/${styleName}/style.json?key=${encodeURIComponent(key)}`;
}

function addBaseTiles(map) {
  return L.maplibreGL({
    style: getBaseMapStyleUrl(),
    attribution: "© OpenStreetMap contributors © CARTO",
  }).addTo(map);
}

function setMapTheme(theme) {
  mapTheme = theme === "light" ? "light" : "dark";
  try {
    localStorage.setItem(MAP_THEME_KEY, mapTheme);
  } catch {}
  [state.baseMapLayer, planMapState.baseMapLayer].forEach((layer) => {
    const maplibreMap = layer && layer.getMaplibreMap && layer.getMaplibreMap();
    if (maplibreMap) maplibreMap.setStyle(getBaseMapStyleUrl());
  });
  if (mapThemeToggle) {
    const nextLabel = mapTheme === "dark" ? "Sáng" : "Tối";
    const nextAction = mapTheme === "dark" ? "sáng" : "tối";
    mapThemeToggle.textContent = nextLabel;
    mapThemeToggle.setAttribute("aria-label", `Chuyển sang nền ${nextAction}`);
    mapThemeToggle.title = `Chuyển sang nền ${nextAction}`;
  }
}

if (mapThemeToggle) {
  mapThemeToggle.addEventListener("click", () => {
    setMapTheme(mapTheme === "dark" ? "light" : "dark");
  });
  const nextLabel = mapTheme === "dark" ? "Sáng" : "Tối";
  const nextAction = mapTheme === "dark" ? "sáng" : "tối";
  mapThemeToggle.textContent = nextLabel;
  mapThemeToggle.setAttribute("aria-label", `Chuyển sang nền ${nextAction}`);
  mapThemeToggle.title = `Chuyển sang nền ${nextAction}`;
}

function ensureMap() {
  if (state.map) {
    state.map.invalidateSize();
    return state.map;
  }
  // Vẽ điểm dừng, đường tuyến, đoạn tắc lên một canvas thay vì hàng trăm phần tử SVG:
  // kéo/zoom bản đồ mượt hơn nhiều trên Chrome.
  state.map = L.map("map", { zoomControl: true, preferCanvas: true }).setView([21.0278, 105.8342], 12);
  state.baseMapLayer = addBaseTiles(state.map);
  state.routeLayer = L.layerGroup().addTo(state.map);
  state.trafficLayer = L.layerGroup().addTo(state.map);
  state.stopsLayer = L.layerGroup().addTo(state.map);
  state.mapMarkers = L.layerGroup().addTo(state.map);
  state.map.on("moveend", scheduleAreaStops);
  return state.map;
}

// ---- Điểm dừng trong vùng đang xem (dữ liệu cố định, giữ theo ngày) ----
const STOPS_MIN_ZOOM = 15;
const STOPS_MAX_TILES = 16;

function scheduleAreaStops() {
  clearTimeout(state.stopsTimer);
  state.stopsTimer = setTimeout(renderAreaStops, 250);
}

function areaTiles(bounds) {
  const rows = [Math.floor(bounds.getSouth() * 100), Math.floor(bounds.getNorth() * 100)];
  const cols = [Math.floor(bounds.getWest() * 100), Math.floor(bounds.getEast() * 100)];
  const tiles = [];
  for (let row = rows[0]; row <= rows[1]; row += 1) {
    for (let col = cols[0]; col <= cols[1]; col += 1) tiles.push(`${row}_${col}`);
  }
  return tiles;
}

async function renderAreaStops() {
  const map = state.map;
  if (!map || !state.stopsLayer || state.view !== "map") return;
  if (map.getZoom() < STOPS_MIN_ZOOM) {
    state.stopsLayer.clearLayers();
    state.stopMarkers = null;
    state.stopsSignature = "";
    return;
  }
  const bounds = map.getBounds();
  const tiles = areaTiles(bounds);
  if (tiles.length > STOPS_MAX_TILES) return;
  const ticket = (state.stopsTicket = (state.stopsTicket || 0) + 1);
  // Server đã gộp sẵn: điểm timbus là chuẩn, trạm VinBus gắn vào điểm timbus gần nhất.
  const batches = await Promise.all(
    tiles.map((tile) =>
      getStatic(`/api/stops-tile?tile=${tile}`)
        .then((data) => data.groups || [])
        .catch(() => [])
    )
  );
  if (ticket !== state.stopsTicket) return;
  const unique = new Map();
  for (const group of batches.flat()) unique.set(group.id || `${group.lat},${group.lng}`, group);
  const padded = bounds.pad(0.1);
  // Đang xem một tuyến: chỉ hiện các điểm có tuyến đó dừng.
  const fleet = String(state.mapFleet || "").toUpperCase();
  const onFleet = (group) =>
    !fleet || (group.routes || []).some((code) => String(code).toUpperCase() === fleet);
  const groups = [...unique.values()].filter(
    (group) => padded.contains([group.lat, group.lng]) && onFleet(group)
  );
  const layerKey = `${stopKey(state.stop)}|${fleet}`;
  const signature = groups.map((group) => `${group.lat},${group.lng}`).sort().join("|") + `|${layerKey}`;
  if (signature === state.stopsSignature) return;
  state.stopsSignature = signature;
  // Chỉ thêm điểm mới vào vùng nhìn và bỏ điểm đã ra ngoài; không vẽ lại cả lớp.
  if (!state.stopMarkers || state.stopMarkersFor !== layerKey) {
    state.stopsLayer.clearLayers();
    state.stopMarkers = new Map();
    state.stopMarkersFor = layerKey;
  }
  const wanted = new Set();
  for (const group of groups) {
    if (isCurrentStop(group)) continue;
    const key = group.id || `${group.lat},${group.lng}`;
    wanted.add(key);
    if (state.stopMarkers.has(key)) continue;
    const vinbusOnly = group.routes.length && group.routes.every((code) => BusPlaces.isVinbusRoute(code));
    const marker = L.circleMarker([group.lat, group.lng], {
      radius: 6,
      color: vinbusOnly ? "#1f7a4d" : "#334155",
      weight: 2,
      fillColor: "#ffffff",
      fillOpacity: 0.95,
    })
      .bindTooltip(group.name, { direction: "top" })
      .bindPopup(() => areaStopPopup(group))
      .addTo(state.stopsLayer);
    state.stopMarkers.set(key, marker);
  }
  for (const [key, marker] of state.stopMarkers) {
    if (wanted.has(key)) continue;
    state.stopsLayer.removeLayer(marker);
    state.stopMarkers.delete(key);
  }
}

function isCurrentStop(group) {
  const stop = state.stop;
  if (!stop) return false;
  if (stop.id && group.places.some((place) => String(place.cityId) === String(stop.id))) return true;
  const lat = Number(stop.lat);
  const lng = Number(stop.lng);
  if (stop.lat == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return BusPlaces.metersBetween(lat, lng, group.lat, group.lng) < 10;
}

function areaStopPopup(group) {
  const box = document.createElement("div");
  box.className = "area-stop-popup";
  const title = document.createElement("strong");
  title.textContent = group.name;
  box.append(title);
  if (group.places.length > 1) {
    const merged = document.createElement("small");
    merged.textContent = `Gộp ${group.places.length} điểm: ${group.places.map((place) => place.name).join(" · ")}`;
    box.append(merged);
  }
  const routes = document.createElement("small");
  routes.textContent = `Tuyến ${group.routes.join(", ") || "—"}`;
  box.append(routes);
  const pick = document.createElement("button");
  pick.type = "button";
  const pickText = document.createElement("span");
  pickText.textContent = "Xem xe tại điểm này";
  pick.append(iconSvg("bus"), pickText);
  pick.addEventListener("click", () => {
    state.map.closePopup();
    selectStop({
      id: group.id,
      name: group.name,
      street: group.address,
      routes: group.routes,
      lat: group.lat,
      lng: group.lng,
    });
    showView("map");
  });
  box.append(pick);
  return box;
}

window.addEventListener("resize", () => {
  if (state.view === "map" && state.map) state.map.invalidateSize();
});

window.addEventListener("orientationchange", () => {
  if (state.view !== "map") return;
  requestAnimationFrame(() => ensureMap());
});

function plateKey(plate) {
  return String(plate || "")
    .replace(/[^0-9A-Za-z]/g, "")
    .toUpperCase();
}

// Từ màn "Xe sắp tới": mở bản đồ chỉ hiện một tuyến; có biển số thì đưa bản đồ tới xe đó.
// fleet có thể là một tuyến hoặc nhiều tuyến ("32,41" / mảng, từ link).
function openMapFor(fleet, plate = "") {
  if (state.busStopKey !== stopKey(state.stop)) resetMapBuses();
  const wanted = Array.isArray(fleet) ? fleet : String(fleet || "").split(",").filter(Boolean);
  const fleets = mapFleetNames();
  for (const bus of state.buses) fleets.add(bus.fleet || "—");
  for (const name of wanted) fleets.add(name);
  state.mapHidden = new Set([...fleets].filter((name) => !wanted.includes(name)));
  state.mapFleet = wanted.length === 1 && wanted[0] !== "—" ? wanted[0] : "";
  state.mapFocus = plate ? plateKey(plate) : "";
  state.mapFocused = state.mapFocus;
  state.mapFittedFor = "";
  mapFleets.dataset.signature = "";
  showView("map");
}

function resetMapBuses() {
  state.busPositions = new Map();
  state.routeLines = new Map();
  state.mapHidden = new Set();
  state.mapFleet = "";
  state.busStopKey = stopKey(state.stop);
  state.mapFittedFor = "";
  state.mapFocus = "";
  state.mapFocused = "";
  state.mapDataKey = "";
  state.routeSignature = "";
  state.busMarkers = new Map();
  state.stopMarker = null;
  if (state.routeLayer) state.routeLayer.clearLayers();
  if (state.mapMarkers) state.mapMarkers.clearLayers();
  clearTraffic();
}

// ---- Tắc đường trên tuyến đang chọn (tốc độ từng đoạn theo ETA VinBus) ----
const TRAFFIC_PAINT = {
  jam: { color: "#d64545", label: "Tắc" },
  slow: { color: "#f08c00", label: "Chậm" },
  free: { color: "#2f9e44", label: "Thông thoáng" },
};

function clearTraffic() {
  state.trafficSignature = "";
  if (state.trafficLayer) state.trafficLayer.clearLayers();
}

function trafficCounts(traffic) {
  const counts = { jam: 0, slow: 0 };
  for (const dir of traffic || []) {
    for (const segment of dir.segments || []) {
      if (segment.level in counts) counts[segment.level] += 1;
    }
  }
  return counts;
}

function trafficNote(traffic) {
  const counts = trafficCounts(traffic);
  const bits = [];
  if (counts.jam) bits.push(`${counts.jam} đoạn tắc`);
  if (counts.slow) bits.push(`${counts.slow} đoạn chậm`);
  return bits.length ? ` · ${bits.join(", ")}` : "";
}

function segmentLabel(segment) {
  const paint = TRAFFIC_PAINT[segment.level] || TRAFFIC_PAINT.free;
  return `${paint.label} · ~${segment.kmh} km/h`;
}

function drawTraffic(traffic) {
  if (!state.trafficLayer) return;
  const slow = [];
  for (const dir of traffic || []) {
    for (const segment of dir.segments || []) {
      if (segment.level !== "free" && Array.isArray(segment.points) && segment.points.length > 1) {
        slow.push({ ...segment, direction: dir.direction });
      }
    }
  }
  const signature = slow.map((s) => `${s.direction}|${s.index}|${s.level}|${s.kmh}`).join(",");
  if (signature === state.trafficSignature) return;
  state.trafficSignature = signature;
  state.trafficLayer.clearLayers();
  for (const segment of slow) {
    const paint = TRAFFIC_PAINT[segment.level];
    const text = `${segmentLabel(segment)}<br>${escapeHtml(segment.from)} → ${escapeHtml(segment.to)}`;
    L.polyline(segment.points, { color: paint.color, weight: 6, opacity: 0.75, lineCap: "round" })
      .bindTooltip(text, { sticky: true })
      .addTo(state.trafficLayer);
  }
}

function directionPaint(direction) {
  if (Number(direction) === 1) {
    return { kind: "back", line: "#c2410c", label: "Lộ trình về" };
  }
  return { kind: "go", line: "#1d4ed8", label: "Lộ trình đi" };
}

const shapePending = new Set();

function shapeUrl(routeId) {
  return `/api/route-shape?routeId=${encodeURIComponent(routeId)}`;
}

// Hình lộ trình lấy riêng, giữ trong ngày; tải xong thì vẽ lại bản đồ.
function routeShapePoints(routeId, direction) {
  const shape = peekStatic(shapeUrl(routeId));
  if (shape) {
    const side = (shape.directions || []).find((item) => Number(item.direction) === Number(direction));
    return side?.points || [];
  }
  const id = String(routeId);
  if (!shapePending.has(id)) {
    shapePending.add(id);
    getStatic(shapeUrl(routeId))
      .then(() => {
        if (state.mapData && state.view === "map") renderMap(state.mapData);
      })
      .catch(() => {})
      .finally(() => shapePending.delete(id));
  }
  return null;
}

function mergeRouteLines(data) {
  const seen = new Set();
  for (const route of data.routes || []) {
    const key = `${route.routeId}|${route.direction}`;
    seen.add(key);
    const points = routeShapePoints(route.routeId, route.direction);
    if (points && points.length > 1) state.routeLines.set(key, { ...route, points });
  }
  if (!data.keepAll) {
    for (const key of [...state.routeLines.keys()]) {
      if (!seen.has(key)) state.routeLines.delete(key);
    }
  }
  return [...state.routeLines.values()];
}

function mergeBusPositions(data) {
  const seen = new Set();
  for (const bus of data.buses || []) {
    const id = plateKey(bus.plate);
    if (!id || !Number.isFinite(Number(bus.lat)) || !Number.isFinite(Number(bus.lng))) continue;
    state.busPositions.set(id, { ...bus, stale: Boolean(bus.stale) });
    seen.add(id);
  }
  for (const missed of data.missed || []) {
    const id = plateKey(missed.plate);
    if (!id) continue;
    seen.add(id);
    const previous = state.busPositions.get(id);
    if (previous) state.busPositions.set(id, { ...previous, stale: true });
  }
  const failedStations = new Set((data.failedStations || []).map(String));
  for (const [id, bus] of [...state.busPositions]) {
    if (seen.has(id)) continue;
    const keep = data.keepAll || failedStations.has(String(bus.stationId));
    if (!keep) state.busPositions.delete(id);
    else state.busPositions.set(id, { ...bus, stale: true });
  }
  return [...state.busPositions.values()].sort((a, b) => Number(a.seconds) - Number(b.seconds));
}

function fleetShown(fleet) {
  return !state.mapHidden.has(fleet || "—");
}

function mapFleetNames() {
  const fleets = new Set(state.stop?.routes || []);
  for (const bus of state.busPositions.values()) fleets.add(bus.fleet || "—");
  return fleets;
}

function renderMapFleets(buses) {
  const counts = new Map();
  for (const fleet of state.stop?.routes || []) counts.set(fleet, 0);
  for (const bus of buses) {
    const fleet = bus.fleet || "—";
    counts.set(fleet, (counts.get(fleet) || 0) + 1);
  }
  const fleets = [...counts.keys()].sort((a, b) => a.localeCompare(b, "vi", { numeric: true }));
  const signature = fleets
    .map((fleet) => `${fleet}:${counts.get(fleet)}:${fleetShown(fleet) ? 1 : 0}`)
    .join("|");
  if (mapFleets.dataset.signature === signature) return;
  mapFleets.dataset.signature = signature;
  mapFleets.innerHTML = "";
  const all = document.createElement("button");
  all.type = "button";
  all.className = `map-fleet${state.mapHidden.size ? "" : " active"}`;
  all.textContent = "Tất cả";
  all.setAttribute("aria-pressed", state.mapHidden.size ? "false" : "true");
  all.dataset.fleet = "";
  mapFleets.append(all);
  for (const fleet of fleets) {
    const button = document.createElement("button");
    button.type = "button";
    const shown = fleetShown(fleet);
    button.className = `map-fleet${shown ? " active" : ""}${isVinbusFleet(fleet) ? " vinbus" : ""}`;
    button.textContent = `${fleet} · ${counts.get(fleet)}`;
    button.setAttribute("aria-pressed", shown ? "true" : "false");
    button.dataset.fleet = fleet;
    mapFleets.append(button);
  }
}

function compassBearing(lat1, lng1, lat2, lng2) {
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const y = Math.sin(dLng) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLng);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function projectMeters(lat, lng, originLat) {
  return [
    ((lng * Math.PI) / 180) * 6371000 * Math.cos((originLat * Math.PI) / 180),
    ((lat * Math.PI) / 180) * 6371000,
  ];
}

function headingAlong(points, lat, lng) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const [px, py] = projectMeters(lat, lng, lat);
  let best = Infinity;
  let angle = null;
  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    const [ax, ay] = projectMeters(start[0], start[1], lat);
    const [bx, by] = projectMeters(end[0], end[1], lat);
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy;
    if (length < 1) continue;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));
    const distance = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (distance < best) {
      best = distance;
      angle = compassBearing(start[0], start[1], end[0], end[1]);
    }
  }
  return best <= 300 ? angle : null;
}

function busMarker(fleet, deg, extra) {
  const label = String(fleet || "—");
  const width = Math.max(26, Math.round(label.length * 6 + 10));
  const height = 20;
  const pad = 12;
  const boxW = width + pad * 2;
  const boxH = height + pad * 2;
  const a = width / 2;
  const b = height / 2;
  const rad = (Number(deg) * Math.PI) / 180;
  const dirX = Math.sin(rad);
  const dirY = -Math.cos(rad);
  const reach = 1 / Math.sqrt((dirX * dirX) / (a * a) + (dirY * dirY) / (b * b));
  const cx = boxW / 2;
  const cy = boxH / 2;
  const tip = reach + 9;
  const edgeX = cx + reach * dirX;
  const edgeY = cy + reach * dirY;
  const tipX = cx + tip * dirX;
  const tipY = cy + tip * dirY;
  const backX = tipX - dirX * 5;
  const backY = tipY - dirY * 5;
  const wing = 3.5;
  const perpX = -dirY;
  const perpY = dirX;
  const path = [
    `M${edgeX.toFixed(1)} ${edgeY.toFixed(1)} L${tipX.toFixed(1)} ${tipY.toFixed(1)}`,
    `M${(backX + perpX * wing).toFixed(1)} ${(backY + perpY * wing).toFixed(1)}`,
    `L${tipX.toFixed(1)} ${tipY.toFixed(1)}`,
    `L${(backX - perpX * wing).toFixed(1)} ${(backY - perpY * wing).toFixed(1)}`,
  ].join(" ");
  const html = `<div class="bus-pin${extra}" style="width:${boxW}px;height:${boxH}px"><svg class="bus-heading" viewBox="0 0 ${boxW} ${boxH}" aria-hidden="true"><path d="${path}" fill="none" stroke="#fff" stroke-width="5.4" stroke-linecap="round" stroke-linejoin="round"/><path d="${path}" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg><b style="left:${pad}px;top:${pad}px;width:${width}px">${escapeHtml(label)}</b></div>`;
  return { html, boxW, boxH };
}

function lineForBus(routes, bus) {
  const exact = routes.find(
    (route) => String(route.routeId) === String(bus.routeId) && Number(route.direction) === Number(bus.direction)
  );
  if (exact) return exact;
  return routes.find((route) => route.fleet === bus.fleet) || null;
}

function renderMap(data) {
  const map = ensureMap();
  state.mapData = data;
  mapTitle.textContent = state.stop?.name || "Bản đồ";
  const buses = mergeBusPositions(data);
  const routes = mergeRouteLines(data);
  renderMapFleets(buses);
  const shownBuses = buses.filter((bus) => fleetShown(bus.fleet));
  const shownRoutes = routes.filter((route) => fleetShown(route.fleet));
  drawRouteLines(shownRoutes);
  const traffic = state.mapFleet && data.mapFleet === state.mapFleet ? data.traffic : null;
  if (traffic) drawTraffic(traffic);
  else clearTraffic();
  const points = [];
  const stopLat = Number(data.lat);
  const stopLng = Number(data.lng);
  if (Number.isFinite(stopLat) && Number.isFinite(stopLng)) {
    points.push([stopLat, stopLng]);
    drawStopMarker(stopLat, stopLng);
  }
  const live = new Set();
  for (const bus of shownBuses) {
    if (!Number.isFinite(Number(bus.lat)) || !Number.isFinite(Number(bus.lng))) continue;
    if (Number.isFinite(stopLat) && Number.isFinite(stopLng) && haversine(stopLat, stopLng, Number(bus.lat), Number(bus.lng)) > 30000) continue;
    points.push([bus.lat, bus.lng]);
    const id = plateKey(bus.plate);
    live.add(id);
    drawBusMarker(id, bus, shownRoutes);
  }
  for (const [id, entry] of [...state.busMarkers]) {
    if (live.has(id)) continue;
    entry.marker.remove();
    state.busMarkers.delete(id);
  }
  const stale = shownBuses.filter((bus) => bus.stale).length;
  const passed = shownBuses.filter((bus) => bus.passed).length;
  const total = Number(data.total) || buses.length;
  const kept = stale ? ` · giữ ${stale} vị trí cũ` : "";
  const passedNote = passed ? ` · ${passed} đã đi qua điểm` : "";
  const hidden = `${state.mapHidden.size ? ` · ẩn ${state.mapHidden.size} tuyến` : ""}${trafficNote(traffic)}`;
  if (!Number.isFinite(stopLat) && !buses.length) {
    setMapStatus("Điểm này chưa có tọa độ để vẽ bản đồ.", true);
  } else if (!buses.length) {
    setMapStatus("Chưa có xe GPS gần điểm này.");
  } else if (!shownBuses.length) {
    setMapStatus("Đã ẩn hết tuyến. Bấm Tất cả để hiện lại.");
  } else if (total > buses.length) {
    setMapStatus(`${shownBuses.length}/${total} xe gần nhất${passedNote}${hidden}${kept} · cập nhật ${formatClock(new Date())}`);
  } else {
    setMapStatus(`${shownBuses.length} xe${passedNote}${hidden}${kept} · cập nhật ${formatClock(new Date())}`);
  }
  const key = `${stopKey(state.stop)}|${state.mapFleet}`;
  // Xe được chọn từ màn "Xe sắp tới": đưa bản đồ tới xe, mở thông tin xe.
  if (state.mapFocus) {
    const entry = state.busMarkers.get(state.mapFocus);
    if (entry) {
      map.stop();
      map.setView(entry.marker.getLatLng(), Math.max(map.getZoom(), 16), { animate: false });
      entry.marker.openPopup();
      state.mapFocus = "";
      state.mapFittedFor = key;
      return;
    }
    if (!data.fromCache && (data.mapFleet || "") === state.mapFleet) {
      // Đã có dữ liệu của tuyến mà vẫn không thấy xe: xe chưa có GPS.
      setMapStatus(`Xe ${formatPlate(state.mapFocus)} chưa có vị trí GPS, đang hiện cả tuyến.`);
      state.mapFocus = "";
      state.mapFocused = "";
    }
  }
  // Chỉ căn khung lần đầu cho mỗi điểm/tuyến; các lần cập nhật sau chỉ dời xe.
  if (points.length && (data.mapFleet || "") === state.mapFleet && state.mapFittedFor !== key) {
    map.fitBounds(points, { padding: [36, 36], maxZoom: 15 });
    state.mapFittedFor = key;
  }
}

function drawRouteLines(routes) {
  const signature = routes
    .filter((route) => Array.isArray(route.points) && route.points.length > 1)
    .map((route) => `${route.routeId}|${route.direction}|${route.points.length}`)
    .sort()
    .join(",");
  if (signature === state.routeSignature) return;
  state.routeSignature = signature;
  state.routeLayer.clearLayers();
  for (const route of routes) {
    if (!Array.isArray(route.points) || route.points.length < 2) continue;
    const paint = directionPaint(route.direction);
    L.polyline(route.points, {
      color: paint.line,
      weight: 2,
      opacity: 0.9,
    })
      .bindTooltip(`${route.fleet} · ${paint.label}`, { sticky: true })
      .bindPopup(
        `<strong>${escapeHtml(route.fleet)}</strong><br>${escapeHtml(route.name || "")}<br>${escapeHtml(paint.label)}`
      )
      .addTo(state.routeLayer);
  }
}

function drawStopMarker(lat, lng) {
  const popup = `<strong>${escapeHtml(state.stop?.name || "Điểm dừng")}</strong>`;
  if (state.stopMarker) {
    state.stopMarker.setLatLng([lat, lng]).setPopupContent(popup);
    return;
  }
  state.stopMarker = L.circleMarker([lat, lng], {
    radius: 8,
    color: "#1f7a4d",
    weight: 3,
    fillColor: "#f0b429",
    fillOpacity: 1,
  })
    .bindPopup(popup)
    .addTo(state.mapMarkers);
}

function drawBusMarker(id, bus, routes) {
  const line = lineForBus(routes, bus);
  const along = line ? headingAlong(line.points, Number(bus.lat), Number(bus.lng)) : null;
  const deg = along == null ? Number(bus.deg) || 0 : along;
  const paint = directionPaint(bus.direction);
  const focused = state.mapFocused && id === state.mapFocused;
  const extra = ` dir-${paint.kind}${bus.passed ? " passed" : ""}${bus.stale ? " stale" : ""}${focused ? " focused" : ""}`;
  const look = busMarker(bus.fleet, deg, extra);
  const eta = Number.isFinite(Number(bus.seconds)) ? formatEta(bus.seconds, bus.meters) : "";
  const where = [
    bus.passed ? "Đã đi qua điểm" : paint.label,
    bus.passed && eta === "Đang tới" ? "" : eta,
    formatDistance(bus.meters),
  ]
    .filter(Boolean)
    .join(" · ");
  const popup = [
    `<strong>${escapeHtml(formatPlate(bus.plate))}</strong>`,
    escapeHtml(bus.name || bus.fleet || ""),
    escapeHtml(where),
    bus.stale ? "Vị trí cũ" : "",
  ]
    .filter(Boolean)
    .join("<br>");
  const latLng = [Number(bus.lat), Number(bus.lng)];
  const entry = state.busMarkers.get(id);
  if (entry) {
    entry.marker.setLatLng(latLng);
    entry.marker.setZIndexOffset(focused ? 1000 : 0);
    if (entry.html !== look.html) {
      entry.marker.setIcon(busIcon(look));
      entry.html = look.html;
    }
    entry.marker.setPopupContent(popup);
    return;
  }
  const marker = L.marker(latLng, { icon: busIcon(look), zIndexOffset: focused ? 1000 : 0 })
    .bindPopup(popup)
    .addTo(state.mapMarkers);
  state.busMarkers.set(id, { marker, html: look.html });
}

function busIcon(look) {
  return L.divIcon({
    className: "bus-marker",
    html: look.html,
    iconSize: [look.boxW, look.boxH],
    iconAnchor: [look.boxW / 2, look.boxH / 2],
  });
}

// Vị trí xe lần gần nhất (theo điểm + tuyến) giữ trong trình duyệt tối đa 5 phút:
// mở lại bản đồ (kể cả sau khi tải lại trang) thì vẽ ngay, rồi mới hỏi vị trí mới.
const MAP_CACHE_KEY = "bus-map-last";
const MAP_CACHE_MS = 5 * 60 * 1000;
const MAP_CACHE_SIZE = 8;

function readMapCache(key) {
  try {
    const list = JSON.parse(localStorage.getItem(MAP_CACHE_KEY) || "[]");
    const hit = Array.isArray(list) ? list.find((entry) => entry.key === key) : null;
    return hit && Date.now() - hit.at < MAP_CACHE_MS ? hit.data : null;
  } catch {
    return null;
  }
}

function writeMapCache(key, data) {
  try {
    const list = JSON.parse(localStorage.getItem(MAP_CACHE_KEY) || "[]");
    const next = [
      { key, at: Date.now(), data },
      ...(Array.isArray(list) ? list : []).filter(
        (entry) => entry.key !== key && Date.now() - entry.at < MAP_CACHE_MS
      ),
    ].slice(0, MAP_CACHE_SIZE);
    localStorage.setItem(MAP_CACHE_KEY, JSON.stringify(next));
  } catch {
    // Hết chỗ: bỏ qua, lần sau hỏi server như thường.
  }
}

async function loadMap() {
  if (!state.stop) {
    setMapStatus("Hãy chọn một điểm dừng.");
    return;
  }
  const currentKey = stopKey(state.stop);
  if (state.busStopKey !== currentKey) resetMapBuses();
  const cacheKey = `${currentKey}|${state.mapFleet}`;
  if (state.mapDataKey !== cacheKey) {
    const cached = readMapCache(cacheKey);
    if (cached) {
      state.mapDataKey = cacheKey;
      renderMap({
        ...cached,
        mapFleet: state.mapFleet,
        fromCache: true,
        buses: (cached.buses || []).map((bus) => ({ ...bus, stale: true })),
      });
      setMapStatus("Đang cập nhật vị trí xe…");
    }
  }
  const ticket = ++state.mapRequest;
  state.mapLoading = true;
  const params = stopParams(state.stop);
  if (state.mapFleet) params.set("fleet", state.mapFleet);
  if (!params.has("stationId") && !params.has("lat")) {
    state.mapLoading = false;
    setMapStatus("Điểm này chưa có tọa độ để vẽ bản đồ.", true);
    return;
  }
  const hasMarkers = state.mapMarkers && state.mapMarkers.getLayers().length > 0;
  if (!hasMarkers) setMapStatus("Đang tải vị trí xe…");
  // Có WebSocket: server tự đẩy vị trí mới, không hỏi /api/map nữa.
  if (watchMapSocket(params, { cacheKey, currentKey })) {
    state.mapLoading = false;
    return;
  }
  try {
    const data = await getJson(`/api/map?${params.toString()}`);
    if (ticket !== state.mapRequest) return;
    applyMapData(data, cacheKey, currentKey);
  } catch (error) {
    if (ticket !== state.mapRequest) return;
    showMapError(error.message);
  } finally {
    if (ticket === state.mapRequest) state.mapLoading = false;
  }
}

function applyMapData(data, cacheKey, currentKey) {
  data.mapFleet = state.mapFleet;
  state.mapDataKey = cacheKey;
  if (stopKey(state.stop) === currentKey) writeMapCache(cacheKey, data);
  renderMap(data);
}

function showMapError(message) {
  if (state.busPositions.size) setMapStatus("Không hỏi được vị trí mới, đang giữ vị trí cũ.");
  else setMapStatus(message || "Không lấy được vị trí xe.", true);
}

// ---- WebSocket bản đồ (/ws): server hỏi nguồn một lần cho mỗi điểm rồi đẩy cho mọi người xem ----
// Không kết nối được hoặc quá lâu không có tin: tự quay về hỏi /api/map như cũ.
// var: showView/loadMap có thể chạy lúc khởi động, trước khi tới dòng này.
var SOCKET_SILENT_MS = 20000;
var mapSocket = {
  ws: null,
  ready: false,
  target: null, // { id, cacheKey, currentKey } đang theo dõi
  sentAt: 0,
  lastAt: 0,
  retry: 0,
  nextTry: 0,
};

function connectMapSocket() {
  if (!mapSocket || mapSocket.ws || !("WebSocket" in window) || Date.now() < mapSocket.nextTry) return;
  let ws;
  try {
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  } catch {
    return;
  }
  mapSocket.ws = ws;
  ws.addEventListener("open", () => {
    mapSocket.ready = true;
    mapSocket.retry = 0;
    mapSocket.target = null;
    if (state.view === "map" && !document.hidden) loadMap();
  });
  ws.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    const target = mapSocket.target;
    if (!target || message.id !== target.id || state.view !== "map") return;
    mapSocket.lastAt = Date.now();
    state.mapRequest += 1; // bỏ kết quả HTTP cũ còn đang chờ
    state.mapLoading = false;
    if (message.type === "map" && message.data) applyMapData(message.data, target.cacheKey, target.currentKey);
    else if (message.type === "error") showMapError(message.error);
  });
  ws.addEventListener("close", () => {
    mapSocket.ws = null;
    mapSocket.ready = false;
    mapSocket.target = null;
    mapSocket.nextTry = Date.now() + Math.min(60000, 2000 * 2 ** mapSocket.retry);
    mapSocket.retry += 1;
  });
}

// true: đang/vừa đăng ký theo dõi qua socket (dữ liệu sẽ được đẩy tới); false: dùng HTTP lần này.
function watchMapSocket(params, keys) {
  if (!mapSocket) return false;
  if (!mapSocket.ready) {
    connectMapSocket();
    return false;
  }
  const id = keys.cacheKey;
  const now = Date.now();
  const same = mapSocket.target?.id === id;
  // Đã theo dõi điểm này và còn nhận tin đều: không làm gì.
  if (same && now - Math.max(mapSocket.lastAt, mapSocket.sentAt) < SOCKET_SILENT_MS) return true;
  const old = mapSocket.target;
  if (old && !same) {
    try {
      mapSocket.ws.send(JSON.stringify({ type: "unwatch", id: old.id }));
    } catch {
      // Kết nối đã đóng.
    }
  }
  mapSocket.target = { id, ...keys };
  mapSocket.sentAt = now;
  const message = { type: "watch", id, fleet: state.mapFleet || "" };
  for (const name of ["stationId", "lat", "lng"]) if (params.has(name)) message[name] = params.get(name);
  try {
    mapSocket.ws.send(JSON.stringify(message));
  } catch {
    return false;
  }
  // Điểm mới: chờ server đẩy. Cùng điểm mà im lặng quá lâu: đăng ký lại và hỏi HTTP lần này.
  return !same;
}

function unwatchMapSocket() {
  if (!mapSocket || !mapSocket.ready || !mapSocket.target) return;
  mapSocket.target = null;
  try {
    mapSocket.ws.send(JSON.stringify({ type: "unwatch" }));
  } catch {
    // Kết nối đã đóng.
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) unwatchMapSocket();
  else if (state.view === "map") loadMap();
});

function renderFavorites() {
  favoriteList.innerHTML = "";
  favoritesEmpty.hidden = state.favorites.length > 0;
  renderFavRoutes();
  let badge = favoritesNav.querySelector(".count");
  if (!badge) {
    badge = document.createElement("b");
    badge.className = "count";
    favoritesNav.append(badge);
  }
  const total = state.favorites.length + state.favRoutes.length;
  badge.textContent = String(total);
  badge.hidden = !total;
  favoritesNav.setAttribute("aria-label", `Yêu thích (${total})`);
  state.favorites.forEach((stop, index) => {
    const item = document.createElement("li");
    item.draggable = true;
    item.dataset.index = String(index);
    if (stopKey(state.stop) === stopKey(stop)) item.setAttribute("aria-current", "true");

    const grip = document.createElement("span");
    grip.className = "grip";
    grip.textContent = "⋮⋮";
    grip.title = "Kéo để sắp xếp";

    const open = document.createElement("button");
    open.type = "button";
    open.className = "favorite-open";
    const title = document.createElement("strong");
    title.textContent = stop.name;
    open.append(title);
    if (stop.street) {
      const detail = document.createElement("small");
      detail.textContent = stop.street;
      open.append(detail);
    }
    open.addEventListener("click", () => selectStop(stop));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "favorite-remove";
    remove.append(iconSvg("close"));
    remove.setAttribute("aria-label", `Bỏ ${stop.name || "điểm"} khỏi yêu thích`);
    remove.title = "Bỏ khỏi yêu thích";
    remove.addEventListener("click", () => {
      state.favorites.splice(index, 1);
      saveFavorites();
      renderFavorites();
      renderFavoriteButton();
    });

    item.addEventListener("dragstart", (event) => {
      if (item.dataset.sorting === "pointer" || event.target.closest(".favorite-remove")) {
        event.preventDefault();
        return;
      }
      item.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", String(index));
    });
    item.addEventListener("dragend", () => {
      item.classList.remove("dragging");
      saveFavoriteOrder();
    });

    grip.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      item.dataset.sorting = "pointer";
      item.classList.add("dragging");
      grip.setPointerCapture(event.pointerId);
      const move = (ev) => placeFavoriteRow(ev.clientY);
      const end = () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", end);
        grip.removeEventListener("pointercancel", end);
        if (item.isConnected) {
          item.classList.remove("dragging");
          delete item.dataset.sorting;
        }
        saveFavoriteOrder();
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", end);
      grip.addEventListener("pointercancel", end);
    });

    item.append(grip, open, remove);
    favoriteList.append(item);
  });
}

function placeFavoriteRow(clientY) {
  const dragging = favoriteList.querySelector(".dragging");
  if (!dragging) return;
  const after = [...favoriteList.children].find((row) => {
    if (row === dragging) return false;
    const box = row.getBoundingClientRect();
    return clientY < box.top + box.height / 2;
  });
  favoriteList.insertBefore(dragging, after || null);
}

function saveFavoriteOrder() {
  const order = [...favoriteList.children].map((row) => Number(row.dataset.index));
  const next = order.map((position) => state.favorites[position]).filter(Boolean);
  if (next.length !== state.favorites.length) return;
  state.favorites = next;
  saveFavorites();
  renderFavorites();
}

favoriteList.addEventListener("dragover", (event) => {
  event.preventDefault();
  placeFavoriteRow(event.clientY);
});

function toggleFavorite() {
  if (!state.stop) return;
  const index = favoriteIndex(state.stop);
  if (index >= 0) state.favorites.splice(index, 1);
  else {
    state.favorites.push({
      id: state.stop.id || "",
      name: state.stop.name,
      street: state.stop.street || "",
      routes: state.stop.routes || [],
      lat: state.stop.lat,
      lng: state.stop.lng,
    });
  }
  saveFavorites();
  renderFavorites();
  renderFavoriteButton();
}

function selectStop(stop, { remember = true } = {}) {
  const changed = stopKey(state.stop) !== stopKey(stop);
  if (remember) {
    rememberRecent(stop);
    nearNoteEl.hidden = true; // người dùng tự chọn điểm: bỏ ghi chú "điểm gần nhất"
  }
  state.stop = stop;
  state.routeFilters = [];
  state.buses = [];
  state.depot = [];
  showView("arrivals");
  if (changed) {
    busesEl.replaceChildren();
    placesEl.textContent = "";
  }
  stopStreet.textContent = stop.street || (stop.id ? `Mã điểm ${stop.id}` : "Theo tọa độ");
  stopName.textContent = stop.name;
  stopMeta.textContent = stop.id ? `Mã ${stop.id}` : "Điểm theo tọa độ";
  renderFavoriteButton();
  renderFavorites();
  renderRoutes();
  renderWalkLine();
  loadArrivals();
  schedule();
}

function schedule() {
  clearInterval(state.timer);
  if (!state.stop) return;
  state.timer = setInterval(() => {
    if (state.view === "arrivals") loadArrivals();
  }, REFRESH_MS);
}

mapFleets.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-fleet]");
  if (!button || !state.mapData) return;
  const fleet = button.dataset.fleet;
  if (!fleet) {
    const fleets = mapFleetNames();
    if (state.mapHidden.size === 0) {
      for (const name of fleets) state.mapHidden.add(name);
    } else state.mapHidden.clear();
  } else if (state.mapHidden.has(fleet)) state.mapHidden.delete(fleet);
  else state.mapHidden.add(fleet);
  renderMap(state.mapData);
  const sole = visibleMapFleet();
  if (sole !== state.mapFleet) {
    state.mapFleet = sole;
    loadMap();
    scheduleAreaStops();
  }
});

function visibleMapFleet() {
  const fleets = mapFleetNames();
  fleets.delete("—");
  const shown = [...fleets].filter((fleet) => fleetShown(fleet));
  return shown.length === 1 ? shown[0] : "";
}

mapRefresh.addEventListener("change", () => {
  const ms = Number(mapRefresh.value);
  if (!MAP_INTERVALS.includes(ms) || ms === state.mapMs) return;
  state.mapMs = ms;
  localStorage.setItem(MAP_INTERVAL_KEY, String(ms));
  armMapTimer();
});
renderMapInterval();

queryInput.addEventListener("input", () => {
  clearTimeout(state.searchTimer);
  const keyword = queryInput.value.trim();
  if (keyword.length < 2) {
    renderRecent();
    return;
  }
  state.searchTimer = setTimeout(() => {
    searchStops(keyword).catch((error) => {
      stopList.hidden = false;
      stopList.innerHTML = "";
      const item = document.createElement("li");
      item.className = "empty";
      item.textContent = error.message;
      stopList.append(item);
    });
  }, 250);
});

function haversine(lat1, lng1, lat2, lng2) {
  const earth = 6371000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dLng / 2) ** 2;
  return 2 * earth * Math.asin(Math.min(1, Math.sqrt(h)));
}

function nearestStop(stops) {
  const lat = Number(state.stop?.lat);
  const lng = Number(state.stop?.lng);
  let index = -1;
  let meters = Infinity;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { index, meters };
  stops.forEach((stop, stopIndex) => {
    const stopLat = Number(stop.lat);
    const stopLng = Number(stop.lng);
    if (!Number.isFinite(stopLat) || !Number.isFinite(stopLng)) return;
    const distance = haversine(lat, lng, stopLat, stopLng);
    if (distance < 120 && distance < meters) {
      index = stopIndex;
      meters = distance;
    }
  });
  return { index, meters };
}

function nearestStopIndex(stops) {
  return nearestStop(stops).index;
}

function renderVinbus() {
  const route = state.vinbus;
  if (!route) {
    pathPanel.hidden = true;
    return;
  }
  pathPanel.hidden = false;
  pathCode.textContent = `VinBus ${route.code}`;
  pathName.textContent = route.name;
  const bits = [];
  if (route.operationTime) bits.push(route.operationTime);
  if (route.headway) bits.push(`giãn cách ${route.headway} phút`);
  pathMeta.textContent = bits.join(" · ");
  pathDirs.innerHTML = "";
  for (const direction of route.directions) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `chip${direction.id === state.vinbusDirection ? " active" : ""}`;
    const running = (route.vehicles || []).filter((bus) => Number(bus.directionId) === direction.id).length;
    chip.textContent = running ? `${direction.title} · ${running} xe` : direction.title;
    chip.addEventListener("click", () => {
      state.vinbusDirection = direction.id;
      renderVinbus();
    });
    pathDirs.append(chip);
  }
  const direction = route.directions.find((item) => item.id === state.vinbusDirection) || route.directions[0];
  pathStops.innerHTML = "";
  if (!direction) {
    pathStatus.textContent = "Tuyến này chưa có danh sách trạm.";
    return;
  }
  const vehicles = (route.vehicles || [])
    .map(normalizeBus)
    .filter((bus) => bus.directionId == null || bus.directionId === direction.id);
  const hereIndex = nearestStopIndex(direction.stops);
  const stopIndex = (stationId) =>
    direction.stops.findIndex((stop) => Number(stop.stationId) === Number(stationId));
  const atStop = new Map();
  const loose = [];
  for (const bus of vehicles) {
    const index = stopIndex(bus.stationId);
    const afterHere = hereIndex < 0 || index > hereIndex;
    if (index < 0 || (bus.passed && !afterHere)) loose.push(bus);
    else {
      if (!atStop.has(index)) atStop.set(index, []);
      atStop.get(index).push(bus);
    }
  }
  const passed = vehicles.filter((bus) => bus.passed && stopIndex(bus.stationId) > hereIndex).length;
  const passedNote = hereIndex >= 0 && passed ? ` · ${passed} đã đi qua điểm` : "";
  const total = (route.vehicles || []).length;
  const otherNote = total > vehicles.length ? ` · cả tuyến ${total} xe đang chạy` : "";
  const dirTraffic = (route.traffic || []).filter((item) => item.direction === direction.id);
  const segmentAt = new Map();
  for (const item of dirTraffic) for (const segment of item.segments || []) segmentAt.set(segment.index, segment);
  pathStatus.textContent = `${vehicles.length} xe chiều này${passedNote}${otherNote}${trafficNote(dirTraffic)} · ${direction.stops.length} trạm`;
  pathBuses.innerHTML = "";
  if (!vehicles.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Chưa có xe GPS trên chiều này.";
    pathBuses.append(empty);
  } else if (loose.length) {
    renderBusCards(pathBuses, loose);
  }
  if (!vehicles.some((bus) => !bus.passed)) appendDepotBlock(pathBuses);
  direction.stops.forEach((stop, index) => {
    const item = document.createElement("li");
    if (index === hereIndex) item.className = "here";
    const order = document.createElement("span");
    order.className = "index";
    order.textContent = String(index + 1);
    const label = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = stop.name;
    label.append(title);
    if (stop.address) {
      const address = document.createElement("small");
      address.textContent = stop.address;
      label.append(address);
    }
    const segment = segmentAt.get(index);
    if (segment && segment.level !== "free") {
      const badge = document.createElement("small");
      badge.className = `traffic traffic-${segment.level}`;
      badge.textContent = `Đoạn tới trạm này: ${segmentLabel(segment)}`;
      label.append(badge);
    }
    const hereBuses = atStop.get(index) || [];
    if (hereBuses.length) {
      const list = document.createElement("div");
      list.className = "on-route";
      for (const bus of hereBuses) {
        const row = document.createElement("p");
        const gone = bus.passed && index > hereIndex;
        row.className = `on-route-bus${gone ? " passed" : ""}`;
        const plate = document.createElement("strong");
        plate.textContent = formatPlate(bus.plate);
        const meta = document.createElement("span");
        const eta = Number.isFinite(Number(bus.seconds)) ? formatEta(bus.seconds, bus.meters) : "";
        const distance = Number.isFinite(Number(bus.meters)) ? formatDistance(bus.meters) : "";
        const detail = [gone ? "Đã đi qua điểm" : "Đang tới", eta === "Đang tới" ? "" : eta, distance]
          .filter(Boolean)
          .join(" · ");
        meta.textContent = detail;
        row.append(plate, meta);
        list.append(row);
      }
      label.append(list);
    }
    item.append(order, label);
    if (Number.isFinite(Number(stop.lat)) && Number.isFinite(Number(stop.lng))) {
      item.tabIndex = 0;
      item.setAttribute("role", "button");
      item.addEventListener("click", () => {
        selectStop({
          id: "",
          name: stop.name,
          street: stop.address || "",
          routes: [],
          lat: stop.lat,
          lng: stop.lng,
        });
      });
    }
    pathStops.append(item);
  });
  const here = pathStops.querySelector(".here");
  if (here) here.scrollIntoView({ block: "nearest" });
}

async function loadVinbus(code) {
  const query = String(code || "").trim().toUpperCase();
  if (!query) return;
  state.vinbusCode = query;
  state.vinbusAnchor = stopKey(state.stop);
  if (state.view !== "route") showView("route");
  pathPanel.hidden = false;
  pathCode.textContent = `VinBus ${query}`;
  pathName.textContent = "Đang tải lộ trình…";
  pathMeta.textContent = "";
  pathDirs.innerHTML = "";
  pathBuses.innerHTML = "";
  pathStops.innerHTML = "";
  pathStatus.textContent = "";
  pathStatus.classList.remove("error");
  loadVinbusDepot(query);
  try {
    const live = stopParams(state.stop);
    live.delete("stationId");
    live.set("code", query);
    const [info, moving] = await Promise.all([
      getStatic(`/api/vinbus/route?code=${encodeURIComponent(query)}`),
      getJson(`/api/vinbus/vehicles?${live.toString()}`),
    ]);
    if (state.vinbusCode !== query) return;
    const route = { ...info, vehicles: moving.vehicles || [], traffic: moving.traffic || null };
    state.vinbus = route;
    let chosen = route.directions[0];
    let chosenMeters = Infinity;
    for (const direction of route.directions) {
      const hit = nearestStop(direction.stops);
      if (hit.index >= 0 && hit.meters < chosenMeters) {
        chosen = direction;
        chosenMeters = hit.meters;
      }
    }
    state.vinbusDirection = chosen ? chosen.id : 0;
    renderVinbus();
  } catch (error) {
    if (state.vinbusCode !== query) return;
    state.vinbus = null;
    pathName.textContent = query;
    pathStatus.textContent = error.message;
    pathStatus.classList.add("error");
    pathBuses.innerHTML = "";
    appendDepotBlock(pathBuses, true);
  }
}

// Xe chiều ngược sắp về bến của tuyến đang xem: dùng khi không có xe sắp qua điểm.
async function loadVinbusDepot(code) {
  const stop = state.stop;
  const params = stopParams(stop);
  if (!params.has("stationId") && !params.has("lat")) {
    state.vinbusDepot = null;
    return;
  }
  state.vinbusDepot = { code, stop, status: "loading", buses: [] };
  params.set("code", code);
  let next;
  try {
    const data = await getJson(`/api/depot?${params.toString()}`);
    next = { code, stop, status: "done", buses: parseBuses({ dt: data.depot }) };
  } catch (error) {
    next = { code, stop, status: "error", message: error.message, buses: [] };
  }
  if (state.vinbusCode !== code || state.stop !== stop) return;
  state.vinbusDepot = next;
  if (state.view !== "route") return;
  if (state.vinbus) renderVinbus();
  else if (pathStatus.classList.contains("error")) {
    pathBuses.innerHTML = "";
    appendDepotBlock(pathBuses, true);
  }
}

// routeFailed: không đọc được lộ trình nên không biết có xe sắp qua điểm hay không.
function appendDepotBlock(target, routeFailed = false) {
  const depot = state.vinbusDepot;
  if (!depot || depot.code !== state.vinbusCode || depot.stop !== state.stop) return;
  const block = document.createElement("section");
  block.className = "depot";
  const title = document.createElement("h3");
  title.className = "depot-title";
  title.textContent = routeFailed
    ? "Xe sắp về bến — quay đầu sẽ chạy qua điểm này"
    : "Chưa có xe sắp qua điểm — xe sắp về bến, quay đầu sẽ chạy qua đây";
  block.append(title);
  const note = document.createElement("p");
  note.className = "empty";
  if (depot.status === "loading") note.textContent = "Đang tìm xe sắp về bến…";
  else if (depot.status === "error") note.textContent = depot.message;
  else if (!depot.buses.length) note.textContent = `Hiện không có xe tuyến ${depot.code} nào đang về bến.`;
  if (note.textContent) {
    block.append(note);
  } else {
    const list = document.createElement("div");
    list.className = "buses";
    renderBusCards(list, depot.buses);
    block.append(list);
  }
  target.append(block);
}

document.querySelector(".menu").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-view]");
  if (button) showView(button.dataset.view);
});

refreshBtn.addEventListener("click", loadArrivals);
favoriteBtn.addEventListener("click", toggleFavorite);
favRouteForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const code = routeCode(favRouteInput.value);
  if (!code) {
    favRouteInput.focus();
    return;
  }
  if (!isFavRoute(code)) toggleFavRoute(code);
  favRouteInput.value = "";
});
renderFavorites();
pathForm.addEventListener("submit", (event) => {
  event.preventDefault();
  loadVinbus(vinbusInput.value);
});

// ---- Vị trí người dùng: điểm gần nhất khi mở trang, thời gian đi bộ, kịp/không kịp ----
const WALK_M_PER_S = 1.25; // ~75 m/phút
const NEAREST_METERS = 300;
const WALK_SHOW_METERS = 2000;
const walkLineEl = document.querySelector("#walk-line");
const nearNoteEl = document.querySelector("#near-note");
state.userPos = null;

function arriveAt(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value)) return "";
  const at = new Date(Date.now() + value * 1000);
  return `~${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
}

function stopWalkMeters() {
  const lat = Number(state.stop?.lat);
  const lng = Number(state.stop?.lng);
  if (!state.userPos || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const meters = haversine(state.userPos.lat, state.userPos.lng, lat, lng);
  return meters <= WALK_SHOW_METERS ? meters : null;
}

// "ok" kịp, "hurry" phải đi nhanh (dư < 1 phút), "miss" không kịp.
function catchState(seconds, walkMeters) {
  const bus = Number(seconds);
  if (!Number.isFinite(bus) || walkMeters == null) return "";
  const spare = bus - walkMeters / WALK_M_PER_S;
  return spare < 0 ? "miss" : spare < 60 ? "hurry" : "ok";
}
const CATCH_TEXT = { ok: "Kịp", hurry: "Đi nhanh", miss: "Không kịp" };

function renderWalkLine() {
  const meters = stopWalkMeters();
  walkLineEl.hidden = meters == null;
  if (meters == null) return;
  const minutes = Math.max(1, Math.round(meters / WALK_M_PER_S / 60));
  walkLineEl.textContent = `Từ chỗ bạn: đi bộ ~${minutes} phút (${formatDistance(meters)})`;
}

function showNearNote(meters, previous) {
  nearNoteEl.replaceChildren();
  nearNoteEl.hidden = false;
  const text = document.createElement("span");
  text.textContent = `Điểm gần bạn nhất · ${formatDistance(meters)}`;
  nearNoteEl.append(text);
  if (previous) {
    const back = document.createElement("button");
    back.type = "button";
    back.className = "link-button";
    back.append(iconSvg("back"), `Về ${previous.name}`);
    back.addEventListener("click", () => selectStop(previous));
    nearNoteEl.append(back);
  }
}

let locating = null;
function watchLocation() {
  if (locating || !navigator.geolocation) return locating;
  locating = new Promise((resolve) => {
    let first = true;
    navigator.geolocation.watchPosition(
      (pos) => {
        state.userPos = { lat: pos.coords.latitude, lng: pos.coords.longitude, at: Date.now() };
        renderWalkLine();
        if (state.view === "arrivals" && state.buses.length) renderBuses();
        if (first) {
          first = false;
          resolve(state.userPos);
        }
      },
      () => resolve(null),
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 15000 }
    );
  });
  return locating;
}

async function pickNearestStop() {
  const pos = await watchLocation();
  if (!pos) return;
  try {
    const data = await getJson(`/api/near?lat=${pos.lat}&lng=${pos.lng}`);
    const nearest = data.stops?.[0];
    if (!nearest || nearest.meters > NEAREST_METERS) return;
    const current = state.stop;
    if (current?.id && current.id === nearest.id) return;
    if (current && haversine(Number(current.lat), Number(current.lng), nearest.lat, nearest.lng) < 15) return;
    const previous = state.stop;
    selectStop(
      { id: nearest.id, name: nearest.name, street: "", routes: nearest.routes || [], lat: nearest.lat, lng: nearest.lng },
      { remember: false }
    );
    showNearNote(nearest.meters, previous);
  } catch {
    // Không tìm được điểm gần: giữ điểm đang xem.
  }
}

// ---- Chuyến quen: điểm + tuyến hay đi, hiện ngay còn mấy phút ----
const COMMUTES_KEY = "bus-commutes";
const COMMUTE_MAX = 6;
const COMMUTE_REFRESH_MS = 30000;
const commutesEl = document.querySelector("#commutes");

function loadCommutes() {
  try {
    const rows = JSON.parse(localStorage.getItem(COMMUTES_KEY) || "[]");
    return Array.isArray(rows) ? rows.filter((row) => row?.stop?.name && routeCode(row.route)).slice(0, COMMUTE_MAX) : [];
  } catch {
    return [];
  }
}

const commuteKey = (stop, route) => `${stop.id || `${stop.lat},${stop.lng}`}|${routeCode(route)}`;

function isCommute(stop, route) {
  if (!stop) return false;
  const key = commuteKey(stop, route);
  return loadCommutes().some((row) => commuteKey(row.stop, row.route) === key);
}

function toggleCommute(stop, route) {
  const code = routeCode(route);
  if (!stop || !code) return;
  const key = commuteKey(stop, code);
  const list = loadCommutes();
  const next = list.some((row) => commuteKey(row.stop, row.route) === key)
    ? list.filter((row) => commuteKey(row.stop, row.route) !== key)
    : [...list, { stop: { id: stop.id || "", name: stop.name, street: stop.street || "", routes: stop.routes || [], lat: stop.lat, lng: stop.lng }, route: code }].slice(-COMMUTE_MAX);
  localStorage.setItem(COMMUTES_KEY, JSON.stringify(next));
  for (const button of document.querySelectorAll(".fleet-commute")) renderCommuteButton(button);
  refreshCommutes();
}

function renderCommuteButton(button) {
  const on = isCommute(state.stop, button.dataset.fleet);
  button.classList.toggle("on", on);
  button.setAttribute("aria-pressed", on ? "true" : "false");
  const label = on ? `Bỏ chuyến quen tuyến ${button.dataset.fleet} ở điểm này` : `Lưu chuyến quen: tuyến ${button.dataset.fleet} ở điểm này`;
  button.title = label;
  button.setAttribute("aria-label", label);
}

let commuteBusy = false;
async function refreshCommutes() {
  const list = loadCommutes();
  if (!list.length) {
    commutesEl.hidden = true;
    commutesEl.replaceChildren();
    return;
  }
  if (commuteBusy) return;
  commuteBusy = true;
  try {
    const byStop = new Map();
    for (const row of list) {
      const key = row.stop.id || `${row.stop.lat},${row.stop.lng}`;
      if (!byStop.has(key)) byStop.set(key, { stop: row.stop, routes: new Set() });
      byStop.get(key).routes.add(row.route);
    }
    const times = new Map();
    await Promise.all(
      [...byStop.values()].map(async ({ stop, routes }) => {
        const params = stopParams(stop);
        params.set("routes", [...routes].join(","));
        try {
          const data = await getJson(`/api/arrivals?${params.toString()}`);
          const buses = parseBuses(data);
          for (const route of routes) {
            times.set(commuteKey(stop, route), buses.filter((bus) => bus.fleet.toUpperCase() === route));
          }
        } catch {
          for (const route of routes) times.set(commuteKey(stop, route), null);
        }
      })
    );
    renderCommutes(list, times);
  } finally {
    commuteBusy = false;
  }
}

function renderCommutes(list, times) {
  commutesEl.replaceChildren();
  commutesEl.hidden = false;
  const title = document.createElement("p");
  title.className = "commutes-title";
  title.textContent = "Chuyến quen";
  commutesEl.append(title);
  for (const row of list) {
    const buses = times.get(commuteKey(row.stop, row.route));
    const item = document.createElement("button");
    item.type = "button";
    item.className = "commute";
    const badge = document.createElement("span");
    badge.className = `route-badge${isVinbusFleet(row.route) ? " vinbus" : ""}`;
    badge.textContent = row.route;
    const info = document.createElement("span");
    info.className = "commute-info";
    const name = document.createElement("strong");
    name.textContent = row.stop.name;
    const sub = document.createElement("small");
    const eta = document.createElement("b");
    eta.className = "commute-eta";
    if (buses === null) eta.textContent = "Lỗi mạng";
    else if (!buses?.length) eta.textContent = "Chưa có xe";
    else {
      eta.textContent = formatEta(buses[0].seconds, buses[0].meters);
      if (Number(buses[0].seconds) < 180) eta.classList.add("soon");
      sub.textContent = [arriveAt(buses[0].seconds), buses[1] ? `chuyến sau ${formatEta(buses[1].seconds, buses[1].meters)}` : ""]
        .filter(Boolean)
        .join(" · ");
    }
    info.append(name, sub);
    const remove = document.createElement("span");
    remove.className = "commute-remove";
    remove.setAttribute("role", "button");
    remove.title = "Bỏ chuyến quen";
    remove.setAttribute("aria-label", `Bỏ chuyến quen tuyến ${row.route}`);
    remove.append(iconSvg("close"));
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleCommute(row.stop, row.route);
    });
    item.append(badge, info, eta, remove);
    item.addEventListener("click", () => {
      selectStop(row.stop);
      setRouteFilters([row.route]);
    });
    commutesEl.append(item);
  }
}

setInterval(() => {
  if (!document.hidden && state.view === "arrivals") refreshCommutes();
}, COMMUTE_REFRESH_MS);

// ---- Tìm đường A → B ----
const planForm = document.querySelector("#plan-form");
const planFrom = document.querySelector("#plan-from");
const planTo = document.querySelector("#plan-to");
const planSuggest = document.querySelector("#plan-suggest");
const planStatus = document.querySelector("#plan-status");
const planResults = document.querySelector("#plan-results");
const plan = { from: null, to: null, field: null, timer: null };

function planInput(field) {
  const input = field === "from" ? planFrom : planTo;
  plan[field] = null; // gõ lại thì bỏ điểm đã chọn
  plan.field = field;
  clearTimeout(plan.timer);
  const keyword = input.value.trim();
  if (keyword.length < 2) {
    planSuggest.hidden = true;
    return;
  }
  plan.timer = setTimeout(async () => {
    try {
      const data = await getJson(`/api/stops?q=${encodeURIComponent(keyword)}`);
      if (input.value.trim() !== keyword) return;
      const stops = parseStops(data).filter((stop) => Number.isFinite(Number(stop.lat))).slice(0, 8);
      planSuggest.replaceChildren();
      planSuggest.hidden = !stops.length;
      for (const stop of stops) {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        const title = document.createElement("strong");
        title.textContent = stop.name;
        const detail = document.createElement("small");
        detail.textContent = [stop.street, stop.routes.join(", ")].filter(Boolean).join(" · ");
        button.append(title, detail);
        button.addEventListener("click", () => {
          plan[field] = stop;
          input.value = stop.name;
          planSuggest.hidden = true;
        });
        item.append(button);
        planSuggest.append(item);
      }
    } catch {
      planSuggest.hidden = true;
    }
  }, 250);
}

planFrom.addEventListener("input", () => planInput("from"));
planTo.addEventListener("input", () => planInput("to"));
document.querySelector("#plan-swap").addEventListener("click", () => {
  [plan.from, plan.to] = [plan.to, plan.from];
  [planFrom.value, planTo.value] = [planTo.value, planFrom.value];
});

// ---- Các chuyến đã tìm (lưu trên máy) ----
// Mỗi chuyến: { from: điểm | null (vị trí của tôi), to: điểm, at }. Điểm: { id, name, lat, lng }.
const PLAN_HISTORY_KEY = "bus-plan-history";
const PLAN_HISTORY_MAX = 8;
const planHistoryEl = document.querySelector("#plan-history");
const planHistoryList = document.querySelector("#plan-history-list");

function planPlace(place) {
  if (!place || !Number.isFinite(Number(place.lat)) || !Number.isFinite(Number(place.lng))) return null;
  return { id: place.id || "", name: String(place.name || "").slice(0, 120), lat: Number(place.lat), lng: Number(place.lng) };
}

const samePlace = (a, b) => (!a && !b) || (a && b && (a.id && b.id ? a.id === b.id : a.name === b.name && Math.abs(a.lat - b.lat) < 1e-5 && Math.abs(a.lng - b.lng) < 1e-5));

function loadPlanHistory() {
  try {
    const rows = JSON.parse(localStorage.getItem(PLAN_HISTORY_KEY) || "[]");
    return Array.isArray(rows) ? rows.filter((row) => planPlace(row?.to)).slice(0, PLAN_HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

function savePlanTrip(from, to) {
  const trip = { from: planPlace(from), to: planPlace(to), at: Date.now() };
  if (!trip.to || !trip.to.name) return;
  if (trip.from && !trip.from.name) trip.from = null;
  const next = [trip, ...loadPlanHistory().filter((row) => !(samePlace(row.from, trip.from) && samePlace(row.to, trip.to)))].slice(0, PLAN_HISTORY_MAX);
  try {
    localStorage.setItem(PLAN_HISTORY_KEY, JSON.stringify(next));
  } catch {}
  renderPlanHistory();
}

function renderPlanHistory() {
  const trips = loadPlanHistory();
  planHistoryEl.hidden = !trips.length;
  planHistoryList.replaceChildren();
  for (const trip of trips) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "plan-history-trip";
    const title = document.createElement("strong");
    title.textContent = trip.to.name;
    const detail = document.createElement("small");
    detail.textContent = `Từ ${trip.from ? trip.from.name : "vị trí của tôi"}`;
    button.append(iconSvg("clock"), title, detail);
    button.addEventListener("click", () => {
      plan.from = trip.from;
      plan.to = trip.to;
      planFrom.value = trip.from?.name || "";
      planTo.value = trip.to.name;
      planForm.requestSubmit();
    });
    item.append(button);
    planHistoryList.append(item);
  }
}

// Ô trống được chọn: gợi ý các điểm đã tìm.
function showRecentPlaces(field) {
  const input = field === "from" ? planFrom : planTo;
  if (input.value.trim()) return;
  const places = [];
  for (const trip of loadPlanHistory()) {
    for (const place of [trip.to, trip.from]) {
      if (place && !places.some((known) => samePlace(known, place))) places.push(place);
    }
  }
  if (!places.length) return;
  plan.field = field;
  planSuggest.replaceChildren();
  for (const place of places.slice(0, 6)) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    const title = document.createElement("strong");
    title.textContent = place.name;
    const detail = document.createElement("small");
    detail.textContent = "Đã tìm";
    button.append(title, detail);
    button.addEventListener("click", () => {
      plan[field] = place;
      input.value = place.name;
      planSuggest.hidden = true;
    });
    item.append(button);
    planSuggest.append(item);
  }
  planSuggest.hidden = false;
}

planFrom.addEventListener("focus", () => showRecentPlaces("from"));
planTo.addEventListener("focus", () => showRecentPlaces("to"));
document.querySelector("#plan-history-clear").addEventListener("click", () => {
  localStorage.removeItem(PLAN_HISTORY_KEY);
  renderPlanHistory();
});
renderPlanHistory();

function cleanTowards(name) {
  return String(name || "").replace(/^\([AB]\)\s*/, "").replace(/\s*-\s*Tuyến.*$/, "");
}

planForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  planSuggest.hidden = true;
  planResults.replaceChildren();
  planStatus.classList.remove("error");
  let from = plan.from;
  if (!from && !planFrom.value.trim()) {
    planStatus.textContent = "Đang lấy vị trí của bạn…";
    from = await watchLocation();
    if (!from) {
      planStatus.textContent = "Không lấy được vị trí. Nhập điểm đi.";
      planStatus.classList.add("error");
      return;
    }
  }
  if (!from || !plan.to) {
    planStatus.textContent = !from ? "Chọn điểm đi trong danh sách gợi ý." : "Chọn điểm đến trong danh sách gợi ý.";
    planStatus.classList.add("error");
    return;
  }
  planStatus.textContent = "Đang tìm đường…";
  try {
    const data = await getJson(
      `/api/plan?fromLat=${from.lat}&fromLng=${from.lng}&toLat=${plan.to.lat}&toLng=${plan.to.lng}`
    );
    renderPlan(data, { lat: from.lat, lng: from.lng }, { lat: plan.to.lat, lng: plan.to.lng });
    savePlanTrip(plan.from, plan.to); // điểm đi bỏ trống = vị trí của tôi
  } catch (error) {
    planStatus.textContent = error.message;
    planStatus.classList.add("error");
  }
});

function planClock(ms) {
  const at = new Date(ms);
  return `${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
}

// Dòng chờ xe của một chặng. Chặng sau (đổi tuyến) có giờ bạn ra tới trạm; nếu giờ đó dựa trên
// ước tính (chặng trước chưa theo xe thật) thì không khẳng định "không kịp".
function planWaitText(leg, at) {
  const wait = leg.wait;
  const clock = (seconds) => planClock(at + seconds * 1000);
  const guess = Boolean(wait.reachGuess);
  const reach = wait.reachIn != null ? `Bạn tới trạm ~${clock(wait.reachIn)}${guess ? " (ước tính)" : ""} · ` : "";
  // Lỡ xe trước chỉ trong vài phút mà giờ tới lại là ước tính: chưa chắc đã lỡ.
  const close = guess && wait.missedIn != null && wait.reachIn != null && wait.reachIn - wait.missedIn < 300;
  if (wait.schedule) return `${reach}Theo lịch chạy (chưa có vị trí tàu thật) · tính ~${wait.minutes} phút vào ga và chờ tàu`;
  if (wait.live) {
    const bus = wait.plate ? formatPlate(wait.plate) : leg.route;
    const minutes = wait.minutes < 1 ? "dưới 1" : `~${wait.minutes}`;
    const missed = wait.missedIn == null ? "" : close
      ? ` (xe trước tới ~${clock(wait.missedIn)}, tới sớm thì có thể kịp)`
      : ` (xe trước tới ~${clock(wait.missedIn)}, không kịp)`;
    return `${reach}Xe ${bus} tới trạm ~${clock(wait.busIn)} · chờ ${minutes} phút${missed}`;
  }
  if (wait.missedIn != null) {
    return close
      ? `${reach}Xe gần nhất tới trạm ~${clock(wait.missedIn)}, có thể không kịp · nếu lỡ, tính chờ chuyến sau ~${wait.minutes} phút`
      : `${reach}Xe gần nhất tới trạm ~${clock(wait.missedIn)}, ra không kịp · tính chờ chuyến sau ~${wait.minutes} phút`;
  }
  return `${reach}${wait.reachIn != null ? "Chưa thấy xe tới quanh lúc đó" : "Chưa thấy xe đang tới"} · tính chờ ~${wait.minutes} phút`;
}

function renderPlan(data, start, end) {
  closePlanMap();
  const options = data.options || [];
  const near = data.walkMeters && data.walkMeters < 1200 ? ` Hai điểm chỉ cách ~${formatDistance(data.walkMeters)}, đi bộ khoảng ${data.walkMinutes} phút.` : "";
  const basis = data.live
    ? "Xuất phát ngay: đã cộng thời gian chờ theo xe thật đang chạy."
    : "Thời gian là ước tính.";
  planStatus.textContent = options.length
    ? `${options.length} cách đi.${near} ${basis}`
    : `${data.note || "Không tìm thấy tuyến đi thẳng hoặc đổi một lần."}${near}`;
  for (const option of options) {
    const card = document.createElement("section");
    card.className = "plan-option";
    const head = document.createElement("header");
    const time = document.createElement("strong");
    time.textContent = option.arriveAt
      ? `~${option.minutes} phút · tới ${planClock(option.arriveAt)}`
      : `~${option.minutes} phút`;
    const meta = document.createElement("span");
    meta.textContent = `${option.transfers ? "Đổi tuyến 1 lần" : "Đi thẳng"} · đi bộ ${formatDistance(option.walkMeters)}`;
    const badges = document.createElement("span");
    badges.className = "plan-badges";
    for (const leg of option.legs.filter((l) => l.type === "bus")) {
      const badge = document.createElement("span");
      const metro = leg.mode === "metro";
      badge.className = `route-badge${metro ? " metro" : isVinbusFleet(leg.route) ? " vinbus" : ""}`;
      if (metro) badge.append(iconSvg("train"));
      badge.append(leg.route);
      badges.append(badge);
    }
    head.append(badges, time, meta);
    card.append(head);
    const steps = document.createElement("ol");
    for (const leg of option.legs) {
      if (leg.type === "walk" && leg.meters < 20) continue;
      const step = document.createElement("li");
      if (leg.type === "walk") {
        step.className = "walk";
        step.textContent = `Đi bộ ${formatDistance(leg.meters)} (~${leg.minutes} phút) tới ${leg.to}`;
      } else {
        const metro = leg.mode === "metro";
        step.className = `plan-ride${metro ? " metro" : ""}`;
        const title = document.createElement("strong");
        title.textContent = metro
          ? `Tàu điện ${leg.route} · ${leg.stops} ga · ~${leg.minutes} phút`
          : `Tuyến ${leg.route} · ${leg.stops} trạm · ~${leg.minutes} phút${leg.liveRide ? "" : leg.liveSpeed ? ` (xe đang chạy ~${leg.liveSpeed} km/h)` : ""}`;
        const lines = document.createElement("small");
        lines.textContent = `Lên: ${leg.from.name} → Xuống: ${leg.to.name} · hướng ${cleanTowards(leg.towards)}`;
        let wait = null;
        if (leg.wait) {
          wait = document.createElement("small");
          wait.className = `plan-wait${leg.wait.live ? " live" : ""}`;
          wait.textContent = planWaitText(leg, data.at || Date.now());
        }
        if (metro) {
          step.append(title, lines, ...(wait ? [wait] : []));
          steps.append(step);
          continue;
        }
        const go = document.createElement("button");
        go.type = "button";
        go.className = "chip";
        go.append(iconSvg("clock"), `Xe ${leg.route} sắp tới`);
        go.addEventListener("click", () => {
          selectStop({ id: leg.from.id, name: leg.from.name, street: "", routes: [leg.route], lat: leg.from.lat, lng: leg.from.lng });
          setRouteFilters([leg.route]);
        });
        step.append(title, lines, ...(wait ? [wait] : []), go);
      }
      steps.append(step);
    }
    const show = document.createElement("button");
    show.type = "button";
    show.className = "plan-map-open";
    show.append(iconSvg("map"), "Xem lộ trình trên bản đồ");
    show.addEventListener("click", () => openPlanMap(option, start, end, data.at || Date.now()));
    card.append(steps, show);
    planResults.append(card);
  }
}

// ---- Bản đồ một phương án tìm đường (giống app: mobile/src/PlanMap.js) ----
const PLAN_BUS = "#1d4ed8";
const PLAN_METRO = "#0b6aa2";
const PLAN_WALK = "#475569";
const planMapView = document.querySelector("#plan-map-view");
const planMapSteps = document.querySelector("#plan-map-steps");
const planMapState = {
  map: null,
  baseMapLayer: null,
  layer: null,
  busLayer: null,
  parts: [],
  all: null,
  active: null,
  scrollY: 0,
  option: null,
  at: 0,
  buses: new Map(), // chỉ số chặng → xe đang tới trạm lên (gần nhất trước)
  busTimer: null,
  busTicket: 0,
};
const PLAN_BUS_MS = 15000;
const PLAN_BUS_MAX = 3;

const planValid = (p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng));
const planLatLng = (p) => [Number(p.lat), Number(p.lng)];

// Các đoạn vẽ được: chặng đi bộ nối từ điểm trước tới trạm lên kế tiếp (hoặc điểm đến).
function planPieces(option, start, end) {
  const legs = option.legs || [];
  const out = [];
  let at = planValid(start) ? start : null;
  legs.forEach((leg, index) => {
    if (leg.type === "walk") {
      const next = legs.slice(index + 1).find((item) => item.type === "bus");
      const target = next ? next.from : end;
      if (at && planValid(target) && leg.meters >= 20) {
        out.push({ kind: "walk", leg, index, points: [planLatLng(at), planLatLng(target)] });
      }
      if (planValid(target)) at = target;
      return;
    }
    const points = Array.isArray(leg.path) && leg.path.length > 1
      ? leg.path
      : planValid(leg.from) && planValid(leg.to) ? [planLatLng(leg.from), planLatLng(leg.to)] : null;
    if (points) out.push({ kind: leg.mode === "metro" ? "metro" : "bus", leg, index, points });
    if (planValid(leg.to)) at = leg.to;
  });
  return out;
}

// Khung bao nới ra tối thiểu ~800 m để không phóng quá mức 16 (nền ảnh bị vỡ).
function planBounds(points) {
  const bounds = L.latLngBounds(points);
  const center = bounds.getCenter();
  const half = 0.004;
  return bounds
    .extend([center.lat - half, center.lng - half])
    .extend([center.lat + half, center.lng + half]);
}

function planTag(text, color, off) {
  const html = off
    ? `<span class="plan-tag-dot" style="border-color:${color}"></span><span class="plan-tag-text" style="color:${color};border-color:${color};background:#fff">${escapeHtml(text)}</span>`
    : `<span class="plan-tag-text" style="background:${color};border-color:${color};color:#fff">${escapeHtml(text)}</span><span class="plan-tag-dot" style="border-color:${color}"></span>`;
  // Nhãn trạm lên nằm trên điểm, nhãn trạm xuống nằm dưới (khỏi bị ghim điểm đến che).
  return L.divIcon({
    className: `plan-tag${off ? " off" : ""}`,
    html: `<div>${html}</div>`,
    iconSize: [0, 0],
  });
}

function drawPlanMap() {
  const { layer, parts, active } = planMapState;
  layer.clearLayers();
  for (const part of parts) {
    const dim = active != null && active !== part.index;
    const color = part.kind === "walk" ? PLAN_WALK : part.kind === "metro" ? PLAN_METRO : PLAN_BUS;
    L.polyline(part.points, {
      color,
      weight: part.kind === "walk" ? 3 : 5,
      opacity: dim ? 0.3 : 0.9,
      dashArray: part.kind === "walk" ? "2 7" : null,
      lineCap: "round",
      lineJoin: "round",
    }).addTo(layer);
    if (part.kind === "walk") continue;
    // Có đường thật thì `path` là hình đường, các trạm nằm ở `stopPoints`.
    const stops = part.leg.road ? (Array.isArray(part.leg.stopPoints) ? part.leg.stopPoints : []) : part.points;
    for (const point of stops.slice(1, -1)) {
      L.circleMarker(point, { radius: 3.5, color, weight: 1.5, fillColor: "#fff", fillOpacity: 1, opacity: dim ? 0.4 : 1 }).addTo(layer);
    }
  }
  for (const part of parts) {
    if (part.kind === "walk") continue;
    const { leg } = part;
    const color = part.kind === "metro" ? PLAN_METRO : PLAN_BUS;
    if (planValid(leg.from)) {
      L.marker(planLatLng(leg.from), { icon: planTag(`Lên ${leg.route}`, color, false), zIndexOffset: 500 })
        .bindTooltip(escapeHtml(leg.from.name))
        .addTo(layer);
    }
    if (planValid(leg.to)) {
      L.marker(planLatLng(leg.to), { icon: planTag(`Xuống ${leg.route}`, color, true), zIndexOffset: 400 })
        .bindTooltip(escapeHtml(leg.to.name))
        .addTo(layer);
    }
  }
  const { start, end } = planMapState;
  if (planValid(start)) {
    L.circleMarker(planLatLng(start), { radius: 8, color: "#fff", weight: 3, fillColor: "#1f7a4d", fillOpacity: 1 })
      .bindTooltip("Điểm đi")
      .addTo(layer);
  }
  if (planValid(end)) {
    L.marker(planLatLng(end), {
      icon: L.divIcon({
        className: "plan-end",
        html: '<svg class="icon" aria-hidden="true"><use href="#i-pin" /></svg>',
        iconSize: [30, 30],
        iconAnchor: [15, 29],
      }),
      zIndexOffset: 300,
    })
      .bindTooltip("Điểm đến")
      .addTo(layer);
  }
}

function fitPlanMap() {
  const { map, parts, active, all } = planMapState;
  const part = active == null ? null : parts.find((item) => item.index === active);
  const points = part ? [...part.points] : [...(all || [])];
  if (!points.length) return;
  // Chặng xe: kéo khung tới cả xe gần nhất đang tới trạm lên; cả lộ trình: xe của chặng xe đầu.
  const ride = part || parts.find((item) => item.kind === "bus");
  const next = ride && ride.kind === "bus"
    ? (planMapState.buses.get(ride.index) || []).find((bus) => bus.lat != null)
    : null;
  if (next) points.push([Number(next.lat), Number(next.lng)]);
  map.fitBounds(planBounds(points), { padding: [60, 70], maxZoom: 17, animate: active != null });
}

function planRideLegs(option) {
  return (option.legs || [])
    .map((leg, index) => ({ leg, index }))
    .filter(({ leg }) => leg.type === "bus" && leg.mode !== "metro" && planValid(leg.from));
}

// Xe đang tới trạm lên của từng chặng xe buýt, hỏi lại theo chu kỳ khi bản đồ còn mở.
async function loadPlanBuses() {
  clearTimeout(planMapState.busTimer);
  const ticket = ++planMapState.busTicket;
  const rides = planRideLegs(planMapState.option);
  if (!rides.length) return;
  const results = await Promise.all(
    rides.map(async ({ leg, index }) => {
      const params = new URLSearchParams();
      if (/^\d+$/.test(String(leg.from.id || ""))) params.set("stationId", leg.from.id);
      params.set("lat", leg.from.lat);
      params.set("lng", leg.from.lng);
      const route = String(leg.route).toUpperCase();
      try {
        // Thời gian tới trạm lên lấy từ danh sách xe sắp tới của trạm đó; /api/map chỉ để lấy vị
        // trí theo biển số (giờ ở đó là tới trạm kế của xe, và có cả xe chiều ngược).
        const arrivalsParams = new URLSearchParams(params);
        arrivalsParams.set("routes", route);
        const mapParams = new URLSearchParams(params);
        mapParams.set("fleet", route);
        const [arrivals, map] = await Promise.all([
          getJson(`/api/arrivals?${arrivalsParams.toString()}`),
          getJson(`/api/map?${mapParams.toString()}`).catch(() => ({ buses: [] })),
        ]);
        const where = new Map();
        for (const bus of map.buses || []) {
          if (Number.isFinite(Number(bus.lat)) && Number.isFinite(Number(bus.lng))) where.set(plateKey(bus.plate), bus);
        }
        const soonest = new Map();
        for (const row of arrivals.dt || []) {
          const key = plateKey(row.BienKiemSoat);
          const seconds = Number(row.TimeRemained);
          if (!key || String(row.Fleet || "").toUpperCase() !== route || !Number.isFinite(seconds)) continue;
          if (soonest.has(key) && soonest.get(key).seconds <= seconds) continue;
          const spot = where.get(key);
          soonest.set(key, {
            plate: row.BienKiemSoat,
            fleet: leg.route,
            seconds,
            meters: Number.isFinite(Number(row.PartRemained)) ? Number(row.PartRemained) : null,
            lat: spot ? Number(spot.lat) : null,
            lng: spot ? Number(spot.lng) : null,
            deg: spot ? Number(spot.deg) || 0 : 0,
            stale: Boolean(spot?.stale || spot?.approx),
          });
        }
        const buses = [...soonest.values()].sort((a, b) => a.seconds - b.seconds);
        return [index, buses.slice(0, PLAN_BUS_MAX)];
      } catch {
        return [index, planMapState.buses.get(index) || null]; // lỗi: giữ xe lần trước
      }
    })
  );
  if (ticket !== planMapState.busTicket || planMapView.hidden) return;
  const first = !planMapState.buses.size;
  planMapState.buses = new Map(results);
  drawPlanBuses();
  renderPlanMapSteps(planMapState.option);
  if (first) fitPlanMap();
  planMapState.busTimer = setTimeout(function tick() {
    if (planMapView.hidden) return;
    if (state.view !== "plan" || document.hidden) {
      planMapState.busTimer = setTimeout(tick, PLAN_BUS_MS);
      return;
    }
    loadPlanBuses();
  }, PLAN_BUS_MS);
}

function planBusText(bus) {
  const eta = Number.isFinite(Number(bus.seconds)) ? formatEta(bus.seconds, bus.meters) : "";
  const far = Number.isFinite(Number(bus.meters)) ? formatDistance(bus.meters) : "";
  return [eta, far].filter(Boolean).join(" · ");
}

function drawPlanBuses() {
  const { busLayer, option, active } = planMapState;
  busLayer.clearLayers();
  for (const [index, buses] of planMapState.buses) {
    const leg = option.legs[index];
    const dim = active != null && active !== index;
    (buses || []).filter((bus) => bus.lat != null).forEach((bus, order) => {
      const look = busMarker(bus.fleet || leg.route, Number(bus.deg) || 0, ` dir-go${bus.stale ? " stale" : ""}`);
      const text = planBusText(bus);
      const popup = [
        `<strong>${escapeHtml(formatPlate(bus.plate))}</strong>`,
        `Tuyến ${escapeHtml(leg.route)} tới trạm lên ${escapeHtml(leg.from.name)}`,
        escapeHtml(text),
        bus.stale ? "Vị trí cũ" : "",
      ]
        .filter(Boolean)
        .join("<br>");
      const marker = L.marker([Number(bus.lat), Number(bus.lng)], {
        icon: busIcon(look),
        zIndexOffset: 700 - order,
        opacity: dim ? 0.45 : 1,
      }).bindPopup(popup);
      // Xe gần nhất của chặng: nhãn thời gian luôn hiện.
      if (order === 0 && !dim && text) {
        marker.bindTooltip(escapeHtml(`${leg.route} · ${text}`), { permanent: true, direction: "bottom", offset: [0, 12], className: "plan-bus-eta" });
      }
      marker.addTo(busLayer);
    });
  }
}

// Dòng "xe đang tới" của một chặng xe buýt trong danh sách dưới bản đồ.
function planLiveText(index) {
  if (!planMapState.buses.has(index)) return "Đang tìm xe đang tới trạm lên…";
  const buses = planMapState.buses.get(index);
  if (buses == null) return "Không lấy được vị trí xe lúc này.";
  if (!buses.length) return "Chưa thấy xe đang tới trạm lên.";
  return `Lúc này xe đang tới trạm lên: ${buses.map((bus) => planBusText(bus) || formatPlate(bus.plate)).join(", ")}`;
}

function renderPlanMapSteps(option) {
  planMapSteps.replaceChildren();
  const add = (index, icon, color, text, enabled, notes = []) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = `plan-map-step${planMapState.active === index ? " active" : ""}`;
    button.disabled = !enabled;
    const svg = iconSvg(icon);
    svg.style.color = color;
    const body = document.createElement("span");
    body.append(text);
    for (const note of notes) {
      const small = document.createElement("small");
      small.className = note.className || "";
      small.textContent = note.text;
      body.append(small);
    }
    button.append(svg, body);
    button.addEventListener("click", () => {
      planMapState.active = index;
      drawPlanMap();
      drawPlanBuses();
      fitPlanMap();
      renderPlanMapSteps(option);
    });
    item.append(button);
    planMapSteps.append(item);
  };
  add(null, "route", "var(--ink)", "Cả lộ trình", true);
  (option.legs || []).forEach((leg, index) => {
    if (leg.type === "walk" && leg.meters < 20) return;
    const drawn = planMapState.parts.some((part) => part.index === index);
    if (leg.type === "walk") {
      add(index, "walk", PLAN_WALK, `Đi bộ ${formatDistance(leg.meters)} (~${leg.minutes} phút) tới ${leg.to}`, drawn);
      return;
    }
    const metro = leg.mode === "metro";
    const notes = [];
    // Thời gian chờ lúc tìm đường, rồi xe đang tới (cập nhật theo chu kỳ).
    if (leg.wait) notes.push({ text: planWaitText(leg, planMapState.at), className: leg.wait.live ? "live" : "" });
    if (!metro && planValid(leg.from)) notes.push({ text: planLiveText(index), className: "buses-now" });
    add(
      index,
      metro ? "train" : "bus",
      metro ? PLAN_METRO : PLAN_BUS,
      `${metro ? "Tàu" : "Tuyến"} ${leg.route}: ${leg.from.name} → ${leg.to.name} · ${leg.stops} ${metro ? "ga" : "trạm"}`,
      drawn,
      notes
    );
  });
}

function openPlanMap(option, start, end, at) {
  planMapState.option = option;
  planMapState.at = at || Date.now();
  planMapState.buses = new Map();
  planMapState.scrollY = window.scrollY;
  planMapState.parts = planPieces(option, start, end);
  planMapState.all = planMapState.parts.flatMap((part) => part.points);
  if (planValid(start)) planMapState.all.push(planLatLng(start));
  if (planValid(end)) planMapState.all.push(planLatLng(end));
  planMapState.active = null;
  planMapState.start = start;
  planMapState.end = end;
  const rides = (option.legs || []).filter((leg) => leg.type === "bus");
  document.querySelector("#plan-map-title").textContent =
    `~${option.minutes} phút · ${option.transfers ? "đổi tuyến 1 lần" : "đi thẳng"}`;
  document.querySelector("#plan-map-sub").textContent =
    `${rides.map((leg) => `${leg.mode === "metro" ? "Tàu" : "Tuyến"} ${leg.route}`).join(" → ")} · đi bộ ${formatDistance(option.walkMeters)}`;
  planMapView.closest(".plan-panel").classList.add("showing-map");
  planMapView.hidden = false;
  if (!planMapState.map) {
    planMapState.map = L.map("plan-map", { zoomControl: true }).setView([21.0278, 105.8342], 12);
    planMapState.baseMapLayer = addBaseTiles(planMapState.map);
    planMapState.layer = L.layerGroup().addTo(planMapState.map);
    planMapState.busLayer = L.layerGroup().addTo(planMapState.map);
  }
  planMapState.map.invalidateSize();
  planMapState.busLayer.clearLayers();
  drawPlanMap();
  fitPlanMap();
  renderPlanMapSteps(option);
  planMapView.scrollIntoView({ block: "start" });
  loadPlanBuses();
}

function closePlanMap() {
  clearTimeout(planMapState.busTimer);
  planMapState.busTicket += 1; // bỏ kết quả xe đang hỏi dở
  if (planMapView.hidden) return;
  planMapView.hidden = true;
  planMapView.closest(".plan-panel").classList.remove("showing-map");
  window.scrollTo(0, planMapState.scrollY);
}

document.querySelector("#plan-map-back").addEventListener("click", closePlanMap);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.view === "plan") closePlanMap();
});
window.addEventListener("resize", () => {
  if (!planMapView.hidden && planMapState.map) planMapState.map.invalidateSize();
});

// ---- Link vào thẳng một chức năng (cùng dạng với app, xem mobile/src/links.js) ----
// /stop/36?route=32 · /stop?lat=…&lng=…&name=… · /map?stop=166&route=32 · /plan?from=36&to=21.03,105.78&toName=…
// /search?q=… · /favorites
function linkPlace(value, name) {
  const text = String(value || "").trim();
  if (/^\d{1,8}$/.test(text)) return { id: text, name: name || "" };
  const match = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(text);
  return match ? { id: "", name: name || "Điểm đã chọn", street: "", routes: [], lat: Number(match[1]), lng: Number(match[2]) } : null;
}

async function resolveLinkPlace(place) {
  if (!place?.id) return place;
  try {
    const stop = await getJson(`/api/stop?id=${encodeURIComponent(place.id)}`);
    return { id: stop.id, name: stop.name, street: "", routes: stop.routes || [], lat: stop.lat, lng: stop.lng };
  } catch {
    return null;
  }
}

function readLink() {
  const parts = location.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const params = new URLSearchParams(location.search);
  const routes = routeList(params.get("route") || "").slice(0, 20);
  switch ((parts[0] || "").toLowerCase()) {
    case "stop":
      return {
        screen: "stop",
        stop: parts[1] ? linkPlace(parts[1], params.get("name")) : linkPlace(`${params.get("lat")},${params.get("lng")}`, params.get("name")),
        routes,
      };
    case "map":
      return { screen: "map", routes, stop: linkPlace(params.get("stop"), params.get("name")) };
    case "plan":
      return {
        screen: "plan",
        from: linkPlace(params.get("from"), params.get("fromName")),
        to: linkPlace(params.get("to"), params.get("toName")),
      };
    case "search":
      return { screen: "search", q: (params.get("q") || "").slice(0, 80) };
    case "favorites":
      return { screen: "favorites" };
    default:
      return null;
  }
}

async function openLink(link) {
  if (link.screen === "stop") {
    const stop = await resolveLinkPlace(link.stop);
    if (!stop) {
      statusEl.textContent = "Link không đúng: không tìm thấy điểm dừng này.";
      return;
    }
    selectStop(stop);
    if (link.routes.length) setRouteFilters(link.routes);
    return;
  }
  if (link.screen === "map") {
    const stop = await resolveLinkPlace(link.stop);
    if (stop) selectStop(stop);
    if (link.routes.length) openMapFor(link.routes);
    else showView("map");
    return;
  }
  if (link.screen === "plan") {
    const [from, to] = await Promise.all([resolveLinkPlace(link.from), resolveLinkPlace(link.to)]);
    plan.from = from;
    plan.to = to;
    planFrom.value = from?.name || "";
    planTo.value = to?.name || "";
    showView("plan");
    if (to) planForm.requestSubmit();
    return;
  }
  if (link.screen === "search") {
    queryInput.value = link.q;
    showView("search");
    queryInput.dispatchEvent(new Event("input"));
    return;
  }
  if (link.screen === "favorites") showView("favorites");
}

// Mã tuyến chỉ có chữ số và chữ cái nên để nguyên dấu phẩy cho link dễ đọc: route=32,41.
const routeQuery = (routes) => routes.map(encodeURIComponent).join(",");

function shareLink(stop, routes = []) {
  const base = `${location.origin}/stop`;
  const tail = routes.length ? `route=${routeQuery(routes)}` : "";
  if (stop.id) return `${base}/${encodeURIComponent(stop.id)}${tail ? `?${tail}` : ""}`;
  const params = new URLSearchParams({ lat: stop.lat, lng: stop.lng, name: stop.name || "" });
  return `${base}?${params.toString()}${tail ? `&${tail}` : ""}`;
}

// Bản đồ: điểm đang xem + các tuyến đang hiện (khi đã ẩn bớt).
function mapShareLink(stop, routes = []) {
  const parts = [];
  if (stop?.id) parts.push(`stop=${encodeURIComponent(stop.id)}`);
  else if (Number.isFinite(Number(stop?.lat))) parts.push(`stop=${stop.lat},${stop.lng}`, `name=${encodeURIComponent(stop.name || "")}`);
  if (routes.length) parts.push(`route=${routeQuery(routes)}`);
  return `${location.origin}/map${parts.length ? `?${parts.join("&")}` : ""}`;
}

async function shareUrl(title, url, statusTarget) {
  try {
    if (navigator.share) await navigator.share({ title, url });
    else {
      await navigator.clipboard.writeText(url);
      statusTarget.textContent = "Đã chép link.";
    }
  } catch {
    // Người dùng bỏ chia sẻ.
  }
}

document.querySelector("#share").addEventListener("click", () => {
  if (!state.stop) return;
  const routes = state.routeFilters;
  shareUrl(`${state.stop.name}${routes.length ? ` · tuyến ${routes.join(", ")}` : ""}`, shareLink(state.stop, routes), statusEl);
});

document.querySelector("#map-share").addEventListener("click", () => {
  const fleets = mapFleetNames();
  fleets.delete("—");
  const shown = state.mapHidden.size ? [...fleets].filter((fleet) => fleetShown(fleet)) : [];
  const title = `Xe trên bản đồ${state.stop ? ` · ${state.stop.name}` : ""}${shown.length ? ` · tuyến ${shown.join(", ")}` : ""}`;
  shareUrl(title, mapShareLink(state.stop, shown), document.querySelector("#map-status"));
});

async function boot() {
  const link = readLink();
  const fallback = {
    id: "36",
    name: "Vincom Tower — VinCom Center Bà Triệu",
    street: "Bà Triệu",
    routes: [],
  };
  try {
    const data = await getStatic(`/api/stops?q=${encodeURIComponent("Vincom Tower")}`);
    const match = parseStops(data).find((stop) => stop.id === "36");
    selectStop(match || fallback, { remember: false });
  } catch {
    selectStop(fallback, { remember: false });
  }
  // Mở bằng link thì giữ đúng màn của link, không tự nhảy sang điểm gần nhất.
  if (link) {
    await openLink(link);
    return;
  }
  // Đang đứng gần một điểm dừng: chuyển sang điểm đó (có nút quay lại điểm cũ).
  pickNearestStop();
}

// ---- Nút tải app Android: chỉ hiện khi đã có bản APK trên GitHub Releases ----
async function showAppDownload() {
  try {
    const app = await getJson("/api/app");
    const meta = [app.version && `bản ${app.version}`, app.size && `${Math.round(app.size / 1048576)} MB`].filter(Boolean).join(" · ");
    document.querySelector("#get-app-meta").textContent = meta;
    const link = document.querySelector("#get-app");
    link.title = "Tải file APK rồi mở để cài. Android có thể hỏi cho phép cài app ngoài Play Store.";
    link.setAttribute("aria-label", `Tải app Android${meta ? `, ${meta}` : ""}`);
    link.hidden = false;
  } catch {
    // Chưa có bản để tải: giữ nút ẩn.
  }
}

refreshCommutes();
showAppDownload();

boot();
initAccount();
