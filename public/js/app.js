import { createEngine, localAgent } from "./engine.js";
import { createCampusBuildings } from "./campus-buildings.js";
import { I18N } from "./i18n.js";
import { icon } from "./icons.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const MODE_ICON = { rideshare: "car", bus: "bus", bike: "bike", walk: "walk", car: "car" };
const MODE_COLOR = { rideshare: "#8B5CF6", bus: "var(--c-bus)", bike: "var(--c-bike)", walk: "var(--c-walk)", car: "var(--c-car)" };
const TYPE_ICON = { dorm: "home", faculty: "cap", hospital: "hospital", city: "landmark", stop: "stop" };
const STYLES = { dark: "https://tiles.openfreemap.org/styles/dark", light: "https://tiles.openfreemap.org/styles/positron" };
const mobileMQ = matchMedia("(max-width: 899px)");
const isMobile = () => mobileMQ.matches;
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const state = {
  lang: localStorage.getItem("um-lang") || "ro",
  theme: document.documentElement.dataset.theme || "dark",
  from: "gps", to: "umfst-main", arriveBy: "08:00",
  gps: { status: "idle", lat: null, lon: null, accuracy: null },
  weatherMode: "live", busDelay: false, liveWeather: null,
  plan: null, selectedMode: null,
  layers: { lines: false, stops: true, bike: true, parking: false },
  is3d: !isMobile(), // 3D buildings cost GPU on phones: start in 2D there
  tab: "route", sheet: "half",
  chat: [], ai: "local", busy: false, aiOpen: false, chipsLang: null,
  campus: { rides: [], shuttles: [] },
  schedule: [],
};
const t = () => I18N[state.lang];
let engine, campusBuildings, map, data, planSeq = 0, popup = null, btn3d = null;
const markers = {};
let endMarkers = [];
let meMarker = null, gpsWatch = null;
let FALLBACK_FROM = "camin1";

// ---------- boot ----------
(async function init() {
  readHash(true);
  const [places, transit, poi, rooms, timetable] = await Promise.all([
    fetch("data/places.json").then((r) => r.json()),
    fetch("data/transit.json").then((r) => r.json()),
    fetch("data/poi.json").then((r) => r.json()),
    fetch("data/rooms.json").then((r) => (r.ok ? r.json() : { rooms: [] })).catch(() => ({ rooms: [] })),
    fetch("data/timetable.json").then((r) => (r.ok ? r.json() : { events: [] })).catch(() => ({ events: [] })),
  ]);
  data = { places, transit, poi, rooms };
  engine = createEngine({ places, transit, poi });
  campusBuildings = createCampusBuildings({ placesData: places, roomsData: rooms, timetableData: timetable, engine });
  hydrateIcons();
  bindUI();
  applyI18n();
  initMap();
  checkAI();
  loadWeather();
  loadCampus();
  loadDefaultSchedule("med", "mon");
  addBotMessage(t().welcome, { welcome: true });
  if (state.from === "gps" || state.to === "gps") locate(); else plan();
})();

function readHash(initial = false) {
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get("from")) {
    if (initial && h.get("from") !== "gps") FALLBACK_FROM = h.get("from");
    else state.from = h.get("from");
  }
  if (h.get("to")) state.to = h.get("to");
  if (h.has("t")) state.arriveBy = h.get("t") || null;
  if (h.get("lang") && I18N[h.get("lang")]) state.lang = h.get("lang");
}
function writeHash() {
  const h = new URLSearchParams({ from: state.from, to: state.to, t: state.arriveBy || "", lang: state.lang });
  history.replaceState(null, "", `#${h}`);
}

function hydrateIcons(root = document) {
  $$("[data-icon]", root).forEach((el) => { el.innerHTML = icon(el.dataset.icon, el.classList.contains("logo") ? 20 : 18); });
  $("#themeIcon").innerHTML = icon(state.theme === "dark" ? "sun" : "moon", 18);
}

// ---------- i18n ----------
function applyI18n() {
  const L = t();
  document.documentElement.lang = state.lang;
  $$("[data-i18n]").forEach((el) => { const v = L[el.dataset.i18n]; if (typeof v === "string") el.textContent = v; });
  $$("[data-i18n-aria]").forEach((el) => { const v = L[el.dataset.i18nAria]; if (typeof v === "string") el.setAttribute("aria-label", v); });
  $("#chatInput").placeholder = L.aiPlaceholder;
  $("#placeSearch").placeholder = L.searchPlace;
  $$(".seg-btn").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.lang === state.lang)));
  if (btn3d) { btn3d.textContent = state.is3d ? L.view3d : L.view2d; btn3d.title = L.toggle3d; btn3d.setAttribute("aria-label", L.toggle3d); }
  fillSelects();
  renderEngineBadge();
  renderWeatherPill();
  renderGps();
  syncCondUI();
  if (state.aiOpen) renderChips();
  if (state.plan) { renderOptions(); renderSummary(); }
  if (state.tab === "places") renderPlaces();
  if (state.tab === "data") renderInsights();
  if (state.tab === "campus") renderCampus();
  const first = $("#chatLog .msg.bot[data-welcome]");
  if (first && state.chat.length === 0) first.innerHTML = md(L.welcome);
}

function fillSelects() {
  const L = t();
  const groups = ["dorm", "faculty", "hospital", "city"];
  const baseHtml = groups
    .map((g) => `<optgroup label="${esc(L.groups[g])}">${engine.placeList.filter((p) => p.type === g).map((p) => `<option value="${p.id}">${esc(p.name[state.lang])}</option>`).join("")}</optgroup>`)
    .join("");

  const roomsList = campusBuildings?.allRooms || [];
  const roomsGroupLabel = { ro: "Săli & Amfiteatre UMFST", hu: "Termek és Előadók", en: "Rooms & Amphitheaters" }[state.lang] || "Săli & Amfiteatre";
  const roomsHtml = roomsList.length
    ? `<optgroup label="${esc(roomsGroupLabel)}">${roomsList
      .map((r) => {
        const rName = r.name?.[state.lang] || r.name?.ro || r.code;
        const bShort = engine.placeShort(r.building, state.lang);
        const statusTag = r.isInferred ? " [corp dedus]" : "";
        return `<option value="room:${esc(r.id)}">${esc(r.code)} – ${esc(rName)} (${esc(bShort)})${statusTag}</option>`;
      })
      .join("")}</optgroup>`
    : "";

  const gpsLabel = state.gps.status === "ok" ? gpsOptionLabel() : L.myLocation;
  const gpsOpt = `<option value="gps">${esc(gpsLabel)}</option>`;

  for (const [sel, key] of [[$("#fromSel"), "from"], [$("#toSel"), "to"]]) {
    const html = key === "to" ? baseHtml + roomsHtml : baseHtml;
    sel.innerHTML = (key === "from" || state[key] === "gps" ? gpsOpt : "") + html;
    const id = state[key];
    if (id !== "gps" && !id.startsWith("room:") && !engine.placeById[id]) {
      const p = engine.resolvePlace(id);
      if (p) sel.insertAdjacentHTML("afterbegin", `<option value="${esc(id)}">${esc(engine.placeName(p, state.lang))}</option>`);
    }
    sel.value = id;
  }
}

// ---------- UI bindings ----------
function bindUI() {
  $("#fromSel").addEventListener("change", (e) => { state.from = e.target.value; renderGps(); if (state.from === "gps") locate(); else plan(); });
  $("#gpsBtn").addEventListener("click", () => { state.from = "gps"; if (state.to === "gps") state.to = "umfst-main"; fillSelects(); locate(); });
  $("#toSel").addEventListener("change", (e) => { state.to = e.target.value; plan(); });
  $("#swapBtn").addEventListener("click", () => {
    const cleanFrom = state.from.startsWith("room:") ? (campusBuildings?.resolveRoomDestination(state.from.slice(5))?.buildingId || "umfst-main") : state.from;
    [state.from, state.to] = [state.to, cleanFrom];
    fillSelects(); renderGps(); plan();
  });
  $("#timeInp").addEventListener("change", (e) => { state.arriveBy = e.target.value || null; syncTimeUI(); plan(); });
  $$(".chip-sm[data-time]").forEach((b) => b.addEventListener("click", () => { state.arriveBy = b.dataset.time; syncTimeUI(); plan(); }));
  $("#asapBtn").addEventListener("click", () => { state.arriveBy = null; syncTimeUI(); plan(); });
  $$(".cond[data-weather]").forEach((b) => b.addEventListener("click", () => { state.weatherMode = b.dataset.weather; syncCondUI(); plan(); }));
  $("#delayBtn").addEventListener("click", () => { state.busDelay = !state.busDelay; syncCondUI(); plan(); });
  $$(".seg-btn").forEach((b) => b.addEventListener("click", () => { state.lang = b.dataset.lang; localStorage.setItem("um-lang", state.lang); applyI18n(); writeHash(); }));
  $("#themeBtn").addEventListener("click", toggleTheme);

  // tabs & sheet
  $$(".tab[data-tab]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
  $(".tabs").addEventListener("keydown", (e) => {
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    const tabs = $$(".tab[data-tab]"), i = tabs.findIndex((x) => x.dataset.tab === state.tab);
    const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    setTab(next.dataset.tab); next.focus();
  });
  bindSheet();
  $("#tripSummary").addEventListener("click", () => setSheet("half"));

  // places
  $("#placeSearch").addEventListener("input", renderPlaces);
  $$("#layerGrid input").forEach((inp) => {
    inp.checked = state.layers[inp.dataset.layer];
    inp.addEventListener("change", () => { state.layers[inp.dataset.layer] = inp.checked; applyLayerVisibility(); });
  });

  // Ask AI
  $$("[data-open-ai]").forEach((b) => b.addEventListener("click", openAI));
  $("#aiClose").addEventListener("click", closeAI);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.aiOpen) closeAI(); });
  $("#chatForm").addEventListener("submit", (e) => { e.preventDefault(); const v = $("#chatInput").value.trim(); if (v) sendChat(v); });

  syncTimeUI(); syncCondUI();
  window.addEventListener("hashchange", () => {
    const before = `${state.from}|${state.to}|${state.arriveBy}|${state.lang}`;
    readHash();
    if (before === `${state.from}|${state.to}|${state.arriveBy}|${state.lang}`) return;
    syncTimeUI(); applyI18n(); plan();
  });
}

function setTab(name) {
  state.tab = name;
  $$(".tab[data-tab]").forEach((b) => { const on = b.dataset.tab === name; b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; });
  $$(".view").forEach((v) => (v.hidden = v.id !== `view-${name}`));
  $("#panelBody").scrollTop = 0;
  if (name === "places") renderPlaces();
  if (name === "data") renderInsights();
  if (name === "campus") renderCampus();
  if (isMobile() && state.sheet === "min" && name !== "route") setSheet("half");
}

// ----- mobile bottom sheet: min / half / full, tap or drag the handle -----
function setSheet(s) {
  state.sheet = s;
  const p = $("#panel");
  p.style.height = "";
  p.dataset.sheet = s;
  $("#sheetHandle").setAttribute("aria-expanded", String(s !== "min"));
  clearTimeout(setSheet.timer);
  if (s !== "full" && state.plan) setSheet.timer = setTimeout(() => drawRoute(true), 300);
}
function bindSheet() {
  const handle = $("#sheetHandle"), panel = $("#panel");
  let startY = 0, startH = 0, moved = false, dragging = false;
  handle.addEventListener("click", () => {
    if (moved) return;
    setSheet({ min: "half", half: "full", full: "min" }[state.sheet]);
  });
  handle.addEventListener("pointerdown", (e) => {
    if (!isMobile()) return;
    dragging = true; moved = false; startY = e.clientY; startH = panel.getBoundingClientRect().height;
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dy = startY - e.clientY;
    if (Math.abs(dy) > 6) { moved = true; panel.classList.add("dragging"); }
    if (moved) panel.style.height = `${Math.max(110, startH + dy)}px`;
  });
  const end = () => {
    if (!dragging) return;
    dragging = false; panel.classList.remove("dragging");
    if (!moved) return;
    const h = panel.getBoundingClientRect().height, H = $(".app").getBoundingClientRect().height;
    const r = h / H;
    setSheet(r < 0.3 ? "min" : r < 0.7 ? "half" : "full");
    setTimeout(() => (moved = false), 50);
  };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}

function syncTimeUI() {
  $("#timeInp").value = state.arriveBy || "";
  const chip = $$(".chip-sm[data-time]");
  chip.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.time === state.arriveBy)));
  $("#asapBtn").setAttribute("aria-pressed", String(!state.arriveBy));
  $("#timeInp").classList.toggle("on", Boolean(state.arriveBy) && !chip.some((b) => b.dataset.time === state.arriveBy));
}
function syncCondUI() {
  $$(".cond[data-weather]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.weather === state.weatherMode)));
  $("#delayBtn").setAttribute("aria-pressed", String(state.busDelay));
  const L = t(), parts = [];
  if (state.weatherMode === "rain") parts.push(L.rain); else if (state.weatherMode === "good") parts.push(L.good); else if (isRain()) parts.push(L.rain);
  if (state.busDelay) parts.push(L.delayed);
  const el = $("#moreState");
  el.textContent = parts.join(" • ");
  el.classList.toggle("warn", parts.length > 0);
}
const isRain = () => state.weatherMode === "rain" || (state.weatherMode === "live" && Boolean(state.liveWeather?.rainy));
const isSnow = () => state.weatherMode === "live" && Boolean(state.liveWeather?.snowy);
const conditions = () => ({ rain: isRain(), busDelay: state.busDelay, snow: isSnow() });

function toggleTheme() {
  state.theme = state.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = state.theme;
  localStorage.setItem("um-theme", state.theme);
  $("#themeIcon").innerHTML = icon(state.theme === "dark" ? "sun" : "moon", 18);
  document.querySelector('meta[name="theme-color"]').content = state.theme === "dark" ? "#0F1626" : "#FFFFFF";
  if (map) map.setStyle(STYLES[state.theme], { diff: false });
}

// ---------- weather & AI status ----------
async function loadWeather() {
  state.liveWeather = await engine.getWeather();
  renderWeatherPill(); syncCondUI();
  if (state.weatherMode === "live" && (state.liveWeather.rainy || state.liveWeather.snowy)) plan();
}
function renderWeatherPill() {
  const w = state.liveWeather, el = $("#weatherPill");
  if (!w || !w.live) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `${icon(w.rainy ? "rain" : "sun", 15)}<span>${esc(t().weatherNow(w))}</span>`;
}
async function checkAI() {
  try {
    const r = await fetch("api/health");
    if (!r.ok) throw new Error(r.status);
    state.ai = (await r.json()).ai;
  } catch { state.ai = "offline"; }
  renderEngineBadge();
}
function renderEngineBadge() {
  const b = $("#engineBadge");
  b.textContent = state.ai === "claude" ? t().aiClaude : t().aiLocal;
  b.classList.toggle("on", state.ai === "claude");
}

// ---------- planning ----------
function resolveEndpointId(ref) {
  if (typeof ref === "string" && ref.startsWith("room:")) {
    const resolved = campusBuildings?.resolveRoomDestination(ref.slice(5), state.lang);
    return resolved ? resolved.buildingId : "umfst-main";
  }
  return ref;
}

async function plan() {
  const seq = ++planSeq;
  writeHash();
  $("#options").innerHTML = '<div class="skeleton"></div>'.repeat(4);
  $("#distLabel").textContent = "";

  const resolvedFrom = resolveEndpointId(state.from);
  const resolvedTo = resolveEndpointId(state.to);

  if (resolvedFrom === resolvedTo) { $("#options").innerHTML = ""; return; }
  if ((resolvedFrom === "gps" || resolvedTo === "gps") && state.gps.status !== "ok") return;
  try {
    const p = await engine.planTrip({
      from: resolvedFrom,
      to: resolvedTo,
      arriveBy: state.arriveBy,
      conditions: conditions(),
      lang: state.lang,
      rides: state.campus.rides,
    });
    if (seq !== planSeq) return;
    if (p.error) throw new Error(p.error);
    if (state.to.startsWith("room:")) {
      const roomDest = campusBuildings?.resolveRoomDestination(state.to.slice(5), state.lang);
      if (roomDest) p.roomDestination = roomDest;
    }
    setPlan(p);
    logTrip(p, p.recommended);
  } catch (err) {
    console.error(err);
    if (seq === planSeq) $("#options").innerHTML = `<div class="error-box" role="alert">${esc(t().errorRoute)}</div>`;
  }
}

function setPlan(p, mode) {
  state.plan = p;
  state.selectedMode = mode || p.recommended;
  renderOptions();
  drawRoute(true);
  renderSummary();
  updatePlaceMarkers();
}

function optionDetail(o) {
  const L = t();
  return { rideshare: L.rideshareDetail, bus: L.busDetail, bike: L.bikeDetail, walk: L.walkDetail, car: L.carDetail }[o.mode](o);
}
const lineChips = (refs) => (refs || []).map((r) => `<span class="line-chip" style="background:${lineColor(r)}">${esc(r)}</span>`).join("");

function renderOptions() {
  const L = t(), p = state.plan;
  const inferredWarn = p.roomDestination?.isInferred ? " • ⚠️ Corp dedus din prefix" : "";
  const roomTag = p.roomDestination ? ` • 📍 ${p.roomDestination.code} (${p.roomDestination.floor})${inferredWarn}` : "";
  $("#distLabel").textContent = `${p.straightKm.toFixed(1)} km${roomTag}`;
  $("#options").innerHTML = p.options.map((o) => {
    const badges = [];
    if (o.recommended) badges.push(`<span class="badge">${esc(L.recommended)}</span>`);
    else if (o.mode === "bike" && o.duration <= Math.min(...p.options.map((x) => x.duration)) + 2) badges.push(`<span class="badge">${esc(L.ecoFast)}</span>`);
    return `<button type="button" class="opt" data-mode="${o.mode}" aria-pressed="${o.mode === state.selectedMode}" style="--mode:${MODE_COLOR[o.mode]}">
      <span class="opt-ic">${icon(MODE_ICON[o.mode], 22)}</span>
      <span class="opt-main">
        <span class="opt-title">${esc(L.modes[o.mode])} ${o.mode === "bus" ? lineChips(o.lines) : ""} ${badges.join("")}</span>
        <span class="opt-detail">${esc(optionDetail(o))}${o.mode === "bus" && o.transferStop ? ` • ${esc(L.via)} ${esc(o.transferStop)}` : ""}</span>
      </span>
      <span class="opt-time"><span class="k">${esc(L.leaveAt)}</span><span class="t">${o.departAt}</span><span class="d">${o.duration} ${esc(L.min)}</span></span>
    </button>`;
  }).join("");
  $$("#options .opt").forEach((b) => b.addEventListener("click", () => {
    state.selectedMode = b.dataset.mode;
    $$("#options .opt").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    drawRoute(true); renderSummary(); logTrip(state.plan, state.selectedMode, true);
    if (isMobile() && state.sheet === "full") setSheet("half");
  }));
  $("#estNote").hidden = !p.options.some((o) => o.mode === "bus");
}

function lineColor(ref) { return (engine.routes.find((r) => r.ref === ref) || {}).color || "#2563EB"; }
const selectedOption = () => state.plan?.options.find((o) => o.mode === state.selectedMode);

// compact summary shown when the mobile sheet is collapsed
function renderSummary() {
  const o = selectedOption(), el = $("#tripSummary"), L = t();
  if (!o) { el.hidden = true; return; }
  const p = state.plan;
  const name = (pl) => engine.placeShort(engine.resolvePlace(pl.id) || pl, state.lang);
  const toLabel = p.roomDestination ? `${p.roomDestination.code} (${name(p.to)})` : name(p.to);
  el.hidden = false;
  el.innerHTML = `<span class="ts-ic" style="background:${MODE_COLOR[o.mode]}">${icon(MODE_ICON[o.mode], 20)}</span>
    <span class="ts-main"><span class="ts-title">${esc(L.modes[o.mode])} ${o.mode === "bus" ? lineChips(o.lines) : ""}</span>
    <span class="ts-sub" style="display:block">${esc(name(p.from))} → ${esc(toLabel)} • ${o.duration} ${esc(L.min)}</span></span>
    <span class="ts-time"><small>${esc(L.leaveAt)}</small>${o.departAt}</span>`;
}

// ---------- map ----------
class Toggle3D {
  onAdd() {
    const c = document.createElement("div");
    c.className = "maplibregl-ctrl maplibregl-ctrl-group";
    btn3d = document.createElement("button");
    btn3d.type = "button"; btn3d.className = "um-3d-btn";
    btn3d.textContent = state.is3d ? t().view3d : t().view2d;
    btn3d.setAttribute("aria-pressed", String(state.is3d));
    btn3d.setAttribute("aria-label", t().toggle3d); btn3d.title = t().toggle3d;
    btn3d.addEventListener("click", toggle3d);
    c.appendChild(btn3d);
    return c;
  }
  onRemove() { }
}

function initMap() {
  if (!window.maplibregl) { $("#map").innerHTML = `<div class="error-box" style="margin:16px">${esc(t().errorRoute)}</div>`; return; }
  const c = data.places.city.center;
  const mobile = isMobile();
  map = new maplibregl.Map({
    container: "map", style: STYLES[state.theme], center: c, zoom: mobile ? 12.8 : 13.4,
    pitch: state.is3d ? 50 : 0, bearing: state.is3d ? -12 : 0, maxPitch: 70,
    attributionControl: false,
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    fadeDuration: mobile ? 0 : 300,
    dragRotate: !mobile, pitchWithRotate: !mobile,
  });
  if (mobile) map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({ showCompass: !mobile, visualizePitch: true }), "top-right");
  map.addControl(new Toggle3D(), "top-right");
  map.addControl(new maplibregl.AttributionControl({ compact: true }), mobile ? "top-left" : "bottom-right");
  if (!mobile) map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");
  map.on("style.load", addLayers);
  if (mobile) map.once("load", () => $(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show"));
  createPlaceMarkers();
}

function firstSymbolLayer() {
  const layers = map.getStyle().layers || [];
  return (layers.find((l) => l.type === "symbol") || {}).id;
}
function fc(features) { return { type: "FeatureCollection", features }; }

function add3dBuildings() {
  if (!map.getSource("openmaptiles") || map.getLayer("um-3d")) return;
  const dark = state.theme === "dark";
  const h = ["coalesce", ["get", "render_height"], 8];
  map.addLayer({
    id: "um-3d", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building", minzoom: 13.5,
    paint: {
      "fill-extrusion-color": dark ? ["interpolate", ["linear"], h, 0, "#1B2640", 40, "#2A3A60"] : ["interpolate", ["linear"], h, 0, "#E2E8F2", 40, "#C9D4E6"],
      "fill-extrusion-height": ["interpolate", ["linear"], ["zoom"], 13.5, 0, 14.5, h],
      "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
      "fill-extrusion-opacity": 0.85,
    },
  }, firstSymbolLayer());
}

function addLayers() {
  const dark = state.theme === "dark";
  if (state.is3d) add3dBuildings();
  const T = data.transit, POI = data.poi;
  map.addSource("um-lines", { type: "geojson", data: fc(T.routes.map((r) => ({ type: "Feature", properties: { ref: r.ref, color: r.color, from: r.from, to: r.to }, geometry: { type: "LineString", coordinates: r.line } }))) });
  map.addSource("um-stops", { type: "geojson", data: fc(T.stops.map((s) => ({ type: "Feature", properties: { name: s.name, lines: s.lines.join(",") }, geometry: { type: "Point", coordinates: [s.lon, s.lat] } }))) });
  map.addSource("um-bike", { type: "geojson", data: fc(POI.bikeLanes.map((w) => ({ type: "Feature", properties: { kind: w.kind, name: w.name || "" }, geometry: { type: "LineString", coordinates: w.coords } }))) });
  map.addSource("um-parking", { type: "geojson", data: fc(POI.parking.map((p) => ({ type: "Feature", properties: { name: p.name || "", capacity: p.capacity || "", fee: p.fee || "" }, geometry: { type: "Point", coordinates: [p.lon, p.lat] } }))) });
  map.addSource("um-route", { type: "geojson", data: fc([]) });

  map.addLayer({ id: "um-bike", type: "line", source: "um-bike", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": dark ? "#4ADE80" : "#15803D", "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1, 16, 3], "line-opacity": 0.55, "line-dasharray": [2, 1.2] } });
  map.addLayer({ id: "um-lines", type: "line", source: "um-lines", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.5, 16, 3.5], "line-opacity": 0.6 } });
  map.addLayer({ id: "um-route-casing", type: "line", source: "um-route", filter: ["!=", ["get", "kind"], "walk"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": dark ? "#0B1120" : "#FFFFFF", "line-width": 10, "line-opacity": 0.9 } });
  map.addLayer({ id: "um-route", type: "line", source: "um-route", filter: ["!=", ["get", "kind"], "walk"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": 6 } });
  map.addLayer({ id: "um-route-walk", type: "line", source: "um-route", filter: ["==", ["get", "kind"], "walk"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#A855F7", "line-width": 4.5, "line-dasharray": [0.2, 1.8] } });
  map.addLayer({ id: "um-stops", type: "circle", source: "um-stops", minzoom: 12.5, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 12.5, 2.5, 16, 6], "circle-color": "#FFFFFF", "circle-stroke-color": "#2563EB", "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 12.5, 1.5, 16, 2.5] } });
  map.addLayer({ id: "um-stops-label", type: "symbol", source: "um-stops", minzoom: 15.2, layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"], "text-size": 11.5, "text-offset": [0, 1.1], "text-anchor": "top", "text-optional": true }, paint: { "text-color": dark ? "#CFE0FF" : "#1E3A8A", "text-halo-color": dark ? "#0B1120" : "#FFFFFF", "text-halo-width": 1.4 } });
  map.addLayer({ id: "um-parking", type: "circle", source: "um-parking", minzoom: 13, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 13, 4, 17, 9], "circle-color": "#1D4ED8", "circle-stroke-color": "#FFFFFF", "circle-stroke-width": 1.5 } });
  map.addLayer({ id: "um-parking-p", type: "symbol", source: "um-parking", minzoom: 15, layout: { "text-field": "P", "text-font": ["Noto Sans Bold"], "text-size": 11, "text-allow-overlap": true }, paint: { "text-color": "#FFFFFF" } });

  applyLayerVisibility();
  drawRoute(false);

  if (!map._umBound) {
    map._umBound = true;
    map.on("click", "um-stops", (e) => {
      const f = e.features[0];
      const lines = String(f.properties.lines || "").split(",").filter(Boolean);
      openPopup(e.lngLat, `<div class="pop-title">${esc(t().stop)} ${esc(f.properties.name)}</div><div class="pop-sub">${esc(t().lines)}</div><div class="pop-lines">${lineChips(lines) || "–"}</div>`);
    });
    map.on("click", "um-parking", (e) => {
      const p = e.features[0].properties;
      openPopup(e.lngLat, `<div class="pop-title">${icon("parking", 16)} ${esc(p.name || t().lyrParking)}</div><div class="pop-sub">${p.capacity ? `${esc(p.capacity)} • ` : ""}${p.fee === "yes" ? "€" : p.fee === "no" ? "0 lei" : ""}</div>`);
    });
    map.on("click", "um-lines", (e) => {
      if (map.queryRenderedFeatures(e.point, { layers: ["um-stops"] }).length) return;
      const f = e.features[0].properties;
      openPopup(e.lngLat, `<div class="pop-title"><span class="line-chip" style="background:${f.color}">${esc(f.ref)}</span> ${esc(f.from)} → ${esc(f.to)}</div>`);
    });
    for (const id of ["um-stops", "um-parking", "um-lines"]) {
      map.on("mouseenter", id, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", id, () => (map.getCanvas().style.cursor = ""));
    }
  }
}

function openPopup(lngLat, html) {
  if (popup) popup.remove();
  popup = new maplibregl.Popup({ maxWidth: "300px" }).setLngLat(lngLat).setHTML(html).addTo(map);
}

function applyLayerVisibility() {
  $$("#layerGrid input").forEach((inp) => (inp.checked = state.layers[inp.dataset.layer]));
  if (!map || !map.getLayer("um-stops")) return;
  const vis = (on) => (on ? "visible" : "none");
  map.setLayoutProperty("um-lines", "visibility", vis(state.layers.lines));
  map.setLayoutProperty("um-stops", "visibility", vis(state.layers.stops));
  map.setLayoutProperty("um-stops-label", "visibility", vis(state.layers.stops));
  map.setLayoutProperty("um-bike", "visibility", vis(state.layers.bike));
  map.setLayoutProperty("um-parking", "visibility", vis(state.layers.parking));
  map.setLayoutProperty("um-parking-p", "visibility", vis(state.layers.parking));
}

function toggle3d() {
  state.is3d = !state.is3d;
  if (btn3d) { btn3d.setAttribute("aria-pressed", String(state.is3d)); btn3d.textContent = state.is3d ? t().view3d : t().view2d; }
  if (!map) return;
  if (state.is3d) add3dBuildings();
  if (map.getLayer("um-3d")) map.setLayoutProperty("um-3d", "visibility", state.is3d ? "visible" : "none");
  map.easeTo({ pitch: state.is3d ? 50 : 0, bearing: state.is3d ? -12 : 0, duration: reducedMotion() ? 0 : 700 });
}

function createPlaceMarkers() {
  for (const p of engine.placeList) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = `pm ${p.type}`;
    el.innerHTML = icon(TYPE_ICON[p.type], 15);
    el.setAttribute("aria-label", p.name[state.lang]);
    el.addEventListener("click", (e) => { e.stopPropagation(); placePopup(p); });
    markers[p.id] = new maplibregl.Marker({ element: el }).setLngLat([p.lon, p.lat]).addTo(map);
  }
}
function placePopup(p) {
  const L = t();
  const rooms = campusBuildings?.getRoomsByBuilding(p.id) || [];
  const roomsBadge = rooms.length ? `<div class="pop-sub" style="margin-top:4px;opacity:0.85;">🚪 ${rooms.map((r) => esc(r.code)).join(", ")}</div>` : "";
  openPopup([p.lon, p.lat], `<div class="pop-title">${esc(p.name[state.lang])}</div><div class="pop-sub">${esc(p.addr)}</div>${roomsBadge}
    <div class="pop-actions"><button class="btn btn-soft" data-act="from">${esc(L.setFrom)}</button><button class="btn btn-primary" data-act="to">${esc(L.setTo)}</button></div>`);
  const node = popup.getElement();
  node.querySelector('[data-act="from"]').addEventListener("click", () => { popup.remove(); goPlace(p.id, "from"); });
  node.querySelector('[data-act="to"]').addEventListener("click", () => { popup.remove(); goPlace(p.id, "to"); });
}
function goPlace(id, key) {
  state[key] = id;
  if (state.from === state.to) state[key === "to" ? "from" : "to"] = key === "to" ? "gps" : "umfst-main";
  fillSelects(); renderGps();
  setTab("route");
  if (isMobile()) setSheet("half");
  if (state.from === "gps" || state.to === "gps") locate(); else plan();
}
function updatePlaceMarkers() {
  for (const [id, m] of Object.entries(markers)) {
    m.getElement().classList.toggle("sel", id === state.plan?.from.id || id === state.plan?.to.id);
    m.getElement().setAttribute("aria-label", engine.placeById[id].name[state.lang]);
  }
}

function mapPadding() {
  if (isMobile()) {
    const sheetTop = $("#panel").getBoundingClientRect().top - $(".app").getBoundingClientRect().top;
    const H = $(".app").getBoundingClientRect().height;
    return { top: 60, left: 40, right: 56, bottom: Math.max(60, H - sheetTop + 30) };
  }
  const W = $(".app").getBoundingClientRect().width;
  const left = $("#panel").getBoundingClientRect().right + 40;
  let right = state.aiOpen ? 440 : 80;
  if (W - left - right < 220) right = 60;
  return { top: 60, bottom: 60, left, right };
}

function drawRoute(fit) {
  if (!map || !map.getSource("um-route")) return;
  endMarkers.forEach((m) => m.remove()); endMarkers = [];
  const o = selectedOption();
  if (!o) { map.getSource("um-route").setData(fc([])); return; }
  const colorFor = (s) => s.kind === "bus" ? s.color : s.kind === "rideshare" ? "#8B5CF6" : s.kind === "bike" ? "#16A34A" : s.kind === "car" ? "#EA580C" : "#A855F7";
  map.getSource("um-route").setData(fc(o.segments.map((s) => ({ type: "Feature", properties: { kind: s.kind, color: colorFor(s) }, geometry: { type: "LineString", coordinates: s.coords } }))));
  const p = state.plan;
  for (const [pt, cls] of [[p.from, "a"], [p.to, "b"]]) {
    if (markers[pt.id] || pt.id === "gps") continue;
    const el = document.createElement("div"); el.className = `ep ${cls}`;
    endMarkers.push(new maplibregl.Marker({ element: el }).setLngLat([pt.lon, pt.lat]).addTo(map));
  }
  if (fit) {
    const b = new maplibregl.LngLatBounds();
    o.segments.forEach((s) => s.coords.forEach((c) => b.extend(c)));
    try {
      map.fitBounds(b, { padding: mapPadding(), maxZoom: 16.2, pitch: state.is3d ? 50 : 0, bearing: state.is3d ? -12 : 0, duration: reducedMotion() ? 0 : 900 });
    } catch { map.fitBounds(b, { padding: 40, maxZoom: 16 }); }
  }
}

// ---------- Ask AI ----------
function openAI() {
  state.aiOpen = true;
  $("#aiPanel").hidden = false;
  $("#aiFab").hidden = true;
  renderChips();
  scrollChat();
  if (!isMobile()) $("#chatInput").focus();
}
function closeAI() {
  state.aiOpen = false;
  $("#aiPanel").hidden = true;
  $("#aiFab").hidden = false;
  (isMobile() ? $(".tab-ai") : $("#aiFab")).focus({ preventScroll: true });
}

function renderChips() {
  if (state.chipsLang === state.lang) return;
  state.chipsLang = state.lang;
  $("#chatChips").innerHTML = t().chips.map((c) => `<button type="button" class="chip">${esc(c)}</button>`).join("");
  $$("#chatChips .chip").forEach((b) => b.addEventListener("click", () => sendChat(b.textContent.trim())));
}

function md(s) {
  return esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/^\s*[-*]\s+/gm, "• ");
}
function addUserMessage(text) {
  const d = document.createElement("div"); d.className = "msg user"; d.textContent = text;
  $("#chatLog").appendChild(d); scrollChat();
}
function addBotMessage(text, opts = {}) {
  const d = document.createElement("div"); d.className = "msg bot";
  if (opts.welcome) d.dataset.welcome = "1";
  d.innerHTML = md(text);
  if (opts.plan) {
    const b = document.createElement("button"); b.type = "button"; b.className = "btn btn-soft apply";
    b.innerHTML = `${icon("map", 16)}<span>${esc(t().applyRoute)}</span>`;
    b.addEventListener("click", () => {
      applyChatPlan(opts.plan);
      if (isMobile()) { closeAI(); setTab("route"); setSheet("min"); drawRoute(true); }
    });
    d.appendChild(document.createElement("br")); d.appendChild(b);
  }
  if (opts.source) { const s = document.createElement("span"); s.className = "src"; s.textContent = opts.source === "claude" ? "Claude AI" : t().aiLocal; d.appendChild(s); }
  $("#chatLog").appendChild(d); scrollChat();
  return d;
}
function scrollChat() { const l = $("#chatLog"); l.scrollTop = l.scrollHeight; }

async function sendChat(text) {
  if (state.busy) return;
  state.busy = true; $("#sendBtn").disabled = true;
  $("#chatInput").value = "";
  addUserMessage(text);
  state.chat.push({ role: "user", content: text });
  const typing = document.createElement("div"); typing.className = "msg bot"; typing.setAttribute("aria-label", t().thinking);
  typing.innerHTML = `<span class="typing"><i></i><i></i><i></i></span>`;
  $("#chatLog").appendChild(typing); scrollChat();
  let res;
  const ctx = {
    lang: state.lang,
    from: resolveEndpointId(state.from),
    to: resolveEndpointId(state.to),
    arriveBy: state.arriveBy,
    conditions: conditions(),
  };
  try {
    if (state.ai === "offline") throw new Error("static hosting: no API");
    const r = await fetch("api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: state.chat, ...ctx, gps: state.gps.status === "ok" ? { lat: state.gps.lat, lon: state.gps.lon, accuracy: state.gps.accuracy } : null }) });
    if (!r.ok) throw new Error(r.status);
    res = await r.json();
  } catch {
    res = { ...(await localAgent(engine, text, ctx)), source: "local" };
  }
  typing.remove();
  const reply = res.reply || t().errorRoute;
  state.chat.push({ role: "assistant", content: reply });
  addBotMessage(reply, { plan: res.plan, source: res.source });
  if (res.plan) applyChatPlan(res.plan);
  if (res.nearby || res.layer) showNearby(res);
  state.busy = false; $("#sendBtn").disabled = false;
  if (!isMobile()) $("#chatInput").focus();
}

function applyChatPlan(p) {
  state.from = p.from.id; state.to = p.to.id;
  if (p.arriveBy !== undefined) state.arriveBy = p.arriveBy;
  if (p.conditions?.rain && state.weatherMode !== "rain" && !isRain()) state.weatherMode = "rain";
  if (p.conditions?.busDelay) state.busDelay = true;
  fillSelects(); syncTimeUI(); syncCondUI(); renderGps(); writeHash();
  setPlan(p);
  logTrip(p, p.recommended);
}

function showNearby(res) {
  const layerMap = { parking: "parking", bike_lane: "bike", bus_stop: "stops" };
  const key = layerMap[res.layer || res.nearby?.type];
  if (key) { state.layers[key] = true; applyLayerVisibility(); }
  const target = engine.resolvePlace(res.focus || res.nearby?.near?.id);
  if (target && map) map.flyTo({ center: [target.lon, target.lat], zoom: key === "bike" ? 14.6 : 16, pitch: state.is3d ? 50 : 0, duration: reducedMotion() ? 0 : 900 });
}

// ---------- places tab (includes rooms & subjects search!) ----------
function renderPlaces() {
  const L = t(), q = engine ? $("#placeSearch").value.trim() : "";
  const nq = q.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const match = (p) => !nq || `${p.name.ro} ${p.name.hu} ${p.name.en} ${p.addr}`.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").includes(nq);

  const matchingRooms = q && campusBuildings ? campusBuildings.searchRooms(q, 8) : [];
  const roomsGroupLabel = { ro: "Săli & Amfiteatre", hu: "Termek és Előadók", en: "Rooms & Amphitheaters" }[state.lang] || "Săli";
  const roomsHtml = matchingRooms.length
    ? `<div class="pl-group">${esc(roomsGroupLabel)}</div>${matchingRooms
      .map((r) => {
        const rName = r.name?.[state.lang] || r.name?.ro || r.code;
        const bName = engine.placeShort(r.building, state.lang);
        return `
      <div class="pl-item">
        <span class="pm faculty" aria-hidden="true">${icon("cap", 15)}</span>
        <button type="button" class="pl-text" data-fly="${esc(r.buildingId)}" title="${esc(L.flyTo)}">
          <span class="pl-name">${esc(r.code)} • ${esc(rName)}${r.isInferred ? " ⚠️" : ""}</span>
          <span class="pl-addr">${esc(bName)} • ${esc(r.floor)}${r.matchedSubjects?.length ? ` • 📚 ${esc(r.matchedSubjects.join(", "))}` : ""}</span>
        </button>
        <button type="button" class="btn btn-primary pl-go" data-to="room:${esc(r.id)}">${esc(L.go)}</button>
      </div>`;
      })
      .join("")}`
    : "";

  const placesHtml = ["faculty", "dorm", "hospital", "city"].map((g) => {
    const items = engine.placeList.filter((p) => p.type === g && match(p));
    if (!items.length) return "";
    return `<div class="pl-group">${esc(L.groups[g])}</div>${items.map((p) => `
      <div class="pl-item">
        <span class="pm ${p.type}" aria-hidden="true">${icon(TYPE_ICON[p.type], 15)}</span>
        <button type="button" class="pl-text" data-fly="${p.id}" title="${esc(L.flyTo)}"><span class="pl-name">${esc(p.name[state.lang])}</span><span class="pl-addr">${esc(p.addr)}</span></button>
        <button type="button" class="btn btn-primary pl-go" data-to="${p.id}">${esc(L.go)}</button>
      </div>`).join("")}`;
  }).join("");

  const html = roomsHtml + placesHtml;
  const list = $("#placeList");
  list.innerHTML = html || `<div class="empty">${esc(L.notFoundPlace)}</div>`;
  $$("[data-fly]", list).forEach((b) => b.addEventListener("click", () => {
    const p = engine.placeById[b.dataset.fly];
    if (!p) return;
    if (isMobile()) setSheet("min");
    map.flyTo({ center: [p.lon, p.lat], zoom: 16.3, pitch: state.is3d ? 55 : 0, duration: reducedMotion() ? 0 : 900 });
    placePopup(p);
  }));
  $$("[data-to]", list).forEach((b) => b.addEventListener("click", () => goPlace(b.dataset.to, "to")));
}

// ---------- data tab (City Hall & University) ----------
function getLog() { try { return JSON.parse(localStorage.getItem("um-log") || "[]"); } catch { return []; } }
function logTrip(p, mode, isChoice = false) {
  if (!p || p.error) return;
  const log = getLog();
  const last = log[log.length - 1];
  const entry = { from: p.from.id, to: p.to.id, mode, choice: isChoice, ts: Date.now() };
  if (last && last.from === entry.from && last.to === entry.to && Date.now() - last.ts < 4000) log[log.length - 1] = entry; else log.push(entry);
  localStorage.setItem("um-log", JSON.stringify(log.slice(-500)));
}

function renderInsights() {
  const L = t();
  const T = data.transit, POI = data.poi;
  const bikeKm = POI.bikeLanes.reduce((a, w) => a + w.length, 0) / 1000;
  const refs = new Set(T.routes.map((r) => r.ref));
  const covered = engine.placeList.filter((p) => p.type === "dorm" || p.type === "faculty").map((p) => {
    const near = engine.nearestStops(p, 500, 20);
    const lines = new Set(near.flatMap((n) => n.s.lines));
    const nearest = engine.nearestStops(p, 3000, 1)[0];
    return { p, nearest, lines: [...lines].sort((a, b) => a.length - b.length || a.localeCompare(b)) };
  });
  const log = getLog();
  const pairs = {};
  log.forEach((e) => { const k = `${e.from}|${e.to}`; pairs[k] = (pairs[k] || 0) + 1; });
  const topPairs = Object.entries(pairs).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const modes = { bus: 0, bike: 0, walk: 0, car: 0 };
  log.forEach((e) => { if (modes[e.mode] != null) modes[e.mode]++; });
  const total = Object.values(modes).reduce((a, b) => a + b, 0);
  const nm = (id) => { if (id === "gps") return L.myLocation; const p = engine.resolvePlace(id); return p ? engine.placeShort(p, state.lang) : id; };

  $("#insightsBody").innerHTML = `
    <div class="kpis">
      <div class="kpi"><div class="v">${refs.size}</div><div class="l">${esc(L.kLines)}</div></div>
      <div class="kpi"><div class="v">${T.stops.length}</div><div class="l">${esc(L.kStops)}</div></div>
      <div class="kpi"><div class="v">${bikeKm.toFixed(1)}</div><div class="l">${esc(L.kBike)}</div></div>
      <div class="kpi"><div class="v">${POI.parking.length}</div><div class="l">${esc(L.kParking)}</div></div>
    </div>
    <div class="ins-h">${esc(L.modeShare)}</div>
    ${total ? `<div class="bars">${Object.entries(modes).map(([m, n]) => `<div class="bar-row"><span>${icon(MODE_ICON[m], 14)} ${esc(L.modes[m])}</span><div class="bar" role="img" aria-label="${esc(L.modes[m])}: ${Math.round((n / total) * 100)}%"><span style="width:${(n / total) * 100}%;background:${MODE_COLOR[m]}"></span></div><span class="num">${Math.round((n / total) * 100)}%</span></div>`).join("")}</div>` : `<div class="empty">${esc(L.noData)}</div>`}
    <div class="ins-h">${esc(L.topTrips)}</div>
    ${topPairs.length ? `<table class="tbl"><tbody>${topPairs.map(([k, n]) => { const [a, b] = k.split("|"); return `<tr><td>${esc(nm(a))} → ${esc(nm(b))}</td><td class="num">${n}×</td></tr>`; }).join("")}</tbody></table>` : `<div class="empty">${esc(L.noData)}</div>`}
    <div class="ins-h">${esc(L.coverage)}</div>
    <div class="cov">${covered.map((c) => `<div class="cov-item"><div class="cov-name">${esc(engine.placeShort(c.p, state.lang))}</div>
      <div class="cov-sub">${esc(L.nearestStop)}: ${c.nearest ? `${esc(c.nearest.s.name)} – ${Math.round(c.nearest.d)} m` : "–"}</div>
      <div class="pop-lines">${lineChips(c.lines) || "–"}</div></div>`).join("")}</div>
    <div style="margin-top:14px"><button type="button" class="btn btn-ghost" id="clearLog">${icon("trash", 16)}${esc(L.clearData)}</button></div>`;
  $("#clearLog").addEventListener("click", () => { localStorage.removeItem("um-log"); renderInsights(); });
}

// ---------- GPS: start from the user's current position ----------
function gpsOptionLabel() {
  const L = t();
  const near = engine.nearestKnownPlace({ lat: state.gps.lat, lon: state.gps.lon }, 250);
  return near ? `${L.myLocation} – ${engine.placeShort(near.p, state.lang)}` : L.myLocation;
}

function locate() {
  if (!("geolocation" in navigator)) return gpsFail("unavailable");
  if (state.gps.status === "ok") { fillSelects(); renderGps(); plan(); return; }
  state.gps.status = "locating";
  renderGps();
  $("#options").innerHTML = '<div class="skeleton"></div>'.repeat(4);
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      setGps(pos);
      fillSelects(); renderGps(); plan();
      if (gpsWatch == null) {
        gpsWatch = navigator.geolocation.watchPosition((p2) => {
          const moved = Math.hypot((p2.coords.latitude - state.gps.lat) * 111000, (p2.coords.longitude - state.gps.lon) * 76000);
          setGps(p2);
          if (moved > 150 && (state.from === "gps" || state.to === "gps")) { fillSelects(); renderGps(); plan(); }
          else renderGps();
        }, () => { }, { enableHighAccuracy: true, maximumAge: 15000 });
      }
    },
    (err) => gpsFail(err.code === 1 ? "denied" : "unavailable"),
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
  );
}

function setGps(pos) {
  const { latitude, longitude, accuracy } = pos.coords;
  Object.assign(state.gps, { status: "ok", lat: latitude, lon: longitude, accuracy: Math.round(accuracy || 0) || null });
  engine.setUserLocation(latitude, longitude, state.gps.accuracy);
  if (!map) return;
  if (!meMarker) {
    const el = document.createElement("div");
    el.className = "me";
    el.setAttribute("role", "img");
    meMarker = new maplibregl.Marker({ element: el }).setLngLat([longitude, latitude]).addTo(map);
  } else meMarker.setLngLat([longitude, latitude]);
  meMarker.getElement().setAttribute("aria-label", t().youAreHere);
  meMarker.getElement().title = t().youAreHere;
}

function gpsFail(kind) {
  state.gps.status = kind;
  if (state.from === "gps") state.from = FALLBACK_FROM;
  if (state.to === "gps") state.to = "umfst-main";
  fillSelects(); renderGps(); plan();
}

function renderGps() {
  const el = $("#gpsStatus"), L = t(), g = state.gps;
  $("#gpsBtn").setAttribute("aria-pressed", String(state.from === "gps" && g.status === "ok"));
  $("#gpsBtn").classList.toggle("busy", g.status === "locating");
  let cls = "", text = "";
  if (g.status === "locating") text = L.locating;
  else if (g.status === "denied") { cls = "warn"; text = L.gpsDenied; }
  else if (g.status === "unavailable") { cls = "warn"; text = L.gpsUnavailable; }
  else if (g.status === "ok" && (state.from === "gps" || state.to === "gps")) {
    const km = engine.distanceFromCity({ lat: g.lat, lon: g.lon }) / 1000;
    if (km > 20) { cls = "warn"; text = L.gpsFar(Math.round(km)); }
  }
  el.hidden = !text;
  el.className = `gps-status ${cls}`;
  el.innerHTML = text ? `${icon(cls === "warn" ? "alert" : "nav", 14)}<span>${esc(text)}</span>` : "";
}

// ---------- SMART CAMPUS: ORAR (.ics), RIDESHARING & SHUTTLE BUS ----------
const PRESET_SCHEDULES = {
  med: {
    mon: [
      { course: "Anatomie și Embriologie (Curs)", room: "Amfiteatrul Mare • Corp Central", toId: "umfst-main", time: "08:00" },
      { course: "Fiziologie (Lucrări Practice)", room: "Lab. Fiziologie • Etaj 2", toId: "umfst-main", time: "10:00" },
      { course: "Semiologie Medicală (Stagiu)", room: "Spitalul Clinic Județean", toId: "spital-jud", time: "12:00" },
    ],
    tue: [
      { course: "Biochimie Medicală", room: "Corp Central • Sala B4", toId: "umfst-main", time: "08:00" },
      { course: "Histologie și Biologie Celulară", room: "Corp Central • Lab. H2", toId: "umfst-main", time: "11:00" },
      { course: "Urgențe Medico-Chirurgicale", room: "Spitalul Clinic de Urgență (SMURD)", toId: "spital-urg", time: "14:00" },
    ],
    wed: [
      { course: "Microbiologie și Virusologie", room: "Corp Central • Lab. M1", toId: "umfst-main", time: "08:00" },
      { course: "Fiziopatologie", room: "Amfiteatrul Mic • Corp Central", toId: "umfst-main", time: "10:00" },
    ],
    thu: [
      { course: "Farmacologie Clinică", room: "Corp Central • Sala 12", toId: "umfst-main", time: "08:00" },
      { course: "Chirurgie Generală (Stagiu)", room: "Spitalul Clinic Județean", toId: "spital-jud", time: "11:00" },
    ],
    fri: [
      { course: "Genetica Medicală", room: "Centrul de Cercetări • Corp Central", toId: "umfst-main", time: "09:00" },
      { course: "Cardiologie (Stagiu Clinic)", room: "Spitalul Clinic de Urgență", toId: "spital-urg", time: "12:00" },
    ],
  },
  dent: {
    mon: [
      { course: "Morfologia Dinților și Arcadelor", room: "Fac. Medicină Dentară • Lab 1", toId: "umfst-main", time: "08:00" },
      { course: "Materiale Dentare", room: "Corp Central • Sala D3", toId: "umfst-main", time: "10:00" },
    ],
    tue: [
      { course: "Protetică Dentară Fixă", room: "Clinica Stomatologică • Centru", toId: "centru", time: "08:00" },
      { course: "Odontoterapie Restauratoare", room: "Corp Central • Lab D2", toId: "umfst-main", time: "12:00" },
    ],
    wed: [
      { course: "Ortodonție și Ortopedie Dento-Facială", room: "Clinica Stomatologică • Centru", toId: "centru", time: "09:00" },
      { course: "Radiologie Dentară", room: "Corp Central • Sala R1", toId: "umfst-main", time: "12:00" },
    ],
    thu: [
      { course: "Chirurgie Orală și Maxilo-Facială", room: "Spitalul Clinic Județean", toId: "spital-jud", time: "08:00" },
      { course: "Parodontologie", room: "Corp Central • Sala D4", toId: "umfst-main", time: "11:00" },
    ],
    fri: [
      { course: "Endodonție Clinică", room: "Clinica Stomatologică • Centru", toId: "centru", time: "10:00" },
    ],
  },
  farm: {
    mon: [
      { course: "Chimie Farmaceutică", room: "Corp Farmacie • Sala F1", toId: "umfst-main", time: "08:00" },
      { course: "Farmacognozie și Fitoterapie", room: "Grădina Botanică / Corp Farmacie", toId: "umfst-main", time: "10:00" },
    ],
    tue: [
      { course: "Tehnologie Farmaceutică", room: "Corp Farmacie • Lab T2", toId: "umfst-main", time: "08:00" },
      { course: "Toxicologie", room: "Corp Central • Sala 14", toId: "umfst-main", time: "12:00" },
    ],
    wed: [
      { course: "Chimie Analitică Instrumentală", room: "Corp Farmacie • Lab A1", toId: "umfst-main", time: "09:00" },
      { course: "Farmacie Clinică", room: "Spitalul Clinic Județean", toId: "spital-jud", time: "12:00" },
    ],
    thu: [
      { course: "Biofarmacie și Farmacocinetică", room: "Corp Farmacie • Sala F2", toId: "umfst-main", time: "08:00" },
    ],
    fri: [
      { course: "Legislație și Management Farmaceutic", room: "Corp Central • Amfiteatrul 2", toId: "umfst-main", time: "10:00" },
    ],
  },
  ing: {
    mon: [
      { course: "Programarea Calculatoarelor & Algoritmi", room: "Campus Nicolae Iorga • Lab C3", toId: "umfst-iorga", time: "08:00" },
      { course: "Matematici Speciale", room: "Campus Nicolae Iorga • Aula", toId: "umfst-iorga", time: "10:00" },
      { course: "Baze de Date Relaționale", room: "Campus Nicolae Iorga • Lab C1", toId: "umfst-iorga", time: "14:00" },
    ],
    tue: [
      { course: "Sisteme de Operare (Linux)", room: "Campus Nicolae Iorga • Lab C2", toId: "umfst-iorga", time: "08:00" },
      { course: "Rețele de Calculatoare", room: "Campus Nicolae Iorga • Sala 204", toId: "umfst-iorga", time: "10:00" },
    ],
    wed: [
      { course: "Ingineria Programării (Software Engineering)", room: "Campus Nicolae Iorga • Aula", toId: "umfst-iorga", time: "10:00" },
      { course: "Inteligență Artificială", room: "Campus Nicolae Iorga • Lab AI", toId: "umfst-iorga", time: "12:00" },
    ],
    thu: [
      { course: "Electrotehnică și Electronică Aplicată", room: "Campus Nicolae Iorga • Lab E1", toId: "umfst-iorga", time: "08:00" },
      { course: "Tehnologii Web", room: "Campus Nicolae Iorga • Lab C3", toId: "umfst-iorga", time: "12:00" },
    ],
    fri: [
      { course: "Proiect Colectiv / Practică IT", room: "Campus Nicolae Iorga • Hub", toId: "umfst-iorga", time: "10:00" },
    ],
  },
  lit: {
    mon: [
      { course: "Literatură Română Contemporană", room: "Campus Nicolae Iorga • Sala 102", toId: "umfst-iorga", time: "10:00" },
      { course: "Istoria Ideilor Politice", room: "Campus Nicolae Iorga • Sala 105", toId: "umfst-iorga", time: "12:00" },
    ],
    tue: [
      { course: "Limba Engleză Aplicată / Traductologie", room: "Campus Nicolae Iorga • Lab L1", toId: "umfst-iorga", time: "08:00" },
      { course: "Comunicare și Relații Publice", room: "Campus Nicolae Iorga • Aula", toId: "umfst-iorga", time: "10:00" },
    ],
    wed: [
      { course: "Istorie Contemporană Universală", room: "Campus Nicolae Iorga • Sala 201", toId: "umfst-iorga", time: "10:00" },
    ],
    thu: [
      { course: "Jurnalism Digital și Media", room: "Campus Nicolae Iorga • Studio", toId: "umfst-iorga", time: "12:00" },
    ],
    fri: [
      { course: "Seminar de Cercetare Filologică", room: "Campus Nicolae Iorga • Sala 104", toId: "umfst-iorga", time: "09:00" },
    ],
  },
  econ: {
    mon: [
      { course: "Drept Civil • Partea Generală", room: "Campus Livezeni • Amfiteatrul L1", toId: "umfst-livezeni", time: "08:00" },
      { course: "Microeconomie și Macroeconomie", room: "Campus Livezeni • Sala 12", toId: "umfst-livezeni", time: "10:00" },
    ],
    tue: [
      { course: "Contabilitate Financiară", room: "Campus Livezeni • Lab EC1", toId: "umfst-livezeni", time: "08:00" },
      { course: "Drept Constituțional", room: "Campus Livezeni • Amfiteatrul L2", toId: "umfst-livezeni", time: "12:00" },
    ],
    wed: [
      { course: "Finanțe Publice și Corporate", room: "Campus Livezeni • Sala 08", toId: "umfst-livezeni", time: "10:00" },
      { course: "Marketing Strategic", room: "Campus Livezeni • Sala 15", toId: "umfst-livezeni", time: "14:00" },
    ],
    thu: [
      { course: "Drept Penal • Partea Specială", room: "Campus Livezeni • Amfiteatrul L1", toId: "umfst-livezeni", time: "08:00" },
      { course: "Managementul Proiectelor Europene", room: "Campus Livezeni • Sala 10", toId: "umfst-livezeni", time: "10:00" },
    ],
    fri: [
      { course: "Clinică Juridică / Proces Simulat", room: "Campus Livezeni • Sala de Judecată", toId: "umfst-livezeni", time: "10:00" },
    ],
  },
};

function loadDefaultSchedule(facKey = "med", dayKey = "mon") {
  const fac = PRESET_SCHEDULES[facKey] || PRESET_SCHEDULES.med;
  state.schedule = fac[dayKey] || fac.mon;
  renderCampus();
}

function parseIcsText(text) {
  const events = [];
  const blocks = text.split("BEGIN:VEVENT");
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i];
    const sum = (/SUMMARY[^:]*:(.+)/.exec(b)?.[1] || "Curs UMFST").trim();
    const loc = (/LOCATION[^:]*:(.+)/.exec(b)?.[1] || "UMFST Corp Central").trim();
    const dt = /DTSTART[^:]*:\d{8}T(\d{2})(\d{2})/.exec(b);
    const time = dt ? `${dt[1]}:${dt[2]}` : "08:00";
    const roomMatch = campusBuildings?.resolveRoomDestination(loc, state.lang);
    const resolved = roomMatch
      ? { id: roomMatch.buildingId }
      : engine.resolvePlace(loc) || engine.placeById["umfst-main"];
    events.push({ course: sum, room: loc, toId: resolved.id, time });
  }
  return events.length ? events.slice(0, 8) : PRESET_SCHEDULES.med.mon;
}

async function loadCampus() {
  try {
    const r = await fetch("api/campus");
    if (r.ok) state.campus = await r.json();
    else state.campus = await fetch("data/campus_rides.json").then((x) => x.json());
  } catch {
    state.campus = await fetch("data/campus_rides.json").then((x) => x.json());
  }
  bindCampusForm();
  renderCampus();
}

let campusBound = false;
function bindCampusForm() {
  if (campusBound) return;
  campusBound = true;

  const updateSchedFromSelects = () => {
    const f = $("#groupPresetSel")?.value || "med";
    const d = $("#dayPresetSel")?.value || "mon";
    loadDefaultSchedule(f, d);
  };
  $("#groupPresetSel")?.addEventListener("change", updateSchedFromSelects);
  $("#dayPresetSel")?.addEventListener("change", updateSchedFromSelects);

  $("#resetDemoBtn")?.addEventListener("click", async () => {
    state.campus = await fetch("data/campus_rides.json").then((x) => x.json());
    renderCampus();
    plan();
  });

  $("#icsFileInput")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    state.schedule = parseIcsText(text);
    renderCampus();
  });

  const optsHtml = engine.placeList
    .map((p) => `<option value="${p.id}">${esc(p.name[state.lang])}</option>`)
    .join("");
  if ($("#rideFromSel")) $("#rideFromSel").innerHTML = optsHtml;
  if ($("#rideToSel")) {
    $("#rideToSel").innerHTML = optsHtml;
    $("#rideToSel").value = "umfst-main";
  }

  $("#offerRideForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = {
      driver: $("#rideDriverInp").value.trim(),
      fromId: $("#rideFromSel").value,
      toId: $("#rideToSel").value,
      departAt: $("#rideDepartInp").value,
      arriveBy: $("#rideArriveInp").value,
      seats: $("#rideSeatsInp").value,
      car: $("#rideCarInp").value.trim() || "Auto Student • MS",
    };
    try {
      const r = await fetch("api/campus/rides", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (r.ok) {
        const res = await r.json();
        state.campus = res.campus;
      }
    } catch {
      const fromP = engine.resolvePlace(payload.fromId);
      state.campus.rides.unshift({
        id: `ride-${Date.now()}`,
        badge: "@stud.umfst.ro",
        fromLabel: fromP.name.ro,
        lat: fromP.lat,
        lon: fromP.lon,
        ...payload,
        seats: Number(payload.seats),
      });
    }
    e.target.reset();
    renderCampus();
    plan();
  });
}

function renderCampus() {
  const L = t();
  // 1. Orar
  const schedEl = $("#scheduleList");
  if (schedEl) {
    schedEl.innerHTML = state.schedule
      .map(
        (ev, idx) => `
      <div class="cov-item" style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <div>
          <div class="cov-name">🕒 ${esc(ev.time)} • ${esc(ev.course)}</div>
          <div class="cov-sub">📍 ${esc(ev.room)}</div>
        </div>
        <button type="button" class="btn btn-primary" data-sched-idx="${idx}" style="white-space:nowrap;padding:6px 10px;font-size:0.8rem;">${esc(L.goToClass)}</button>
      </div>`
      )
      .join("");
    $$("[data-sched-idx]", schedEl).forEach((btn) =>
      btn.addEventListener("click", () => {
        const ev = state.schedule[Number(btn.dataset.schedIdx)];
        state.to = ev.toId;
        state.arriveBy = ev.time;
        fillSelects();
        syncTimeUI();
        setTab("route");
        plan();
      })
    );
  }

  // 2. Rideshare
  const ridesEl = $("#ridesList");
  if (ridesEl) {
    ridesEl.innerHTML = state.campus.rides
      .map((r) => {
        const destName = engine.placeShort(engine.resolvePlace(r.toId), state.lang);
        return `
      <div class="cov-item" style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <div>
          <div class="cov-name">🚗 ${esc(r.driver)} <span class="badge" style="background:#8B5CF6;color:#fff;">${esc(r.badge)}</span></div>
          <div class="cov-sub">${esc(r.fromLabel)} → <b>${esc(destName)}</b> (${esc(r.arriveBy)})</div>
          <div class="cov-sub">Plecare: <b>${esc(r.departAt)}</b> • ${r.seats} locuri • ${esc(r.car)}</div>
        </div>
        <button type="button" class="btn btn-soft" data-book-id="${esc(r.id)}" ${r.seats <= 0 ? "disabled" : ""} style="white-space:nowrap;padding:6px 10px;font-size:0.8rem;">
          ${r.seats > 0 ? esc(L.bookSeat) : "Plin"}
        </button>
      </div>`;
      })
      .join("");
    $$("[data-book-id]", ridesEl).forEach((btn) =>
      btn.addEventListener("click", async () => {
        const rideId = btn.dataset.bookId;
        try {
          const res = await fetch("api/campus/book", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ rideId }),
          });
          if (res.ok) state.campus = (await res.json()).campus;
        } catch {
          const item = state.campus.rides.find((x) => x.id === rideId);
          if (item && item.seats > 0) item.seats -= 1;
        }
        btn.textContent = L.seatBooked;
        setTimeout(() => {
          renderCampus();
          plan();
        }, 600);
      })
    );
  }

  // 3. Shuttle Bus
  const shEl = $("#shuttleList");
  if (shEl) {
    shEl.innerHTML = state.campus.shuttles
      .map((s) => {
        const destName = engine.placeShort(engine.resolvePlace(s.toId), state.lang);
        const statusBadge = s.active
          ? `<span class="badge" style="background:#16A34A;color:#fff;">ACTIVAT</span>`
          : `<span class="badge">${s.studentsCount}/10 studenți</span>`;
        return `
      <div class="cov-item" style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <div>
          <div class="cov-name">🚌 ${esc(s.line)} ${statusBadge}</div>
          <div class="cov-sub">${esc(s.fromName)} → <b>${esc(destName)}</b></div>
          <div class="cov-sub">Plecare: <b>${esc(s.departAt)}</b> (sosire ${esc(s.arriveBy)}) • ${s.studentsCount}/${s.capacity} locuri</div>
        </div>
        <button type="button" class="btn btn-soft" data-sh-id="${esc(s.id)}" style="white-space:nowrap;padding:6px 10px;font-size:0.8rem;">
          ${esc(L.requestShuttle)}
        </button>
      </div>`;
      })
      .join("");
    $$("[data-sh-id]", shEl).forEach((btn) =>
      btn.addEventListener("click", async () => {
        const shuttleId = btn.dataset.shId;
        try {
          const res = await fetch("api/campus/shuttle-vote", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ shuttleId }),
          });
          if (res.ok) state.campus = (await res.json()).campus;
        } catch {
          const item = state.campus.shuttles.find((x) => x.id === shuttleId);
          if (item) {
            item.studentsCount += 1;
            if (item.studentsCount >= 10) item.active = true;
          }
        }
        renderCampus();
      })
    );
  }
}