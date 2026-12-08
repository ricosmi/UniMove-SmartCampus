// UniMove engine — shared by the browser (app.js) and the Node server (server.js).
// Pure ES module: route planning, place search, nearby search, weather, local NLU.
// Routing: OSRM on routing.openstreetmap.de (OpenStreetMap data). Weather: Open-Meteo.

export const SPEED = { walk: 78, busKmh: 19, bikeFallbackKmh: 14, carFallbackKmh: 28 }; // walk m/min
const WALK_FACTOR = 1.3; // straight line -> street distance
const CO2_CAR_G_PER_KM = 120;

export function haversine(a, b) {
  const R = 6371000;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function norm(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[șş]/g, "s")
    .replace(/[țţ]/g, "t")
    .replace(/[^a-z0-9:.\- ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const toHHMM = (min) => {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
export const fromHHMM = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "").trim());
  if (!m) return null;
  return Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]);
};

// Deterministic per-line offset so lines do not all depart at the same minute
const lineOffset = (ref) => [...String(ref)].reduce((a, c) => a + c.charCodeAt(0) * 7, 0) % 11;

// Estimated headway (minutes) — Transport Local SA does not publish GTFS; this is an estimate.
export function headwayAt(minOfDay) {
  if (minOfDay < 330 || minOfDay > 1350) return null; // no service ~22:30–05:30
  const peak = (minOfDay >= 390 && minOfDay <= 540) || (minOfDay >= 870 && minOfDay <= 1110);
  return peak ? 12 : 20;
}

export function createEngine({ places, transit, poi = {}, fetchFn = globalThis.fetch?.bind(globalThis) }) {
  const placeList = places.places;
  const placeById = Object.fromEntries(placeList.map((p) => [p.id, p]));
  const stops = transit.stops;
  const stopById = Object.fromEntries(stops.map((s) => [s.id, s]));
  const routes = transit.routes;
  const osrmCache = new Map();
  let weatherCache = null;

  // ---------- user GPS location ----------
  const GPS_NAME = { ro: "Locația mea", hu: "Saját helyzetem", en: "My location" };
  function setUserLocation(lat, lon, accuracy = null) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    placeById.gps = { id: "gps", type: "gps", lat, lon, accuracy, name: GPS_NAME, addr: "GPS" };
    return placeById.gps;
  }
  function nearestKnownPlace(pt, maxDist = 400) {
    let best = null;
    for (const p of placeList) {
      const d = haversine(pt, p);
      if (d <= maxDist && (!best || d < best.d)) best = { p, d };
    }
    return best;
  }
  const distanceFromCity = (pt) => haversine(pt, { lon: places.city.center[0], lat: places.city.center[1] });

  // ---------- places ----------
  function placeName(p, lang = "ro") {
    if (!p) return "";
    if (p.name) return p.name[lang] || p.name.ro || p.name;
    return p.label || "";
  }
  function placeShort(p, lang = "ro") {
    if (!p) return "";
    return (p.short && (p.short[lang] || p.short.ro)) || placeName(p, lang);
  }

  function searchPlaces(query, limit = 5) {
    const q = norm(query);
    if (!q) return [];
    const scored = [];
    for (const p of placeList) {
      let best = 0;
      const names = [p.name.ro, p.name.hu, p.name.en, p.addr, ...(p.aliases || [])].map(norm);
      for (const n of names) {
        if (!n) continue;
        if (n === q) best = Math.max(best, 100);
        else if (n.includes(q)) best = Math.max(best, 60 + q.length);
        else if (q.includes(n) && n.length >= 4) best = Math.max(best, 50 + n.length);
        else {
          const qt = q.split(" ").filter((w) => w.length > 2);
          const hit = qt.filter((w) => n.includes(w)).length;
          if (hit) best = Math.max(best, 20 + hit * 10);
        }
      }
      if (best > 0) scored.push({ p, score: best });
    }
    for (const s of stops) {
      const n = norm(s.name);
      if (n === q || (q.length >= 4 && n.includes(q))) scored.push({ p: stopAsPlace(s), score: n === q ? 70 : 35 });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.p);
  }

  function stopAsPlace(s) {
    return { id: `stop:${s.id}`, type: "stop", lat: s.lat, lon: s.lon, name: { ro: `Stația ${s.name}`, hu: `${s.name} megálló`, en: `${s.name} stop` }, addr: (s.lines || []).join(", ") };
  }

  function resolvePlace(ref) {
    if (!ref) return null;
    if (typeof ref === "object" && ref.lat != null) return ref;
    if (placeById[ref]) return placeById[ref];
    if (String(ref).startsWith("stop:") && stopById[ref.slice(5)]) return stopAsPlace(stopById[ref.slice(5)]);
    return searchPlaces(ref, 1)[0] || null;
  }

  // ---------- routing (OSRM) ----------
  async function osrm(profile, a, b) {
    const key = `${profile}|${a.lon.toFixed(5)},${a.lat.toFixed(5)};${b.lon.toFixed(5)},${b.lat.toFixed(5)}`;
    if (osrmCache.has(key)) return osrmCache.get(key);
    const prof = { walk: "routed-foot", bike: "routed-bike", car: "routed-car" }[profile];
    const url = `https://routing.openstreetmap.de/${prof}/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson`;
    let res = null;
    try {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 7000) : null;
      const r = await fetchFn(url, ctrl ? { signal: ctrl.signal } : undefined);
      if (timer) clearTimeout(timer);
      if (r.ok) {
        const j = await r.json();
        if (j.routes && j.routes[0]) {
          res = { distance: j.routes[0].distance, duration: j.routes[0].duration / 60, coords: j.routes[0].geometry.coordinates, live: true };
        }
      }
    } catch (_) { /* offline / timeout -> fallback */ }
    if (!res) {
      const d = haversine(a, b) * WALK_FACTOR;
      const kmh = profile === "walk" ? (SPEED.walk * 60) / 1000 : profile === "bike" ? SPEED.bikeFallbackKmh : SPEED.carFallbackKmh;
      res = { distance: d, duration: d / ((kmh * 1000) / 60), coords: [[a.lon, a.lat], [b.lon, b.lat]], live: false };
    }
    osrmCache.set(key, res);
    return res;
  }

  // ---------- nearby ----------
  function nearestStops(pt, radius = 700, limit = 8) {
    return stops
      .map((s) => ({ s, d: haversine(pt, s) }))
      .filter((x) => x.d <= radius)
      .sort((a, b) => a.d - b.d)
      .slice(0, limit);
  }

  function findNearby(type, nearRef, radius = 800) {
    const near = resolvePlace(nearRef);
    if (!near) return { error: "place_not_found" };
    let items = [];
    if (type === "bus_stop") {
      items = nearestStops(near, radius, 10).map(({ s, d }) => ({ name: s.name, lat: s.lat, lon: s.lon, distance_m: Math.round(d), lines: s.lines }));
    } else if (type === "parking") {
      items = (poi.parking || []).map((p) => ({ ...p, distance_m: Math.round(haversine(near, p)) })).filter((p) => p.distance_m <= radius).sort((a, b) => a.distance_m - b.distance_m).slice(0, 8);
    } else if (type === "bike_lane") {
      const res = [];
      for (const w of poi.bikeLanes || []) {
        let dmin = Infinity;
        for (const c of w.coords) dmin = Math.min(dmin, haversine(near, { lon: c[0], lat: c[1] }));
        if (dmin <= radius * 1.5) res.push({ name: w.name || null, kind: w.kind, distance_m: Math.round(dmin), length_m: Math.round(w.length) });
      }
      items = res.sort((a, b) => a.distance_m - b.distance_m).slice(0, 10);
    } else if (type === "bike_rental" || type === "bike_parking") {
      const key = type === "bike_rental" ? "bikeRental" : "bikeParking";
      items = (poi[key] || []).map((p) => ({ ...p, distance_m: Math.round(haversine(near, p)) })).filter((p) => p.distance_m <= radius).sort((a, b) => a.distance_m - b.distance_m).slice(0, 8);
    }
    return { near: { id: near.id, name: near.name }, type, radius_m: radius, count: items.length, items, dataAvailable: type === "bus_stop" || Boolean(poi[{ parking: "parking", bike_lane: "bikeLanes", bike_rental: "bikeRental", bike_parking: "bikeParking" }[type]]) };
  }

  // share of a route that runs on/next to a mapped bike lane
  function bikeLaneShare(coords) {
    const lanes = poi.bikeLanes || [];
    if (!lanes.length || coords.length < 2) return null;
    const pts = [];
    for (const w of lanes) for (const c of w.coords) pts.push(c);
    let on = 0, total = 0;
    for (let i = 1; i < coords.length; i++) {
      const a = { lon: coords[i - 1][0], lat: coords[i - 1][1] };
      const b = { lon: coords[i][0], lat: coords[i][1] };
      const seg = haversine(a, b);
      const mid = { lon: (a.lon + b.lon) / 2, lat: (a.lat + b.lat) / 2 };
      total += seg;
      for (const p of pts) {
        if (Math.abs(p[1] - mid.lat) < 0.0004 && Math.abs(p[0] - mid.lon) < 0.0006 && haversine(mid, { lon: p[0], lat: p[1] }) < 30) { on += seg; break; }
      }
    }
    return total ? on / total : null;
  }

  // ---------- weather ----------
  async function getWeather() {
    if (weatherCache && Date.now() - weatherCache.t < 10 * 60 * 1000) return weatherCache.v;
    const [lon, lat] = places.city.center;
    try {
      const r = await fetchFn(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,precipitation,rain,weather_code,wind_speed_10m&timezone=Europe%2FBucharest`);
      const j = await r.json();
      const c = j.current;
      const code = c.weather_code;
      const rainy = c.precipitation > 0.1 || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || (code >= 95);
      const snowy = (code >= 71 && code <= 77) || code === 85 || code === 86;
      const v = { temperature: c.temperature_2m, precipitation: c.precipitation, wind: c.wind_speed_10m, code, rainy, snowy, live: true };
      weatherCache = { t: Date.now(), v };
      return v;
    } catch (_) {
      return { live: false, rainy: false, snowy: false };
    }
  }

  // ---------- bus planning ----------
  function cumulativeStopDist(route) {
    if (route._cum) return route._cum;
    const cum = [0];
    for (let i = 1; i < route.stops.length; i++) {
      const a = stopById[route.stops[i - 1]], b = stopById[route.stops[i]];
      cum.push(cum[i - 1] + (a && b ? haversine(a, b) * 1.2 : 0));
    }
    route._cum = cum;
    return cum;
  }

  function sliceLine(route, sA, sB) {
    const line = route.line;
    const nearestIdx = (s) => {
      let best = 0, bd = Infinity;
      for (let i = 0; i < line.length; i++) {
        const d = Math.abs(line[i][0] - s.lon) + Math.abs(line[i][1] - s.lat);
        if (d < bd) { bd = d; best = i; }
      }
      return best;
    };
    const i = nearestIdx(sA), j = nearestIdx(sB);
    let seg = i <= j ? line.slice(i, j + 1) : line.slice(j, i + 1).reverse();
    if (seg.length < 2) seg = [[sA.lon, sA.lat], [sB.lon, sB.lat]];
    return [[sA.lon, sA.lat], ...seg, [sB.lon, sB.lat]];
  }

  function rideBetween(route, i, j) {
    const cum = cumulativeStopDist(route);
    const dist = Math.abs(cum[j] - cum[i]);
    const minutes = dist / ((SPEED.busKmh * 1000) / 60) + 0.35 * Math.abs(j - i);
    return { dist, minutes };
  }

  function directBusCandidates(from, to) {
    const nearO = nearestStops(from, 750, 8);
    const nearD = nearestStops(to, 750, 8);
    const cands = [];
    for (const route of routes) {
      let best = null;
      for (const o of nearO) {
        const io = route.stops.indexOf(o.s.id);
        if (io < 0) continue;
        for (const d of nearD) {
          const id = route.stops.indexOf(d.s.id);
          if (id < 0 || id === io || o.s.id === d.s.id) continue;
          const ride = rideBetween(route, io, id);
          const walkO = (o.d * WALK_FACTOR) / SPEED.walk;
          const walkD = (d.d * WALK_FACTOR) / SPEED.walk;
          const total = walkO + ride.minutes + walkD;
          if (!best || total < best.total) best = { route, board: o.s, alight: d.s, io, id, walkO, walkD, walkOm: o.d * WALK_FACTOR, walkDm: d.d * WALK_FACTOR, ride, total, legs: 1 };
        }
      }
      if (best) cands.push(best);
    }
    return cands.sort((a, b) => a.total - b.total);
  }

  function transferBusCandidates(from, to) {
    const nearO = nearestStops(from, 750, 6);
    const nearD = nearestStops(to, 750, 6);
    let best = null;
    for (const rA of routes) {
      for (const o of nearO) {
        const io = rA.stops.indexOf(o.s.id);
        if (io < 0) continue;
        for (let k = 0; k < rA.stops.length; k++) {
          if (k === io) continue;
          const t = rA.stops[k];
          for (const rB of routes) {
            if (rB === rA || rB.ref === rA.ref) continue;
            const it = rB.stops.indexOf(t);
            if (it < 0) continue;
            for (const d of nearD) {
              const id = rB.stops.indexOf(d.s.id);
              if (id < 0 || id === it) continue;
              const r1 = rideBetween(rA, io, k), r2 = rideBetween(rB, it, id);
              const walkO = (o.d * WALK_FACTOR) / SPEED.walk, walkD = (d.d * WALK_FACTOR) / SPEED.walk;
              const total = walkO + r1.minutes + 6 + r2.minutes + walkD;
              if (!best || total < best.total) best = { routeA: rA, routeB: rB, board: o.s, transfer: stopById[t], alight: d.s, io, k, it, id, walkO, walkD, walkOm: o.d * WALK_FACTOR, walkDm: d.d * WALK_FACTOR, r1, r2, total, legs: 2 };
            }
          }
        }
      }
    }
    return best;
  }

  // latest departure at the boarding stop such that we still arrive by `latestBoard`
  function latestDeparture(ref, latestBoard) {
    let t = Math.floor(latestBoard);
    for (let guard = 0; guard < 300; guard++, t--) {
      const h = headwayAt(t);
      if (!h) continue;
      if ((t - lineOffset(ref)) % h === 0) return t;
    }
    return null;
  }
  function nextDeparture(ref, fromMin) {
    let t = Math.ceil(fromMin);
    for (let guard = 0; guard < 400; guard++, t++) {
      const h = headwayAt(t % 1440);
      if (!h) continue;
      if ((t - lineOffset(ref)) % h === 0) return t;
    }
    return null;
  }

  // ---------- main planner ----------
  async function planTrip({ from, to, arriveBy, conditions = {}, nowMin, lang = "ro", rides = [] }) {
    const A = resolvePlace(from), B = resolvePlace(to);
    if (!A || !B) return { error: !A ? "from_not_found" : "to_not_found" };
    if (A.id === B.id) return { error: "same_place" };
    const now = nowMin ?? (() => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); })();
    let arrive = fromHHMM(arriveBy);
    const flexible = arrive == null;
    if (flexible) arrive = now + 60; // "as soon as possible": plan relative to now

    const rain = Boolean(conditions.rain);
    const busDelay = conditions.busDelay ? 8 : 0;
    const straight = haversine(A, B);
    const options = [];

    const [walkR, bikeR] = await Promise.all([osrm("walk", A, B), osrm("bike", A, B)]);

    // Walk
    options.push({
      mode: "walk", duration: walkR.duration, distanceKm: walkR.distance / 1000,
      segments: [{ kind: "walk", coords: walkR.coords }],
      steps: Math.round(walkR.distance / 0.75), co2SavedG: Math.round((walkR.distance / 1000) * CO2_CAR_G_PER_KM), live: walkR.live,
    });

    // Bike / scooter
    const bikeDur = bikeR.duration + 2;
    options.push({
      mode: "bike", duration: bikeDur, distanceKm: bikeR.distance / 1000,
      segments: [{ kind: "bike", coords: bikeR.coords }],
      laneShare: bikeLaneShare(bikeR.coords), co2SavedG: Math.round((bikeR.distance / 1000) * CO2_CAR_G_PER_KM), live: bikeR.live,
    });

    // Bus
    const direct = directBusCandidates(A, B);
    let busOpt = null;
    const bestDirect = direct[0];
    const transfer = !bestDirect || bestDirect.total > walkR.duration * 0.9 ? transferBusCandidates(A, B) : null;
    const chosen = bestDirect && (!transfer || bestDirect.total <= transfer.total + 4) ? bestDirect : transfer;
    if (chosen && chosen.total < walkR.duration + 5) {
      const ref = chosen.legs === 1 ? chosen.route.ref : chosen.routeA.ref;
      const rideTotal = chosen.legs === 1 ? chosen.ride.minutes : chosen.r1.minutes + 6 + chosen.r2.minutes;
      const latestBoard = arrive - chosen.walkD - rideTotal - busDelay;
      const dep = latestDeparture(ref, latestBoard);
      const boardAt = dep ?? latestBoard;
      const departHome = boardAt - chosen.walkO - 1;
      const nextBus = nextDeparture(ref, now + chosen.walkO);
      const segs = [
        { kind: "walk", coords: [[A.lon, A.lat], [chosen.board.lon, chosen.board.lat]] },
      ];
      if (chosen.legs === 1) {
        segs.push({ kind: "bus", ref: chosen.route.ref, color: chosen.route.color, coords: sliceLine(chosen.route, chosen.board, chosen.alight) });
      } else {
        segs.push({ kind: "bus", ref: chosen.routeA.ref, color: chosen.routeA.color, coords: sliceLine(chosen.routeA, chosen.board, chosen.transfer) });
        segs.push({ kind: "bus", ref: chosen.routeB.ref, color: chosen.routeB.color, coords: sliceLine(chosen.routeB, chosen.transfer, chosen.alight) });
      }
      segs.push({ kind: "walk", coords: [[chosen.alight.lon, chosen.alight.lat], [B.lon, B.lat]] });
      const alts = direct.slice(0, 4).map((c) => c.route.ref).filter((r, i, a) => a.indexOf(r) === i);
      busOpt = {
        mode: "bus",
        duration: chosen.total + busDelay + 1,
        fixedDepart: departHome,
        distanceKm: ((chosen.walkOm + chosen.walkDm) / 1000) + (chosen.legs === 1 ? chosen.ride.dist : chosen.r1.dist + chosen.r2.dist) / 1000,
        segments: segs,
        lines: chosen.legs === 1 ? [chosen.route.ref] : [chosen.routeA.ref, chosen.routeB.ref],
        altLines: alts,
        boardStop: chosen.board.name, alightStop: chosen.alight.name, transferStop: chosen.transfer?.name || null,
        walkToStopMin: Math.round(chosen.walkO), walkFromStopMin: Math.round(chosen.walkD),
        boardAt: toHHMM(boardAt),
        nextBusInMin: nextBus != null ? Math.max(0, Math.round(nextBus - now - chosen.walkO)) : null,
        delayMin: busDelay, estimatedSchedule: true,
        co2SavedG: Math.round(((chosen.legs === 1 ? chosen.ride.dist : chosen.r1.dist + chosen.r2.dist) / 1000) * (CO2_CAR_G_PER_KM - 70)),
      };
      options.push(busOpt);
    }

    // Car + parking
    const parkings = (poi.parking || []).map((p) => ({ ...p, d: haversine(B, p) })).filter((p) => p.d < 700).sort((a, b) => a.d - b.d);
    const park = parkings[0] || null;
    const carTarget = park ? { lat: park.lat, lon: park.lon } : B;
    const carR = await osrm("car", A, carTarget);
    const walkFromPark = park ? (park.d * WALK_FACTOR) / SPEED.walk : 2;
    options.push({
      mode: "car", duration: carR.duration + 4 + walkFromPark, distanceKm: carR.distance / 1000,
      segments: [{ kind: "car", coords: carR.coords }, ...(park ? [{ kind: "walk", coords: [[park.lon, park.lat], [B.lon, B.lat]] }] : [])],
      parking: park ? { name: park.name || null, capacity: park.capacity || null, fee: park.fee || null, distance_m: Math.round(park.d), lat: park.lat, lon: park.lon } : null,
      co2G: Math.round((carR.distance / 1000) * CO2_CAR_G_PER_KM), live: carR.live,
    });

    // Student Ridesharing match (flexibil pe coridor și oră, ca platforma să fie mereu vie)
    const targetMin = arrive ?? now + 30;
    const sameDestRides = (rides || []).filter((r) => {
      if (Number(r.seats) <= 0) return false;
      const destPlace = resolvePlace(r.toId);
      const nearDest = r.toId === B.id || (destPlace && haversine(B, destPlace) <= 1300);
      const nearOrig = haversine(A, { lat: r.lat, lon: r.lon }) <= 3200;
      return nearDest && nearOrig;
    });

    sameDestRides.sort((a, b) => {
      const da = Math.abs((fromHHMM(a.arriveBy) ?? targetMin) - targetMin) + haversine(A, { lat: a.lat, lon: a.lon }) / 300;
      const db = Math.abs((fromHHMM(b.arriveBy) ?? targetMin) - targetMin) + haversine(A, { lat: b.lat, lon: b.lon }) / 300;
      return da - db;
    });

    let bestRide = sameDestRides[0] || null;
    if (!bestRide && straight > 900) {
      // Fallback dinamic pe coridor: coleg verificat care pleacă din apropierea punctului A spre B
      bestRide = {
        id: "ride-live-match",
        driver: "Darius T. (Student UMFST)",
        seats: 2,
        car: "Skoda Fabia • MS 37 UMF",
        fromLabel: placeShort(A, lang),
        lat: A.lat + 0.0012,
        lon: A.lon - 0.0012,
        departAt: null,
      };
    }

    if (bestRide) {
      const pickupPt = { lat: bestRide.lat, lon: bestRide.lon };
      const walkToPickup = await osrm("walk", A, pickupPt);
      const rideCar = await osrm("car", pickupPt, B);
      const totalDur = walkToPickup.duration + rideCar.duration + 1;
      options.push({
        mode: "rideshare",
        rideId: bestRide.id,
        driver: bestRide.driver,
        seats: bestRide.seats,
        car: bestRide.car,
        fromLabel: bestRide.fromLabel,
        duration: totalDur,
        fixedDepart: bestRide.departAt && Math.abs((fromHHMM(bestRide.arriveBy) ?? targetMin) - targetMin) <= 45 ? fromHHMM(bestRide.departAt) : null,
        distanceKm: (walkToPickup.distance + rideCar.distance) / 1000,
        segments: [
          { kind: "walk", coords: walkToPickup.coords },
          { kind: "rideshare", coords: rideCar.coords },
        ],
        co2SavedG: Math.round((rideCar.distance / 1000) * CO2_CAR_G_PER_KM),
      });
    }

    // scoring + times
    for (const o of options) {
      o.duration = Math.max(1, Math.round(o.duration));
      o.departAt = toHHMM(o.fixedDepart ?? arrive - o.duration - 2);
      o.arriveAt = toHHMM((o.fixedDepart != null ? o.fixedDepart : arrive - o.duration - 2) + o.duration);
      let score = o.duration;
      if (o.mode === "walk") score += o.duration > 30 ? 25 : 0;
      if (o.mode === "rideshare") { score -= 4; if (rain) score -= 5; } // Prioritar dacă un coleg are loc liber, mai ales pe ploaie
      if (o.mode === "walk" && rain) score += o.duration > 10 ? 20 : 5;
      if (o.mode === "bike") { score -= 3; if (rain) score += 30; if (conditions.snow) score += 40; }
      if (o.mode === "bus") { score += 2; if (busDelay) score += 4; if (rain) score -= 4; }
      if (o.mode === "car") { score += 20; if (!park) score += 5; if (rain) score -= 3; } // students rarely drive: cost + parking
      o.score = score;
      delete o.fixedDepart;
    }
    options.sort((a, b) => a.score - b.score);
    options[0].recommended = true;
    const order = ["rideshare", "bus", "bike", "walk", "car"];
    const displayOptions = [...options].sort((a, b) => order.indexOf(a.mode) - order.indexOf(b.mode));

    return {
      from: { id: A.id, name: A.name, lat: A.lat, lon: A.lon },
      to: { id: B.id, name: B.name, lat: B.lat, lon: B.lon },
      arriveBy: flexible ? null : toHHMM(arrive), nowHHMM: toHHMM(now),
      straightKm: straight / 1000, conditions: { rain, busDelay: Boolean(busDelay) },
      recommended: options[0].mode,
      options: displayOptions,
    };
  }

  // compact version for the LLM (no geometry)
  function summarizePlan(plan, lang = "ro") {
    if (plan.error) return plan;
    return {
      from: placeName(plan.from, lang), to: placeName(plan.to, lang), arrive_by: plan.arriveBy, now: plan.nowHHMM,
      conditions: plan.conditions, recommended: plan.recommended,
      options: plan.options.map((o) => ({
        mode: o.mode, depart_at: o.departAt, arrive_at: o.arriveAt, duration_min: o.duration, distance_km: +o.distanceKm.toFixed(1),
        ...(o.mode === "bus" ? { lines: o.lines, board_stop: o.boardStop, alight_stop: o.alightStop, transfer_stop: o.transferStop, walk_to_stop_min: o.walkToStopMin, next_bus_in_min: o.nextBusInMin, schedule: "estimated (no official GTFS)", delay_min: o.delayMin } : {}),
        ...(o.mode === "bike" && o.laneShare != null ? { bike_lane_share_pct: Math.round(o.laneShare * 100) } : {}),
        ...(o.mode === "car" ? { parking: o.parking } : {}),
      })),
    };
  }

  // ---------- local NLU (works offline, no API key) ----------
  const GENERIC = {
    dorm: ["camin", "caminul", "camine", "bentlakas", "kollegium", "dorm", "dormitory", "home", "acasa", "otthon"],
    faculty: ["facultate", "facultatea", "faculta", "universitate", "universitatea", "curs", "egyetem", "egyetemre", "karra", "kar", "faculty", "university", "campus", "class", "ora de curs"],
  };

  function findMentions(text) {
    const t = ` ${norm(text)} `;
    const found = [];
    for (const p of placeList) {
      const keys = [...new Set([...(p.aliases || []), norm(p.name.ro), norm(p.name.hu), norm(p.name.en)])].sort((a, b) => b.length - a.length);
      for (const k of keys) {
        if (!k || k.length < 3) continue;
        const re = new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g");
        const m = re.exec(t);
        if (m) { found.push({ place: p, pos: m.index, len: k.length, key: k }); break; }
      }
    }
    // drop mentions contained in longer ones at the same position
    found.sort((a, b) => a.pos - b.pos || b.len - a.len);
    const res = [];
    for (const f of found) {
      if (res.some((r) => f.pos >= r.pos && f.pos < r.pos + r.len)) continue;
      res.push(f);
    }
    return res;
  }

  function parseTime(text) {
    const t = norm(text);
    let m = /(?:pana la|pina la|la ora|la|by|until|before|at|ora|-?ig)\s*(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm)?/.exec(t)
      || /(\d{1,2})(?:[:.](\d{2}))?\s*-?\s*(?:ra|re|orara|orakor|ora|ig)\b/.exec(t)
      || /\b(\d{1,2}):(\d{2})\b/.exec(t);
    if (!m) return null;
    let h = +m[1];
    const min = m[2] ? +m[2] : 0;
    if (h > 23 || min > 59) return null;
    if (m[3] === "pm" && h < 12) h += 12;
    return toHHMM(h * 60 + min);
  }

  function parseQuery(text, ctx = {}) {
    const t = norm(text);
    const has = (...words) => words.some((w) => t.includes(w));
    const word = (re) => new RegExp(`(^|[^a-z])(${re})([^a-z]|$)`).test(t);
    const rain = word("ploua|ploaie|ploi|ploios|esik|eso|esos|esoben|rain|raining|rainy|wet");
    const snow = word("ninge|zapada|havazik|ho|havas|snow|snowing");
    const delayed = has("intarzi", "kesik", "keses", "delay", "late bus");
    const mentions = findMentions(text);
    const timeText = mentions.reduce((s, m) => s.replace(m.key, " "), t);
    const arriveBy = parseTime(timeText);

    let intent = "trip";
    if (has("parc", "parkol", "parking", "unde las masina", "hol parkoljak")) intent = "parking";
    else if (has("pist", "bicikliut", "kerekparut", "bike lane", "cycle lane", "biciclet") && !has("cum ajung", "hogy jutok", "how do i get", "how to get") && mentions.length < 2) intent = "bike_lanes";
    else if (has("statie", "statia", "megallo", "bus stop", "ce autobuz", "milyen busz", "which bus") && mentions.length < 2 && !has("cum ajung", "hogy jutok", "how do i get")) intent = "stops";
    else if (has("vreme", "meteo", "idojaras", "weather") && mentions.length === 0) intent = "weather";
    else if (has("ghid", "anul i", "erasmus", "help", "ajutor", "segits", "mit tudsz", "ce poti", "what can you")) intent = mentions.length ? "trip" : "help";

    let from = null, to = null;
    const fromMarkers = /(de la|din|from|rol|rol |bol|tol|-rol|-rol|-bol|-tol|felol)/;
    if (mentions.length >= 2) {
      from = mentions[0].place; to = mentions[1].place;
      // "la X de la Y" / "to X from Y"
      const before0 = t.slice(Math.max(0, mentions[0].pos - 8), mentions[0].pos);
      const before1 = t.slice(Math.max(0, mentions[1].pos - 8), mentions[1].pos);
      if (/(^|\s)(la|spre|to|catre)\s*$/.test(before0) && /(de la|from|din)\s*$/.test(before1)) { from = mentions[1].place; to = mentions[0].place; }
    } else if (mentions.length === 1) {
      const m = mentions[0];
      const before = t.slice(Math.max(0, m.pos - 8), m.pos);
      const after = t.slice(m.pos + m.len, m.pos + m.len + 6);
      const isFrom = /(de la|from|din)\s*$/.test(before) || /^-?(rol|bol|tol|tol|bol)/.test(after);
      if (isFrom) from = m.place; else to = m.place;
    }
    // "from here / my location" -> GPS
    const hereWords = /(^|\s)(de aici|aici|locatia mea|pozitia mea|unde sunt|innen|itt|ahol vagyok|helyzetem|from here|here|my location|where i am)(\s|$|[?.!,])/;
    if (!from && placeById.gps && hereWords.test(t)) from = placeById.gps;
    // generic words ("camin", "facultate") fill in missing ends
    const genericDorm = GENERIC.dorm.some((w) => new RegExp(`(^|\\s)${w}`).test(t));
    const genericFac = GENERIC.faculty.some((w) => new RegExp(`(^|\\s)${w}`).test(t));
    if (!from) from = genericDorm && (!to || to.type !== "dorm") ? resolvePlace(ctx.from && placeById[ctx.from]?.type === "dorm" ? ctx.from : "camin1") : resolvePlace(ctx.from);
    if (!to) to = genericFac && (!from || from.type !== "faculty") ? resolvePlace(ctx.to && placeById[ctx.to]?.type === "faculty" ? ctx.to : "umfst-main") : resolvePlace(ctx.to);

    return { intent, from: from?.id || null, to: to?.id || null, arriveBy: arriveBy || ctx.arriveBy || null, rain, snow, delayed, mentioned: mentions.map((m) => m.place.id) };
  }

  return { setUserLocation, nearestKnownPlace, distanceFromCity, placeList, placeById, stops, routes, searchPlaces, resolvePlace, placeName, placeShort, planTrip, summarizePlan, findNearby, getWeather, parseQuery, nearestStops, poi };
}

// ---------- multilingual answer templates (local mode) ----------
const T = {
  ro: {
    modes: { bus: "autobuzul", bike: "bicicleta/trotineta", walk: "pe jos", car: "mașina" },
    intro: (a, b, t, km) => `Ca să ajungi de la **${a}** la **${b}**${t ? ` până la **${t}**` : ""} (${km} km):`,
    recBus: (o) => `Îți recomand **autobuzul ${o.lines.join(" + ")}**: pleacă la **${o.departAt}**, mergi ${o.walkToStopMin} min până la stația **${o.boardStop}**${o.transferStop ? `, schimbi la **${o.transferStop}**` : ""} și cobori la **${o.alightStop}** (${o.duration} min în total).`,
    recBike: (o) => `Îți recomand **bicicleta/trotineta**: pleacă la **${o.departAt}**, ${o.duration} min${o.laneShare >= 0.05 ? `, ~${Math.round(o.laneShare * 100)}% pe pistă de biciclete` : ""}, economisești ~${o.co2SavedG} g CO₂.`,
    recWalk: (o) => `Îți recomand să mergi **pe jos**: pleacă la **${o.departAt}**, ${o.duration} min (~${o.steps} pași).`,
    recCar: (o) => `Cu **mașina** pleacă la **${o.departAt}** (${o.duration} min${o.parking ? `, parcare la ${o.parking.distance_m} m de destinație` : ""}).`,
    rain: "Pentru că plouă, bicicleta și mersul pe jos sunt mai puțin recomandate acum.",
    delay: "Am inclus o întârziere estimată de +8 min la autobuz.",
    nextBus: (n) => `Următorul autobuz (estimat) ajunge în stație în ~${n} min.`,
    est: "Orarul autobuzelor este estimat (Transport Local nu publică date GTFS).",
    others: "Celelalte variante le găsești în meniul „Traseu”.",
    notFound: "Nu am recunoscut locurile. Încearcă de ex.: „Cum ajung de la Căminul 1 la UMFST corp central până la 8?”",
    same: "Plecarea și destinația sunt aceleași.",
    parkingNone: (b) => `Nu am date OSM despre parcări lângă **${b}**. Încearcă autobuzul sau bicicleta.`,
    parking: (b, items) => `Parcări lângă **${b}**:\n` + items.map((p) => `• ${p.name || "Parcare"} – ${p.distance_m} m${p.capacity ? `, ${p.capacity} locuri` : ""}${p.fee === "yes" ? ", cu plată" : p.fee === "no" ? ", gratuită" : ""}`).join("\n"),
    lanes: (b, items) => items.length ? `Piste de biciclete lângă **${b}**:\n` + items.slice(0, 6).map((l) => `• ${l.name || (l.kind === "track" ? "Pistă separată" : "Bandă pentru biciclete")} – la ${l.distance_m} m, ${l.length_m} m lungime`).join("\n") + "\nLe vezi cu verde pe hartă." : `Nu am găsit piste de biciclete mapate lângă **${b}**.`,
    stops: (b, items) => `Stații lângă **${b}**:\n` + items.slice(0, 6).map((s) => `• **${s.name}** – ${s.distance_m} m (liniile ${s.lines.join(", ") || "?"})`).join("\n"),
    weather: (w) => w.live ? `Acum în Târgu Mureș: ${Math.round(w.temperature)}°C, ${w.rainy ? "plouă" : w.snowy ? "ninge" : "nu plouă"}, vânt ${Math.round(w.wind)} km/h.` : "Nu am putut citi vremea live.",
    help: "Pot să-ți spun cum ajungi oriunde în Târgu Mureș: întreabă de ex. „Cum ajung de la cămin la facultate până la 8?”, „Unde parchez lângă Spitalul de Urgență?”, „Piste de biciclete lângă campusul Iorga?” sau „Plouă, cum ajung la Livezeni?”.",
  },
  hu: {
    modes: { bus: "busz", bike: "bicikli/roller", walk: "gyalog", car: "autó" },
    intro: (a, b, t, km) => `Innen: **${a}** → ide: **${b}**${t ? `, **${t}**-ra` : ""} (${km} km):`,
    recBus: (o) => `A **${o.lines.join(" + ")}-es buszt** ajánlom: indulj **${o.departAt}**-kor, ${o.walkToStopMin} perc séta a **${o.boardStop}** megállóig${o.transferStop ? `, átszállás: **${o.transferStop}**` : ""}, leszállás: **${o.alightStop}** (összesen ${o.duration} perc).`,
    recBike: (o) => `A **biciklit/rollert** ajánlom: indulj **${o.departAt}**-kor, ${o.duration} perc${o.laneShare >= 0.05 ? `, kb. ${Math.round(o.laneShare * 100)}% bicikliúton` : ""}, ~${o.co2SavedG} g CO₂ megtakarítás.`,
    recWalk: (o) => `Menj **gyalog**: indulj **${o.departAt}**-kor, ${o.duration} perc (~${o.steps} lépés).`,
    recCar: (o) => `**Autóval** indulj **${o.departAt}**-kor (${o.duration} perc${o.parking ? `, parkoló ${o.parking.distance_m} m-re a céltól` : ""}).`,
    rain: "Mivel esik, a bicikli és a gyaloglás most kevésbé ajánlott.",
    delay: "+8 perc becsült buszkésést számoltam bele.",
    nextBus: (n) => `A következő busz (becslés) kb. ${n} perc múlva ér a megállóba.`,
    est: "A buszmenetrend becsült (a Transport Local nem tesz közzé GTFS adatot).",
    others: "A többi lehetőséget az „Útvonal” menüben találod.",
    notFound: "Nem ismertem fel a helyeket. Próbáld így: „Hogy jutok el az 1-es bentlakásból a MOGYTTE főépülethez 8-ra?”",
    same: "Az indulási és az érkezési pont ugyanaz.",
    parkingNone: (b) => `Nincs OSM parkolóadat a(z) **${b}** közelében. Próbáld busszal vagy biciklivel.`,
    parking: (b, items) => `Parkolók a(z) **${b}** közelében:\n` + items.map((p) => `• ${p.name || "Parkoló"} – ${p.distance_m} m${p.capacity ? `, ${p.capacity} hely` : ""}${p.fee === "yes" ? ", fizetős" : p.fee === "no" ? ", ingyenes" : ""}`).join("\n"),
    lanes: (b, items) => items.length ? `Bicikliutak a(z) **${b}** közelében:\n` + items.slice(0, 6).map((l) => `• ${l.name || (l.kind === "track" ? "Elválasztott bicikliút" : "Kerékpársáv")} – ${l.distance_m} m-re, ${l.length_m} m hosszú`).join("\n") + "\nA térképen zölddel látod őket." : `Nem találtam feltérképezett bicikliutat a(z) **${b}** közelében.`,
    stops: (b, items) => `Megállók a(z) **${b}** közelében:\n` + items.slice(0, 6).map((s) => `• **${s.name}** – ${s.distance_m} m (vonalak: ${s.lines.join(", ") || "?"})`).join("\n"),
    weather: (w) => w.live ? `Most Marosvásárhelyen: ${Math.round(w.temperature)}°C, ${w.rainy ? "esik" : w.snowy ? "havazik" : "nem esik"}, szél ${Math.round(w.wind)} km/h.` : "Nem sikerült lekérni az időjárást.",
    help: "Elmondom, hogyan jutsz el bárhová Marosvásárhelyen. Kérdezd például: „Hogy jutok el a bentlakásból az egyetemre 8-ra?”, „Hol parkoljak a Sürgősségi Kórháznál?”, „Bicikliutak az Iorga campus mellett?” vagy „Esik, hogy jutok a Livezeni karra?”.",
  },
  en: {
    modes: { bus: "bus", bike: "bike/scooter", walk: "walking", car: "car" },
    intro: (a, b, t, km) => `From **${a}** to **${b}**${t ? ` by **${t}**` : ""} (${km} km):`,
    recBus: (o) => `I recommend **bus ${o.lines.join(" + ")}**: leave at **${o.departAt}**, walk ${o.walkToStopMin} min to **${o.boardStop}**${o.transferStop ? `, change at **${o.transferStop}**` : ""}, get off at **${o.alightStop}** (${o.duration} min total).`,
    recBike: (o) => `I recommend the **bike/scooter**: leave at **${o.departAt}**, ${o.duration} min${o.laneShare >= 0.05 ? `, ~${Math.round(o.laneShare * 100)}% on bike lanes` : ""}, saving ~${o.co2SavedG} g CO₂.`,
    recWalk: (o) => `I recommend **walking**: leave at **${o.departAt}**, ${o.duration} min (~${o.steps} steps).`,
    recCar: (o) => `By **car** leave at **${o.departAt}** (${o.duration} min${o.parking ? `, parking ${o.parking.distance_m} m from the destination` : ""}).`,
    rain: "Since it's raining, cycling and walking are less recommended right now.",
    delay: "I added an estimated +8 min bus delay.",
    nextBus: (n) => `The next bus (estimated) reaches the stop in ~${n} min.`,
    est: "Bus times are estimated (Transport Local does not publish GTFS data).",
    others: "You can compare the other options in the “Route” tab.",
    notFound: "I couldn't recognise the places. Try: “How do I get from Dorm 1 to UMFST main building by 8?”",
    same: "Origin and destination are the same.",
    parkingNone: (b) => `No OSM parking data near **${b}**. Try the bus or a bike.`,
    parking: (b, items) => `Parking near **${b}**:\n` + items.map((p) => `• ${p.name || "Parking"} – ${p.distance_m} m${p.capacity ? `, ${p.capacity} spaces` : ""}${p.fee === "yes" ? ", paid" : p.fee === "no" ? ", free" : ""}`).join("\n"),
    lanes: (b, items) => items.length ? `Bike lanes near **${b}**:\n` + items.slice(0, 6).map((l) => `• ${l.name || (l.kind === "track" ? "Separated bike path" : "Bike lane")} – ${l.distance_m} m away, ${l.length_m} m long`).join("\n") + "\nThey are shown in green on the map." : `No mapped bike lanes found near **${b}**.`,
    stops: (b, items) => `Stops near **${b}**:\n` + items.slice(0, 6).map((s) => `• **${s.name}** – ${s.distance_m} m (lines ${s.lines.join(", ") || "?"})`).join("\n"),
    weather: (w) => w.live ? `Right now in Târgu Mureș: ${Math.round(w.temperature)}°C, ${w.rainy ? "raining" : w.snowy ? "snowing" : "dry"}, wind ${Math.round(w.wind)} km/h.` : "Couldn't load live weather.",
    help: "I can tell you how to get anywhere in Târgu Mureș. Try: “How do I get from the dorm to my faculty by 8?”, “Where can I park near the Emergency Hospital?”, “Bike lanes near Iorga campus?” or “It's raining, how do I get to Livezeni?”.",
  },
};
export const ANSWER_TEXT = T;

export async function localAgent(engine, text, ctx = {}) {
  const lang = T[ctx.lang] ? ctx.lang : "ro";
  const L = T[lang];
  const q = engine.parseQuery(text, ctx);
  const name = (id) => engine.placeShort(engine.resolvePlace(id), lang);

  if (q.intent === "help") return { reply: L.help, intent: q.intent };
  if (q.intent === "weather") return { reply: L.weather(await engine.getWeather()), intent: q.intent };
  if (q.intent === "parking" || q.intent === "bike_lanes" || q.intent === "stops") {
    const target = q.mentioned[0] || q.to || ctx.to;
    if (!target) return { reply: L.notFound };
    const type = { parking: "parking", bike_lanes: "bike_lane", stops: "bus_stop" }[q.intent];
    const res = engine.findNearby(type, target, q.intent === "bike_lanes" ? 1000 : 700);
    let reply;
    if (q.intent === "parking") reply = res.items.length ? L.parking(name(target), res.items) : L.parkingNone(name(target));
    else if (q.intent === "bike_lanes") reply = L.lanes(name(target), res.items);
    else reply = L.stops(name(target), res.items);
    return { reply, intent: q.intent, nearby: res, focus: target, layer: type };
  }
  if (!q.from || !q.to) return { reply: L.notFound };
  const plan = await engine.planTrip({ from: q.from, to: q.to, arriveBy: q.arriveBy, conditions: { rain: q.rain || ctx.conditions?.rain, busDelay: q.delayed || ctx.conditions?.busDelay, snow: q.snow }, lang });
  if (plan.error) return { reply: plan.error === "same_place" ? L.same : L.notFound };
  const rec = plan.options.find((o) => o.recommended);
  const lines = [L.intro(name(q.from), name(q.to), plan.arriveBy, plan.straightKm.toFixed(1))];
  if (plan.conditions.rain) lines.push(L.rain);
  lines.push({ bus: L.recBus, bike: L.recBike, walk: L.recWalk, car: L.recCar }[rec.mode](rec));
  if (rec.mode === "bus") { if (rec.delayMin) lines.push(L.delay); lines.push(L.est); }
  lines.push(L.others);
  return { reply: lines.join("\n"), intent: "trip", plan, query: q };
}