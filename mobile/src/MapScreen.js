// Màn Bản đồ: xe đang chạy quanh điểm dừng, đường tuyến, đoạn tắc, điểm dừng lân cận.
// Giống màn bản đồ của web (public/app.js: renderMap, drawBusMarker, drawTraffic, renderAreaStops).
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, BackHandler, Pressable, ScrollView, Share, StyleSheet, Text, View } from "react-native";
import { Camera, GeoJSONSource, Layer, Map as MapView, Marker } from "@maplibre/maplibre-react-native";
import places from "../shared/public/places";
import { live, stopsInBounds } from "./data";
import { serverJson } from "./net";
import { isOpen, onMapMessage, rewatch, setWatches } from "./mapSocket";
import { clock, formatMeters, formatPlate, formatSeconds, sortRoutes } from "./format";
import { colors } from "./theme";
import Icon from "./Icon";
import { mapLink } from "./links";

// "32,41" → ["32","41"] (từ link hoặc màn Xe sắp tới).
const fleetList = (value) => String(value || "").toUpperCase().split(",").map((code) => code.trim()).filter(Boolean);

const REFRESH_MS = 4000; // kiểm tra socket; chỉ tự hỏi nguồn khi socket im lặng
const SOCKET_SILENT_MS = 15000; // server đẩy mỗi ~5 giây
const SOCKET_WAIT_MS = 7000; // mới đăng ký: chờ server trả lời trước khi tự hỏi
const STOPS_MIN_ZOOM = 15;
const FAR_METERS = 30000;
const CACHE_MS = 5 * 60 * 1000;

// Nền Esri xám nhạt (miễn phí, không cần key): đường tuyến và đoạn tắc nổi rõ.
const ESRI = "https://services.arcgisonline.com/ArcGIS/rest/services/Canvas";
export const MAP_STYLE = {
  version: 8,
  sources: {
    base: {
      type: "raster",
      tiles: [`${ESRI}/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`],
      tileSize: 256,
      maxzoom: 16,
      attribution: "Tiles © Esri — Esri, HERE, Garmin, USGS, OpenStreetMap contributors",
    },
    labels: {
      type: "raster",
      tiles: [`${ESRI}/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`],
      tileSize: 256,
      maxzoom: 16,
    },
  },
  layers: [
    { id: "paper", type: "background", paint: { "background-color": "#ecebe6" } },
    { id: "base", type: "raster", source: "base" },
    { id: "labels", type: "raster", source: "labels" },
  ],
};

const TRAFFIC = {
  jam: { color: "#d64545", label: "Tắc" },
  slow: { color: "#f08c00", label: "Chậm" },
};

function directionPaint(direction) {
  return Number(direction) === 1
    ? { line: "#c2410c", label: "Lộ trình về", fill: "#f59e0b", text: "#1c1917", arrow: "#b45309" }
    : { line: "#1d4ed8", label: "Lộ trình đi", fill: "#0ea5e9", text: "#fff", arrow: "#0369a1" };
}
const PASSED = { fill: "#7c3aed", text: "#fff", arrow: "#6d28d9" };

const EMPTY = { type: "FeatureCollection", features: [] };

// Vị trí xe gần nhất theo điểm + tuyến: mở lại bản đồ thì vẽ ngay rồi mới hỏi vị trí mới.
const lastData = new Map();
// Hình lộ trình theo routeId (giữ trong phiên; data.js đã giữ chi tiết tuyến 1 ngày).
const shapes = new Map();
const shapePending = new Set();

function plateKey(plate) {
  return String(plate || "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
}

function stopKey(stop) {
  return stop ? `${stop.id || ""}|${stop.lat}|${stop.lng}` : "";
}

function metersBetween(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}

function compassBearing(lat1, lng1, lat2, lng2) {
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const y = Math.sin(dLng) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// Hướng xe theo đoạn lộ trình gần nhất (GPS deg hay sai khi xe đứng yên).
function headingAlong(points, lat, lng) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const k = Math.cos((lat * Math.PI) / 180);
  const project = (a, b) => [((b * Math.PI) / 180) * 6371000 * k, ((a * Math.PI) / 180) * 6371000];
  const [px, py] = project(lat, lng);
  let best = Infinity;
  let angle = null;
  for (let i = 0; i < points.length - 1; i += 1) {
    const [ax, ay] = project(points[i][0], points[i][1]);
    const [bx, by] = project(points[i + 1][0], points[i + 1][1]);
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy;
    if (length < 1) continue;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length));
    const distance = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (distance < best) {
      best = distance;
      angle = compassBearing(points[i][0], points[i][1], points[i + 1][0], points[i + 1][1]);
    }
  }
  return best <= 300 ? angle : null;
}

const toLngLat = (points) => points.map(([lat, lng]) => [lng, lat]);

function shapePoints(routeId, direction) {
  const shape = shapes.get(String(routeId));
  const side = shape?.directions?.find((item) => Number(item.direction) === Number(direction));
  return side?.points || null;
}

// Gộp vị trí mới với vị trí cũ: xe tạm mất tín hiệu vẫn giữ (mờ) thay vì biến mất.
function mergePositions(previous, data) {
  const next = new Map();
  const seen = new Set();
  for (const bus of data.buses || []) {
    const id = plateKey(bus.plate);
    if (!id || !Number.isFinite(Number(bus.lat)) || !Number.isFinite(Number(bus.lng))) continue;
    next.set(id, { ...bus, stale: Boolean(bus.stale) });
    seen.add(id);
  }
  for (const missed of data.missed || []) {
    const id = plateKey(missed.plate);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const old = previous.get(id);
    if (old) next.set(id, { ...old, stale: true });
  }
  return next;
}

// Không chọn tuyến: các xe gần điểm nhất. Chọn tuyến: hỏi riêng từng tuyến (thêm xe cả tuyến,
// tình trạng tắc đường) rồi gộp lại; tuyến nào lỗi thì bỏ, lỗi hết mới báo lỗi.
async function fetchBuses(stationId, lat, lng, fleets) {
  if (!fleets.length) return live.mapBuses(stationId, lat, lng, "");
  const results = await live.pooled(fleets, 2, (code) => live.mapBuses(stationId, lat, lng, code).catch(() => null));
  const ok = results.filter(Boolean);
  if (!ok.length) throw new Error("Không lấy được vị trí xe.");
  return mergeParts(ok);
}

// Gộp dữ liệu bản đồ của nhiều tuyến (mỗi tuyến một lần hỏi / một lượt theo dõi socket).
function mergeParts(ok) {
  if (ok.length === 1) return { ...ok[0] };
  const buses = new Map();
  const routes = new Map();
  const missed = [];
  for (const part of ok) {
    for (const bus of part.buses || []) {
      const id = plateKey(bus.plate);
      const old = buses.get(id);
      if (!old || Number(bus.meters) < Number(old.meters)) buses.set(id, bus);
    }
    for (const route of part.routes || []) routes.set(`${route.routeId}|${route.direction}`, route);
    missed.push(...(part.missed || []));
  }
  return {
    lat: ok[0].lat,
    lng: ok[0].lng,
    total: buses.size,
    buses: [...buses.values()].sort((a, b) => Number(a.seconds) - Number(b.seconds)),
    routes: [...routes.values()],
    missed,
    traffic: ok.flatMap((part) => part.traffic || []),
  };
}

export default function MapScreen({ stop, focus, onFocusDone, onPickStop, isFavorite, onToggleFavorite }) {
  const camera = useRef(null);
  // Các tuyến đang chọn (mã viết hoa); rỗng = tất cả.
  const [picked, setPicked] = useState(() => fleetList(focus?.fleet));
  const fleet = picked.join(",");
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const shown = useCallback((code) => !pickedSet.size || pickedSet.has(String(code || "").toUpperCase()), [pickedSet]);
  const [positions, setPositions] = useState(() => new Map());
  const [data, setData] = useState(null);
  const [status, setStatus] = useState("");
  const [shapeTick, setShapeTick] = useState(0);
  const [view, setView] = useState(null);
  const [selected, setSelected] = useState(null); // { kind: "bus", id } | { kind: "stop", stop }
  const fitted = useRef("");
  const focusPlate = useRef(plateKey(focus?.plate));
  const busy = useRef(false);
  const ticket = useRef(0);
  const positionsRef = useRef(positions);
  positionsRef.current = positions;

  const lat = Number(stop?.lat);
  const lng = Number(stop?.lng);
  const hasPoint = Number.isFinite(lat) && Number.isFinite(lng);
  const key = `${stopKey(stop)}|${fleet}`;

  // Màn Xe sắp tới chọn một tuyến/xe khác: đổi bộ lọc và xe cần tìm.
  useEffect(() => {
    if (!focus) return;
    setPicked(fleetList(focus.fleet));
    focusPlate.current = plateKey(focus.plate);
    fitted.current = "";
  }, [focus]);

  const apply = useCallback(
    (result, fromCache) => {
      setData(result);
      const merged = mergePositions(positionsRef.current, result);
      if (fromCache) for (const [id, bus] of merged) merged.set(id, { ...bus, stale: true });
      setPositions(merged);
      // Tải hình lộ trình còn thiếu: lấy bản server đã giải mã sẵn (nhẹ), lỗi mới tự hỏi VinBus.
      for (const route of result.routes || []) {
        const id = String(route.routeId);
        if (shapes.has(id) || shapePending.has(id)) continue;
        shapePending.add(id);
        serverJson(`/api/route-shape?routeId=${encodeURIComponent(id)}`, 20000)
          .catch(() => live.routeShape(route.routeId))
          .then((shape) => {
            shapes.set(id, shape);
            setShapeTick((n) => n + 1);
          })
          .catch(() => {})
          .finally(() => shapePending.delete(id));
      }
    },
    []
  );

  // Các lượt theo dõi socket cho điểm + tuyến đang chọn (không chọn tuyến: một lượt "tất cả").
  const watchList = useMemo(() => {
    if (!stop || (!stop.id && !hasPoint)) return [];
    return (picked.length ? picked : [""]).map((code) => ({
      id: `${key}#${code}`,
      stationId: stop.id || undefined,
      lat: hasPoint ? String(lat) : undefined,
      lng: hasPoint ? String(lng) : undefined,
      fleet: code,
    }));
  }, [stop, picked, key, hasPoint, lat, lng]);
  const socket = useRef({ parts: new Map(), lastPush: 0, sentAt: 0 });

  // Dữ liệu server đẩy về qua socket.
  useEffect(() => {
    const ids = new Set(watchList.map((item) => item.id));
    return onMapMessage((message) => {
      if (!ids.has(message.id)) return;
      const state = socket.current;
      if (message.type === "error") {
        if (!positionsRef.current.size) setStatus(message.error || "Không lấy được vị trí xe.");
        return;
      }
      if (message.type !== "map" || !message.data) return;
      state.parts.set(message.id, message.data);
      state.lastPush = Date.now();
      ticket.current += 1; // bỏ kết quả hỏi trực tiếp còn đang chờ
      busy.current = false;
      const parts = watchList.map((item) => state.parts.get(item.id)).filter(Boolean);
      const result = mergeParts(parts);
      result.mapFleet = fleet;
      lastData.set(key, { at: Date.now(), data: result });
      apply(result, false);
      setStatus(`cập nhật ${clock()}`);
    });
  }, [watchList, fleet, key, apply]);

  const load = useCallback(async () => {
    if (!stop || busy.current) return;
    if (!stop.id && !hasPoint) {
      setStatus("Điểm này chưa có tọa độ để vẽ bản đồ.");
      return;
    }
    // Socket đang đẩy đều: không tự hỏi. Mới đăng ký: chờ server trả lời một lúc.
    // Im lặng quá lâu (server đang ngủ, mất mạng…): đăng ký lại và tự hỏi thẳng nguồn lần này.
    const sock = socket.current;
    const now = Date.now();
    if (isOpen() && now - sock.lastPush < SOCKET_SILENT_MS) return;
    if (now - sock.sentAt < SOCKET_WAIT_MS) return;
    if (isOpen()) {
      rewatch();
      sock.sentAt = now;
    }
    busy.current = true;
    const mine = ++ticket.current;
    try {
      const result = await fetchBuses(stop.id || "", hasPoint ? lat : NaN, hasPoint ? lng : NaN, picked);
      if (mine !== ticket.current) return;
      result.mapFleet = fleet;
      lastData.set(key, { at: Date.now(), data: result });
      apply(result, false);
      setStatus(`cập nhật ${clock()}`);
    } catch (error) {
      if (mine !== ticket.current) return;
      setStatus(
        positionsRef.current.size
          ? "Không hỏi được vị trí mới, đang giữ vị trí cũ."
          : error.message || "Không lấy được vị trí xe."
      );
    } finally {
      if (mine === ticket.current) busy.current = false;
    }
  }, [stop, picked, fleet, key, hasPoint, lat, lng, apply]);

  // Đổi điểm: xóa xe cũ.
  useEffect(() => {
    setPositions(new Map());
    setData(null);
    setSelected(null);
    fitted.current = "";
  }, [stop]);

  useEffect(() => {
    busy.current = false;
    ticket.current += 1;
    const cached = lastData.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) {
      apply(cached.data, true);
      setStatus("Đang cập nhật vị trí xe…");
    } else {
      setStatus("Đang tải vị trí xe…");
    }
    const subscribe = () => {
      socket.current = { parts: new Map(), lastPush: 0, sentAt: Date.now() };
      setWatches(watchList);
    };
    subscribe();
    // Bộ hẹn giờ chỉ là lưới an toàn: socket im lặng thì tự hỏi thẳng nguồn.
    let timer = setInterval(load, REFRESH_MS);
    const sub = AppState.addEventListener("change", (state) => {
      clearInterval(timer);
      if (state === "active") {
        subscribe();
        timer = setInterval(load, REFRESH_MS);
      } else {
        setWatches([]); // chạy nền: đóng socket, server ngừng hỏi cho máy này
      }
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [key, load, apply, watchList]);

  // Rời màn Bản đồ: bỏ mọi lượt theo dõi, đóng socket.
  useEffect(() => () => setWatches([]), []);

  // Mỗi lần server đẩy (5 giây) dữ liệu là đối tượng mới nhưng tuyến thường không đổi: chỉ dựng
  // lại đường tuyến khi danh sách tuyến/chiều đổi, khỏi gửi lại cả nghìn điểm xuống bản đồ.
  const routeSig = (data?.routes || [])
    .filter((route) => shown(route.fleet))
    .map((route) => `${route.routeId}|${route.direction}|${route.fleet}`)
    .sort()
    .join(",");
  const routes = useMemo(() => {
    const out = [];
    const seen = new Set();
    for (const route of data?.routes || []) {
      if (!shown(route.fleet)) continue;
      const id = `${route.routeId}|${route.direction}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const points = shapePoints(route.routeId, route.direction);
      if (points && points.length > 1) out.push({ ...route, points });
    }
    return out;
    // Chỉ theo routeSig (không theo data) và shapeTick (hình lộ trình vừa tải xong).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeSig, shapeTick]);

  const buses = useMemo(() => {
    const list = [];
    for (const [id, bus] of positions) {
      if (!shown(bus.fleet)) continue;
      if (hasPoint && metersBetween(lat, lng, Number(bus.lat), Number(bus.lng)) > FAR_METERS) continue;
      const line =
        routes.find((route) => String(route.routeId) === String(bus.routeId) && Number(route.direction) === Number(bus.direction)) ||
        routes.find((route) => route.fleet === bus.fleet);
      const along = line ? headingAlong(line.points, Number(bus.lat), Number(bus.lng)) : null;
      list.push({ ...bus, id, heading: along == null ? Number(bus.deg) || 0 : along });
    }
    return list.sort((a, b) => Number(a.seconds) - Number(b.seconds));
  }, [positions, shown, routes, hasPoint, lat, lng]);

  // Số xe chỉ biết chắc cho các tuyến vừa hỏi (tất cả khi không chọn, hoặc các tuyến đang chọn).
  const fleetCounts = useMemo(() => {
    const counts = new Map();
    for (const code of stop?.routes || []) counts.set(String(code), 0);
    for (const bus of positions.values()) {
      const code = String(bus.fleet || "—");
      counts.set(code, (counts.get(code) || 0) + 1);
    }
    return sortRoutes([...counts.keys()]).map((code) => ({
      code,
      count: shown(code) ? counts.get(code) : null,
    }));
  }, [stop, positions, shown]);

  const trafficNow = data && picked.length && data.mapFleet === fleet ? data.traffic : null;
  // Đoạn tắc cũng chỉ dựng lại khi thật sự đổi.
  const trafficSig = trafficNow ? JSON.stringify(trafficNow) : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const traffic = useMemo(() => trafficNow, [trafficSig]);

  const routeShapes = useMemo(
    () => ({
      type: "FeatureCollection",
      features: routes.map((route) => ({
        type: "Feature",
        properties: { color: directionPaint(route.direction).line },
        geometry: { type: "LineString", coordinates: toLngLat(route.points) },
      })),
    }),
    [routes]
  );

  const { trafficShapes, jams, slows } = useMemo(() => {
    const features = [];
    let jam = 0;
    let slow = 0;
    for (const dir of traffic || []) {
      for (const segment of dir.segments || []) {
        if (!TRAFFIC[segment.level] || !Array.isArray(segment.points) || segment.points.length < 2) continue;
        if (segment.level === "jam") jam += 1;
        else slow += 1;
        features.push({
          type: "Feature",
          properties: { color: TRAFFIC[segment.level].color },
          geometry: { type: "LineString", coordinates: toLngLat(segment.points) },
        });
      }
    }
    return { trafficShapes: { type: "FeatureCollection", features }, jams: jam, slows: slow };
  }, [traffic]);

  // Điểm dừng lân cận (dữ liệu trong máy) khi phóng to đủ gần.
  const areaStops = useMemo(() => {
    if (!view || view.zoom < STOPS_MIN_ZOOM) return [];
    return stopsInBounds(view.bounds, picked).filter(
      (item) => !(stop && ((stop.id && item.id === stop.id) || metersBetween(lat, lng, item.lat, item.lng) < 10))
    );
  }, [view, picked, stop, lat, lng]);

  const stopShapes = useMemo(
    () => ({
      type: "FeatureCollection",
      features: areaStops.map((item, i) => ({
        type: "Feature",
        properties: { i, vinbus: item.routes.length > 0 && item.routes.every(places.isVinbusRoute) },
        geometry: { type: "Point", coordinates: [item.lng, item.lat] },
      })),
    }),
    [areaStops]
  );

  const here = useMemo(
    () =>
      hasPoint
        ? { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [lng, lat] } }] }
        : EMPTY,
    [hasPoint, lat, lng]
  );

  // Căn khung một lần cho mỗi điểm/tuyến; xe được chọn từ Xe sắp tới thì đưa bản đồ tới xe.
  useEffect(() => {
    if (!data || data.mapFleet !== fleet || !camera.current) return;
    if (focusPlate.current) {
      const bus = buses.find((item) => item.id === focusPlate.current);
      if (bus) {
        camera.current.easeTo({ center: [Number(bus.lng), Number(bus.lat)], zoom: 16, duration: 400 });
        setSelected({ kind: "bus", id: bus.id });
        focusPlate.current = "";
        fitted.current = key;
        onFocusDone?.();
        return;
      }
      if (!busy.current) {
        setStatus(`Xe ${formatPlate(focusPlate.current)} chưa có vị trí GPS, đang hiện cả tuyến.`);
        focusPlate.current = "";
        onFocusDone?.();
      }
    }
    if (fitted.current === key) return;
    const points = [];
    if (hasPoint) points.push([lng, lat]);
    for (const bus of buses) points.push([Number(bus.lng), Number(bus.lat)]);
    if (!points.length) return;
    fitted.current = key;
    const lngs = points.map((p) => p[0]);
    const lats = points.map((p) => p[1]);
    const bounds = [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)];
    if (bounds[2] - bounds[0] < 0.004 && bounds[3] - bounds[1] < 0.004) {
      camera.current.easeTo({ center: [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2], zoom: 15, duration: 300 });
    } else {
      camera.current.fitBounds(bounds, { padding: { top: 60, right: 40, bottom: 60, left: 40 }, duration: 300 });
    }
  }, [data, buses, fleet, key, hasPoint, lat, lng, onFocusDone]);

  // Bấm chip để bật/tắt từng tuyến; "Tất cả" bỏ chọn hết.
  const pickFleet = (code) => {
    const want = String(code || "").toUpperCase();
    setPicked((current) =>
      !want ? [] : current.includes(want) ? current.filter((item) => item !== want) : [...current, want].sort((a, b) => a.localeCompare(b, "vi", { numeric: true }))
    );
    setSelected(null);
    fitted.current = "";
  };

  const onRegion = useCallback((event) => {
    const { zoom, bounds } = event.nativeEvent || {};
    if (Number.isFinite(zoom) && Array.isArray(bounds)) setView({ zoom, bounds });
  }, []);

  // Bấm xe/điểm dừng có thể lan lên bản đồ: bỏ qua lần bấm bản đồ ngay sau đó.
  const pressedAt = useRef(0);
  const select = useCallback((next) => {
    pressedAt.current = Date.now();
    setSelected(next);
  }, []);

  // Đang mở thẻ xe/điểm dừng: nút Back đóng thẻ trước (listener đăng ký sau được gọi trước).
  useEffect(() => {
    if (!selected) return undefined;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setSelected(null);
      return true;
    });
    return () => sub.remove();
  }, [selected]);

  const selectBus = useCallback((id) => select({ kind: "bus", id }), [select]);

  const onStopPress = useCallback(
    (event) => {
      event.stopPropagation?.();
      const feature = event.nativeEvent?.features?.[0];
      const item = feature ? areaStops[Number(feature.properties?.i)] : null;
      if (item) select({ kind: "stop", stop: item });
    },
    [areaStops, select]
  );

  const onMapPress = useCallback(() => {
    if (Date.now() - pressedAt.current > 400) setSelected(null);
  }, []);

  if (!stop) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyText}>Hãy chọn một điểm dừng để xem xe trên bản đồ.</Text>
      </View>
    );
  }

  const stale = buses.filter((bus) => bus.stale).length;
  const passed = buses.filter((bus) => bus.passed).length;
  const total = Number(data?.total) || positions.size;
  const summary = !data
    ? status
    : !hasPoint && !buses.length
      ? "Điểm này chưa có tọa độ để vẽ bản đồ."
      : !buses.length
        ? `Chưa có xe GPS gần điểm này · ${status}`
        : [
            !picked.length && total > buses.length ? `${buses.length}/${total} xe gần nhất` : `${buses.length} xe`,
            passed ? `${passed} đã qua điểm` : "",
            jams ? `${jams} đoạn tắc` : "",
            slows ? `${slows} đoạn chậm` : "",
            stale ? `giữ ${stale} vị trí cũ` : "",
            status,
          ]
            .filter(Boolean)
            .join(" · ");

  const selectedBus = selected?.kind === "bus" ? buses.find((bus) => bus.id === selected.id) : null;
  const stopSaved = Boolean(isFavorite?.(stop));
  // Tuyến đang chọn trên bản đồ mà điểm đó có (điểm không rõ tuyến thì giữ nguyên).
  const pickFor = (target) => {
    const served = new Set((target?.routes || []).map((code) => String(code).toUpperCase()));
    return served.size ? picked.filter((code) => served.has(code.toUpperCase())) : picked;
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.top}>
        <View style={styles.titleRow}>
          <Text style={[styles.title, { flex: 1 }]} numberOfLines={1}>
            {stop.name}
          </Text>
          <Pressable
            onPress={() =>
              Share.share({
                message: `Xe trên bản đồ · ${stop.name}${picked.length ? ` · tuyến ${picked.join(", ")}` : ""}\n${mapLink(stop, picked)}`,
              }).catch(() => {})
            }
            style={styles.shareButton}
            hitSlop={6}
            accessibilityLabel="Chia sẻ link bản đồ này"
          >
            <Icon name="share" size={18} color={colors.ink} />
          </Pressable>
          {onToggleFavorite ? (
            <Pressable
              onPress={() => onToggleFavorite(stop, picked)}
              style={[styles.shareButton, stopSaved && styles.saveOn]}
              hitSlop={6}
              accessibilityLabel={stopSaved ? "Bỏ lưu điểm" : picked.length ? `Lưu điểm kèm tuyến ${picked.join(", ")}` : "Lưu điểm"}
            >
              <Icon name="star" size={18} color={stopSaved ? "#b7791f" : colors.ink} filled={stopSaved} />
            </Pressable>
          ) : null}
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips}>
          <FleetChip label="Tất cả" active={!picked.length} onPress={() => pickFleet("")} />
          {fleetCounts.map(({ code, count }) => (
            <FleetChip
              key={code}
              label={count == null ? code : `${code} · ${count}`}
              active={pickedSet.has(code.toUpperCase())}
              onPress={() => pickFleet(code)}
            />
          ))}
        </ScrollView>
        <Text style={styles.status} numberOfLines={2}>
          {summary}
        </Text>
      </View>
      <View style={styles.mapBox}>
        <MapView
          style={styles.map}
          mapStyle={MAP_STYLE}
          attribution
          attributionPosition={{ bottom: 6, right: 6 }}
          logo={false}
          compass
          onRegionDidChange={onRegion}
          onPress={onMapPress}
        >
          <Camera
            ref={camera}
            initialViewState={hasPoint ? { center: [lng, lat], zoom: 15 } : { center: [105.8342, 21.0278], zoom: 12 }}
            minZoom={9}
            maxZoom={19}
          />
          <GeoJSONSource id="routes" data={routeShapes}>
            <Layer
              id="route-lines"
              type="line"
              source="routes"
              layout={{ "line-cap": "round", "line-join": "round" }}
              paint={{ "line-color": ["get", "color"], "line-width": 2.5, "line-opacity": 0.9 }}
            />
          </GeoJSONSource>
          <GeoJSONSource id="traffic" data={trafficShapes}>
            <Layer
              id="traffic-lines"
              type="line"
              source="traffic"
              layout={{ "line-cap": "round", "line-join": "round" }}
              paint={{ "line-color": ["get", "color"], "line-width": 6, "line-opacity": 0.75 }}
            />
          </GeoJSONSource>
          <GeoJSONSource id="area-stops" data={stopShapes} onPress={onStopPress}>
            <Layer
              id="area-stop-dots"
              type="circle"
              source="area-stops"
              paint={{
                "circle-radius": 6,
                "circle-color": "#ffffff",
                "circle-stroke-width": 2,
                "circle-stroke-color": ["case", ["get", "vinbus"], "#1f7a4d", "#334155"],
              }}
            />
          </GeoJSONSource>
          <GeoJSONSource id="here" data={here}>
            <Layer
              id="here-dot"
              type="circle"
              source="here"
              paint={{
                "circle-radius": 8,
                "circle-color": colors.yellow,
                "circle-stroke-width": 3,
                "circle-stroke-color": "#1f7a4d",
              }}
            />
          </GeoJSONSource>
          {buses.map((bus) => (
            <BusMarker
              key={bus.id}
              id={bus.id}
              lat={Number(bus.lat)}
              lng={Number(bus.lng)}
              heading={Math.round(Number(bus.heading) || 0)}
              fleet={String(bus.fleet || "—")}
              direction={Number(bus.direction)}
              passed={Boolean(bus.passed)}
              stale={Boolean(bus.stale)}
              focused={selectedBus?.id === bus.id}
              onSelect={selectBus}
            />
          ))}
        </MapView>
        {selectedBus ? <BusCard bus={selectedBus} onClose={() => setSelected(null)} /> : null}
        {selected?.kind === "stop" ? (
          <StopCard
            stop={selected.stop}
            saved={Boolean(isFavorite?.(selected.stop))}
            pick={pickFor(selected.stop)}
            onSave={onToggleFavorite ? () => onToggleFavorite(selected.stop, pickFor(selected.stop)) : null}
            onClose={() => setSelected(null)}
            onPick={() => {
              setSelected(null);
              onPickStop?.(selected.stop);
            }}
          />
        ) : null}
      </View>
    </View>
  );
}

function FleetChip({ label, active, onPress }) {
  return (
    <Pressable onPress={onPress} style={[styles.chip, active && styles.chipActive]}>
      <Text style={[styles.chipText, active && styles.chipTextActive]}>{label}</Text>
    </Pressable>
  );
}

// Một xe trên bản đồ. Chỉ nhận giá trị đơn giản nên memo bỏ qua được các xe không đổi
// (mỗi lần server đẩy, chỉ xe nào đổi vị trí/hướng mới vẽ lại).
const BusMarker = memo(function BusMarker({ id, lat, lng, heading, fleet, direction, passed, stale, focused, onSelect }) {
  return (
    <Marker
      id={`bus-${id}`}
      lngLat={[lng, lat]}
      anchor="center"
      onPress={(event) => {
        event?.stopPropagation?.();
        onSelect(id);
      }}
    >
      <BusPin bus={{ heading, fleet, direction, passed, stale }} focused={focused} />
    </Marker>
  );
});

// Nhãn tuyến hình viên thuốc + mũi tên chỉ hướng chạy nằm sát viền nhãn.
function BusPin({ bus, focused }) {
  const label = String(bus.fleet || "—");
  const width = Math.max(26, Math.round(label.length * 6.5 + 12));
  const height = 20;
  const pad = 13;
  const boxW = width + pad * 2;
  const boxH = height + pad * 2;
  const rad = (Number(bus.heading) * Math.PI) / 180;
  const dirX = Math.sin(rad);
  const dirY = -Math.cos(rad);
  const a = width / 2;
  const b = height / 2;
  const reach = 1 / Math.sqrt((dirX * dirX) / (a * a) + (dirY * dirY) / (b * b));
  const arrowAt = reach + 5;
  const paint = bus.passed ? PASSED : directionPaint(bus.direction);
  return (
    <View style={{ width: boxW, height: boxH, opacity: bus.stale ? 0.55 : 1 }}>
      <Text
        style={[
          styles.arrow,
          {
            color: paint.arrow,
            left: boxW / 2 + arrowAt * dirX - 6,
            top: boxH / 2 + arrowAt * dirY - 7,
            transform: [{ rotate: `${Number(bus.heading) || 0}deg` }],
          },
        ]}
      >
        ▲
      </Text>
      <View
        style={[
          styles.pin,
          { left: pad, top: pad, width, height, backgroundColor: paint.fill },
          focused && styles.pinFocused,
        ]}
      >
        <Text style={[styles.pinText, { color: paint.text }]} numberOfLines={1}>
          {label}
        </Text>
      </View>
    </View>
  );
}

function BusCard({ bus, onClose }) {
  const paint = directionPaint(bus.direction);
  const eta = Number.isFinite(Number(bus.seconds)) ? formatSeconds(bus.seconds) : "";
  const where = [
    bus.passed ? "Đã đi qua điểm" : paint.label,
    bus.passed && eta === "Đang tới" ? "" : eta,
    formatMeters(bus.meters),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <View style={styles.card}>
      <View style={{ flex: 1 }}>
        <Text style={styles.cardTitle}>
          {bus.fleet} · {formatPlate(bus.plate)}
        </Text>
        {bus.name ? (
          <Text style={styles.cardText} numberOfLines={2}>
            {bus.name}
          </Text>
        ) : null}
        <Text style={styles.cardText}>{where}</Text>
        {bus.stale ? <Text style={styles.cardNote}>Vị trí cũ</Text> : null}
        {!bus.stale && bus.approx ? <Text style={styles.cardNote}>Vị trí ước theo điểm dừng</Text> : null}
        {!bus.stale && bus.speed ? <Text style={styles.cardNote}>{bus.speed} km/h</Text> : null}
      </View>
      <Pressable onPress={onClose} style={styles.close} accessibilityLabel="Đóng">
        <Icon name="close" size={18} color={colors.muted} />
      </Pressable>
    </View>
  );
}

function StopCard({ stop, saved, pick, onSave, onPick, onClose }) {
  return (
    <View style={styles.card}>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={styles.cardTitle}>{stop.name}</Text>
        <Text style={styles.cardText} numberOfLines={2}>
          Tuyến {sortRoutes(stop.routes || []).join(", ") || "—"}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <Pressable onPress={onPick} style={[styles.cardButton, { flexDirection: "row", alignItems: "center", gap: 6 }]}>
            <Icon name="clock" size={15} color="#fff" />
            <Text style={styles.cardButtonText}>Xem xe tại điểm này</Text>
          </Pressable>
          {onSave ? (
            <Pressable
              onPress={onSave}
              style={[styles.cardButtonAlt, saved && styles.saveOn]}
              accessibilityLabel={saved ? "Bỏ lưu điểm" : "Lưu điểm"}
            >
              <Icon name="star" size={15} color={saved ? "#b7791f" : colors.ink} filled={saved} />
              <Text style={styles.cardButtonAltText} numberOfLines={1}>
                {saved ? "Đã lưu" : pick?.length ? `Lưu · tuyến ${pick.join(", ")}` : "Lưu điểm"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      <Pressable onPress={onClose} style={styles.close} accessibilityLabel="Đóng">
        <Icon name="close" size={18} color={colors.muted} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  top: { paddingHorizontal: 12, paddingBottom: 8, gap: 6 },
  title: { fontSize: 16, fontWeight: "800", color: colors.ink },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  shareButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: "#fff",
    alignItems: "center",
    justifyContent: "center",
  },
  chips: { flexGrow: 0 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.line,
    marginRight: 6,
    backgroundColor: colors.card,
  },
  chipActive: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 13, fontWeight: "700", color: colors.ink },
  chipTextActive: { color: "#fff" },
  status: { fontSize: 12, color: colors.muted },
  mapBox: { flex: 1, borderTopWidth: 1, borderColor: colors.line },
  map: { flex: 1 },
  pin: {
    position: "absolute",
    borderRadius: 999,
    borderWidth: 1.5,
    borderColor: "#fff",
    alignItems: "center",
    justifyContent: "center",
    elevation: 3,
  },
  pinFocused: { borderColor: colors.ink, borderWidth: 2.5, transform: [{ scale: 1.15 }] },
  pinText: { fontSize: 10, fontWeight: "800", includeFontPadding: false },
  arrow: {
    position: "absolute",
    width: 12,
    height: 14,
    fontSize: 11,
    lineHeight: 14,
    textAlign: "center",
    textShadowColor: "#fff",
    textShadowRadius: 3,
  },
  card: {
    position: "absolute",
    left: 10,
    right: 10,
    bottom: 10,
    flexDirection: "row",
    gap: 8,
    backgroundColor: colors.card,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.line,
    padding: 12,
    elevation: 4,
  },
  cardTitle: { fontSize: 16, fontWeight: "800", color: colors.ink },
  cardText: { fontSize: 13, color: colors.ink },
  cardNote: { fontSize: 12, color: colors.muted },
  cardButton: {
    alignSelf: "flex-start",
    marginTop: 6,
    backgroundColor: colors.ink,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 10,
  },
  cardButtonText: { color: "#fff", fontWeight: "700" },
  cardButtonAlt: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    marginTop: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.card,
  },
  cardButtonAltText: { color: colors.ink, fontWeight: "700", flexShrink: 1 },
  saveOn: { backgroundColor: colors.yellowSoft, borderColor: colors.yellow },
  close: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  closeText: { fontSize: 16, color: colors.muted },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  emptyText: { fontSize: 15, color: colors.muted, textAlign: "center" },
});
