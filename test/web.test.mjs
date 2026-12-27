/* 웹 화면 쪽 로직 — 가짜 구글·가짜 OSM 응답으로만 돈다. node test/web.test.mjs */
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const plain = (v) => JSON.parse(JSON.stringify(v));

/* 새 창 하나 — disk 를 함께 쓰면 같은 브라우저의 다른 탭이 된다 */
function openTab(disk = new Map(), files = ["util", "money", "geo", "store", "weather", "render"]) {
  const w = {
    console, setTimeout, clearTimeout, URLSearchParams, AbortController,
    TP_CONFIG: {}, toasts: [], fetches: [], routes: () => ({ status: 500 }), diskFull: false,
    localStorage: {
      getItem: (k) => (disk.has(k) ? disk.get(k) : null),
      setItem: (k, v) => { if (w.diskFull) throw new Error("QuotaExceededError"); disk.set(k, v); },
      removeItem: (k) => disk.delete(k),
    },
    fetch: async (url) => {
      w.fetches.push(String(url));
      const r = w.routes(String(url));
      return { ok: r.status === 200, status: r.status, json: async () => r.body };
    },
  };
  w.window = w; w.globalThis = w;
  vm.createContext(w);
  for (const f of files) vm.runInContext(fs.readFileSync(`js/${f}.js`, "utf8"), w, { filename: f });
  w.TP.util.toast = (m) => w.toasts.push(m);
  return w;
}
/* 구글 흉내: search(q) 가 던지면 구글 오류 */
function fakeGoogle(w, { search, matrix }) {
  w.TP.gmaps = {
    hasKey: () => true, markBroken() {}, isBroken: () => false,
    lib: async () => ({ Place: { searchByText: async (o) => ({ places: await search(o.textQuery) }) } }),
  };
  w.google = { maps: { DistanceMatrixService: function () { this.getDistanceMatrix = (_r, cb) => { const [res, st] = matrix(); cb(res, st); }; } } };
}
const osm = (list) => ({ status: 200, body: list });
const spot = { name: "무료", display_name: "무료", lat: "1", lon: "2" };
const quota = () => { throw new Error("429 RESOURCE_EXHAUSTED"); };

/* ── 검색 캐시: 구글이 막힌 날의 무료 결과는 기억하지 않는다 ── */
{
  const disk = new Map();
  const w = openTab(disk);
  fakeGoogle(w, { search: quota });
  w.routes = () => osm([spot]);
  assert.equal((await w.TP.geo.geocode("가게"))[0].name, "무료");
  fakeGoogle(w, { search: () => [{ id: "g1", displayName: "진짜", location: { lat: 1, lng: 2 } }] });
  assert.equal((await w.TP.geo.geocode("가게"))[0].name, "진짜", "구글이 돌아오면 다시 찾아야 한다");
  fakeGoogle(w, { search: quota });
  assert.equal((await w.TP.geo.geocode("가게"))[0].name, "진짜", "구글 결과는 기억한다");

  // 예전 버전이 남긴 구분 없는 기록
  disk.set("akegazi.geo.v1", JSON.stringify({ 옛가게: { _t: Date.now(), v: [{ name: "무료", lat: 1, lon: 2 }] } }));
  const w2 = openTab(disk);
  fakeGoogle(w2, { search: () => [{ id: "g2", displayName: "진짜2", location: { lat: 1, lng: 2 } }] });
  assert.equal((await w2.TP.geo.geocode("옛가게"))[0].name, "진짜2");
}

/* ── 검색 실패와 '결과 없음'은 다르다 ── */
{
  const w = openTab();
  await assert.rejects(w.TP.geo.geocode("아무데"), "전부 실패하면 거부");
  w.routes = (u) => (u.includes("nominatim") ? { status: 429 } : { status: 200, body: {} });
  await assert.rejects(w.TP.geo.geocode("아무데"), "OSM 이 막혔는데 '없음'이라 하면 안 된다");
  w.routes = (u) => (u.includes("nominatim") ? osm([]) : { status: 200, body: {} });
  assert.deepEqual(plain(await w.TP.geo.geocode("아무데")), [], "정상으로 0건이면 빈 배열");
}

/* ── 실거리: 회선 실패는 다시 시도, "경로 없음"은 새로고침해도 기억 ── */
{
  const disk = new Map();
  const a = { lat: 1, lon: 1 }, b = { lat: 2, lon: 2 };
  const el = (status) => [{ rows: [{ elements: [{ status }] }] }, "OK"];
  const w = openTab(disk);
  let calls = 0, answer = () => [null, "UNKNOWN_ERROR"];
  fakeGoogle(w, { matrix: () => { calls++; return answer(); } });
  const geo = w.TP.geo;
  assert.equal(await geo.ensureRoad(a, b, "transit"), null);
  await geo.ensureRoad(a, b, "transit");
  assert.equal(calls, 1, "실패해도 연달아 두드리지 않는다(렌더 루프)");
  geo.resetRoadFailures();
  assert.equal(geo.cachedRoad(a, b, "transit"), undefined);
  answer = () => el("ZERO_RESULTS");
  await geo.ensureRoad(a, b, "transit");
  geo.resetRoadFailures();
  assert.equal(geo.cachedRoad(a, b, "transit"), null, "확정된 '경로 없음'은 남는다");
  assert.equal(openTab(disk).TP.geo.cachedRoad(a, b, "transit"), null, "새로고침해도 다시 묻지 않는다");
  assert.equal(calls, 2);
}

/* ── 저장: 실패 알림 · 떠날 때 마저 쓰기 · 두 탭 ── */
{
  const disk = new Map(), KEY = "akegazi.trips.v1";
  const A = openTab(disk), B = openTab(disk);
  A.TP.store.load(); B.TP.store.load();
  const t1 = A.TP.store.addTrip({ title: "하나" }), t2 = A.TP.store.addTrip({ title: "둘" });
  assert.equal(disk.has(KEY), false);
  A.TP.store.flush();
  assert.equal(JSON.parse(disk.get(KEY)).trips.length, 2, "떠날 때 남은 저장을 마저 쓴다");

  const event = () => ({ key: KEY, newValue: disk.get(KEY) });
  assert.equal(B.TP.store.syncFromOtherTab(event()), true);
  B.TP.store.setActive(t1.id);
  A.TP.store.setActive(t2.id);
  A.TP.store.addDay({ date: "2027-01-01" }); A.TP.store.flush();
  B.TP.store.syncFromOtherTab(event());
  assert.equal(B.TP.store.activeId(), t1.id, "보던 여행은 바뀌지 않는다(두 탭이 서로 저장을 주고받는 고리 방지)");
  B.TP.store.setActive(t2.id);
  assert.equal(JSON.parse(disk.get(KEY)).trips[1].days.length, 1, "다른 탭이 넣은 날짜를 덮어쓰지 않는다");
  assert.equal(B.TP.store.syncFromOtherTab({ key: "akegazi.wx.v1", newValue: "{}" }), false);

  const before = disk.get(KEY);
  A.TP.store.flush();
  assert.equal(disk.get(KEY), before, "바뀐 게 없으면 쓰지 않는다");

  A.diskFull = true;
  A.TP.store.addTrip({}); A.TP.store.flush();
  A.TP.store.addTrip({}); A.TP.store.flush();
  assert.equal(A.toasts.length, 1, "저장 실패는 한 번 알린다");
}

/* ── 환율을 모르는 통화의 요금은 추정으로 ── */
{
  const w = openTab();
  const prev = { lat: 59.33, lon: 18.06 }, s = { lat: 59.35, lon: 18.1, arriveBy: "transit" };
  w.TP.geo.cachedRoad = () => ({ km: 3, fareValue: 42, fareCurrency: "SEK" });
  assert.equal(w.TP.render.legFare(prev, s, "EUR"), w.TP.money.estimateFare(3, "transit", "EUR"));
  w.TP.geo.cachedRoad = () => ({ km: 3, fareValue: 42, fareCurrency: "EUR" });
  assert.equal(w.TP.render.legFare(prev, s, "EUR"), 42);
}

/* ── 지난 여행의 날씨는 30일 기억하고, 낡은 기록은 지운다 ── */
{
  const HOUR = 3600e3, day = "2026-01-05", key = `${day}|1.00|2.00`;
  const rec = (h, v) => ({ _t: Date.now() - h * HOUR, v });
  const disk = new Map([["akegazi.wx.v1", JSON.stringify({ [key]: rec(48, { available: true, archive: true, tmax: 5 }), old: rec(48, { available: true }) })]]);
  const w = openTab(disk);
  w.routes = () => ({ status: 200, body: { daily: { time: ["x"], weather_code: [0], temperature_2m_max: [1], temperature_2m_min: [0], precipitation_sum: [0] } } });
  assert.equal((await w.TP.weather.getWeather(1, 2, day)).tmax, 5);
  assert.equal(w.fetches.length, 0);
  await w.TP.weather.getWeather(3, 4, day);
  assert.equal("old" in JSON.parse(disk.get("akegazi.wx.v1")), false);
}

/* ── 서비스 워커 ── */
{
  const src = fs.readFileSync("sw.js", "utf8"), html = fs.readFileSync("index.html", "utf8");
  const v = /akegazi-v(\d+)/.exec(src.slice(src.indexOf("var CACHE")))[1];
  const used = [...html.matchAll(/(?:src|href)="\.\/(?:js|css)\/[^"]+"/g)].map((m) => m[0]);
  assert.ok(used.length >= 17);
  for (const u of used) assert.ok(u.includes(`?v=${v}"`), `sw.js CACHE(v${v}) 와 버전이 다르다: ${u}`);

  const run = async (url, mode, cached, network) => {
    let onFetch, puts = 0;
    const match = async (req, o) => cached[o && o.ignoreSearch ? new URL(req.url ?? req, "https://a/").pathname : req.url];
    const ctx = {
      URL, Request, console, Promise, setTimeout: (f) => setTimeout(f, 5),
      caches: { match, open: async () => ({ put: async () => { puts++; } }) },
      fetch: network,
      self: { location: { origin: "https://a" }, addEventListener: (n, f) => { if (n === "fetch") onFetch = f; } },
    };
    vm.runInNewContext(src, ctx);
    let out; const waits = [];
    onFetch({ request: { method: "GET", url, mode }, respondWith: (p) => { out = p; }, waitUntil: (p) => waits.push(p) });
    const res = await out; await Promise.all(waits); await new Promise((r) => setTimeout(r, 1));
    return { res, puts };
  };
  const fresh = { status: 200, type: "basic", clone: () => "copy", name: "net" };
  const slow = () => new Promise((r) => setTimeout(() => r(fresh), 40));
  const js = `https://a/js/app.js?v=${v}`;
  let r = await run(js, "no-cors", { [js]: "cache" }, slow);
  assert.equal(r.res, "cache"); assert.equal(r.puts, 1, "뒤에서 새 파일을 받아 둔다");
  assert.equal((await run(js, "no-cors", { "/js/app.js": "old" }, slow)).res, fresh, "다른 버전은 먼저 내주지 않는다");
  assert.equal((await run(js, "no-cors", { "/js/app.js": "old" }, async () => { throw new Error("offline"); })).res, "old");
  assert.equal((await run("https://a/", "navigate", { "/": "home" }, slow)).res, "home", "느리면 저장된 화면으로 연다");
  assert.equal((await run("https://a/", "navigate", { "/": "home" }, async () => fresh)).res, fresh, "빠르면 최신 화면");
}

console.log("ok web");
