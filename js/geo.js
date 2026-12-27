/* geo.js — 지오코딩 · 거리 · 동선 최적화 · 시간 일정 · 구글맵 딥링크 (네임스페이스 TP.geo)
 *
 *   - 지오코딩: 구글 Places Text Search(키 있을 때) → 폴백 Nominatim(OSM)/Open-Meteo
 *   - 길찾기: 구글맵 Directions URL API (실제 대중교통/도보 경로)
 *   - 최적화: 좌표 있는 장소만 nearest-neighbor + 2-opt (양 끝 앵커 고정)
 *   - 시간 일정: 공항 도착/출발 시각 기준 구간 ETA + 비행기 마감 위험(buildSchedule)
 */
(function (TP) {
  "use strict";
  var fetchJSON = TP.util.fetchJSON;

  /* ---------- 거리 ---------- */
  function rad(d) { return d * Math.PI / 180; }
  function haversine(a, b) {
    if (!hasCoord(a) || !hasCoord(b)) return Infinity;
    var R = 6371000;
    var dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }
  function hasCoord(s) {
    return s && typeof s.lat === "number" && typeof s.lon === "number" &&
           isFinite(s.lat) && isFinite(s.lon) &&
           s.lat >= -90 && s.lat <= 90 && s.lon >= -180 && s.lon <= 180;
  }
  function normLat(v) { v = parseFloat(v); return (isFinite(v) && v >= -90 && v <= 90) ? v : null; }
  function normLon(v) { v = parseFloat(v); return (isFinite(v) && v >= -180 && v <= 180) ? v : null; }
  function fmtDist(m) {
    if (!isFinite(m)) return "—";
    return m < 1000 ? Math.round(m) + "m" : (m / 1000).toFixed(m < 10000 ? 1 : 0) + "km";
  }

  /* ---------- 지오코딩 ----------
     1순위: 구글 Places Text Search(키 있을 때) — 장소명/주소 품질 우수
     폴백: Nominatim(OSM) → Open-Meteo(도시명). 키 없거나 구글 실패/무결과 시.
     반환 계약: [{ name, address, lat, lon }] (editor.js가 의존) */
  /* 검색 결과 캐시 — Places Text Search 는 호출당 과금이다. 이름을 타이핑하면 디바운스가 걸려도
   * 어절이 끊길 때마다 접두 질의("오사카", "오사카 도톤보리", …)가 각각 과금되고, 장소를 다시 열어
   * 이름을 고치면 같은 질의가 또 나간다. 장소명 검색 결과는 사실상 불변이라 안전하게 캐시할 수 있다. */
  var GEO_LS_KEY = "akegazi.geo.v1";
  var GEO_TTL = 14 * 24 * 3600 * 1000;   // 2주
  var GEO_MAX = 300;                     // 저장 상한(오래된 것부터 버림)
  var geoMem = (function () { try { return JSON.parse(localStorage.getItem(GEO_LS_KEY)) || {}; } catch (e) { return {}; } })();
  var geoInflight = {};
  function geoKey(q) { return q.toLowerCase().replace(/\s+/g, " ").trim(); }
  function geoSave() {
    try {
      var keys = Object.keys(geoMem);
      if (keys.length > GEO_MAX) {
        keys.sort(function (a, b) { return (geoMem[a]._t || 0) - (geoMem[b]._t || 0); });
        keys.slice(0, keys.length - GEO_MAX).forEach(function (k) { delete geoMem[k]; });
      }
      localStorage.setItem(GEO_LS_KEY, JSON.stringify(geoMem));
    } catch (e) {}
  }

  function geocode(query) {
    query = (query || "").trim();
    if (!query) return Promise.resolve([]);
    var k = geoKey(query);
    var hit = geoMem[k];
    // placeId 도 ok 표시도 없는 기록은 구글이 막힌 날 받은 무료 결과일 수 있다(v31 이전엔 구분 없이 저장했다) → 다시 찾는다
    if (hit && (Date.now() - hit._t) < GEO_TTL && hit.v && hit.v.length && (hit.ok || hit.v[0].placeId)) return Promise.resolve(hit.v.slice());
    if (geoInflight[k]) return geoInflight[k];

    var p, googleDown = false;
    if (TP.gmaps && TP.gmaps.hasKey()) {
      p = googleGeocode(query).then(function (list) {
        return list.length ? list : keylessGeocode(query);   // 구글 무결과 → 폴백
      }, function () { googleDown = true; return keylessGeocode(query); }); // 구글 오류 → 폴백
    } else {
      p = keylessGeocode(query);
    }
    p = p.then(function (list) {
      return (list && list.length) ? list : aiNameGeocode(query);   // 전부 0건 → 이름을 바꿔 한 번 더
    });
    p = p.then(function (list) {
      // 무결과·실패, 그리고 구글이 막힌 동안의 임시 결과는 캐시하지 않는다(구글이 돌아오면 다시 찾게)
      if (list && list.length && !googleDown) { geoMem[k] = { _t: Date.now(), ok: 1, v: list }; geoSave(); }
      return list;
    });
    p.then(function () { delete geoInflight[k]; }, function () { delete geoInflight[k]; });
    geoInflight[k] = p;
    return p;
  }

  /* 구글 Places (New) Text Search — 이름·주소·좌표·장소 id 만 받는다.
   * 🔴 영업시간(regularOpeningHours)을 여기서 받지 말 것. 필드 하나 때문에 검색 전체가 한 등급 비싼
   * 요금(Text Search Enterprise · 무료 월 1,000건)으로 매겨진다 — 타이핑할 때마다 나가는 검색이라
   * 하루 한도 150회를 쓰면 무료 범위를 넘는다. 영업시간은 사용자가 결과를 **고른 한 곳만**
   * placeHours() 로 따로 받는다(21차). */
  function googleGeocode(query) {
    return TP.gmaps.lib("places").then(function (places) {
      return places.Place.searchByText({
        textQuery: query,
        fields: ["id", "displayName", "formattedAddress", "location"],
        language: "ko",
        maxResultCount: 8
      });
    }).then(function (res) {
      var arr = (res && res.places) || [];
      return arr.map(function (p) {
        var loc = p.location, lat = null, lon = null;
        if (loc) {
          lat = (typeof loc.lat === "function") ? loc.lat() : loc.lat;
          lon = (typeof loc.lng === "function") ? loc.lng() : loc.lng;
        }
        var nm = p.displayName;
        if (nm && typeof nm === "object") nm = nm.text || "";   // 혹시 객체로 올 때
        return { name: nm || query, address: p.formattedAddress || "", lat: normLat(lat), lon: normLon(lon), placeId: p.id || "", hours: "" };
      }).filter(function (r) { return r.lat != null && r.lon != null; });
    }, function (err) {
      // 권한·결제 거부는 다시 시도해도 같다 → 기억해 두고 다음 검색부터 바로 키리스로
      var msg = String((err && err.message) || err || "");
      if (/PERMISSION_DENIED|REQUEST_DENIED|BILLING|API_KEY|not authorized|not activated/i.test(msg)) TP.gmaps.markBroken("places", msg.slice(0, 80));
      // 하루 한도 소진(429 RESOURCE_EXHAUSTED) — 한도를 30회/일로 묶어 두어서(HANDOFF 18차) 실제로 자주 난다.
      // 그날은 다시 불러도 같으므로 기억해 두고(1시간) 바로 키리스로 간다. 화면은 isBroken 으로 안내한다.
      else if (/RESOURCE_EXHAUSTED|Quota exceeded|429/i.test(msg)) TP.gmaps.markBroken("places", "QUOTA");
      throw err;
    });
  }

  /* 구글 regularOpeningHours → 한 줄 요약(같은 영업시간 연속 요일 묶음).
     예: ["월요일: 오전 11:00~오후 11:00", ...] → "월~일 오전11:00~오후11:00" / "토 휴무일" */
  var DAY_AB = {
    "월요일": "월", "화요일": "화", "수요일": "수", "목요일": "목", "금요일": "금", "토요일": "토", "일요일": "일",
    "Monday": "월", "Tuesday": "화", "Wednesday": "수", "Thursday": "목", "Friday": "금", "Saturday": "토", "Sunday": "일"
  };
  function dayAbbrev(day) { return DAY_AB[day] || (day ? day.slice(0, 1) : ""); }
  function compactHours(roh) {
    if (!roh) return "";
    var descs = roh.weekdayDescriptions || roh.weekday_text || [];
    if (!descs || !descs.length) return "";
    var rows = descs.map(function (d) {
      d = String(d).replace(/\s+/g, " ").trim();
      var i = d.indexOf(":");
      var day = i > 0 ? d.slice(0, i).trim() : "";
      var time = (i > 0 ? d.slice(i + 1) : d).trim().replace(/\s*[–—\-]\s*/g, "~").replace(/\s*~\s*/g, "~");
      return { ab: dayAbbrev(day), time: time };
    });
    var groups = [], cur = null;
    rows.forEach(function (r) {
      if (cur && cur.time === r.time) cur.days.push(r.ab);
      else { cur = { time: r.time, days: [r.ab] }; groups.push(cur); }
    });
    return groups.map(function (g) {
      var label = g.days.length >= 3 ? (g.days[0] + "~" + g.days[g.days.length - 1]) : g.days.join("·");
      return label + " " + g.time;
    }).join(", ");
  }

  /* ---------- 영업시간(고른 장소 하나만) ----------
   * Place Details 로 regularOpeningHours 만 받는다. 같은 장소는 30일 기억하고, 브라우저당 하루
   * HOURS_DAILY 회로 묶는다(무료 범위 방어 — 사람이 결과를 고를 때만 나가므로 평소엔 모자라지 않다).
   * 반환: { text: "월~금 11:00~22:00, …", periods: [[여는 분, 닫는 분], …] } 또는 null.
   * 분 = 일요일 0시부터 센 주간 분(0~10080). 닫는 분이 여는 분보다 작으면 +10080(자정 넘김). */
  var HOURS_LS_KEY = "akegazi.hours.v1";
  var HOURS_TTL = 30 * 24 * 3600 * 1000;
  var HOURS_DAILY = 60;
  var hoursMem = (function () { try { return JSON.parse(localStorage.getItem(HOURS_LS_KEY)) || {}; } catch (e) { return {}; } })();
  function hoursSave() {
    try {
      var keys = Object.keys(hoursMem).filter(function (k) { return k !== "_n"; });
      if (keys.length > 300) {
        keys.sort(function (a, b) { return hoursMem[a]._t - hoursMem[b]._t; });
        keys.slice(0, keys.length - 300).forEach(function (k) { delete hoursMem[k]; });
      }
      localStorage.setItem(HOURS_LS_KEY, JSON.stringify(hoursMem));
    } catch (e) {}
  }
  var WEEK = 10080;
  function normPeriods(roh) {
    var ps = (roh && roh.periods) || [];
    var out = [];
    ps.forEach(function (p) {
      var o = p && p.open;
      if (!o || typeof o.day !== "number") return;
      var om = o.day * 1440 + (o.hour || 0) * 60 + (o.minute || 0);
      var c = p.close, cm;
      if (!c || typeof c.day !== "number") cm = om + WEEK;              // 닫는 시각 없음 = 24시간 영업
      else { cm = c.day * 1440 + (c.hour || 0) * 60 + (c.minute || 0); if (cm <= om) cm += WEEK; }
      out.push([om, cm]);
    });
    return out.slice(0, 28);
  }
  function placeHours(placeId) {
    if (!placeId || !TP.gmaps || !TP.gmaps.hasKey()) return Promise.resolve(null);
    var hit = hoursMem[placeId];
    if (hit && Date.now() - hit._t < HOURS_TTL) return Promise.resolve(hit.v);
    var today = TP.util.todayISO(), n = hoursMem._n || {};
    if (n.d !== today) n = { d: today, c: 0 };
    if (n.c >= HOURS_DAILY) return Promise.resolve(null);
    n.c++; hoursMem._n = n;
    return TP.gmaps.lib("places").then(function (places) {
      var place = new places.Place({ id: placeId, requestedLanguage: "ko" });
      return place.fetchFields({ fields: ["regularOpeningHours"] }).then(function () { return place; });
    }).then(function (place) {
      var roh = place.regularOpeningHours;
      var v = roh ? { text: compactHours(roh), periods: normPeriods(roh) } : null;
      hoursMem[placeId] = { _t: Date.now(), v: v }; hoursSave();        // 영업시간 없는 곳(공원 등)도 기억 — 다시 사지 않게
      return v;
    }).catch(function () { hoursSave(); return null; });
  }
  /* 그 요일·시각(분)에 열려 있나 — periods 가 비면 null(모름) */
  function isOpenAt(periods, weekday, min) {
    if (!periods || !periods.length || weekday < 0 || min == null) return null;
    var t = weekday * 1440 + min;
    for (var i = 0; i < periods.length; i++) {
      var o = periods[i][0], c = periods[i][1];
      if ((t >= o && t < c) || (t + WEEK >= o && t + WEEK < c)) return true;
    }
    return false;
  }
  /* 그 시각에 열려 있으면 닫는 시각(그날 기준 분 · 자정 넘기면 1440 이상), 아니면 null. 24시간 영업도 null */
  function closesAt(periods, weekday, min) {
    if (!periods || weekday < 0 || min == null) return null;
    var t = weekday * 1440 + min;
    for (var i = 0; i < periods.length; i++) {
      var o = periods[i][0], c = periods[i][1];
      if (c - o >= WEEK) return null;
      if (t >= o && t < c) return min + (c - t);
      if (t + WEEK >= o && t + WEEK < c) return min + (c - t - WEEK);
    }
    return null;
  }
  /* 그 요일에 여는 시간대 문자열("11:00~22:00") — 경고 문구용 */
  function hoursOn(periods, weekday) {
    if (!periods || weekday < 0) return "";
    return periods.filter(function (p) { return Math.floor(p[0] / 1440) % 7 === weekday; }).map(function (p) {
      if (p[1] - p[0] >= WEEK) return "24시간";
      return minToHm(p[0] % 1440) + "~" + minToHm(p[1] % 1440);
    }).join(", ");
  }
  /* 문을 아예 안 여는 요일 — 그날 시작하는 영업 구간이 하나도 없으면. 24시간 영업이면 없음. */
  function closedWeekdays(periods) {
    if (!periods || !periods.length) return [];
    if (periods.some(function (p) { return p[1] - p[0] >= WEEK; })) return [];
    var open = {};
    periods.forEach(function (p) { open[Math.floor(p[0] / 1440) % 7] = 1; });
    var out = [];
    for (var d = 0; d < 7; d++) if (!open[d]) out.push(d);
    return out.length === 7 ? [] : out;
  }

  /* Nominatim 은 "초당 1회" 정책이다. 인스타 장소 37곳을 한꺼번에 담았더니(곳마다 이름·주소·이름변환 후보로
   * 여러 번) 이 IP 가 429 로 막혔다(2026-09-27 실측) — 그 뒤로는 모든 검색이 조용히 0건이 된다.
   * 그래서 모든 호출을 한 줄로 세우고 1.1초 간격을 강제한다. */
  var nomiChain = Promise.resolve();
  function nominatim(url) {
    var p = nomiChain.then(function () { return fetchJSON(url, { timeout: 9000 }); });
    nomiChain = p.catch(function () {}).then(function () { return new Promise(function (r) { setTimeout(r, 1100); }); });
    return p;
  }

  // 키리스 폴백: Nominatim(OSM) → Open-Meteo(도시명)
  // OSM 이 실패했는데 도시명 검색도 비었으면 '결과 없음'이 아니라 실패다 → 거부(화면이 다르게 안내한다)
  function keylessGeocode(query) {
    var nomi = "https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&extratags=1&limit=6&accept-language=ko&q=" + encodeURIComponent(query);
    return nominatim(nomi).then(function (arr) {
      var out = (arr || []).map(function (r) {
        return {
          name: shortName(r),
          address: r.display_name || "",
          lat: normLat(r.lat), lon: normLon(r.lon),
          type: r.type, category: r.category,
          hours: (r.extratags && r.extratags.opening_hours) ? String(r.extratags.opening_hours) : ""   // OSM 영업시간(있으면)
        };
      });
      if (out.length) return out;
      return omFallback(query);
    }, function (err) {
      return omFallback(query).then(function (list) { if (!list.length) throw err; return list; });
    });
  }
  /* 마지막 폴백: 이름 바꿔 다시 찾기.
   * 구글 검색이 막히면(결제 중지 등) OSM 만 남는데, OSM 은 "그랜드 센터 포인트 룸피니 방콕" 같은
   * 한글 음역 이름을 0건으로 돌려준다(영문 "Grande Centre Point Lumpini" 는 찾는다 — 2026-09-27 실측).
   * Worker(Claude)에게 영문/현지어 공식명을 받아 OSM 으로 다시 찾는다.
   * 타이핑 중 접두어마다 부르지 않도록 한글이 섞인 4자 이상만, 결과(0건 포함)는 세션 동안 기억한다. */
  var aiMem = {};
  function aiNameGeocode(query) {
    var worker = ((window.TP_CONFIG || {}).INSTA_WORKER_URL || "").trim();
    if (!worker || !/[가-힣]/.test(query) || query.replace(/\s/g, "").length < 4) return Promise.resolve([]);
    var k = geoKey(query);
    if (aiMem[k]) return aiMem[k];
    var t = TP.store && TP.store.activeTrip && TP.store.activeTrip();
    var region = (t && t.region) || "";
    aiMem[k] = fetchJSON(worker.replace(/\/$/, "") + "/name", {
      timeout: 15000,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: query, region: region })
    }).then(function (j) {
      var qs = (j && Array.isArray(j.queries)) ? j.queries : [];
      // 후보를 차례로(Nominatim 은 초당 1회 정책) — 첫 적중에서 멈춘다
      return qs.reduce(function (acc, q2) {
        return acc.then(function (found) {
          // 한 후보가 실패해도 다음 후보는 찾아본다. 실패가 낀 결과는 기억하지 않는다.
          return found.length ? found : keylessGeocode(q2).catch(function () { delete aiMem[k]; return []; });
        });
      }, Promise.resolve([]));
    }).catch(function () { delete aiMem[k]; return []; });
    return aiMem[k];
  }

  function shortName(r) {
    if (r.namedetails && r.namedetails.name) return r.namedetails.name;
    if (r.name) return r.name;
    var d = (r.display_name || "").split(",");
    return (d[0] || "").trim();
  }
  function omFallback(query) {
    var url = "https://geocoding-api.open-meteo.com/v1/search?count=6&language=ko&format=json&name=" + encodeURIComponent(query);
    return fetchJSON(url, { timeout: 8000 }).then(function (j) {
      return ((j && j.results) || []).map(function (r) {
        return {
          name: r.name,
          address: [r.name, r.admin1, r.country].filter(Boolean).join(", "),
          lat: normLat(r.latitude), lon: normLon(r.longitude)
        };
      });
    });
  }

  /* ---------- 동선 최적화 ----------
     좌표 있는 stop만 대상(좌표 없는 stop은 원래 자리 유지).
     앵커(공항/숙소/고정)는 '모두' 원래 위치에 고정하고,
     인접 앵커 사이의 비앵커 구간만 각각 최적화한다.  */
  function optimizeOrder(stops) {
    var idxGeo = [];                 // 원본 배열에서 좌표 있는 인덱스
    stops.forEach(function (s, i) { if (hasCoord(s)) idxGeo.push(i); });
    if (idxGeo.length < 3) {
      return { order: stops.map(function (s) { return s.id; }), improved: false, reason: "too-few-coords", geoCount: idxGeo.length, before: 0, after: 0 };
    }
    var geo = idxGeo.map(function (i) { return stops[i]; });
    var n = geo.length;
    var before = pathLen(geo);

    var optimized = geo.slice();
    var segStart = 0;
    for (var p = 0; p <= n; p++) {
      var atAnchor = (p === n) || isAnchor(geo[p]);
      if (atAnchor) {
        var lo = segStart, hi = p - 1;                       // [lo..hi] = 비앵커 구간
        if (hi - lo >= 1) {
          var prev = (lo > 0) ? optimized[lo - 1] : null;    // 앞 앵커(고정 단자)
          var next = (p < n) ? geo[p] : null;                // 뒤 앵커(고정 단자)
          var ordered = optimizeSegment(optimized.slice(lo, hi + 1), prev, next);
          for (var q = 0; q < ordered.length; q++) optimized[lo + q] = ordered[q];
        }
        segStart = p + 1;
      }
    }

    var after = pathLen(optimized);
    if (after >= before - 1) {
      return { order: stops.map(function (s) { return s.id; }), improved: false, reason: "already-optimal", before: before, after: before };
    }
    var result = stops.slice();
    idxGeo.forEach(function (origIdx, k) { result[origIdx] = optimized[k]; });
    return { order: result.map(function (s) { return s.id; }), improved: true, before: before, after: after };
  }

  // 앞/뒤 앵커(prev/next)를 고정 단자로 끼워, 그 사이 비앵커 stop들만 NN + 2-opt
  function optimizeSegment(seg, prev, next) {
    if (seg.length < 2) return seg;
    var nodes = seg.slice();
    if (prev) nodes.unshift(prev);
    if (next) nodes.push(next);
    var lockStart = !!prev, lockEnd = !!next;
    var perm = nearestNeighbor(nodes, 0);
    if (lockEnd) {                                  // 끝 앵커를 경로 맨 끝으로 강제 정렬
      var endK = nodes.length - 1, ai = perm.indexOf(endK);
      if (ai >= 0 && ai !== perm.length - 1) { perm.splice(ai, 1); perm.push(endK); }
    }
    perm = twoOpt(nodes, perm, lockStart, lockEnd);
    var out = perm.map(function (k) { return nodes[k]; });
    if (prev) out.shift();
    if (next) out.pop();
    // 양 끝이 자유(앵커 없음)면 경로 방향이 모호 → 사용자가 입력한 순서에 더 가까운 방향을 선택.
    // (역방향은 거리가 같아 '최적'이지만 입력과 반대로 뒤집혀 보이므로 방지)
    if (!lockStart && !lockEnd && out.length > 2) {
      var rev = out.slice().reverse();
      if (orderDisplacement(rev, seg) < orderDisplacement(out, seg)) out = rev;
    }
    return out;
  }

  // arr가 기준 순서(ref)에서 얼마나 어긋났는지(위치 차의 합) — 작을수록 입력에 가까움
  function orderDisplacement(arr, ref) {
    var sum = 0;
    for (var i = 0; i < arr.length; i++) sum += Math.abs(i - ref.indexOf(arr[i]));
    return sum;
  }

  function isAnchor(s) { return s.fixed || s.type === "airport" || s.type === "lodging"; }

  function pathLen(arr) {
    var sum = 0;
    for (var i = 1; i < arr.length; i++) {
      var d = haversine(arr[i - 1], arr[i]);
      if (isFinite(d)) sum += d;
    }
    return sum;
  }
  function nearestNeighbor(geo, startK) {
    var n = geo.length, used = {}, path = [startK]; used[startK] = true;
    var cur = startK;
    for (var step = 1; step < n; step++) {
      var best = -1, bd = Infinity;
      for (var j = 0; j < n; j++) {
        if (used[j]) continue;
        var d = haversine(geo[cur], geo[j]);
        if (d < bd) { bd = d; best = j; }
      }
      if (best < 0) break;
      used[best] = true; path.push(best); cur = best;
    }
    return path;
  }
  function twoOpt(geo, path, lockStart, lockEnd) {
    var n = path.length, improved = true, guard = 0;
    function dist(a, b) { return haversine(geo[a], geo[b]); }
    while (improved && guard++ < 60) {
      improved = false;
      var iMin = lockStart ? 1 : 0;
      var jMax = lockEnd ? n - 2 : n - 1;
      for (var i = iMin; i < n - 1; i++) {
        for (var j = i + 1; j <= jMax; j++) {
          var hasA = i > 0;                       // 열린 경로 시작 노드 앞에는 끊을 엣지가 없음
          var b = path[i], c = path[j], d2 = path[j + 1];
          var beforeD = (hasA ? dist(path[i - 1], b) : 0) + (d2 !== undefined ? dist(c, d2) : 0);
          var afterD = (hasA ? dist(path[i - 1], c) : 0) + (d2 !== undefined ? dist(b, d2) : 0);
          if (afterD + 0.01 < beforeD) {
            reverse(path, i, j); improved = true;
          }
        }
      }
    }
    return path;
  }
  function reverse(arr, i, j) { while (i < j) { var t = arr[i]; arr[i] = arr[j]; arr[j] = t; i++; j--; } }

  /* ---------- 시간 기반 일정(스케줄) ----------
     공항 도착/출발 시각을 기준으로 하루 동선의 구간별 예상 도착(ETA)을 계산하고,
     출발편(비행기)을 놓칠 위험을 경고한다. 이동시간은 직선거리 기반 추정치다. */
  var SPEED_KMH = 22;          // 도심 평균(대중교통+도보 혼합) 추정 속도
  var MIN_TRAVEL = 5;          // 두 장소 간 최소 이동(분)
  var EXIT_BUFFER = 45;        // 도착편: 입국·수하물·이동 준비(분) 후 일정 시작
  var CHECKIN_BUFFER = 120;    // 출발편: 비행기 출발 몇 분 전까지 공항 도착 권장
  var DWELL = { attraction: 90, food: 60, cafe: 40, activity: 120, lodging: 30, transport: 0, airport: 0 };

  function defaultDwell(type) { return DWELL[type] != null ? DWELL[type] : 60; }
  function dwellMinutes(s) {
    var v = parseInt(s && s.stayMin, 10);
    if (isFinite(v) && v >= 0) return v;
    return defaultDwell(s && s.type);
  }
  function travelMinutes(a, b) {
    var m = haversine(a, b);
    if (!isFinite(m)) return null;
    var min = (m / 1000) / SPEED_KMH * 60;
    return Math.max(MIN_TRAVEL, Math.round(min / 5) * 5);   // 5분 단위 반올림
  }
  function hmToMin(s) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(((s || "") + "").trim());
    if (!m) return null;
    var h = +m[1], mi = +m[2];
    if (h > 23 || mi > 59) return null;
    return h * 60 + mi;
  }
  function minToHm(v) {
    if (v == null || !isFinite(v)) return "";
    v = ((Math.round(v) % 1440) + 1440) % 1440;     // 자정 넘김 정규화
    var h = Math.floor(v / 60), mi = v % 60;
    return (h < 10 ? "0" : "") + h + ":" + (mi < 10 ? "0" : "") + mi;
  }

  // 이 stop의 '확정 도착 시각'(분): 도착편 공항 arriveTime, 또는 고정+시간.
  function arriveAnchorMin(s) {
    if (s.type === "airport" && s.arriveTime) return hmToMin(s.arriveTime);
    if (s.fixed && s.time) return hmToMin(s.time);
    return null;
  }

  /* buildSchedule(stops) — 하루 stops 배열의 시간 일정 계산.
     반환: { active, startMin, items[], deadline }
       active   : 공항 시각(도착/출발)이 입력돼 일정 계산이 켜졌는지
       items[i] : { id, etaArrive, etaDepart, est(추정여부), travel, dwell,
                    isAirportDepart, flightDepart, mustBeBy, late, overBy }
       deadline : 출발편 정보 { stopId, flightDepart, mustBeBy, etaArrive, late, overBy } | null */
  function buildSchedule(stops) {
    stops = stops || [];
    var hasAirportTime = stops.some(function (s) {
      return s.type === "airport" && (s.arriveTime || s.departTime);
    });
    var items = stops.map(function (s) { return { id: s.id, etaArrive: null, etaDepart: null, est: false }; });
    if (!hasAirportTime) return { active: false, startMin: null, items: items, deadline: null };

    var cursor = null, prev = null, deadline = null, conflict = null, unknownChain = false;
    for (var i = 0; i < stops.length; i++) {
      var s = stops[i], it = items[i];
      if (cursor != null && prev) {            // 이전 → 여기 이동
        if (hasCoord(prev) && hasCoord(s)) {
          var tm = travelMinutes(prev, s);
          if (tm != null) { cursor += tm; it.travel = tm; }
        } else {
          it.travelUnknown = true; unknownChain = true;   // 좌표 없어 이동시간 추정 불가 → 이후 ETA 신뢰 불가
        }
      }
      var anchor = arriveAnchorMin(s);                       // 확정 시각(공항 도착 / 고정+시간)
      var manualMin = hmToMin(s.time);                       // 임의 stop의 사용자 입력 시각
      var depMin = (s.type === "airport" && s.departTime) ? hmToMin(s.departTime) : null;

      // 도착 시각 결정
      if (anchor != null) {                                  // 확정 도착 → 시각 재기준
        if (cursor != null && anchor < cursor - 1) {         // 입력 시각이 직전 추정보다 이르면 동선과 모순
          it.conflict = true;
          conflict = conflict || { stopId: s.id, projected: cursor, anchor: anchor };
        }
        it.etaArrive = anchor; cursor = anchor; it.est = false;
      } else if (manualMin != null) {                        // 사용자 입력 시각: 그대로 표시 + 커서를 그 이상으로 전진
        it.etaArrive = manualMin; it.est = false;            // (역행 방지 → 뒤 장소 ETA가 이 시각보다 이르게 안 나옴)
        cursor = (cursor != null) ? Math.max(cursor, manualMin) : manualMin;
      } else if (cursor != null) {                           // 추정 도착(ETA)
        it.etaArrive = cursor; it.est = true;
      }

      // 출발 시각 / 다음 커서
      if (depMin != null) {                                  // 출발편 공항(마감)
        it.isAirportDepart = true;
        it.flightDepart = depMin;
        it.mustBeBy = depMin - CHECKIN_BUFFER;
        // 좌표 누락으로 이동시간을 못 구한 구간이 있으면 ETA 신뢰 불가 → late 판정 보류(거짓 안전 방지)
        if (it.etaArrive != null && !unknownChain) { it.late = it.etaArrive > it.mustBeBy; it.overBy = it.etaArrive - it.mustBeBy; }
        it.etaDepart = depMin; cursor = depMin;
        deadline = { stopId: s.id, flightDepart: depMin, mustBeBy: it.mustBeBy,
                     etaArrive: (unknownChain ? null : it.etaArrive),
                     late: !!it.late, overBy: (it.overBy != null ? it.overBy : null),
                     travelUnknown: unknownChain };
      } else if (s.type === "airport" && anchor != null) {   // 도착편 공항: 수속 버퍼 후 출발
        cursor = anchor + EXIT_BUFFER; it.etaDepart = cursor; it.dwell = EXIT_BUFFER;
      } else if (cursor != null) {                           // 일반/수동/추정: 체류시간 가산
        var dw = dwellMinutes(s); cursor += dw; it.etaDepart = cursor; it.dwell = dw;
      }
      prev = s;
    }
    var startMin = null;
    for (var j = 0; j < items.length; j++) { if (items[j].etaArrive != null) { startMin = items[j].etaArrive; break; } }
    return { active: true, startMin: startMin, items: items, deadline: deadline, conflict: conflict };
  }

  /* ---------- 구글 실거리(Distance Matrix) — 교통비 정확도용 ----------
     좌표 두 점의 실제 도로/대중교통 거리·시간을 캐시. 'Distance Matrix API'가 키에
     허용돼 있어야 동작(없으면 null → 직선거리×도로계수 폴백). 대중교통 요금이 오면 그대로 사용. */
  /* 실거리 캐시 — Distance Matrix 도 호출당 과금인데, 두 좌표 사이의 도로 거리는 사실상 변하지 않는다.
   * 메모리에만 두면 새로고침할 때마다 하루치(장소 15곳이면 ~11건)를 통째로 다시 사서 쓰게 된다.
   * 성공과 "경로 없음"(구글이 확정한 답 · 7일)만 저장한다. 그 밖의 실패는 회선 문제일 수 있으므로
   * 세션 동안만 기억하고(렌더 루프 방지), 연결이 돌아오면 resetRoadFailures 로 지워 다시 시도한다. */
  var ROAD_LS_KEY = "akegazi.road.v1";
  var ROAD_TTL = 30 * 24 * 3600 * 1000;   // 30일
  var ROAD_NONE_TTL = 7 * 24 * 3600 * 1000;   // "경로 없음"은 짧게 — 노선이 생길 수 있다
  var ROAD_MAX = 500;
  var roadCache = {};      // key → {km,min,fareValue?,fareCurrency?} | null(실패) | undefined(미조회)
  var roadStamp = {};      // key → 저장 시각(영속 캐시 정리용 · 값이 null 인데 시각이 있으면 "경로 없음")
  var roadFetching = {};
  (function loadRoads() {
    try {
      var raw = JSON.parse(localStorage.getItem(ROAD_LS_KEY)) || {};
      var now = Date.now();
      Object.keys(raw).forEach(function (k) {
        var e = raw[k];
        if (e && (e.v || e.none) && (now - e._t) < (e.v ? ROAD_TTL : ROAD_NONE_TTL)) { roadCache[k] = e.v || null; roadStamp[k] = e._t; }
      });
    } catch (e) {}
  })();
  function roadSave() {
    try {
      var keys = Object.keys(roadStamp);
      if (keys.length > ROAD_MAX) {
        keys.sort(function (a, b) { return roadStamp[a] - roadStamp[b]; });
        keys.slice(0, keys.length - ROAD_MAX).forEach(function (k) { delete roadStamp[k]; });
      }
      var out = {};
      Object.keys(roadStamp).forEach(function (k) { out[k] = roadCache[k] ? { _t: roadStamp[k], v: roadCache[k] } : { _t: roadStamp[k], none: true }; });
      localStorage.setItem(ROAD_LS_KEY, JSON.stringify(out));
    } catch (e) {}
  }
  function roundC(v) { return Math.round(v * 10000) / 10000; }
  function roadKey(a, b, mode) { return roundC(a.lat) + "," + roundC(a.lon) + ">" + roundC(b.lat) + "," + roundC(b.lon) + "|" + mode; }
  function cachedRoad(a, b, mode) {
    if (!hasCoord(a) || !hasCoord(b)) return null;
    return roadCache[roadKey(a, b, mode)];     // undefined=미조회, null=실패, 객체=성공
  }
  function ensureRoad(a, b, mode) {
    if (!hasCoord(a) || !hasCoord(b)) return Promise.resolve(null);
    var k = roadKey(a, b, mode);
    if (k in roadCache) return Promise.resolve(roadCache[k]);
    if (roadFetching[k]) return roadFetching[k];
    if (!TP.gmaps || !TP.gmaps.hasKey()) { roadCache[k] = null; return Promise.resolve(null); }
    roadFetching[k] = TP.gmaps.lib("routes").then(function () {
      return new Promise(function (resolve) {
        var svc = new window.google.maps.DistanceMatrixService();
        svc.getDistanceMatrix({
          origins: [{ lat: a.lat, lng: a.lon }], destinations: [{ lat: b.lat, lng: b.lon }],
          travelMode: (mode === "transit") ? "TRANSIT" : "DRIVING"
        }, function (res, status) {
          var out = null, none = false;
          try {
            var elr = res && res.rows && res.rows[0] && res.rows[0].elements && res.rows[0].elements[0];
            if (status === "OK" && elr && elr.status === "OK" && elr.distance) {
              out = { km: elr.distance.value / 1000, min: elr.duration ? Math.round(elr.duration.value / 60) : null };
              if (elr.fare && typeof elr.fare.value === "number") { out.fareValue = elr.fare.value; out.fareCurrency = elr.fare.currency; }
            }
            none = status === "OK" && !!elr && (elr.status === "ZERO_RESULTS" || elr.status === "NOT_FOUND");
          } catch (e) {}
          roadCache[k] = out; delete roadFetching[k];
          if (out || none) { roadStamp[k] = Date.now(); roadSave(); }   // 확정된 답만 영속화
          resolve(out);
        });
      });
    }).catch(function () { roadCache[k] = null; delete roadFetching[k]; return null; });
    return roadFetching[k];
  }

  // 회선·한도 문제로 못 받은 구간만 잊는다("경로 없음"은 그대로 둔다)
  function resetRoadFailures() {
    Object.keys(roadCache).forEach(function (k) { if (!roadCache[k] && !roadStamp[k]) delete roadCache[k]; });
  }

  /* ---------- 구글맵 딥링크 ---------- */
  function locToken(s) {
    if (hasCoord(s)) return s.lat.toFixed(6) + "," + s.lon.toFixed(6);
    var q = [s.title, s.subtitle, s.address].filter(Boolean).join(" ");
    return q || (s.title || "");
  }
  // 이전 → 여기 (단일 구간)
  function dirURL(from, to, mode) {
    var base = "https://www.google.com/maps/dir/?api=1";
    var p = [];
    if (from) p.push("origin=" + encodeURIComponent(locToken(from)));
    p.push("destination=" + encodeURIComponent(locToken(to)));
    p.push("travelmode=" + (mode || "transit"));
    return base + "&" + p.join("&");
  }
  // 전체 동선 (origin + waypoints + destination) → { url, dropped, total }
  function multiDirURL(stops, mode) {
    var pts = stops.filter(function (s) { return locToken(s); });
    if (pts.length < 2) return { url: pts.length === 1 ? searchURL(pts[0]) : null, dropped: 0, total: pts.length };
    var origin = pts[0], dest = pts[pts.length - 1];
    var allMids = pts.slice(1, -1);
    var mids = allMids.slice(0, 9);            // 구글맵 URL은 waypoint ~9개 제한
    var dropped = allMids.length - mids.length;
    var p = ["origin=" + encodeURIComponent(locToken(origin)),
             "destination=" + encodeURIComponent(locToken(dest)),
             "travelmode=" + (mode || "transit")];
    if (mids.length) {
      p.push("waypoints=" + mids.map(function (s) { return encodeURIComponent(locToken(s)); }).join("%7C"));
    }
    return { url: "https://www.google.com/maps/dir/?api=1&" + p.join("&"), dropped: dropped, total: pts.length };
  }
  // 지도(위치 보기)
  function searchURL(s) {
    return "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(locToken(s));
  }

  TP.geo = {
    haversine: haversine, hasCoord: hasCoord, fmtDist: fmtDist,
    normLat: normLat, normLon: normLon,
    geocode: geocode, optimizeOrder: optimizeOrder, pathLen: pathLen, compactHours: compactHours,
    placeHours: placeHours, normPeriods: normPeriods, isOpenAt: isOpenAt, closesAt: closesAt, hoursOn: hoursOn, closedWeekdays: closedWeekdays,
    buildSchedule: buildSchedule, minToHm: minToHm, hmToMin: hmToMin, defaultDwell: defaultDwell,
    cachedRoad: cachedRoad, ensureRoad: ensureRoad, resetRoadFailures: resetRoadFailures,
    dirURL: dirURL, multiDirURL: multiDirURL, searchURL: searchURL
  };
})(window.TP = window.TP || {});
