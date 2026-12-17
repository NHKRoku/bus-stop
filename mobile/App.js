import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  FlatList,
  Linking,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Location from "expo-location";
import { loadBundle, searchStops, stopById, stopsNear } from "./src/data";
import { parseLink, stopLink } from "./src/links";
import {
  arriveAt,
  CATCH_TEXT,
  catchState,
  clock,
  formatMeters,
  formatPlate,
  formatSeconds,
  formatWalk,
  sortRoutes,
} from "./src/format";
import { colors } from "./src/theme";
import MapScreen from "./src/MapScreen";
import { SERVER, serverJson } from "./src/net";
import { installNetLog } from "./src/netlog";
import NetworkLog from "./src/NetworkLog";
import places from "./shared/public/places";
import { fetchArrivals } from "./src/arrivals";
import useUserLocation from "./src/useUserLocation";
import Commutes, { COMMUTE_MAX, commuteKey } from "./src/Commutes";
import AlertsBar from "./src/AlertsBar";
import PlanScreen from "./src/PlanScreen";
import Icon from "./src/Icon";
import { addAlert, ARRIVE_METERS } from "./src/alerts";

const { metersBetween } = places;
const NEAREST_METERS = 300; // mở app gần điểm dừng hơn mức này thì tự chọn điểm đó
const WALK_SHOW_METERS = 2000; // xa hơn thì không tính "kịp/không kịp"

// Ghi lại mọi request ngay từ đầu (xem ở nút "Mạng" trên đầu màn hình).
installNetLog();

const REFRESH_MS = 15000;
const STOP_KEY = "bus-stop";
const FAVORITES_KEY = "bus-favorites";
const RECENT_KEY = "bus-recent";
const FAV_ROUTES_KEY = "bus-fav-routes";
const COMMUTES_KEY = "bus-commutes";

function routeCode(value) {
  const code = String(value || "").trim().toUpperCase();
  return /^[A-Z0-9]{1,10}$/.test(code) ? code : "";
}

// "32,41" hoặc ["32","41"] → ["32","41"] (bỏ trùng, bỏ mã sai).
function routeList(value) {
  const items = Array.isArray(value) ? value : String(value || "").split(",");
  return [...new Set(items.map(routeCode).filter(Boolean))];
}
const RECENT_MAX = 10;

const TITLES = {
  arrivals: "Xe sắp tới điểm dừng",
  map: "Xe trên bản đồ",
  search: "Tìm điểm dừng",
  plan: "Tìm đường đi xe buýt",
  favorites: "Điểm đã lưu",
  network: "Nhật ký mạng",
};

const sameStop = (a, b) =>
  Boolean(a && b) &&
  (a.id && b.id ? a.id === b.id : a.name === b.name && Math.abs(a.lat - b.lat) < 1e-5 && Math.abs(a.lng - b.lng) < 1e-5);

export default function App() {
  return (
    <SafeAreaProvider>
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  const [ready, setReady] = useState(false);
  const [bundleError, setBundleError] = useState("");
  const [tab, showTab] = useState("arrivals");
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // Các màn đã đi qua: nút Back của Android quay lại màn trước thay vì tắt app.
  const history = useRef([]);
  const setTab = useCallback((next) => {
    const current = tabRef.current;
    if (next === current) return;
    history.current = [...history.current.filter((item) => item !== next && item !== current), current].slice(-10);
    showTab(next);
  }, []);
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      const previous = history.current.pop();
      if (previous) {
        showTab(previous);
        return true;
      }
      if (tabRef.current !== "arrivals") {
        showTab("arrivals");
        return true;
      }
      return false; // đang ở màn đầu: thoát app như thường
    });
    return () => sub.remove();
  }, []);
  const [stop, setStop] = useState(null);
  const [favorites, setFavorites] = useState([]);
  const [recent, setRecent] = useState([]); // điểm xem/tìm gần đây, mới nhất trước
  const [favRoutes, setFavRoutes] = useState([]); // mã tuyến yêu thích
  const [commutes, setCommutes] = useState([]); // chuyến quen: [{ stop, route }]
  const [stopRoute, setStopRoute] = useState(""); // tuyến lọc sẵn khi mở điểm (từ chuyến quen / tìm đường)
  const [nearNote, setNearNote] = useState(null); // { meters, previous } khi app tự chọn điểm gần nhất
  const [mapFocus, setMapFocus] = useState(null); // { fleet, plate } từ màn Xe sắp tới
  const { pos: userPos } = useUserLocation();
  const stopLoaded = useRef(false); // đã đọc điểm lưu từ máy chưa
  const autoPicked = useRef(false); // chỉ tự chọn điểm gần nhất một lần mỗi lần mở app
  const stopRef = useRef(null);
  stopRef.current = stop;

  useEffect(() => {
    // Máy chủ miễn phí ngủ khi không ai dùng: đánh thức ngay khi mở app, tới lúc mở Bản đồ là sẵn.
    fetch(`${SERVER}/`, { method: "HEAD" }).catch(() => {});
    (async () => {
      try {
        const [savedStop, savedFavorites, savedRecent, savedRoutes, savedCommutes] = await Promise.all([
          AsyncStorage.getItem(STOP_KEY),
          AsyncStorage.getItem(FAVORITES_KEY),
          AsyncStorage.getItem(RECENT_KEY),
          AsyncStorage.getItem(FAV_ROUTES_KEY),
          AsyncStorage.getItem(COMMUTES_KEY),
        ]);
        if (savedCommutes) {
          const list = JSON.parse(savedCommutes);
          if (Array.isArray(list)) setCommutes(list.filter((item) => item?.stop?.name && routeCode(item.route)).slice(0, COMMUTE_MAX));
        }
        if (savedRoutes) {
          const list = JSON.parse(savedRoutes);
          if (Array.isArray(list)) setFavRoutes([...new Set(list.map(routeCode).filter(Boolean))]);
        }
        if (savedStop && !autoPicked.current) setStop(JSON.parse(savedStop));
        if (savedFavorites) setFavorites(JSON.parse(savedFavorites));
        if (savedRecent) {
          const list = JSON.parse(savedRecent);
          if (Array.isArray(list)) setRecent(list.filter((item) => item && item.name).slice(0, RECENT_MAX));
        }
      } catch {}
      stopLoaded.current = true;
    })();
    loadBundle()
      .then(() => setReady(true))
      .catch((error) => setBundleError(error.message || "Không tải được danh sách điểm dừng."));
  }, []);

  const openMap = useCallback((fleet = "", plate = "") => {
    setMapFocus({ fleet, plate });
    setTab("map");
  }, []);

  // Mở app ở gần một điểm dừng (≤ 300 m): tự chọn điểm đó, nhớ điểm cũ để quay lại được.
  useEffect(() => {
    if (autoPicked.current || !stopLoaded.current || !ready || !userPos) return;
    const nearest = stopsNear(userPos.lat, userPos.lng, NEAREST_METERS, 1)[0];
    autoPicked.current = true;
    if (!nearest) return;
    const previous = stopRef.current;
    if (previous && sameStop(previous, nearest)) return;
    const { meters, ...picked } = nearest;
    setStop(picked);
    setStopRoute("");
    setNearNote({ meters, previous: previous || null });
  }, [ready, userPos]);

  const chooseStop = useCallback((target, route = "") => {
    const { pick, meters, ...next } = target; // tuyến lưu kèm điểm yêu thích chỉ dùng để lọc sẵn
    setStop(next);
    setStopRoute(routeList(route).join(","));
    setNearNote(null);
    setMapFocus(null);
    setTab("arrivals");
    AsyncStorage.setItem(STOP_KEY, JSON.stringify(next)).catch(() => {});
    setRecent((list) => {
      const updated = [next, ...list.filter((item) => !sameStop(item, next))].slice(0, RECENT_MAX);
      AsyncStorage.setItem(RECENT_KEY, JSON.stringify(updated)).catch(() => {});
      return updated;
    });
  }, []);

  // ---- Link vào thẳng một chức năng (deep link, xem src/links.js) ----
  const [planRequest, setPlanRequest] = useState(null); // { from, to, key } điền sẵn màn Tìm đường
  const [searchRequest, setSearchRequest] = useState({ q: "", key: 0 }); // từ khóa điền sẵn màn Tìm điểm

  // { id } → điểm đầy đủ (gói trong máy, không có thì hỏi server); { lat, lng, name } → điểm tọa độ.
  const resolvePlace = useCallback(async (target) => {
    if (!target) return null;
    if (target.id) {
      const local = stopById(target.id);
      if (local) return local;
      try {
        const remote = await serverJson(`/api/stop?id=${encodeURIComponent(target.id)}`, 20000);
        return { id: remote.id, name: remote.name, address: "", lat: remote.lat, lng: remote.lng, routes: remote.routes || [] };
      } catch {
        return null;
      }
    }
    return { id: "", name: target.name, address: "", lat: target.lat, lng: target.lng, routes: [] };
  }, []);

  const openLink = useCallback(
    async (url) => {
      const link = parseLink(url);
      if (!link) return;
      autoPicked.current = true; // mở bằng link thì không tự chuyển sang điểm gần nhất
      if (link.screen === "stop") {
        const target = await resolvePlace(link.stop);
        if (target) chooseStop(target, link.routes);
        else Alert.alert("Không mở được link", "Không tìm thấy điểm dừng này.");
      } else if (link.screen === "map") {
        const target = await resolvePlace(link.stop);
        if (target) chooseStop(target);
        openMap(link.routes.join(","));
      } else if (link.screen === "plan") {
        const [from, to] = await Promise.all([resolvePlace(link.from), resolvePlace(link.to)]);
        setPlanRequest({ from, to, key: Date.now() });
        setTab("plan");
      } else if (link.screen === "search") {
        setSearchRequest({ q: link.q, key: Date.now() });
        setTab("search");
      } else if (link.screen === "favorites") {
        setTab("favorites");
      } else {
        setTab("arrivals");
      }
    },
    [resolvePlace, chooseStop, openMap, setTab]
  );

  useEffect(() => {
    Linking.getInitialURL()
      .then((url) => url && openLink(url))
      .catch(() => {});
    const sub = Linking.addEventListener("url", ({ url }) => openLink(url));
    return () => sub.remove();
  }, [openLink]);

  const toggleFavRoute = useCallback((value, keep = false) => {
    const code = routeCode(value);
    if (!code) return;
    setFavRoutes((list) => {
      if (keep && list.includes(code)) return list;
      const next = list.includes(code) ? list.filter((item) => item !== code) : [...list, code];
      AsyncStorage.setItem(FAV_ROUTES_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, []);

  const saveCommutes = (next) => {
    AsyncStorage.setItem(COMMUTES_KEY, JSON.stringify(next)).catch(() => {});
    return next;
  };

  const toggleCommute = useCallback((target, route) => {
    const code = routeCode(route);
    if (!target || !code) return;
    const entry = {
      stop: { id: target.id || "", name: target.name, address: target.address || "", lat: target.lat, lng: target.lng, routes: target.routes || [] },
      route: code,
    };
    const key = commuteKey(entry);
    setCommutes((list) =>
      saveCommutes(
        list.some((item) => commuteKey(item) === key)
          ? list.filter((item) => commuteKey(item) !== key)
          : [...list, entry].slice(-COMMUTE_MAX)
      )
    );
  }, []);

  const removeCommute = useCallback((item) => {
    Alert.alert("Bỏ chuyến quen?", `Tuyến ${item.route} tại ${item.stop.name}`, [
      { text: "Giữ lại", style: "cancel" },
      {
        text: "Bỏ",
        style: "destructive",
        onPress: () => setCommutes((list) => saveCommutes(list.filter((x) => commuteKey(x) !== commuteKey(item)))),
      },
    ]);
  }, []);

  const clearRecent = useCallback(() => {
    setRecent([]);
    AsyncStorage.removeItem(RECENT_KEY).catch(() => {});
  }, []);

  // Lưu điểm kèm các tuyến đang chọn (pick): mở lại điểm là lọc sẵn đúng các tuyến đó.
  const toggleFavorite = useCallback((target, pick = []) => {
    setFavorites((list) => {
      const { meters, ...clean } = target;
      const next = list.some((item) => sameStop(item, target))
        ? list.filter((item) => !sameStop(item, target))
        : [...list, { ...clean, pick: routeList(pick) }];
      AsyncStorage.setItem(FAVORITES_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, []);

  const isFavorite = stop ? favorites.some((item) => sameStop(item, stop)) : false;
  const isFavStop = useCallback((target) => favorites.some((item) => sameStop(item, target)), [favorites]);
  const openFavorite = useCallback((item) => chooseStop(item, item.pick || []), [chooseStop]);

  return (
    <SafeAreaView style={styles.screen} edges={["top", "left", "right", "bottom"]}>
      <StatusBar style="dark" />
      <View style={[styles.header, styles.headerRow]}>
        <View style={{ flex: 1 }}>
          <Text style={styles.kicker}>HANOI BUS RACE</Text>
          <Text style={styles.title}>{TITLES[tab]}</Text>
        </View>
      </View>
      <AlertsBar />
      <View style={styles.body}>
        {tab === "arrivals" && (
          <Arrivals
            stop={stop}
            initialFilter={stopRoute}
            isFavorite={isFavorite}
            onFavorite={(pick) => stop && toggleFavorite(stop, pick)}
            onSearch={() => setTab("search")}
            onMap={openMap}
            favRoutes={favRoutes}
            onToggleRoute={toggleFavRoute}
            commutes={commutes}
            onToggleCommute={toggleCommute}
            onOpenCommute={(item) =>
              chooseStop(item.stop, [item.route, ...commutes.filter((x) => sameStop(x.stop, item.stop)).map((x) => x.route)])
            }
            onRemoveCommute={removeCommute}
            favorites={favorites}
            onPickStop={openFavorite}
            userPos={userPos}
            nearNote={nearNote}
            onBackToPrevious={() => nearNote?.previous && chooseStop(nearNote.previous)}
          />
        )}
        <View style={{ flex: 1, display: tab === "plan" ? "flex" : "none" }}>
          <PlanScreen
            ready={ready}
            userPos={userPos}
            currentStop={stop}
            request={planRequest}
            onShowArrivals={(target, route) => chooseStop(target, route)}
          />
        </View>
        {tab === "map" && (
          <MapScreen
            stop={stop}
            focus={mapFocus}
            onFocusDone={() => setMapFocus(null)}
            onPickStop={chooseStop}
            isFavorite={isFavStop}
            onToggleFavorite={toggleFavorite}
          />
        )}
        {tab === "search" && (
          <Search
            key={searchRequest.key}
            initialQuery={searchRequest.q}
            ready={ready}
            error={bundleError}
            onPick={chooseStop}
            recent={recent}
            onClearRecent={clearRecent}
            userPos={userPos}
          />
        )}
        {tab === "favorites" && (
          <Favorites
            list={favorites}
            current={stop}
            onPick={openFavorite}
            onRemove={toggleFavorite}
            routes={favRoutes}
            onToggleRoute={toggleFavRoute}
            onMap={openMap}
            onNetwork={() => setTab("network")}
          />
        )}
        {tab === "network" && <NetworkLog />}
      </View>
      <View style={styles.tabs}>
        <TabButton icon="clock" label="Sắp tới" active={tab === "arrivals"} onPress={() => setTab("arrivals")} />
        <TabButton icon="map" label="Bản đồ" active={tab === "map"} onPress={() => setTab("map")} />
        <TabButton icon="arrow" label="Tìm đường" active={tab === "plan"} onPress={() => setTab("plan")} />
        <TabButton icon="search" label="Tìm điểm" active={tab === "search"} onPress={() => setTab("search")} />
        <TabButton
          icon="star"
          label="Yêu thích"
          count={favorites.length + favRoutes.length}
          active={tab === "favorites"}
          onPress={() => setTab("favorites")}
        />
      </View>
    </SafeAreaView>
  );
}

function TabButton({ icon, label, count, active, onPress }) {
  return (
    <Pressable
      onPress={onPress}
      style={[styles.tab, active && styles.tabActive]}
      accessibilityRole="tab"
      accessibilityLabel={count ? `${label} (${count})` : label}
      accessibilityState={{ selected: active }}
    >
      <View>
        <Icon name={icon} size={22} color={active ? "#fff" : colors.ink} filled={active && icon === "star"} />
        {count ? (
          <View style={styles.tabCount}>
            <Text style={styles.tabCountText}>{count > 99 ? "99+" : count}</Text>
          </View>
        ) : null}
      </View>
      <Text style={[styles.tabText, active && styles.tabTextActive]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

// ---- Xe sắp tới ----
function groupByFleet(rows) {
  const groups = new Map();
  for (const bus of rows) {
    const key = String(bus.Fleet || "?");
    if (!groups.has(key)) groups.set(key, { fleet: key, name: bus.FleetCode || key, buses: [] });
    groups.get(key).buses.push(bus);
  }
  return [...groups.values()].sort(
    (a, b) => Number(a.buses[0].TimeRemained) - Number(b.buses[0].TimeRemained)
  );
}

function Arrivals({
  stop,
  initialFilter,
  isFavorite,
  onFavorite,
  onSearch,
  onMap,
  favRoutes,
  onToggleRoute,
  commutes,
  onToggleCommute,
  onOpenCommute,
  onRemoveCommute,
  userPos,
  nearNote,
  onBackToPrevious,
  favorites,
  onPickStop,
}) {
  const [data, setData] = useState(null);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  // Các tuyến đang lọc (chọn được nhiều tuyến); rỗng = tất cả.
  const [picked, setPicked] = useState(() => routeList(initialFilter));
  const togglePicked = (code) =>
    setPicked((list) => (list.includes(code) ? list.filter((item) => item !== code) : [...list, code]));
  const busy = useRef(null); // điểm đang hỏi giờ xe
  const initialRef = useRef(initialFilter);
  initialRef.current = initialFilter;

  // Khoảng cách đi bộ từ vị trí hiện tại tới điểm (để báo kịp/không kịp).
  const walkMeters = useMemo(() => {
    if (!stop || !userPos) return null;
    const meters = metersBetween(userPos.lat, userPos.lng, Number(stop.lat), Number(stop.lng));
    return Number.isFinite(meters) && meters <= WALK_SHOW_METERS ? meters : null;
  }, [stop, userPos]);

  // busy giữ điểm đang hỏi: đổi điểm giữa chừng (vd mở bằng link) thì hỏi ngay điểm mới
  // và bỏ kết quả đến muộn của điểm cũ.
  const load = useCallback(async () => {
    if (!stop || busy.current === stop) return;
    busy.current = stop;
    setLoading(true);
    try {
      // Hỏi server trước (nhanh); gọi thẳng VinBus từ điện thoại có lúc mất 15–25 giây.
      const result = await fetchArrivals(stop);
      if (busy.current !== stop) return;
      setData(result);
      setStatus(`${result.dt.length} xe · cập nhật ${clock()}`);
    } catch (error) {
      if (busy.current === stop) setStatus(error.message || "Không lấy được giờ xe.");
    } finally {
      if (busy.current === stop) {
        busy.current = null;
        setLoading(false);
      }
    }
  }, [stop]);

  useEffect(() => {
    setData(null);
    setPicked(routeList(initialRef.current));
    setStatus("");
    if (!stop) return undefined;
    load();
    let timer = setInterval(load, REFRESH_MS);
    const sub = AppState.addEventListener("change", (state) => {
      clearInterval(timer);
      if (state === "active") {
        load();
        timer = setInterval(load, REFRESH_MS);
      }
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [stop, load]);

  // Tuyến yêu thích đứng đầu hàng chip.
  const routes = useMemo(() => {
    const all = sortRoutes(stop?.routes || []);
    const fav = all.filter((code) => favRoutes.includes(code.toUpperCase()));
    return [...fav, ...all.filter((code) => !fav.includes(code))];
  }, [stop, favRoutes]);
  const inPicked = useCallback(
    (bus) => !picked.length || picked.includes(String(bus.Fleet).toUpperCase()),
    [picked]
  );
  const rows = useMemo(() => (data?.dt || []).filter(inPicked), [data, inPicked]);
  const depot = useMemo(() => (data?.depot || []).filter(inPicked), [data, inPicked]);

  // Chuyến quen: lưu được nhiều tuyến cùng lúc (vd 32 và 41 đều về nhà) — mỗi tuyến một dòng.
  const commuteHas = (code) => commutes.some((item) => sameStop(item.stop, stop) && item.route === code);
  const commuteOn = picked.length > 0 && picked.every(commuteHas);
  const toggleCommutes = () => {
    for (const code of picked) if (commuteOn || !commuteHas(code)) onToggleCommute(stop, code);
  };

  const alertBus = (route) => {
    const set = async (minutes) => {
      const problem = await addAlert({
        kind: "bus",
        stop: { id: stop.id || "", name: stop.name, lat: stop.lat, lng: stop.lng },
        route,
        minutes,
      });
      if (problem) Alert.alert("Chưa bật được", problem);
    };
    Alert.alert(`Báo khi xe ${route} sắp tới`, `Tại ${stop.name}. Báo khi xe còn:`, [
      { text: "3 phút", onPress: () => set(3) },
      { text: "5 phút", onPress: () => set(5) },
      { text: "10 phút", onPress: () => set(10) },
    ], { cancelable: true });
  };

  const alertArrive = () => {
    Alert.alert(
      "Báo khi sắp tới điểm này?",
      `Dùng khi bạn đang ngồi trên xe: app báo khi còn ~${ARRIVE_METERS} m tới ${stop.name}, kể cả khi tắt màn hình.`,
      [
        { text: "Hủy", style: "cancel" },
        {
          text: "Bật",
          onPress: async () => {
            const problem = await addAlert({
              kind: "arrive",
              stop: { id: stop.id || "", name: stop.name, lat: stop.lat, lng: stop.lng },
              meters: ARRIVE_METERS,
            });
            if (problem) Alert.alert("Chưa bật được", problem);
          },
        },
      ]
    );
  };

  if (!stop) {
    return (
      <ScrollView contentContainerStyle={styles.scroll}>
        <Commutes list={commutes} onOpen={onOpenCommute} onRemove={onRemoveCommute} />
        <SavedStops list={favorites} current={stop} onPick={onPickStop} />
        <View style={styles.empty}>
          <Text style={styles.emptyText}>Chưa chọn điểm dừng.</Text>
          <Pressable style={styles.primary} onPress={onSearch}>
            <Icon name="search" size={18} color="#fff" />
            <Text style={styles.primaryText}>Tìm điểm dừng</Text>
          </Pressable>
        </View>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      contentContainerStyle={styles.scroll}
      refreshControl={<RefreshControl refreshing={loading && Boolean(data)} onRefresh={load} />}
    >
      <Commutes list={commutes} onOpen={onOpenCommute} onRemove={onRemoveCommute} />
      <SavedStops list={favorites} current={stop} onPick={onPickStop} />
      {nearNote ? (
        <View style={styles.nearNote}>
          <View style={styles.inline}>
            <Icon name="pin" size={16} color={colors.green} />
            <Text style={styles.nearText}>Điểm gần bạn nhất · {formatMeters(nearNote.meters)}</Text>
          </View>
          {nearNote.previous ? (
            <Pressable onPress={onBackToPrevious} hitSlop={6} style={[styles.inline, { flexShrink: 1 }]}>
              <Icon name="back" size={16} color="#1d4ed8" />
              <Text style={[styles.mapLink, { flexShrink: 1 }]} numberOfLines={1}>
                Về {nearNote.previous.name}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <View style={styles.card}>
        <View style={styles.stopHead}>
          <View style={{ flex: 1 }}>
            {stop.address ? <Text style={styles.muted}>{stop.address}</Text> : null}
            <Text style={styles.stopName}>{stop.name}</Text>
            <Text style={styles.muted}>{stop.id ? `Mã ${stop.id}` : "Trạm VinBus"}</Text>
          </View>
          <Pressable
            onPress={() =>
              Share.share({ message: `${stop.name}${picked.length ? ` · tuyến ${picked.join(", ")}` : ""}\n${stopLink(stop, picked)}` }).catch(() => {})
            }
            style={styles.iconButton}
            accessibilityLabel="Chia sẻ link điểm này"
          >
            <Icon name="share" size={20} color={colors.ink} />
          </Pressable>
          <Pressable
            onPress={() => onFavorite(picked)}
            style={[styles.iconButton, isFavorite && styles.iconButtonOn]}
            accessibilityLabel={isFavorite ? "Bỏ lưu điểm" : picked.length ? `Lưu điểm kèm tuyến ${picked.join(", ")}` : "Lưu điểm"}
          >
            <Icon name="star" size={22} color={isFavorite ? "#b7791f" : colors.ink} filled={isFavorite} />
          </Pressable>
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips}>
          <Chip label="Tất cả" active={!picked.length} onPress={() => setPicked([])} />
          {routes.map((code) => (
            <Chip key={code} label={code} active={picked.includes(code.toUpperCase())} onPress={() => togglePicked(code.toUpperCase())} />
          ))}
        </ScrollView>
        <Text style={styles.status}>{loading && !data ? "Đang cập nhật…" : status}</Text>
        {walkMeters != null ? (
          <View style={[styles.inline, { marginTop: 6 }]}>
            <Icon name="walk" size={16} color={colors.ink} />
            <Text style={[styles.walkLine, { marginTop: 0 }]}>Từ chỗ bạn: {formatWalk(walkMeters)}</Text>
          </View>
        ) : null}
        <View style={styles.cardActions}>
          {picked.length ? (
            <Pressable
              onPress={toggleCommutes}
              style={[styles.small, commuteOn && styles.smallOn]}
              accessibilityLabel={commuteOn ? "Bỏ chuyến quen" : "Lưu chuyến quen"}
            >
              <Icon name="clock" size={15} color={commuteOn ? "#b7791f" : colors.ink} />
              <Text style={styles.smallText}>
                {commuteOn ? `Chuyến quen: ${picked.join(", ")}` : `Lưu chuyến quen: tuyến ${picked.join(", ")}`}
              </Text>
            </Pressable>
          ) : (
            <Text style={styles.hintSmall}>Chọn tuyến để lọc (chọn được nhiều tuyến).</Text>
          )}
          <Pressable onPress={alertArrive} style={styles.small}>
            <Icon name="bell" size={15} color={colors.ink} />
            <Text style={styles.smallText}>Báo khi tới gần điểm này</Text>
          </Pressable>
        </View>
      </View>

      {!data && loading ? <ActivityIndicator style={{ marginTop: 24 }} color={colors.ink} /> : null}
      {data && !rows.length ? (
        <Text style={styles.note}>
          {picked.length ? `Không có xe tuyến ${picked.join(", ")} sắp tới điểm này.` : "Chưa có xe nào sắp tới điểm này."}
        </Text>
      ) : null}
      {groupByFleet(rows).map((group) => (
        <FleetCard
          key={group.fleet}
          group={group}
          onMap={onMap}
          favRoutes={favRoutes}
          onToggleRoute={onToggleRoute}
          onAlert={alertBus}
          walkMeters={walkMeters}
        />
      ))}
      {depot.length ? (
        <View style={styles.depot}>
          <Text style={styles.depotTitle}>Xe sắp về bến — quay đầu sẽ qua điểm này</Text>
          {groupByFleet(depot).map((group) => (
            <FleetCard key={`depot-${group.fleet}`} group={group} onMap={onMap} favRoutes={favRoutes} onToggleRoute={onToggleRoute} />
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

// Điểm đã lưu ngay trên màn Xe sắp tới: bấm một cái là đổi điểm, khỏi sang tab Yêu thích.
function SavedStops({ list, current, onPick }) {
  if (!list?.length) return null;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={styles.saved}>
      {list.map((item, i) => {
        const on = sameStop(item, current);
        return (
          <Pressable
            key={`${item.id || item.name}-${i}`}
            onPress={() => !on && onPick(item)}
            style={({ pressed }) => [styles.savedChip, on && styles.chipActive, pressed && styles.pressed]}
            accessibilityLabel={`Xem xe tới ${item.name}`}
            accessibilityState={{ selected: on }}
          >
            <Icon name="star" size={13} color={on ? colors.yellow : "#b7791f"} filled />
            <Text style={[styles.savedText, on && styles.chipTextActive]} numberOfLines={1}>
              {item.pick?.length ? `${item.pick.join(", ")} · ` : ""}
              {item.name}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

function Chip({ label, active, onPress }) {
  return (
    <Pressable onPress={onPress} style={[styles.chip, active && styles.chipActive]}>
      <Text style={[styles.chipText, active && styles.chipTextActive]}>{label}</Text>
    </Pressable>
  );
}

// Bấm đầu thẻ: xem cả tuyến trên bản đồ; bấm một xe: đưa bản đồ tới xe đó.
function FleetCard({ group, onMap, favRoutes, onToggleRoute, onAlert, walkMeters }) {
  const first = group.buses[0];
  const code = routeCode(group.fleet);
  const starred = Boolean(code) && favRoutes.includes(code);
  return (
    <View style={styles.fleet}>
      <Pressable
        onPress={() => onMap?.(group.fleet)}
        style={({ pressed }) => [styles.fleetHead, pressed && styles.pressed]}
        accessibilityLabel={`Xem tuyến ${group.fleet} trên bản đồ`}
      >
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{group.fleet}</Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.fleetName} numberOfLines={2}>
            {group.name}
          </Text>
          <Text style={styles.muted}>
            {group.buses.length} xe · gần nhất {formatSeconds(first.TimeRemained)}
          </Text>
        </View>
        {code ? (
          <Pressable
            onPress={() => onToggleRoute(code)}
            hitSlop={8}
            style={[styles.starButton, starred && styles.iconButtonOn]}
            accessibilityLabel={starred ? `Bỏ tuyến ${code} khỏi yêu thích` : `Lưu tuyến ${code} vào yêu thích`}
          >
            <Icon name="star" size={18} color={starred ? "#b7791f" : colors.ink} filled={starred} />
          </Pressable>
        ) : null}
        {code && onAlert ? (
          <Pressable
            onPress={() => onAlert(code)}
            hitSlop={8}
            style={styles.starButton}
            accessibilityLabel={`Báo khi xe ${code} sắp tới`}
          >
            <Icon name="bell" size={17} color={colors.ink} />
          </Pressable>
        ) : null}
        <Icon name="map" size={20} color="#1d4ed8" />
      </Pressable>
      {group.buses.map((bus, index) => {
        const soon = Number(bus.TimeRemained) < 180;
        const state = walkMeters != null ? catchState(bus.TimeRemained, walkMeters) : "";
        return (
          <Pressable
            key={`${bus.BienKiemSoat}-${index}`}
            onPress={() => onMap?.(group.fleet, bus.BienKiemSoat)}
            style={({ pressed }) => [styles.busRow, soon && styles.busSoon, pressed && styles.pressed]}
          >
            <View>
              <Text style={styles.plate}>{formatPlate(bus.BienKiemSoat)}</Text>
              {state ? <Text style={[styles.catch, styles[`catch_${state}`]]}>{CATCH_TEXT[state]}</Text> : null}
            </View>
            <View style={{ alignItems: "flex-end" }}>
              <Text style={styles.eta}>
                {[formatSeconds(bus.TimeRemained), formatMeters(bus.PartRemained)].filter(Boolean).join(" · ")}
              </Text>
              <Text style={styles.at}>{arriveAt(bus.TimeRemained)}</Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

// ---- Tìm điểm ----
function Search({ ready, error, onPick, recent, onClearRecent, userPos, initialQuery = "" }) {
  const [query, setQuery] = useState(initialQuery);
  const [near, setNear] = useState(null);
  const [locating, setLocating] = useState(false);
  const [locError, setLocError] = useState("");

  const results = useMemo(() => (ready && query.trim().length >= 2 ? searchStops(query) : []), [ready, query]);
  // Đã có vị trí: hiện sẵn vài điểm gần nhất, khỏi phải bấm "Gần tôi".
  const nearAuto = useMemo(
    () => (ready && userPos ? stopsNear(userPos.lat, userPos.lng, 600, 5) : []),
    [ready, userPos]
  );

  const findNear = async () => {
    setLocError("");
    setLocating(true);
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (permission.status !== "granted") {
        setLocError("Chưa được phép dùng vị trí.");
        return;
      }
      const position =
        (await Location.getLastKnownPositionAsync({ maxAge: 60000 })) ||
        (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
      const list = stopsNear(position.coords.latitude, position.coords.longitude);
      setNear(list);
      if (!list.length) setLocError("Không có điểm dừng nào trong 600 m.");
    } catch (e) {
      setLocError(e.message || "Không lấy được vị trí.");
    } finally {
      setLocating(false);
    }
  };

  if (!ready) {
    return (
      <View style={styles.empty}>
        {error ? (
          <Text style={styles.emptyText}>{error}</Text>
        ) : (
          <>
            <ActivityIndicator color={colors.ink} />
            <Text style={styles.emptyText}>Đang tải danh sách điểm dừng (lần đầu có thể mất khoảng 1 phút)…</Text>
          </>
        )}
      </View>
    );
  }

  const searching = query.trim().length >= 2;
  const idle = !searching && !near;
  const showRecent = idle && recent.length > 0;
  const list = searching ? results : near || recent;
  return (
    <View style={{ flex: 1 }}>
      <View style={styles.searchBar}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Tên điểm, phố… (vd: Bà Triệu)"
          style={styles.input}
          autoCorrect={false}
          clearButtonMode="while-editing"
        />
        <Pressable style={styles.secondary} onPress={findNear} disabled={locating}>
          <Icon name="locate" size={17} color={colors.ink} />
          <Text style={styles.secondaryText}>{locating ? "Đang tìm…" : "Gần tôi"}</Text>
        </Pressable>
      </View>
      {locError ? <Text style={styles.note}>{locError}</Text> : null}
      {searching && !results.length ? <Text style={styles.note}>Không tìm thấy điểm nào.</Text> : null}
      <FlatList
        data={list}
        keyExtractor={(item, i) => `${item.id || item.name}-${i}`}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={
          <>
            {idle && nearAuto.length ? (
              <>
                <View style={styles.recentHead}>
                  <View style={styles.inline}>
                    <Icon name="pin" size={15} color={colors.muted} />
                    <Text style={styles.recentTitle}>Gần bạn</Text>
                  </View>
                </View>
                {nearAuto.map((item, i) => (
                  <StopRow key={`near-${item.id || item.name}-${i}`} stop={item} onPress={() => onPick(item)} />
                ))}
                <View style={{ height: 14 }} />
              </>
            ) : null}
            {showRecent ? (
              <View style={styles.recentHead}>
                <View style={styles.inline}>
                  <Icon name="clock" size={15} color={colors.muted} />
                  <Text style={styles.recentTitle}>Gần đây</Text>
                </View>
                <Pressable onPress={onClearRecent} hitSlop={8} accessibilityLabel="Xóa điểm gần đây" style={styles.inline}>
                  <Icon name="trash" size={15} color="#1d4ed8" />
                  <Text style={styles.mapLink}>Xóa</Text>
                </Pressable>
              </View>
            ) : null}
          </>
        }
        renderItem={({ item }) => <StopRow stop={item} onPress={() => onPick(item)} />}
      />
    </View>
  );
}

function StopRow({ stop, onPress, right }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.stopRow, pressed && { opacity: 0.6 }]}>
      <View style={{ flex: 1 }}>
        <Text style={styles.stopRowName}>{stop.name}</Text>
        {stop.pick?.length ? <Text style={styles.pickLine}>Tuyến đã lưu: {stop.pick.join(", ")}</Text> : null}
        <Text style={styles.muted} numberOfLines={1}>
          {[stop.meters != null ? `${stop.meters} m` : "", stop.address, sortRoutes(stop.routes || []).join(", ")]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
      {right}
    </Pressable>
  );
}

// ---- Yêu thích ----
function Favorites({ list, current, onPick, onRemove, routes, onToggleRoute, onMap, onNetwork }) {
  const [code, setCode] = useState("");
  const addRoute = () => {
    const next = routeCode(code);
    if (!next) return;
    onToggleRoute(next, true);
    setCode("");
  };
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 }}>
      <Text style={styles.sectionTitle}>Tuyến yêu thích</Text>
      <View style={styles.searchBar}>
        <TextInput
          value={code}
          onChangeText={setCode}
          onSubmitEditing={addRoute}
          placeholder="Mã tuyến, vd: 32"
          autoCapitalize="characters"
          autoCorrect={false}
          maxLength={10}
          returnKeyType="done"
          style={styles.input}
        />
        <Pressable style={styles.secondary} onPress={addRoute}>
          <Icon name="plus" size={17} color={colors.ink} />
          <Text style={styles.secondaryText}>Thêm</Text>
        </Pressable>
      </View>
      {routes.length ? (
        <View style={styles.routeGrid}>
          {routes.map((item) => (
            <View key={item} style={styles.routeItem}>
              <Pressable
                onPress={() => onMap(item)}
                style={({ pressed }) => [styles.badge, pressed && styles.pressed]}
                accessibilityLabel={`Xem tuyến ${item} trên bản đồ`}
              >
                <Text style={styles.badgeText}>{item}</Text>
              </Pressable>
              <Pressable onPress={() => onToggleRoute(item)} style={styles.remove} accessibilityLabel={`Bỏ tuyến ${item}`}>
                <Icon name="close" size={18} color={colors.muted} />
              </Pressable>
            </View>
          ))}
        </View>
      ) : (
        <Text style={styles.note}>Chưa có tuyến nào. Bấm ngôi sao trên thẻ tuyến ở màn Xe sắp tới, hoặc nhập mã tuyến.</Text>
      )}

      <Text style={styles.sectionTitle}>Điểm yêu thích</Text>
      {list.length ? (
        list.map((item, i) => (
          <StopRow
            key={`${item.id || item.name}-${i}`}
            stop={item}
            onPress={() => onPick(item)}
            right={
              <Pressable onPress={() => onRemove(item)} style={styles.remove} accessibilityLabel="Bỏ lưu">
                {sameStop(item, current) ? (
                  <Icon name="star" size={18} color="#b7791f" filled />
                ) : (
                  <Icon name="close" size={18} color={colors.muted} />
                )}
              </Pressable>
            }
          />
        ))
      ) : (
        <Text style={styles.note}>Chưa lưu điểm nào. Bấm ngôi sao ở màn Xe sắp tới để lưu.</Text>
      )}

      <Pressable onPress={onNetwork} style={[styles.small, styles.netLink]} accessibilityLabel="Nhật ký mạng">
        <Icon name="signal" size={15} color={colors.ink} />
        <Text style={styles.smallText}>Nhật ký mạng (khi app lỗi mạng)</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.paper },
  header: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 6 },
  headerRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  netButton: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 10, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.card },
  netButtonActive: { backgroundColor: colors.ink, borderColor: colors.ink },
  netButtonText: { fontSize: 12, fontWeight: "700", color: colors.ink },
  kicker: { fontSize: 11, letterSpacing: 1, color: "#b7791f", fontWeight: "700" },
  title: { fontSize: 20, fontWeight: "800", color: colors.ink },
  body: { flex: 1 },
  tabs: { flexDirection: "row", gap: 6, padding: 8, borderTopWidth: 1, borderColor: colors.line, backgroundColor: colors.paper },
  tab: { flex: 1, paddingVertical: 7, gap: 3, borderRadius: 12, alignItems: "center", backgroundColor: colors.card, borderWidth: 1, borderColor: colors.line },
  tabActive: { backgroundColor: colors.ink, borderColor: colors.ink },
  tabText: { fontSize: 11, fontWeight: "600", color: colors.ink },
  tabCount: {
    position: "absolute",
    top: -6,
    right: -12,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 9,
    backgroundColor: colors.yellow,
    alignItems: "center",
    justifyContent: "center",
  },
  tabCountText: { fontSize: 10, fontWeight: "800", color: colors.ink },
  mapLink: { fontSize: 12, fontWeight: "700", color: "#1d4ed8" },
  pressed: { opacity: 0.6 },
  tabTextActive: { color: "#fff" },
  scroll: { padding: 12, paddingBottom: 24, gap: 10 },
  card: { backgroundColor: colors.card, borderRadius: 16, borderWidth: 1, borderColor: colors.line, padding: 14 },
  stopHead: { flexDirection: "row", gap: 10, alignItems: "flex-start" },
  stopName: { fontSize: 18, fontWeight: "800", color: colors.ink, marginVertical: 2 },
  muted: { fontSize: 13, color: colors.muted },
  iconButton: { width: 44, height: 44, borderRadius: 22, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" },
  iconButtonOn: { backgroundColor: colors.yellowSoft, borderColor: colors.yellow },
  iconText: { fontSize: 22, color: colors.ink },
  chips: { marginTop: 10, flexGrow: 0 },
  chip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: colors.line, marginRight: 6, backgroundColor: colors.card },
  chipActive: { backgroundColor: colors.ink, borderColor: colors.ink },
  chipText: { fontSize: 13, fontWeight: "700", color: colors.ink },
  chipTextActive: { color: "#fff" },
  saved: { gap: 6 },
  pickLine: { fontSize: 13, fontWeight: "700", color: "#b7791f", marginTop: 1 },
  netLink: { alignSelf: "flex-start", marginHorizontal: 16, marginTop: 24 },
  savedChip: { flexDirection: "row", alignItems: "center", gap: 5, maxWidth: 220, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.card },
  savedText: { fontSize: 13, fontWeight: "700", color: colors.ink, flexShrink: 1 },
  status: { marginTop: 10, fontSize: 12, color: colors.muted },
  note: { padding: 14, color: colors.muted, fontSize: 14 },
  fleet: { backgroundColor: colors.card, borderRadius: 16, borderWidth: 1, borderColor: colors.line, overflow: "hidden" },
  fleetHead: { flexDirection: "row", gap: 12, alignItems: "center", padding: 12 },
  badge: { minWidth: 56, paddingHorizontal: 8, height: 44, borderRadius: 12, backgroundColor: colors.yellow, alignItems: "center", justifyContent: "center" },
  badgeText: { fontSize: 17, fontWeight: "800", color: colors.ink },
  fleetName: { fontSize: 15, fontWeight: "700", color: colors.ink },
  busRow: { flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: 1, borderColor: colors.line },
  busSoon: { backgroundColor: colors.amberSoft },
  plate: { fontSize: 14, color: colors.muted, fontVariant: ["tabular-nums"] },
  eta: { fontSize: 14, fontWeight: "700", color: colors.ink },
  depot: { gap: 10, opacity: 0.85 },
  depotTitle: { fontSize: 13, fontWeight: "700", color: colors.muted, marginTop: 6 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 14 },
  emptyText: { fontSize: 15, color: colors.muted, textAlign: "center" },
  primary: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, backgroundColor: colors.ink, paddingHorizontal: 18, paddingVertical: 12, borderRadius: 12 },
  primaryText: { color: "#fff", fontWeight: "700" },
  searchBar: { flexDirection: "row", gap: 8, padding: 12 },
  input: { flex: 1, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.line, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  secondary: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, justifyContent: "center", borderRadius: 12, backgroundColor: colors.yellow },
  secondaryText: { fontWeight: "700", color: colors.ink },
  stopRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderColor: colors.line, backgroundColor: colors.card },
  stopRowName: { fontSize: 15, fontWeight: "700", color: colors.ink },
  bellText: { fontSize: 15 },
  catch: { fontSize: 11, fontWeight: "800", marginTop: 2 },
  catch_ok: { color: colors.green },
  catch_hurry: { color: "#b7791f" },
  catch_miss: { color: colors.red },
  at: { fontSize: 12, color: colors.muted, fontVariant: ["tabular-nums"] },
  walkLine: { marginTop: 6, fontSize: 13, color: colors.ink, fontWeight: "600" },
  cardActions: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 10 },
  small: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.paper },
  smallOn: { backgroundColor: colors.yellowSoft, borderColor: colors.yellow },
  smallText: { fontSize: 12, fontWeight: "700", color: colors.ink },
  hintSmall: { fontSize: 12, color: colors.muted, alignSelf: "center" },
  nearNote: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8, paddingHorizontal: 4 },
  nearText: { fontSize: 13, fontWeight: "700", color: colors.green },
  inline: { flexDirection: "row", alignItems: "center", gap: 5 },
  sectionTitle: { fontSize: 15, fontWeight: "800", color: colors.ink, paddingHorizontal: 16, paddingTop: 16 },
  routeGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 12 },
  routeItem: { flexDirection: "row", alignItems: "center", backgroundColor: colors.card, borderWidth: 1, borderColor: colors.line, borderRadius: 14, padding: 4 },
  starButton: { width: 36, height: 36, borderRadius: 18, borderWidth: 1, borderColor: colors.line, alignItems: "center", justifyContent: "center" },
  starText: { fontSize: 18, color: colors.ink },
  recentHead: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 16, paddingBottom: 6 },
  recentTitle: { fontSize: 13, fontWeight: "700", color: colors.muted },
  remove: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  removeText: { fontSize: 18, color: colors.muted },
});
