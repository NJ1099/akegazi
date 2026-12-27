/* 인스타 장소 찾기 워커 — 가짜 AI·가짜 인스타 응답으로만 돈다. node test/worker.test.mjs */
import assert from "node:assert/strict";
import worker from "../worker/worker.js";

const ORIGIN = "https://nj1099.github.io";
const place = (name) => ({ name, name_ko: name, address: "", area: "Seoul", category: "카페", confidence: "high" });
const hasImage = (msg) => msg.some((p) => p.type === "image_url");

async function call(path, body, ai) {
  const env = { AI: { run: async (_m, o) => ({ response: await ai(o.messages[1].content) }) } };
  const r = await worker.fetch(new Request("https://w.test" + path, {
    method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), env);
  return { status: r.status, json: await r.json() };
}
const names = (r) => r.json.places.map((p) => p.name);
const photo = { type: "image/jpeg", data: "AAAA" };

/* 1. 한 줄에 하나씩 적힌 가게는 '동네 나열'이 아니다 */
const shops = await call("/", { images: [photo], caption: "1. 카페 아모르\n2. 토끼식당" },
  (msg) => JSON.stringify(hasImage(msg) ? [] : [place("카페 아모르"), place("토끼식당")]));
assert.deepEqual(names(shops), ["카페 아모르", "토끼식당"]);

/* 2. 한 줄에 늘어놓은 동네 이름은 계속 버린다 */
const areas = await call("/", { images: [photo], caption: "방콕 여행 추천\n아속·통로·아리 등\n카페 아모르" },
  (msg) => JSON.stringify(hasImage(msg) ? [] : [place("아속"), place("통로"), place("아리"), place("카페 아모르")]));
assert.deepEqual(names(areas), ["카페 아모르"]);

/* 3. 온전히 읽은 게시물만 기억한다 */
const store = new Map();
globalThis.caches = { default: {
  match: async (k) => (store.has(k.url) ? new Response(store.get(k.url)) : undefined),
  put: async (k, r) => { store.set(k.url, await r.text()); },
} };
const CDN = "https://scontent.cdninstagram.com/";
const desc = '<meta property="og:description" content="1 likes - a: &quot;카페 아모르&quot;">';
const carousel = (n) => desc + '"carousel_media":' + JSON.stringify(Array.from({ length: n }, (_, i) => ({ display_uri: `${CDN}${i}.jpg` })));
const cover = desc + `<meta property="og:image" content="${CDN}0.jpg">`;
let html = "", brokenPhoto = -1;
globalThis.fetch = async (u) => {
  u = String(u);
  if (u.startsWith("https://www.instagram.com/")) return new Response(html);
  assert.ok(u.startsWith(CDN), "가짜 응답에 없는 주소: " + u);
  if (u === `${CDN}${brokenPhoto}.jpg`) return new Response("", { status: 500 });
  return new Response(new Uint8Array([1]), { headers: { "content-type": "image/jpeg" } });
};
let calls = 0, aiFails = false;
const ai = (msg) => { calls++; if (aiFails && hasImage(msg)) throw new Error("boom"); return JSON.stringify([place("카페 아모르")]); };
const link = async (path) => { calls = 0; const r = await call("/link", { url: `https://www.instagram.com/${path}/` }, ai); assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json; };

html = cover;
assert.equal((await link("p/half")).link.complete, false);
html = carousel(2);
assert.equal((await link("p/half")).cached, undefined, "표지만 읽은 결과를 기억하면 안 된다");
assert.equal((await link("p/half")).cached, true, "전체를 읽은 결과는 기억한다");
assert.equal(calls, 0);

aiFails = true; await link("p/aifail"); aiFails = false;
assert.equal((await link("p/aifail")).cached, undefined, "사진 분석이 실패한 결과를 기억하면 안 된다");
brokenPhoto = 1; await link("p/photofail"); brokenPhoto = -1;
assert.equal((await link("p/photofail")).cached, undefined, "사진을 덜 받은 결과를 기억하면 안 된다");

html = cover;
await link("reel/clip");
assert.equal((await link("reel/clip")).cached, true, "릴스는 원래 표지 한 장이라 온전한 결과다");

/* 예전에 저장된 반쪽 결과는 쓰지 않는다 */
store.set("https://akegazi-cache.invalid/link/old", JSON.stringify({ places: [place("하나")], usage: { failed: 0 }, link: { url: "https://www.instagram.com/p/old/", via: "cover", imagesFromLink: 1, photosInPost: 1 } }));
html = carousel(2);
assert.equal((await link("p/old")).cached, undefined);

console.log("ok worker");
