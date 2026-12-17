// Bản đồ một phương án tìm đường: đoạn đi bộ (nét đứt), chặng xe/tàu theo các trạm dọc đường,
// điểm đi, điểm đến, trạm lên/xuống. Bấm một chặng ở thẻ dưới để phóng tới chặng đó.
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState, BackHandler, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Camera, GeoJSONSource, Layer, Map as MapView, Marker } from "@maplibre/maplibre-react-native";
import { MAP_STYLE } from "./MapScreen";
import { fetchArrivals } from "./arrivals";
import { live } from "./data";
import { serverJson } from "./net";
import { formatMeters, formatPlate, formatSeconds } from "./format";
import { colors } from "./theme";
import Icon from "./Icon";

const BUS_COLOR = "#1d4ed8";
const METRO_COLOR = "#0b6aa2";
const WALK_COLOR = "#475569";
const FIT_PADDING = { top: 60, right: 80, bottom: 60, left: 80 };

const valid = (p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng));
const lngLat = (p) => [Number(p.lng), Number(p.lat)];

// Các đoạn vẽ được của phương án: chặng đi bộ nối từ điểm trước tới điểm sau.
function pieces(option, start, end) {
  const legs = option.legs || [];
  const out = [];
  let at = valid(start) ? start : null;
  legs.forEach((leg, i) => {
    if (leg.type === "walk") {
      const next = legs.slice(i + 1).find((item) => item.type === "bus");
      const target = next ? next.from : end;
      if (at && valid(target) && leg.meters >= 20) {
        out.push({ kind: "walk", leg, index: i, coords: [lngLat(at), lngLat(target)] });
      }
      at = valid(target) ? target : at;
      return;
    }
    const path = Array.isArray(leg.path) && leg.path.length > 1
      ? leg.path.map(([lat, lng]) => [lng, lat])
      : valid(leg.from) && valid(leg.to) ? [lngLat(leg.from), lngLat(leg.to)] : null;
    if (path) out.push({ kind: leg.mode === "metro" ? "metro" : "bus", leg, index: i, coords: path });
    at = valid(leg.to) ? leg.to : at;
  });
  return out;
}

// Khung bao các điểm, nới ra tối thiểu ~800 m để không phóng quá mức 16 (nền ảnh bị vỡ).
const MIN_SPAN = 0.008;
function boundsOf(coords) {
  const lngs = coords.map((c) => c[0]);
  const lats = coords.map((c) => c[1]);
  const box = [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)];
  for (const [lo, hi] of [[0, 2], [1, 3]]) {
    const grow = MIN_SPAN - (box[hi] - box[lo]);
    if (grow > 0) {
      box[lo] -= grow / 2;
      box[hi] += grow / 2;
    }
  }
  return box;
}

const BUS_REFRESH_MS = 15000;
const BUS_MAX = 3;
const plateKey = (plate) => String(plate || "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();

// Xe đang tới trạm lên của một chặng: giờ tới lấy từ danh sách xe sắp tới của trạm đó, vị trí
// lấy từ dữ liệu bản đồ theo biển số (giờ ở đó là tới trạm kế của xe, có cả xe chiều ngược).
function legStop(leg) {
  return { id: /^\d+$/.test(String(leg.from.id || "")) ? String(leg.from.id) : "", lat: leg.from.lat, lng: leg.from.lng };
}

// Vị trí xe của tuyến quanh trạm lên, theo biển số: hỏi server trước (nhanh, chỉ một tuyến),
// lỗi mới tự hỏi nguồn.
async function positionsFor(leg) {
  const route = String(leg.route).toUpperCase();
  const stop = legStop(leg);
  const query = `${stop.id ? `stationId=${stop.id}&` : ""}lat=${stop.lat}&lng=${stop.lng}&fleet=${encodeURIComponent(route)}`;
  const map = await serverJson(`/api/map?${query}`, 15000).catch(() =>
    live.mapBuses(stop.id, Number(stop.lat), Number(stop.lng), route).catch(() => ({ buses: [] }))
  );
  const where = new Map();
  for (const bus of map?.buses || []) {
    if (Number.isFinite(Number(bus.lat)) && Number.isFinite(Number(bus.lng))) where.set(plateKey(bus.plate), bus);
  }
  return where;
}

function placeBuses(list, where) {
  return list.map((bus) => {
    const spot = where.get(plateKey(bus.plate));
    return spot
      ? { ...bus, lat: Number(spot.lat), lng: Number(spot.lng), stale: Boolean(spot.stale || spot.approx) }
      : bus;
  });
}

async function busesFor(leg, where = new Map()) {
  const route = String(leg.route).toUpperCase();
  const arrivals = await fetchArrivals(legStop(leg), [route]);
  const soonest = new Map();
  for (const row of arrivals?.dt || []) {
    const key = plateKey(row.BienKiemSoat);
    const seconds = Number(row.TimeRemained);
    if (!key || String(row.Fleet || "").toUpperCase() !== route || !Number.isFinite(seconds)) continue;
    if (soonest.has(key) && soonest.get(key).seconds <= seconds) continue;
    const spot = where.get(key);
    soonest.set(key, {
      plate: row.BienKiemSoat,
      seconds,
      meters: Number.isFinite(Number(row.PartRemained)) ? Number(row.PartRemained) : null,
      lat: spot ? Number(spot.lat) : null,
      lng: spot ? Number(spot.lng) : null,
      stale: Boolean(spot?.stale || spot?.approx),
    });
  }
  return [...soonest.values()].sort((a, b) => a.seconds - b.seconds).slice(0, BUS_MAX);
}

function busText(bus) {
  return [formatSeconds(bus.seconds), formatMeters(bus.meters)].filter(Boolean).join(" · ");
}

// Hỏi xe đang tới cho mọi chặng xe buýt, lặp lại khi bản đồ còn mở và app đang ở trước.
function useLegBuses(option) {
  const [buses, setBuses] = useState(() => new Map()); // chỉ số chặng → xe (null = lỗi)
  useEffect(() => {
    const rides = (option.legs || [])
      .map((leg, index) => ({ leg, index }))
      .filter(({ leg }) => leg.type === "bus" && leg.mode !== "metro" && valid(leg.from));
    if (!rides.length) return undefined;
    let alive = true;
    let timer = null;
    let foreground = AppState.currentState === "active";
    // Giờ tới hiện ngay (giữ vị trí cũ của cùng xe), vị trí mới gắn vào khi hỏi xong.
    const load = async () => {
      clearTimeout(timer);
      const spots = rides.map(({ leg }) => positionsFor(leg).catch(() => new Map()));
      const results = await Promise.all(
        rides.map(({ leg, index }) => busesFor(leg).then((list) => [index, list], () => [index, null]))
      );
      if (!alive) return;
      setBuses((previous) =>
        new Map(
          results.map(([index, list]) => {
            const old = previous.get(index);
            if (!list) return [index, old ?? null];
            const kept = new Map((old || []).filter((bus) => bus.lat != null).map((bus) => [plateKey(bus.plate), bus]));
            return [index, placeBuses(list, kept)];
          })
        )
      );
      const wheres = await Promise.all(spots);
      if (!alive) return;
      setBuses((previous) =>
        new Map(
          [...previous].map(([index, list]) => {
            const at = rides.findIndex((ride) => ride.index === index);
            return [index, list && at >= 0 ? placeBuses(list, wheres[at]) : list];
          })
        )
      );
      if (foreground) timer = setTimeout(load, BUS_REFRESH_MS);
    };
    load();
    const sub = AppState.addEventListener("change", (next) => {
      const was = foreground;
      foreground = next === "active";
      if (foreground && !was) load();
      if (!foreground) clearTimeout(timer);
    });
    return () => {
      alive = false;
      clearTimeout(timer);
      sub.remove();
    };
  }, [option]);
  return buses;
}

function liveText(buses, index) {
  if (!buses.has(index)) return "Đang tìm xe đang tới trạm lên…";
  const list = buses.get(index);
  if (list == null) return "Không lấy được vị trí xe lúc này.";
  if (!list.length) return "Chưa thấy xe đang tới trạm lên.";
  return `Lúc này xe đang tới trạm lên: ${list.map((bus) => busText(bus) || formatPlate(bus.plate)).join(", ")}`;
}

export default function PlanMap({ option, start, end, waitOf, onClose }) {
  const camera = useRef(null);
  const [active, setActive] = useState(null); // chỉ số chặng đang xem; null = cả lộ trình
  const [ready, setReady] = useState(false);
  const parts = useMemo(() => pieces(option, start, end), [option, start, end]);
  const buses = useLegBuses(option);

  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [onClose]);

  const lines = useMemo(
    () => ({
      type: "FeatureCollection",
      features: parts.map((part) => ({
        type: "Feature",
        properties: {
          kind: part.kind,
          color: part.kind === "walk" ? WALK_COLOR : part.kind === "metro" ? METRO_COLOR : BUS_COLOR,
          dim: active != null && active !== part.index,
        },
        geometry: { type: "LineString", coordinates: part.coords },
      })),
    }),
    [parts, active]
  );

  // Các trạm dọc chặng xe (chấm nhỏ), trạm lên/xuống vẽ riêng bằng nhãn.
  const dots = useMemo(
    () => ({
      type: "FeatureCollection",
      features: parts
        .filter((part) => part.kind !== "walk")
        .flatMap((part) =>
          // Có đường thật thì `path` là hình đường, trạm nằm ở `stopPoints`.
          (part.leg.road
            ? (Array.isArray(part.leg.stopPoints) ? part.leg.stopPoints.map(([lat, lng]) => [lng, lat]) : [])
            : part.coords
          ).slice(1, -1).map((coord) => ({
            type: "Feature",
            properties: { color: part.kind === "metro" ? METRO_COLOR : BUS_COLOR },
            geometry: { type: "Point", coordinates: coord },
          }))
        ),
    }),
    [parts]
  );

  const busLegs = (option.legs || []).map((leg, index) => ({ leg, index })).filter(({ leg }) => leg.type === "bus");
  const allCoords = useMemo(() => {
    const coords = parts.flatMap((part) => part.coords);
    if (valid(start)) coords.push(lngLat(start));
    if (valid(end)) coords.push(lngLat(end));
    return coords;
  }, [parts, start, end]);

  // Căn khung: cả lộ trình, hoặc chặng đang chọn (chỉ sau khi bản đồ tải xong; lần đầu đã
  // căn bằng initialViewState).
  // Chặng xe: kéo khung tới cả xe gần nhất đang tới trạm lên (căn lại khi xe xuất hiện lần đầu,
  // không căn lại mỗi lần cập nhật vị trí).
  // Cả lộ trình: kéo tới xe gần nhất của chặng xe đầu tiên.
  const firstRide = parts.find((part) => part.kind === "bus");
  const focus = active == null ? firstRide?.index : active;
  const activeBus = focus == null ? null : (buses.get(focus) || []).find((bus) => bus.lat != null);
  const activeBusRef = useRef(null);
  activeBusRef.current = activeBus;
  const hasActiveBus = Boolean(activeBus);
  useEffect(() => {
    const part = active == null ? null : parts.find((item) => item.index === active);
    const coords = part ? [...part.coords] : [...allCoords];
    const bus = !part || part.kind === "bus" ? activeBusRef.current : null;
    if (bus) coords.push([bus.lng, bus.lat]);
    if (!ready || !coords.length || !camera.current) return;
    const timer = setTimeout(() => {
      camera.current?.fitBounds(boundsOf(coords), { padding: FIT_PADDING, duration: 300 });
    }, 50);
    return () => clearTimeout(timer);
  }, [ready, active, parts, allCoords, hasActiveBus]);

  const initialView = useMemo(() => {
    if (!allCoords.length) return { center: [105.8342, 21.0278], zoom: 12 };
    return { bounds: boundsOf(allCoords), padding: FIT_PADDING };
    // Chỉ lần mở đầu.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <View style={styles.wrap}>
      <View style={styles.top}>
        <Pressable onPress={onClose} style={styles.round} hitSlop={6} accessibilityLabel="Quay lại kết quả tìm đường">
          <Icon name="back" size={20} color={colors.ink} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={styles.title} numberOfLines={1}>
            ~{option.minutes} phút · {option.transfers ? "đổi tuyến 1 lần" : "đi thẳng"}
          </Text>
          <Text style={styles.muted} numberOfLines={1}>
            {busLegs.map(({ leg }) => (leg.mode === "metro" ? `Tàu ${leg.route}` : `Tuyến ${leg.route}`)).join(" → ")}
            {" · "}đi bộ {formatMeters(option.walkMeters)}
          </Text>
        </View>
      </View>
      <View style={styles.mapBox}>
        <MapView
          style={styles.map}
          mapStyle={MAP_STYLE}
          attribution
          attributionPosition={{ bottom: 6, right: 6 }}
          logo={false}
          compass
          onDidFinishLoadingMap={() => setReady(true)}
        >
          <Camera ref={camera} initialViewState={initialView} minZoom={9} maxZoom={19} />
          <GeoJSONSource id="plan-lines" data={lines}>
            <Layer
              id="plan-ride"
              type="line"
              source="plan-lines"
              filter={["!=", ["get", "kind"], "walk"]}
              layout={{ "line-cap": "round", "line-join": "round" }}
              paint={{ "line-color": ["get", "color"], "line-width": 5, "line-opacity": ["case", ["get", "dim"], 0.3, 0.9] }}
            />
            <Layer
              id="plan-walk"
              type="line"
              source="plan-lines"
              filter={["==", ["get", "kind"], "walk"]}
              layout={{ "line-cap": "round", "line-join": "round" }}
              paint={{ "line-color": ["get", "color"], "line-width": 3, "line-dasharray": [1, 2], "line-opacity": ["case", ["get", "dim"], 0.3, 0.9] }}
            />
          </GeoJSONSource>
          <GeoJSONSource id="plan-dots" data={dots}>
            <Layer
              id="plan-stop-dots"
              type="circle"
              source="plan-dots"
              paint={{ "circle-radius": 3.5, "circle-color": "#fff", "circle-stroke-width": 1.5, "circle-stroke-color": ["get", "color"] }}
            />
          </GeoJSONSource>
          {busLegs.flatMap(({ leg, index }) =>
            [
              valid(leg.from) ? (
                <Marker key={`on-${index}`} id={`on-${index}`} lngLat={lngLat(leg.from)} anchor="bottom">
                  <StopTag text={`Lên ${leg.route}`} metro={leg.mode === "metro"} />
                </Marker>
              ) : null,
              valid(leg.to) ? (
                <Marker key={`off-${index}`} id={`off-${index}`} lngLat={lngLat(leg.to)} anchor="top">
                  <StopTag text={`Xuống ${leg.route}`} metro={leg.mode === "metro"} off />
                </Marker>
              ) : null,
            ].filter(Boolean)
          )}
          {[...buses].flatMap(([index, list]) => {
            const leg = option.legs[index];
            const dim = active != null && active !== index;
            return (list || [])
              .filter((bus) => bus.lat != null)
              .map((bus, order) => (
                <Marker
                  key={`bus-${index}-${plateKey(bus.plate)}`}
                  id={`bus-${index}-${plateKey(bus.plate)}`}
                  lngLat={[bus.lng, bus.lat]}
                  anchor="center"
                >
                  <BusDot
                    route={leg.route}
                    dim={dim}
                    stale={bus.stale}
                    label={order === 0 && !dim ? `${leg.route} · ${busText(bus)}` : ""}
                  />
                </Marker>
              ));
          })}
          {valid(start) ? (
            <Marker id="plan-start" lngLat={lngLat(start)} anchor="center">
              <View style={[styles.end, { backgroundColor: colors.green }]} />
            </Marker>
          ) : null}
          {valid(end) ? (
            <Marker id="plan-end" lngLat={lngLat(end)} anchor="bottom">
              <Icon name="pin" size={30} color={colors.red} filled />
            </Marker>
          ) : null}
        </MapView>
      </View>
      <ScrollView style={styles.steps} contentContainerStyle={styles.stepsInner}>
        <Pressable onPress={() => setActive(null)} style={[styles.step, active == null && styles.stepOn]}>
          <Icon name="route" size={16} color={colors.ink} />
          <Text style={styles.stepText}>Cả lộ trình</Text>
        </Pressable>
        {(option.legs || []).map((leg, i) => {
          if (leg.type === "walk" && leg.meters < 20) return null;
          const drawn = parts.some((part) => part.index === i);
          const text =
            leg.type === "walk"
              ? `Đi bộ ${formatMeters(leg.meters)} (~${leg.minutes} phút) tới ${leg.to}`
              : `${leg.mode === "metro" ? "Tàu" : "Tuyến"} ${leg.route}: ${leg.from.name} → ${leg.to.name} · ${leg.stops} ${leg.mode === "metro" ? "ga" : "trạm"}`;
          // Chờ xe lúc tìm đường, rồi xe đang tới trạm lên (cập nhật theo chu kỳ).
          const wait = leg.type === "bus" && leg.wait && waitOf ? waitOf(leg) : "";
          const now = leg.type === "bus" && leg.mode !== "metro" && valid(leg.from) ? liveText(buses, i) : "";
          return (
            <Pressable key={i} disabled={!drawn} onPress={() => setActive(i)} style={[styles.step, active === i && styles.stepOn]}>
              <Icon
                name={leg.type === "walk" ? "walk" : leg.mode === "metro" ? "train" : "bus"}
                size={16}
                color={leg.type === "walk" ? WALK_COLOR : leg.mode === "metro" ? METRO_COLOR : BUS_COLOR}
              />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={styles.stepText} numberOfLines={2}>{text}</Text>
                {wait ? <Text style={leg.wait?.live ? styles.noteLive : styles.note}>{wait}</Text> : null}
                {now ? <Text style={styles.noteLive}>{now}</Text> : null}
              </View>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

// Xe đang tới: ô mã tuyến; xe gần nhất có thêm nhãn thời gian phía dưới (khỏi đè nhãn "Lên"
// nằm trên trạm; khoảng trống cùng chiều cao phía trên để ô xe nằm đúng tâm vị trí).
function BusDot({ route, label, dim, stale }) {
  const tag = label ? (
    <View style={styles.busLabel}>
      <Text style={styles.busLabelText} numberOfLines={1}>{label}</Text>
    </View>
  ) : null;
  return (
    <View style={{ alignItems: "center", opacity: dim ? 0.45 : stale ? 0.7 : 1 }}>
      {tag ? <View style={{ height: 24 }} /> : null}
      <View style={styles.bus}>
        <Text style={styles.busText}>{route}</Text>
      </View>
      {tag}
    </View>
  );
}

// Nhãn trạm lên nằm trên điểm, nhãn trạm xuống nằm dưới (khỏi bị ghim điểm đến che).
function StopTag({ text, metro, off }) {
  const color = metro ? METRO_COLOR : BUS_COLOR;
  const dot = <View style={[styles.tagDot, { borderColor: color }, off ? { marginBottom: 2 } : { marginTop: 2 }]} />;
  return (
    <View style={{ alignItems: "center" }}>
      {off ? dot : null}
      <View style={[styles.tag, off ? { backgroundColor: "#fff", borderColor: color } : { backgroundColor: color, borderColor: color }]}>
        <Text style={[styles.tagText, { color: off ? color : "#fff" }]}>{text}</Text>
      </View>
      {off ? null : dot}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  top: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 8 },
  round: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: "#fff",
    alignItems: "center",
    justifyContent: "center",
  },
  title: { fontSize: 16, fontWeight: "800", color: colors.ink },
  muted: { fontSize: 12, color: colors.muted },
  mapBox: { flex: 1, borderTopWidth: 1, borderBottomWidth: 1, borderColor: colors.line },
  map: { flex: 1 },
  end: { width: 18, height: 18, borderRadius: 9, borderWidth: 3, borderColor: "#fff", elevation: 3 },
  tag: { paddingHorizontal: 7, paddingVertical: 3, borderRadius: 8, borderWidth: 1.5, elevation: 3 },
  tagText: { fontSize: 11, fontWeight: "800" },
  tagDot: { width: 10, height: 10, borderRadius: 5, borderWidth: 2.5, backgroundColor: "#fff" },
  steps: { maxHeight: 190, flexGrow: 0 },
  stepsInner: { padding: 10, gap: 6 },
  step: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.card,
  },
  stepOn: { borderColor: colors.ink, backgroundColor: colors.yellowSoft },
  stepText: { fontSize: 13, fontWeight: "600", color: colors.ink },
  note: { fontSize: 12, color: colors.muted },
  noteLive: { fontSize: 12, fontWeight: "700", color: colors.green },
  bus: {
    minWidth: 30,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 9,
    borderWidth: 2,
    borderColor: "#fff",
    backgroundColor: "#0ea5e9",
    alignItems: "center",
    elevation: 3,
  },
  busText: { fontSize: 11, fontWeight: "800", color: "#fff" },
  busLabel: {
    height: 22,
    marginTop: 2,
    paddingHorizontal: 7,
    justifyContent: "center",
    borderRadius: 8,
    backgroundColor: colors.green,
    elevation: 3,
  },
  busLabelText: { fontSize: 11, fontWeight: "800", color: "#fff" },
});
