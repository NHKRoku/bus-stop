// Tìm đường A → B bằng xe buýt và tàu điện 2A: đi thẳng một tuyến, hoặc đổi tuyến một lần.
// Dữ liệu: danh mục điểm dừng timbus (lưới ô 0,01°) + thứ tự trạm từng chiều của tuyến (timbusFleet).
// Thời gian ước tính: đi bộ 75 m/phút, xe ~15 km/h cộng 20 giây mỗi trạm, đổi tuyến chờ 8 phút.
// Các phương án tốt nhất được tính lại bằng dữ liệu thật (xuất phát ngay lúc tìm): chờ xe thật đầu
// tiên còn kịp bắt ở trạm lên, và nếu thấy cùng xe đó ở trạm xuống thì lấy luôn giờ tới thật.

const LIVE_CHECK = 8; // số phương án được tính lại bằng dữ liệu thật
// Chờ xe thật tối đa bấy nhiêu; trạm chưa trả lời kịp thì dùng thời gian chờ ước tính
// (một trạm timbus/VinBus treo không được kéo cả lượt tìm đường lên 20–30 giây).
const LIVE_WAIT_MS = 3000;
// Chờ thứ tự trạm của tuyến (timbus) tối đa bấy nhiêu; tuyến chưa có thì lượt này bỏ qua,
// việc lấy vẫn chạy tiếp ở nền và vào bộ đệm cho lượt sau.
const LINES_WAIT_MS = 4000;
const WALK_M_PER_MIN = 75;
const BUS_M_PER_MIN = 250;
const STOP_DWELL_MIN = 1 / 3;
const TRANSFER_WAIT_MIN = 8;
const FIRST_WAIT_MIN = 5;
const WALK_MAX = 700; // đi bộ tối đa tới/khỏi trạm
const TRANSFER_WALK_MAX = 250; // đi bộ tối đa khi đổi tuyến
const TILE_DEG = 0.01;
// Tốc độ thật của tuyến (suy từ xe đang chạy) được giới hạn trong 6–30 km/h để bỏ số lạ.
const SPEED_MIN = 6 / 3.6;
const SPEED_MAX = 30 / 3.6;
const MISSED_MAX_S = 10 * 60;

// Tàu điện: không có vị trí tàu thật. timbus có ga (mã "Metro2A", mỗi chiều một mã ga) nhưng
// không có tuyến/thứ tự ga, nên ga khai báo ở đây (mã + tọa độ lấy từ timbus), thời gian theo
// lịch chạy công bố.
// [tên ga, mã ga chiều đi Yên Nghĩa, mã ga chiều về Cát Linh, vĩ độ, kinh độ]
const LINE_2A_STATIONS = [
  ["Ga Cát Linh", "5986", "5986", 21.028354, 105.827306],
  ["Ga La Thành", "5987", "6007", 21.02023, 105.82538],
  ["Ga Thái Hà", "5988", "6006", 21.0146, 105.81945],
  ["Ga Láng", "5989", "6005", 21.00655, 105.8161],
  ["Ga Thượng Đình", "5990", "6004", 20.9978, 105.81228],
  ["Ga Vành Đai 3", "5991", "6003", 20.99245, 105.80448],
  ["Ga Phùng Khoang", "5992", "6002", 20.98433, 105.79308],
  ["Ga Văn Quán", "5993", "6001", 20.97783, 105.78487],
  ["Ga Hà Đông", "5994", "6000", 20.9703, 105.77497],
  ["Ga La Khê", "5995", "5999", 20.96375, 105.76683],
  ["Ga Văn Khê", "5996", "5998", 20.95567, 105.75615],
  ["Ga Yên Nghĩa", "5997", "5997", 20.949833, 105.748417],
];
const metroStation = (row, idIndex) => ({ id: row[idIndex], name: row[0], lat: row[3], lng: row[4] });

const METRO_LINES = [
  {
    code: "METRO2A",
    label: "2A",
    name: "Tàu điện 2A Cát Linh – Hà Đông",
    go: LINE_2A_STATIONS.map((row) => metroStation(row, 1)),
    re: [...LINE_2A_STATIONS].reverse().map((row) => metroStation(row, 2)),
    mPerMin: 570, // 13 km toàn tuyến ~23 phút, đã gồm dừng ga
    accessMin: 2, // vào ga, mua/quẹt vé, lên sân ga
    open: [5 * 60 + 30, 22 * 60], // giờ chạy (phút trong ngày, giờ Hà Nội)
    peak: [[6 * 60 + 30, 8 * 60 + 30], [16 * 60 + 30, 18 * 60 + 30]],
    headwayPeak: 6,
    headway: 10,
  },
];
const METRO_BY_CODE = new Map(METRO_LINES.map((metro) => [metro.code, metro]));
// Mọi ga (id → { ga, tuyến }) để tìm ga gần điểm đi/điểm đến.
const METRO_STOPS = new Map();
for (const metro of METRO_LINES) {
  for (const stop of [...metro.go, ...metro.re]) {
    if (!METRO_STOPS.has(stop.id)) METRO_STOPS.set(stop.id, { ...stop, routes: [metro.code] });
  }
}

// Phút trong ngày theo giờ Hà Nội (UTC+7), máy chủ có thể chạy giờ UTC.
function hanoiMinuteOfDay(ms) {
  return Math.floor(ms / 60000 + 7 * 60) % (24 * 60);
}

// Thời gian chờ tàu trung bình (nửa giãn cách) khi tới sân ga lúc `ms`; null nếu ngoài giờ chạy.
function metroWait(metro, ms) {
  const minute = hanoiMinuteOfDay(ms);
  if (minute < metro.open[0] || minute > metro.open[1]) return null;
  const peak = metro.peak.some(([a, b]) => minute >= a && minute <= b);
  return Math.ceil((peak ? metro.headwayPeak : metro.headway) / 2);
}

module.exports = function createPlanner({ catalogNow, timbusFleet, metersBetween, pooled, arrivalsAt }) {
  function stopsAround(catalog, lat, lng, maxMeters) {
    const row = Math.floor(lat / TILE_DEG);
    const col = Math.floor(lng / TILE_DEG);
    const out = [];
    for (let dr = -1; dr <= 1; dr += 1) {
      for (let dc = -1; dc <= 1; dc += 1) {
        for (const stop of catalog.grid.get(`${row + dr}_${col + dc}`) || []) {
          const meters = metersBetween(lat, lng, stop.lat, stop.lng);
          if (meters <= maxMeters) out.push({ stop, meters });
        }
      }
    }
    return out.sort((a, b) => a.meters - b.meters);
  }

  // Thứ tự trạm của một chiều + quãng đường cộng dồn (để tính thời gian đi xe).
  function line(code, direction, stations) {
    const stops = stations.filter((stop) => Number.isFinite(stop.lat) && Number.isFinite(stop.lng));
    const dist = [0];
    for (let i = 1; i < stops.length; i += 1) {
      dist.push(dist[i - 1] + metersBetween(stops[i - 1].lat, stops[i - 1].lng, stops[i].lat, stops[i].lng));
    }
    return { code, direction, stops, dist, index: new Map(stops.map((stop, i) => [stop.id, i])) };
  }

  const metroLine = (metro, direction, stops) => Object.assign(line(metro.code, direction, stops), { metro });

  // Ga tàu trong vùng đi bộ (không có trong danh mục timbus vì không thuộc tuyến xe nào).
  function metroAround(lat, lng, maxMeters) {
    const out = [];
    for (const stop of METRO_STOPS.values()) {
      const meters = metersBetween(lat, lng, stop.lat, stop.lng);
      if (meters <= maxMeters) out.push({ stop, meters });
    }
    return out;
  }

  async function linesFor(codes) {
    const out = [];
    const busCodes = [];
    for (const code of codes) {
      const metro = METRO_BY_CODE.get(String(code).toUpperCase());
      if (!metro) {
        busCodes.push(code);
        continue;
      }
      out.push(metroLine(metro, 0, metro.go), metroLine(metro, 1, metro.re));
    }
    const got = new Map(); // mã tuyến → fleet (đã có kết quả)
    // Hỏi mọi tuyến cùng lúc (không xếp hàng): tuyến đã có trong bộ đệm trả ngay, không phải
    // đứng sau vài tuyến đang treo chờ timbus. Bộ đệm gộp các lượt hỏi trùng và tạm không hỏi
    // lại tuyến vừa lỗi, nên số lượt hỏi timbus thật vẫn ít.
    const all = Promise.all(
      busCodes.map((code) =>
        Promise.resolve()
          .then(() => timbusFleet(code))
          .catch(() => null)
          .then((fleet) => {
            got.set(code, fleet);
          })
      )
    );
    let timer;
    await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, LINES_WAIT_MS); })]);
    clearTimeout(timer);
    for (const code of busCodes) {
      const fleet = got.get(code);
      if (!fleet) continue;
      if (fleet.go.length > 1) out.push(line(fleet.code, 0, fleet.go));
      if (fleet.re.length > 1) out.push(line(fleet.code, 1, fleet.re));
    }
    return out;
  }

  function rideMinutes(ln, from, to) {
    if (ln.metro) return (ln.dist[to] - ln.dist[from]) / ln.metro.mPerMin;
    return (ln.dist[to] - ln.dist[from]) / BUS_M_PER_MIN + (to - from) * STOP_DWELL_MIN;
  }

  // Thời gian chờ ước tính khi chưa có xe thật: tàu theo lịch (cộng thời gian vào ga),
  // xe buýt 5 phút (chặng đầu) / 8 phút (đổi tuyến). Tàu ngoài giờ chạy → null.
  function estimateWait(ln, first, ms = Date.now()) {
    if (ln.metro) {
      const wait = metroWait(ln.metro, ms);
      return wait == null ? null : wait + ln.metro.accessMin;
    }
    return first ? FIRST_WAIT_MIN : TRANSFER_WAIT_MIN;
  }

  const walkMinutes = (meters) => meters / WALK_M_PER_MIN;

  function stopInfo(stop) {
    return { id: stop.id, name: stop.name, lat: stop.lat, lng: stop.lng };
  }

  function busLeg(ln, from, to) {
    return {
      type: "bus",
      route: ln.metro ? ln.metro.label : ln.code,
      ...(ln.metro ? { mode: "metro", name: ln.metro.name } : {}),
      direction: ln.direction,
      towards: ln.stops[ln.stops.length - 1].name,
      from: stopInfo(ln.stops[from]),
      to: stopInfo(ln.stops[to]),
      stops: to - from,
      minutes: Math.round(rideMinutes(ln, from, to)),
      meters: Math.round(ln.dist[to] - ln.dist[from]),
      // Tọa độ các trạm dọc chặng (để app vẽ lộ trình lên bản đồ).
      path: ln.stops.slice(from, to + 1).map((stop) => [Number(stop.lat.toFixed(6)), Number(stop.lng.toFixed(6))]),
      _ride: { ln, from, to },
    };
  }

  const busCode = (bus) => String(bus.Fleet || "").trim().toUpperCase();
  function realPlate(bus) {
    const plate = String(bus.BienKiemSoat || "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
    return /^\d{2}[A-Z]{1,2}\d{4,5}$/.test(plate) ? plate : "";
  }

  // Tốc độ thật lúc này của từng tuyến (m/giây), suy từ xe đang tới các trạm đã hỏi: quãng còn lại /
  // thời gian còn lại (đã gồm dừng trạm, đèn đỏ, tắc đường). Giờ cao điểm xe chỉ ~10 km/h, chậm hơn
  // nhiều so với mức ước tính cố định, khiến giờ tới trạm đổi tuyến (và xe chặng 2) bị tính sớm.
  function routeSpeeds(buses) {
    const sums = new Map(); // tuyến → { meters, seconds, seen }
    for (const rows of buses.values()) {
      for (const bus of rows) {
        const plate = realPlate(bus);
        const meters = Number(bus.PartRemained);
        const seconds = Number(bus.TimeRemained);
        if (!plate || !(meters >= 500) || !(seconds >= 120)) continue;
        const code = busCode(bus);
        const sum = sums.get(code) || { meters: 0, seconds: 0, seen: new Set() };
        if (sum.seen.has(plate)) continue; // một xe tính một lần (lấy ở trạm gặp trước)
        sum.seen.add(plate);
        sum.meters += meters;
        sum.seconds += seconds;
        sums.set(code, sum);
      }
    }
    const out = new Map();
    for (const [code, sum] of sums) {
      if (sum.meters < 1500) continue; // quá ít dữ liệu
      out.set(code, Math.min(SPEED_MAX, Math.max(SPEED_MIN, sum.meters / sum.seconds)));
    }
    return out;
  }

  // Tính lại thời gian một phương án theo xe thật, xuất phát ngay bây giờ (t = giây kể từ lúc tìm).
  function timeLive(option, buses, now, speeds = new Map()) {
    let t = 0;
    let first = true;
    let liveLegs = 0;
    // Giờ tới trạm có chắc không: chỉ chắc khi mọi chặng xe trước đó đều theo xe thật cả lúc chờ lẫn lúc đi.
    let sure = true;
    for (const leg of option.legs) {
      if (leg.type === "walk") {
        t += walkMinutes(leg.meters) * 60;
        continue;
      }
      const { ln, from, to } = leg._ride;
      if (ln.metro) {
        // Tàu: không có vị trí thật, chờ theo giãn cách lịch chạy tại giờ tới ga.
        const wait = estimateWait(ln, first, now + t * 1000);
        if (wait == null) {
          option.closed = true;
          return;
        }
        const rideSeconds = rideMinutes(ln, from, to) * 60;
        leg.wait = { minutes: wait, live: false, schedule: true, ...(first ? {} : { reachIn: Math.round(t), ...(sure ? {} : { reachGuess: true }) }) };
        leg.minutes = Math.max(1, Math.round(rideSeconds / 60));
        t += wait * 60 + rideSeconds;
        first = false;
        sure = false; // tàu theo lịch, không có vị trí thật
        continue;
      }
      const code = String(ln.code).toUpperCase();
      const at = (id) => (buses.get(id) || []).filter((bus) => busCode(bus) === code && Number.isFinite(Number(bus.TimeRemained)));
      const coming = at(ln.stops[from].id).sort((a, b) => Number(a.TimeRemained) - Number(b.TimeRemained));
      const catchable = coming.find((bus) => Number(bus.TimeRemained) >= t);
      // Xe tới trạm trước khi kịp ra tới nơi (để báo "có xe nhưng không kịp").
      // (chỉ nhắc khi lỡ trong vòng 10 phút; xe đã qua từ lâu trước lúc ra tới thì không có ích.)
      const missed = coming.filter((bus) => Number(bus.TimeRemained) < t && t - Number(bus.TimeRemained) <= MISSED_MAX_S).pop();
      // Đi xe: theo tốc độ thật của tuyến nếu có, không thì mức ước tính cố định.
      const speed = speeds.get(code);
      let rideSeconds = speed ? (ln.dist[to] - ln.dist[from]) / speed : rideMinutes(ln, from, to) * 60;
      const reachIn = Math.round(t); // lúc ra tới trạm lên (giây kể từ lúc tìm)
      const reach = first ? {} : { reachIn, ...(sure ? {} : { reachGuess: true }) };
      let liveRide = false;
      if (catchable) {
        const eta = Number(catchable.TimeRemained);
        const plate = realPlate(catchable);
        leg.wait = { minutes: Math.round((eta - t) / 60), live: true, busIn: Math.round(eta), plate: plate || null, ...reach };
        if (missed) leg.wait.missedIn = Math.round(Number(missed.TimeRemained));
        t = eta;
        liveLegs += 1;
        const there = plate && at(ln.stops[to].id).find((bus) => realPlate(bus) === plate && Number(bus.TimeRemained) > eta);
        if (there) {
          rideSeconds = Number(there.TimeRemained) - eta;
          leg.liveRide = true;
          liveRide = true;
        }
      } else {
        const wait = estimateWait(ln, first);
        leg.wait = { minutes: wait, live: false, ...reach };
        if (missed) leg.wait.missedIn = Math.round(Number(missed.TimeRemained));
        t += wait * 60;
      }
      if (speed && !liveRide) leg.liveSpeed = Math.round(speed * 3.6); // km/h, để hiện "theo tốc độ xe đang chạy"
      leg.minutes = Math.max(1, Math.round(rideSeconds / 60));
      t += rideSeconds;
      first = false;
      if (!catchable || !liveRide) sure = false;
    }
    option.minutes = Math.round(t / 60);
    option.live = liveLegs > 0;
  }

  // Xe sắp tới các trạm lên/xuống của những phương án cần kiểm tra: id trạm → [xe].
  async function busesAt(options) {
    const stops = new Map(); // id → trạm
    for (const option of options) {
      for (const leg of option.legs) {
        if (leg.type !== "bus" || leg._ride.ln.metro) continue;
        const { ln, from, to } = leg._ride;
        for (const stop of [ln.stops[from], ln.stops[to]]) stops.set(stop.id, stop);
      }
    }
    const list = [...stops.values()];
    const deadline = Date.now() + LIVE_WAIT_MS;
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), LIVE_WAIT_MS);
    });
    try {
      const rows = await pooled(list, 6, (stop) =>
        Date.now() >= deadline
          ? null // hết giờ: trạm còn trong hàng đợi thì thôi không hỏi
          : Promise.race([Promise.resolve(arrivalsAt(stop)).catch(() => []), late])
      );
      return new Map(list.map((stop, i) => [stop.id, Array.isArray(rows[i]) ? rows[i] : []]));
    } finally {
      clearTimeout(timer);
    }
  }

  function strip({ closed, ...option }) {
    return { ...option, legs: option.legs.map(({ _ride, ...leg }) => leg) };
  }

  function walkLeg(meters, toName) {
    return { type: "walk", meters: Math.round(meters), minutes: Math.max(1, Math.round(walkMinutes(meters))), to: toName };
  }

  // Trạm của chiều tuyến nằm trong vùng đi bộ: id → mét đi bộ.
  function reach(ln, near) {
    const out = [];
    for (const [id, meters] of near) {
      const i = ln.index.get(id);
      if (i != null) out.push({ i, meters });
    }
    return out;
  }

  async function plan(from, to, opts = {}) {
    const limit = opts.limit || 5;
    const started = Date.now();
    const timing = {}; // ms từng bước, để đo khi máy chủ chậm
    const catalog = await catalogNow();
    timing.catalog = Date.now() - started;
    if (!catalog) throw new Error("Dữ liệu điểm dừng đang được tải, thử lại sau.");
    const direct = metersBetween(from.lat, from.lng, to.lat, to.lng);
    const around = (p) => [...stopsAround(catalog, p.lat, p.lng, WALK_MAX), ...metroAround(p.lat, p.lng, WALK_MAX)];
    const nearFrom = new Map(around(from).map(({ stop, meters }) => [stop.id, meters]));
    const nearTo = new Map(around(to).map(({ stop, meters }) => [stop.id, meters]));
    if (!nearFrom.size || !nearTo.size) {
      return { options: [], walkMeters: Math.round(direct), note: !nearFrom.size ? "Không có điểm dừng gần điểm đi." : "Không có điểm dừng gần điểm đến." };
    }
    const routesAt = (near) => {
      const codes = new Set();
      for (const id of near.keys()) {
        for (const code of (catalog.stops.get(id) || METRO_STOPS.get(id))?.routes || []) codes.add(String(code).toUpperCase());
      }
      return codes;
    };
    const fromCodes = routesAt(nearFrom);
    const toCodes = routesAt(nearTo);
    const lines = await linesFor(new Set([...fromCodes, ...toCodes]));
    timing.lines = Date.now() - started - timing.catalog;
    const options = [];
    // Chờ ước tính lúc tìm (tàu ngoài giờ chạy → không dùng được).
    const waitNow = (ln, first) => {
      const wait = estimateWait(ln, first);
      return wait == null ? Infinity : wait;
    };

    // Đi thẳng một tuyến.
    for (const ln of lines) {
      const boards = reach(ln, nearFrom);
      const alights = reach(ln, nearTo);
      let best = null;
      for (const b of boards) {
        for (const a of alights) {
          if (a.i <= b.i) continue;
          const minutes = walkMinutes(b.meters) + waitNow(ln, true) + rideMinutes(ln, b.i, a.i) + walkMinutes(a.meters);
          if (!best || minutes < best.minutes) best = { minutes, b, a };
        }
      }
      if (!best || !Number.isFinite(best.minutes)) continue;
      options.push({
        minutes: Math.round(best.minutes),
        transfers: 0,
        walkMeters: Math.round(best.b.meters + best.a.meters),
        legs: [
          walkLeg(best.b.meters, ln.stops[best.b.i].name),
          busLeg(ln, best.b.i, best.a.i),
          walkLeg(best.a.meters, "điểm đến"),
        ],
      });
    }

    // Đổi tuyến một lần: tuyến 1 đi qua gần A, tuyến 2 đi qua gần B, hai trạm đổi cách nhau ≤ 250 m.
    const firstLines = lines.filter((ln) => fromCodes.has(ln.code)).map((ln) => ({ ln, boards: reach(ln, nearFrom) })).filter((x) => x.boards.length);
    const secondLines = lines.filter((ln) => toCodes.has(ln.code)).map((ln) => ({ ln, alights: reach(ln, nearTo) })).filter((x) => x.alights.length);
    const transferGrid = new Map(); // ô ~250 m → [{second, m}]
    const cell = (lat, lng) => `${Math.floor(lat / 0.0025)}_${Math.floor(lng / 0.0025)}`;
    secondLines.forEach((second, s) => {
      const lastAlight = Math.max(...second.alights.map((a) => a.i));
      for (let m = 0; m < lastAlight; m += 1) {
        const stop = second.ln.stops[m];
        const key = cell(stop.lat, stop.lng);
        if (!transferGrid.has(key)) transferGrid.set(key, []);
        transferGrid.get(key).push({ s, m });
      }
    });
    const bestPair = new Map(); // "tuyến1>tuyến2" → phương án tốt nhất
    for (const first of firstLines) {
      const ln1 = first.ln;
      const board = first.boards.reduce((best, b) => (!best || walkMinutes(b.meters) - ln1.dist[b.i] / BUS_M_PER_MIN < walkMinutes(best.meters) - ln1.dist[best.i] / BUS_M_PER_MIN ? b : best), null);
      // Mỗi chặng đổi tuyến đi ít nhất 2 trạm (đi 1 trạm thì thà đi bộ).
      for (let k = board.i + 2; k < ln1.stops.length; k += 1) {
        const stop1 = ln1.stops[k];
        const r = Math.floor(stop1.lat / 0.0025);
        const c = Math.floor(stop1.lng / 0.0025);
        for (let dr = -1; dr <= 1; dr += 1) {
          for (let dc = -1; dc <= 1; dc += 1) {
            for (const { s, m } of transferGrid.get(`${r + dr}_${c + dc}`) || []) {
              const second = secondLines[s];
              const ln2 = second.ln;
              if (ln2.code === ln1.code) continue;
              const stop2 = ln2.stops[m];
              const walk = stop1.id === stop2.id ? 0 : metersBetween(stop1.lat, stop1.lng, stop2.lat, stop2.lng);
              if (walk > TRANSFER_WALK_MAX) continue;
              for (const a of second.alights) {
                if (a.i < m + 2) continue;
                const minutes =
                  walkMinutes(board.meters) + waitNow(ln1, true) + rideMinutes(ln1, board.i, k) +
                  walkMinutes(walk) + waitNow(ln2, false) + rideMinutes(ln2, m, a.i) + walkMinutes(a.meters);
                if (!Number.isFinite(minutes)) continue;
                const key = `${ln1.code}>${ln2.code}`;
                const old = bestPair.get(key);
                if (!old || minutes < old.minutes) {
                  bestPair.set(key, { minutes, ln1, board, k, walk, ln2, m, a });
                }
              }
            }
          }
        }
      }
    }
    for (const x of bestPair.values()) {
      options.push({
        minutes: Math.round(x.minutes),
        transfers: 1,
        walkMeters: Math.round(x.board.meters + x.walk + x.a.meters),
        legs: [
          walkLeg(x.board.meters, x.ln1.stops[x.board.i].name),
          busLeg(x.ln1, x.board.i, x.k),
          ...(x.walk > 20 ? [walkLeg(x.walk, x.ln2.stops[x.m].name)] : []),
          busLeg(x.ln2, x.m, x.a.i),
          walkLeg(x.a.meters, "điểm đến"),
        ],
      });
    }

    // Ưu tiên đi thẳng: phương án đổi tuyến phải nhanh hơn rõ (≥ 10 phút) mới xếp trên.
    const score = (o) => o.minutes + o.transfers * 10;
    const order = (a, b) => score(a) - score(b) || a.walkMeters - b.walkMeters;
    const pick = (list) => {
      list.sort(order);
      const directs = list.filter((o) => !o.transfers);
      return directs.length >= limit ? directs.slice(0, limit) : list.slice(0, limit);
    };
    const at = Date.now();
    let picked;
    let live = false;
    if (arrivalsAt) {
      // Tính lại bằng xe thật cho các phương án ước tính tốt nhất (đủ cả đi thẳng lẫn đổi tuyến).
      options.sort(order);
      const directs = options.filter((o) => !o.transfers).slice(0, LIVE_CHECK);
      const transfers = options.filter((o) => o.transfers).slice(0, Math.max(0, LIVE_CHECK - directs.length));
      const candidates = [...directs, ...transfers];
      try {
        const liveStart = Date.now();
        const buses = await busesAt(candidates);
        timing.live = Date.now() - liveStart;
        const speeds = routeSpeeds(buses);
        for (const option of candidates) timeLive(option, buses, at, speeds);
        const usable = candidates.filter((o) => !o.closed);
        live = usable.some((o) => o.live);
        picked = pick(usable);
      } catch {
        picked = pick(options);
      }
    } else {
      picked = pick(options);
    }
    return {
      at,
      live,
      options: picked.sort(order).map((option) => ({ ...strip(option), arriveAt: at + option.minutes * 60000 })),
      walkMeters: Math.round(direct),
      walkMinutes: Math.round(walkMinutes(direct)),
      timing: { ...timing, total: Date.now() - started },
    };
  }

  // Điểm dừng quanh một vị trí (gần trước), kèm tuyến.
  async function near(lat, lng, maxMeters = 600, limit = 12) {
    const catalog = await catalogNow();
    if (!catalog) return [];
    return stopsAround(catalog, lat, lng, maxMeters)
      .slice(0, limit)
      .map(({ stop, meters }) => ({ id: stop.id, name: stop.name, lat: stop.lat, lng: stop.lng, routes: stop.routes, meters: Math.round(meters) }));
  }

  return { plan, near };
};
