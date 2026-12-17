// Tìm đường A → B bằng xe buýt (server tính: đi thẳng hoặc đổi tuyến một lần).
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { searchStops } from "./data";
import { formatMeters, formatPlate } from "./format";
import { serverJson } from "./net";
import { addAlert, ARRIVE_METERS } from "./alerts";
import { colors } from "./theme";
import Icon from "./Icon";
import { clearPlanHistory, loadPlanHistory, recentPlaces, savePlanTrip } from "./planHistory";
import PlanMap from "./PlanMap";

const HERE = { here: true, name: "Vị trí của tôi" };

function hhmm(ms) {
  const at = new Date(ms);
  return `${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
}

// Dòng chờ xe của một chặng. Chặng sau (đổi tuyến) có giờ bạn ra tới trạm; nếu giờ đó dựa trên
// ước tính (chặng trước chưa theo xe thật) thì không khẳng định "không kịp".
function waitText(leg, at) {
  const wait = leg.wait;
  if (!wait) return "";
  const clock = (seconds) => hhmm((at || Date.now()) + seconds * 1000);
  const guess = Boolean(wait.reachGuess);
  const reach = wait.reachIn != null ? `Bạn tới trạm ~${clock(wait.reachIn)}${guess ? " (ước tính)" : ""} · ` : "";
  // Lỡ xe trước chỉ trong vài phút mà giờ tới lại là ước tính: chưa chắc đã lỡ.
  const close = guess && wait.missedIn != null && wait.reachIn != null && wait.reachIn - wait.missedIn < 300;
  if (wait.schedule) return `${reach}Theo lịch chạy (chưa có vị trí tàu thật) · tính ~${wait.minutes} phút vào ga và chờ tàu`;
  if (!wait.live) {
    if (wait.missedIn != null) {
      return close
        ? `${reach}Xe gần nhất tới trạm ~${clock(wait.missedIn)}, có thể không kịp · nếu lỡ, tính chờ chuyến sau ~${wait.minutes} phút`
        : `${reach}Xe gần nhất tới trạm ~${clock(wait.missedIn)}, ra không kịp · tính chờ chuyến sau ~${wait.minutes} phút`;
    }
    return `${reach}${wait.reachIn != null ? "Chưa thấy xe tới quanh lúc đó" : "Chưa thấy xe đang tới"} · tính chờ ~${wait.minutes} phút`;
  }
  const bus = wait.plate ? formatPlate(wait.plate) : leg.route;
  const minutes = wait.minutes < 1 ? "dưới 1" : `~${wait.minutes}`;
  const missed = wait.missedIn == null ? "" : close
    ? ` (xe trước tới ~${clock(wait.missedIn)}, tới sớm thì có thể kịp)`
    : ` (xe trước tới ~${clock(wait.missedIn)}, không kịp)`;
  return `${reach}Xe ${bus} tới trạm ~${clock(wait.busIn)} · chờ ${minutes} phút${missed}`;
}

function PlacePicker({ label, value, onChange, allowHere, ready, recent = [] }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const typed = query.trim().length >= 2;
  const results = open && ready && typed ? searchStops(query, 12) : [];
  // Chưa gõ gì: gợi ý các điểm đã tìm.
  const recents = open && !query.trim() ? recent : [];
  return (
    <View style={styles.picker}>
      <Text style={styles.pickerLabel}>{label}</Text>
      {open ? (
        <View>
          <TextInput
            value={query}
            onChangeText={setQuery}
            autoFocus
            placeholder="Tên điểm dừng, phố… (vd: Cầu Giấy)"
            autoCorrect={false}
            style={styles.input}
          />
          {allowHere ? (
            <Pressable
              style={styles.result}
              onPress={() => {
                onChange(HERE);
                setOpen(false);
              }}
            >
              <View style={styles.inline}>
                <Icon name="locate" size={16} color={colors.green} />
                <Text style={styles.resultName}>Vị trí của tôi</Text>
              </View>
            </Pressable>
          ) : null}
          {recents.map((stop, i) => (
            <Pressable
              key={`recent-${stop.id || stop.name}-${i}`}
              style={styles.result}
              onPress={() => {
                onChange(stop);
                setOpen(false);
              }}
            >
              <View style={styles.inline}>
                <Icon name="clock" size={15} color={colors.muted} />
                <Text style={[styles.resultName, { flex: 1 }]} numberOfLines={1}>{stop.name}</Text>
                <Text style={styles.muted}>Đã tìm</Text>
              </View>
            </Pressable>
          ))}
          {results.map((stop, i) => (
            <Pressable
              key={`${stop.id || stop.name}-${i}`}
              style={styles.result}
              onPress={() => {
                onChange(stop);
                setQuery("");
                setOpen(false);
              }}
            >
              <Text style={styles.resultName}>{stop.name}</Text>
              <Text style={styles.muted} numberOfLines={1}>
                {[stop.address, (stop.routes || []).join(", ")].filter(Boolean).join(" · ")}
              </Text>
            </Pressable>
          ))}
          <Pressable onPress={() => setOpen(false)} style={styles.result}>
            <Text style={styles.muted}>Đóng</Text>
          </Pressable>
        </View>
      ) : (
        <Pressable onPress={() => setOpen(true)} style={[styles.value, styles.inline]}>
          <Icon name={value?.here ? "locate" : value ? "pin" : "search"} size={16} color={value?.here ? colors.green : colors.muted} />
          <Text style={[styles.valueText, !value && styles.muted, { flex: 1 }]} numberOfLines={1}>
            {value ? (value.here ? "Vị trí của tôi" : value.name) : "Chọn điểm…"}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

export default function PlanScreen({ ready, userPos, currentStop, onShowArrivals, request }) {
  const [from, setFrom] = useState(HERE);
  const [to, setTo] = useState(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const pending = useRef(null); // link /plan đang chờ vị trí của tôi
  const [history, setHistory] = useState([]);
  const [mapOption, setMapOption] = useState(null); // phương án đang xem trên bản đồ
  const closeMap = useCallback(() => setMapOption(null), []);

  useEffect(() => {
    loadPlanHistory().then(setHistory);
  }, []);

  const point = (place) => (place?.here ? userPos : place);

  // Mở bằng link /plan?from=…&to=…: điền sẵn rồi tìm luôn (điểm đi bỏ trống = vị trí của tôi).
  useEffect(() => {
    if (!request?.key) return;
    const nextFrom = request.from || HERE;
    setFrom(nextFrom);
    setTo(request.to || null);
    setResult(null);
    pending.current = request.to ? { from: nextFrom, to: request.to } : null;
    if (!request.to) setError("Chọn điểm đến.");
  }, [request?.key]);

  useEffect(() => {
    const job = pending.current;
    if (!job) return;
    const a = point(job.from);
    if (!a) return; // chờ có vị trí
    pending.current = null;
    run(job.from, job.to);
  }, [request?.key, userPos]);

  const search = () => run(from, to);

  const run = async (fromPlace, toPlace) => {
    const a = point(fromPlace);
    const b = point(toPlace);
    setError("");
    if (!a || !b) {
      setError(fromPlace?.here && !userPos ? "Chưa có vị trí của bạn. Bật vị trí hoặc chọn điểm đi." : "Chọn điểm đi và điểm đến.");
      return;
    }
    setLoading(true);
    setResult(null);
    setMapOption(null);
    try {
      const data = await serverJson(
        `/api/plan?fromLat=${a.lat}&fromLng=${a.lng}&toLat=${b.lat}&toLng=${b.lng}`,
        30000
      );
      // Giữ tọa độ điểm đi/đến để vẽ lộ trình trên bản đồ.
      setResult({ ...data, start: { lat: a.lat, lng: a.lng }, end: { lat: b.lat, lng: b.lng } });
      savePlanTrip(fromPlace, toPlace).then(setHistory); // điểm đi "vị trí của tôi" lưu là null
    } catch (e) {
      setError(e.message || "Không tìm được đường.");
    } finally {
      setLoading(false);
    }
  };

  const swap = () => {
    if (to?.here) return;
    setFrom(to);
    setTo(from?.here ? null : from);
    setResult(null);
  };

  const alertArrive = async (stop) => {
    const problem = await addAlert({ kind: "arrive", stop, meters: ARRIVE_METERS });
    Alert.alert(problem ? "Chưa bật được" : "Đã bật", problem || `Sẽ báo khi còn ~${ARRIVE_METERS} m tới ${stop.name}.`);
  };

  if (mapOption && result) {
    return (
      <PlanMap
        option={mapOption}
        start={result.start}
        end={result.end}
        waitOf={(leg) => waitText(leg, result.at)}
        onClose={closeMap}
      />
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
      <View style={styles.card}>
        <PlacePicker label="Đi từ" value={from} onChange={(v) => { setFrom(v); setResult(null); }} allowHere ready={ready} recent={recentPlaces(history)} />
        <Pressable onPress={swap} style={[styles.swap, styles.inline]} accessibilityLabel="Đổi chiều">
          <Icon name="swap" size={16} color="#1d4ed8" />
          <Text style={styles.swapText}>Đổi chiều</Text>
        </Pressable>
        <PlacePicker label="Đến" value={to} onChange={(v) => { setTo(v); setResult(null); }} allowHere={false} ready={ready} recent={recentPlaces(history)} />
        <Pressable style={[styles.primary, styles.inline, { justifyContent: "center" }]} onPress={search} disabled={loading}>
          <Icon name="arrow" size={18} color="#fff" />
          <Text style={styles.primaryText}>{loading ? "Đang tìm…" : "Tìm đường"}</Text>
        </Pressable>
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </View>

      {loading ? <ActivityIndicator color={colors.ink} style={{ marginTop: 16 }} /> : null}
      {result && !result.options?.length ? (
        <Text style={styles.note}>
          {result.note || "Không tìm thấy tuyến đi thẳng hoặc đổi một lần."}
          {result.walkMeters ? ` Đi bộ thẳng khoảng ${formatMeters(result.walkMeters)}.` : ""}
        </Text>
      ) : null}
      {result?.options?.length && result.walkMeters < 1200 ? (
        <Text style={styles.note}>Hai điểm chỉ cách ~{formatMeters(result.walkMeters)}, đi bộ khoảng {result.walkMinutes} phút.</Text>
      ) : null}
      {(result?.options || []).map((option, index) => (
        <View key={index} style={styles.option}>
          <View style={styles.optionHead}>
            <Text style={styles.optionTime}>
              ~{option.minutes} phút{option.arriveAt ? ` · tới ${hhmm(option.arriveAt)}` : ""}
            </Text>
            <Text style={styles.muted}>
              {option.transfers ? "Đổi tuyến 1 lần" : "Đi thẳng"} · đi bộ {formatMeters(option.walkMeters)}
            </Text>
          </View>
          <View style={styles.routeRow}>
            {option.legs.filter((leg) => leg.type === "bus").map((leg, i) => (
              <View key={i} style={styles.routeRow}>
                {i ? <Icon name="next" size={16} color={colors.muted} /> : null}
                <View style={[styles.badge, styles.inline, leg.mode === "metro" && styles.badgeMetro]}>
                  {leg.mode === "metro" ? <Icon name="train" size={15} color="#fff" /> : null}
                  <Text style={[styles.badgeText, leg.mode === "metro" && styles.badgeMetroText]}>{leg.route}</Text>
                </View>
              </View>
            ))}
          </View>
          {option.legs.map((leg, i) =>
            leg.type === "walk" ? (
              leg.meters >= 20 ? (
                <View key={i} style={styles.inline}>
                  <Icon name="walk" size={16} color={colors.muted} />
                  <Text style={[styles.walk, { flex: 1 }]}>
                    Đi bộ {formatMeters(leg.meters)} (~{leg.minutes} phút) tới {leg.to}
                  </Text>
                </View>
              ) : null
            ) : (
              <View key={i} style={styles.leg}>
                <View style={styles.inline}>
                  <Icon name={leg.mode === "metro" ? "train" : "bus"} size={17} color={leg.mode === "metro" ? "#0b6aa2" : colors.ink} />
                  <Text style={[styles.legTitle, { flex: 1 }]}>
                    {leg.mode === "metro"
                      ? `Tàu điện ${leg.route} · ${leg.stops} ga · ~${leg.minutes} phút`
                      : `Tuyến ${leg.route} · ${leg.stops} trạm · ~${leg.minutes} phút${leg.liveRide ? "" : leg.liveSpeed ? ` (xe đang chạy ~${leg.liveSpeed} km/h)` : ""}`}
                  </Text>
                </View>
                <Text style={styles.legLine}>Lên: {leg.from.name}</Text>
                <Text style={styles.legLine}>Xuống: {leg.to.name}</Text>
                <Text style={styles.muted} numberOfLines={1}>
                  Hướng {leg.towards.replace(/^\([AB]\)\s*/, "").replace(/\s*-\s*Tuyến.*$/, "")}
                </Text>
                {leg.wait ? (
                  <Text style={leg.wait.live ? styles.waitLive : styles.muted}>{waitText(leg, result.at)}</Text>
                ) : null}
                <View style={styles.legButtons}>
                  {leg.mode === "metro" ? null : (
                    <Pressable style={[styles.small, styles.inline]} onPress={() => onShowArrivals(leg.from, leg.route)}>
                      <Icon name="clock" size={15} color={colors.ink} />
                      <Text style={styles.smallText}>Xe {leg.route} sắp tới</Text>
                    </Pressable>
                  )}
                  <Pressable style={[styles.small, styles.inline]} onPress={() => alertArrive(leg.to)}>
                    <Icon name="bell" size={15} color={colors.ink} />
                    <Text style={styles.smallText}>Báo khi sắp xuống</Text>
                  </Pressable>
                </View>
              </View>
            )
          )}
          <Pressable style={[styles.mapButton, styles.inline]} onPress={() => setMapOption(option)}>
            <Icon name="map" size={16} color="#1d4ed8" />
            <Text style={styles.swapText}>Xem lộ trình trên bản đồ</Text>
          </Pressable>
        </View>
      ))}
      {result?.options?.length ? (
        <Text style={styles.hint}>
          {result.live
            ? "Xuất phát ngay: đã cộng thời gian chờ theo xe thật đang chạy. Chặng chưa thấy xe thì ước tính (chờ ~5 phút, đổi tuyến ~8 phút)."
            : "Thời gian là ước tính (xe ~15 km/h, chờ xe ~5 phút, đổi tuyến ~8 phút)."}
        </Text>
      ) : null}

      {history.length > 0 && !loading ? (
        <View style={styles.history}>
          <View style={styles.historyHead}>
            <Text style={styles.historyTitle}>ĐÃ TÌM GẦN ĐÂY</Text>
            <Pressable onPress={() => clearPlanHistory().then(setHistory)} hitSlop={8}>
              <Text style={styles.swapText}>Xóa</Text>
            </Pressable>
          </View>
          {history.map((trip, i) => (
            <Pressable
              key={`${trip.at}-${i}`}
              style={[styles.trip, styles.inline]}
              onPress={() => {
                const nextFrom = trip.from || HERE;
                setFrom(nextFrom);
                setTo(trip.to);
                run(nextFrom, trip.to);
              }}
            >
              <Icon name="clock" size={17} color={colors.muted} />
              <View style={{ flex: 1 }}>
                <Text style={styles.resultName} numberOfLines={1}>{trip.to.name}</Text>
                <Text style={styles.muted} numberOfLines={1}>Từ {trip.from ? trip.from.name : "vị trí của tôi"}</Text>
              </View>
            </Pressable>
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 12, paddingBottom: 24, gap: 10 },
  card: { backgroundColor: colors.card, borderRadius: 16, borderWidth: 1, borderColor: colors.line, padding: 12, gap: 8 },
  picker: { gap: 4 },
  inline: { flexDirection: "row", alignItems: "center", gap: 6 },
  waitLive: { fontSize: 13, fontWeight: "600", color: colors.green },
  pickerLabel: { fontSize: 12, fontWeight: "700", color: colors.muted },
  value: { borderWidth: 1, borderColor: colors.line, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 11 },
  valueText: { fontSize: 15, fontWeight: "700", color: colors.ink },
  input: { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.ink, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  result: { paddingVertical: 9, paddingHorizontal: 4, borderBottomWidth: 1, borderColor: colors.line },
  resultName: { fontSize: 14, fontWeight: "700", color: colors.ink },
  swap: { alignSelf: "flex-end", paddingHorizontal: 10, paddingVertical: 4 },
  swapText: { fontSize: 13, fontWeight: "700", color: "#1d4ed8" },
  primary: { backgroundColor: colors.ink, paddingVertical: 12, borderRadius: 12, alignItems: "center", marginTop: 4 },
  primaryText: { color: "#fff", fontWeight: "700", fontSize: 15 },
  error: { color: colors.red, fontSize: 13 },
  note: { color: colors.muted, fontSize: 14, paddingHorizontal: 4 },
  option: { backgroundColor: colors.card, borderRadius: 16, borderWidth: 1, borderColor: colors.line, padding: 12, gap: 6 },
  optionHead: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 },
  optionTime: { fontSize: 18, fontWeight: "800", color: colors.ink },
  routeRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  badge: { minWidth: 44, paddingHorizontal: 6, height: 30, borderRadius: 8, backgroundColor: colors.yellow, alignItems: "center", justifyContent: "center" },
  badgeText: { fontSize: 14, fontWeight: "800", color: colors.ink },
  badgeMetro: { backgroundColor: "#0b6aa2" },
  badgeMetroText: { color: "#fff" },
  walk: { fontSize: 13, color: colors.muted },
  leg: { borderLeftWidth: 3, borderColor: colors.yellow, paddingLeft: 10, gap: 2 },
  legTitle: { fontSize: 14, fontWeight: "800", color: colors.ink },
  legLine: { fontSize: 13, color: colors.ink },
  legButtons: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 4 },
  mapButton: { justifyContent: "center", marginTop: 4, paddingVertical: 9, borderRadius: 10, borderWidth: 1, borderColor: "#bfdbfe", backgroundColor: "#eff6ff" },
  small: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.paper },
  smallText: { fontSize: 12, fontWeight: "700", color: colors.ink },
  muted: { fontSize: 12, color: colors.muted },
  hint: { fontSize: 11, color: colors.muted, paddingHorizontal: 4 },
  history: { gap: 6, marginTop: 4 },
  historyHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 4 },
  historyTitle: { fontSize: 12, fontWeight: "700", color: colors.muted, letterSpacing: 0.5 },
  trip: { backgroundColor: colors.card, borderRadius: 12, borderWidth: 1, borderColor: colors.line, paddingHorizontal: 12, paddingVertical: 10 },
});
