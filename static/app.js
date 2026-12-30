import {LiveBus, SimulatedBus, ahead, arrival, assignVehicles, buildPath, makeFeatures, slice, toLonLat} from "./motion.js";

const POLL_MS = 10000;
const MAX_AGE_S = 600;
const MPH = 2.23694;
const SLOWEST = 5;
const SIGN_ZOOM = 16;      // signs show from here in, or around a chosen bus
const NEAR_M = 350;
const STOP_ZOOM = 13.5;
const STYLE = "https://tiles.openfreemap.org/styles/positron";
const BLANK = {version: 8, sources: {}, layers: [{id: "bg", type: "background", paint: {"background-color": "#f2f3f0"}}]};
const OSM = '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>';
const DATA = `Stop signs, signals ${OSM} | Schedule: Hub City Transit GTFS`;
const RAMP = [[8, "#c62828"], [12, "#ef7d22"], [16, "#e9c31f"], [20, "#7fb236"], [24, "#1b8a3a"]];
const BANDS = [["all", "All day"], ["early", "Before 9 AM"], ["late-morning", "9 AM to noon"],
  ["afternoon", "Noon to 3 PM"], ["late", "After 3 PM"]];
const REASON = {stop: "a bus stop", sign: "a stop sign", signal: "a red light"};

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};
const setText = (e, text) => { if (e.textContent !== text) e.textContent = text; };
const getJSON = async url => {
  const res = await fetch(url, {cache: "no-store"});
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const collection = features => ({type: "FeatureCollection", features});
const isPhone = () => matchMedia("(max-width: 640px)").matches;

const routes = new Map(), stops = new Map(), segments = [], hidden = new Set();
let mapsKey = "", photos = {};
let map, services = [], clockOffset = 0, feedLoaded = false, measured = {days: 0, needed: 14, ready: false, routes: {}};
let band = "all", selected = null; // {bus}, {stop} or {segment}
const now = () => Date.now() / 1000 + clockOffset;

let mode = "live";
const live = new Map();       // id -> marker entry
let simulated = [];           // marker entries
const sim = {t: 8 * 3600, playing: true, rate: 1};
const entries = () => mode === "live" ? [...live.values()] : simulated;

function showError(message) {
  $("error").hidden = !message;
  setText($("error"), message || "");
}

// ---- speeds ----
function speedOf(s) {
  const actual = measured.routes[s.route.key]?.[band]?.[s.index];
  return actual === undefined ? {mph: s.scheduled_mph, actual: false} : {mph: actual, actual: true};
}
const isSlow = s => slowest().includes(s);
function slowest() {
  return segments.filter(s => !hidden.has(s.route.key)).sort((a, b) => speedOf(a).mph - speedOf(b).mph).slice(0, SLOWEST);
}
const title = s => `${s.from} to ${s.to}`;

function drawSpeeds() {
  const slow = slowest();
  map.getSource("segments").setData(collection(segments.filter(s => !hidden.has(s.route.key)).map(s => ({
    type: "Feature", properties: {id: s.id, key: s.route.key, mph: speedOf(s).mph},
    geometry: {type: "LineString", coordinates: s.line}}))));

  const shown = segments.filter(s => !hidden.has(s.route.key)), actual = shown.filter(s => speedOf(s).actual).length;
  setText($("source"), !actual ? "Scheduled speed, not actual"
    : actual === shown.length ? "Measured average speed" : "Speed: part measured, part scheduled");
  setText($("band-note"), measured.ready
    ? "Gaps use the scheduled speed."
    : "No effect until speeds are measured.");
  $("slowest").replaceChildren(...slow.map(s => {
    const b = el("button", {type: "button"}, el("i"),
      el("span", {textContent: title(s)}), el("b", {textContent: `${Math.round(speedOf(s).mph)} mph`}));
    b.style.setProperty("--route", s.route.color);
    b.onclick = () => {
      const [lons, lats] = [0, 1].map(i => s.line.map(p => p[i]));
      select({segment: s});
      map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
        {padding: isPhone() ? {top: 190, bottom: innerHeight * 0.45, left: 30, right: 30} : {top: 60, bottom: 90, left: 360, right: 380}, maxZoom: 15});
    };
    return el("li", {}, b);
  }));
}

// ---- map ----
function icon(draw) {
  const c = el("canvas", {width: 48, height: 48}), g = c.getContext("2d");
  draw(g);
  return g.getImageData(0, 0, 48, 48);
}
const stopSign = g => {
  const octagon = r => {
    g.beginPath();
    for (let i = 0; i < 8; i++) g.lineTo(24 + r * Math.cos((i + 0.5) * Math.PI / 4), 24 + r * Math.sin((i + 0.5) * Math.PI / 4));
    g.closePath();
    g.fill();
  };
  g.fillStyle = "#7d1210"; octagon(23);
  g.fillStyle = "#fff"; octagon(21);
  g.fillStyle = "#c8201c"; octagon(18);
  g.fillStyle = "#fff"; g.font = "bold 13.5px Arial, sans-serif"; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText("STOP", 24, 25);
};
const trafficLight = g => {
  g.fillStyle = "#fff"; g.beginPath(); g.roundRect(11, 1, 26, 46, 8); g.fill();
  g.fillStyle = "#23282d"; g.beginPath(); g.roundRect(13, 3, 22, 42, 6); g.fill();
  ["#f0483e", "#f5c02c", "#3fbf5f"].forEach((color, i) => {
    g.fillStyle = color; g.beginPath(); g.arc(24, 11.5 + i * 12.5, 4.8, 0, 7); g.fill();
  });
};

function addLayers() {
  const layers = map.getStyle().layers;
  let lastShape = layers.length - 1;
  while (lastShape >= 0 && layers[lastShape].type === "symbol") lastShape--;
  const belowLabels = layers[lastShape + 1]?.id;
  const zoomed = (a, b, c) => ["interpolate", ["linear"], ["zoom"], 11, a, 14, b, 17, c];

  // Color the gray base map: blue water, green parks and woods, warm land, golden highways.
  const colors = {
    "background": "#f7f3ea", "landuse_residential": "#f1ebdf", "park": "#bfe3b0", "landcover_wood": "#d6ebc8",
    "water": "#8ecdf0", "waterway": "#8ecdf0", "building": "#e6dccb",
    "highway_minor": "#ffffff", "highway_major_casing": "#e0d5c0", "highway_major_inner": "#ffffff", "highway_major_subtle": "#e6dcc9",
    "highway_motorway_casing": "#e3b04b", "highway_motorway_inner": "#ffdf94", "highway_motorway_subtle": "#f3cd7a",
    "highway_motorway_bridge_casing": "#e3b04b", "highway_motorway_bridge_inner": "#ffdf94",
  };
  for (const {id, type} of layers)
    if (colors[id]) map.setPaintProperty(id, `${type}-color`, colors[id]);

  // Keep it uncluttered: side streets, names and highway shields wait until you zoom in.
  for (const {id, type, maxzoom = 24} of layers) {
    if (/^(railway|boundary|aeroway|airport|highway_path|highway-name-path|road_pier|road_area_pier)/.test(id)) map.setLayoutProperty(id, "visibility", "none");
    else if (/shield|highway-name|^building|waterway_line_label/.test(id)) map.setLayerZoomRange(id, id === "highway-name-major" ? 13 : 14.5, maxzoom);
    else if (id === "highway_minor") map.setLayerZoomRange(id, 12.5, maxzoom);
    else if (type === "symbol" && /label_(other|village)/.test(id)) map.setLayoutProperty(id, "visibility", "none");
  }

  // Zoomed in, each direction sits slightly to its right, so out-and-back streets show both speeds.
  const layout = {"line-join": "round", "line-cap": "round"}, offset = ["interpolate", ["linear"], ["zoom"], 13, 0, 15, 4, 17, 7];
  map.addSource("segments", {type: "geojson", data: collection([])});
  const line = (id, color, width, extra = {}) => map.addLayer({id, type: "line", source: "segments", layout, ...extra,
    paint: {"line-color": color, "line-width": width, "line-offset": offset, "line-opacity-transition": {duration: 200}}}, belowLabels);
  line("edge", "#fff", zoomed(7, 10, 15));
  line("speed", ["interpolate", ["linear"], ["get", "mph"], ...RAMP.flat()], zoomed(4.5, 6.5, 10));

  map.addSource("braking", {type: "geojson", data: collection([])});
  map.addLayer({id: "braking-edge", type: "line", source: "braking", minzoom: STOP_ZOOM, layout: {"line-cap": "round"},
    paint: {"line-color": "#fff", "line-width": zoomed(5, 9, 15)}});
  map.addLayer({id: "braking", type: "line", source: "braking", minzoom: STOP_ZOOM, layout: {"line-cap": "round"},
    paint: {"line-color": "#b3001b", "line-width": zoomed(3, 5, 9)}});

  map.addSource("stops", {type: "geojson", attribution: DATA, data: collection([...stops.values()].map(s => ({
    type: "Feature", properties: {id: s.id, routes: `,${Object.keys(s.times).join()},`},
    geometry: {type: "Point", coordinates: [s.lon, s.lat]}})))});
  const circle = (id, scale, extra = {}) => map.addLayer({id, type: "circle", source: "stops", ...extra, paint: {
    "circle-color": "#fff", "circle-stroke-color": "#000",
    "circle-radius": zoomed(1.8 * scale, 4 * scale, 7 * scale),
    "circle-stroke-width": zoomed(0.8 * scale, 1.5 * scale, 2.2 * scale)}});
  circle("stops", 1, {minzoom: STOP_ZOOM});

  for (const [id, points, draw] of [["stop-signs", signs.stop_signs, stopSign], ["signals", signs.signals, trafficLight]]) {
    map.addImage(id, icon(draw), {pixelRatio: 2});
    map.addSource(id, {type: "geojson", data: collection(points.map((p, i) => ({type: "Feature", properties: {i}, geometry: {type: "Point", coordinates: p}})))});
    const layout = {"icon-image": id, "icon-allow-overlap": true, "icon-ignore-placement": true, "icon-size": zoomed(0.4, 0.7, 1)};
    map.addLayer({id, type: "symbol", source: id, minzoom: SIGN_ZOOM, layout});
    map.addLayer({id: `${id}-near`, type: "symbol", source: id, maxzoom: SIGN_ZOOM, layout, filter: ["in", ["get", "i"], ["literal", []]]});
  }
  circle("stop-selected", 1.7, {filter: ["==", ["get", "id"], ""]});

  map.on("click", e => {
    const {x, y} = e.point, box = r => [[x - r, y - r], [x + r, y + r]];
    const stop = map.queryRenderedFeatures(box(16), {layers: ["stops"]}).map(f => stops.get(f.properties.id)).map(s => {
      const p = map.project([s.lon, s.lat]);
      return {s, d: Math.hypot(p.x - x, p.y - y)};
    }).sort((a, b) => a.d - b.d)[0];
    if (stop) return select({stop: stop.s});
    const hit = map.queryRenderedFeatures(box(10), {layers: ["speed"]})[0];
    select(hit ? {segment: segments[hit.properties.id]} : null);
  });
  for (const id of ["stops", "speed"]) {
    map.on("mousemove", id, () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; });
  }
  applyRoutes();
}

function applyRoutes() {
  const on = [...routes.keys()].filter(k => !hidden.has(k));
  map.setFilter("stops", ["any", ...on.map(k => ["in", `,${k},`, ["get", "routes"]])]);
  drawSpeeds();
  focusRoute();
  if (selected?.bus && hidden.has(selected.bus.route?.key)) select(null);
  if (selected?.segment && hidden.has(selected.segment.route.key)) select(null);
  if (selected?.stop && Object.keys(selected.stop.times).every(k => hidden.has(k))) select(null);
}

// With a bus or stretch chosen, fade the other routes.
function focusRoute() {
  const key = (selected?.bus?.route ?? selected?.segment?.route)?.key;
  for (const [id, faded] of [["speed", 0.2], ["edge", 0]])
    map.setPaintProperty(id, "line-opacity", key ? ["case", ["==", ["get", "key"], key], 1, faded] : 1);
  for (const e of entries()) e.button.classList.toggle("other", !!key && e.route?.key !== key);
}

function toggle(button, on, change) {
  button.setAttribute("aria-pressed", String(on));
  button.onclick = () => {
    on = !on;
    button.setAttribute("aria-pressed", String(on));
    change(on);
  };
}

function drawControls() {
  for (const r of routes.values()) {
    const b = el("button", {type: "button", className: "route", title: r.long_name}, el("span", {className: "swatch"}), r.name.replace(/ Line$/, ""));
    b.style.setProperty("--route", r.color);
    toggle(b, true, on => { on ? hidden.delete(r.key) : hidden.add(r.key); applyRoutes(); });
    $("routes").append(b);
  }
  for (const id of ["stop-signs", "signals"])
    toggle($(`show-${id}`), true, on => {
      for (const layer of [id, `${id}-near`]) map.setLayoutProperty(layer, "visibility", on ? "visible" : "none");
    });
  $("band").append(...BANDS.map(([value, textContent]) => el("option", {value, textContent})));
  $("band").onchange = () => { band = $("band").value; drawSpeeds(); if (selected?.segment) select(selected); };
  $("routes-fold").open = !isPhone();
  // On a phone only one section is open at a time.
  for (const [a, b] of [["routes-fold", "more"], ["more", "routes-fold"]])
    $(a).ontoggle = () => { if (isPhone() && $(a).open) $(b).open = false; };
  $("mode-live").onclick = () => setMode("live");
  $("mode-sim").onclick = () => setMode("sim");
  $("play").onclick = () => { sim.playing = !sim.playing; drawPlayer(); };
  $("rate").onchange = () => { sim.rate = Number($("rate").value); };
  $("time").oninput = () => { sim.t = Number($("time").value); placeSimulated(); };
  $("close").onclick = () => select(null);
  addEventListener("keydown", e => { if (e.key === "Escape") select(null); });
}

// ---- buses ----
const speedColor = mph => mph < 1 ? "#59616a" : mph < 12 ? "#b3400a" : mph < 24 ? "#8a6100" : "#1a7a35";

// Only a current speed counts. Null means we can't say right now.
function shownMph(bus) {
  const speed = bus.speed !== null ? (bus.unsure ? null : bus.speed) : now() - bus.time < 30 ? bus.reported : null;
  return speed === null || speed === undefined ? null : Math.max(0, Math.round(speed * MPH));
}

function makeEntry(id, route, bus) {
  const button = el("button", {type: "button", className: "bus"});
  button.setAttribute("aria-label", route ? `${route.name} bus` : "Bus, route unknown");
  // Fixed markup; the color comes from the GTFS and is checked when routes load.
  button.innerHTML = `<svg viewBox="-24 -24 48 48" width="48" height="48" aria-hidden="true">
    <g class="turn"><path d="M0-23.5 6.5-15 0-17-6.5-15Z" fill="#1c2024" stroke="#fff" stroke-width="1.5" paint-order="stroke"/>
    <path class="tail" d="M-9 16.500A18.500 18.500 0 0 0 -3.500 18.500M9 16.500A18.500 18.500 0 0 1 3.500 18.500" stroke="#e0001f" stroke-width="5" stroke-linecap="round" fill="none"/></g>
    <circle r="14" fill="#fff" stroke="${route ? route.color : "#6b7280"}" stroke-width="4"/>
    <path fill="#1c2024" fill-rule="evenodd" d="M-5-8h10a2 2 0 0 1 2 2V5a1.500 1.500 0 0 1-1 1.400V8H3V6.500h-6V8h-3V6.400A1.500 1.500 0 0 1-7 5V-6a2 2 0 0 1 2-2ZM-5-5.500V0H5v-5.500ZM-4.500 2a1.100 1.100 0 1 0 0 2.200 1.100 1.100 0 0 0 0-2.200Zm9 0a1.100 1.100 0 1 0 0 2.200 1.100 1.100 0 0 0 0-2.200Z"/></svg><span class="mph"></span>`;
  const entry = {id, route, bus, button, turn: button.querySelector(".turn"), badge: button.querySelector(".mph"),
    shown: false, faded: bus.faded, marker: new maplibregl.Marker({element: button, subpixelPositioning: true})};
  button.onclick = e => { e.stopPropagation(); select({bus: entry}); };
  return entry;
}

function drawEntry(entry, t, running) {
  const {bus, marker, button} = entry;
  const visible = running && !hidden.has(entry.route?.key);
  if (running) {
    const pos = bus.advance(t);
    marker.setLngLat(toLonLat(pos.x, pos.y));
    entry.turn.style.display = pos.heading === null ? "none" : "";
    if (pos.heading !== null) entry.turn.setAttribute("transform", `rotate(${pos.heading.toFixed(1)})`);
    const mph = shownMph(bus), old = Math.round(now() - bus.time);
    const text = mph !== null ? `${mph} mph` : old < 60 ? `${old}s ago` : `${Math.floor(old / 60)}m ago`;
    if (text !== entry.text) {
      entry.text = text;
      entry.badge.textContent = text;
      entry.badge.classList.toggle("age", mph === null);
      entry.badge.style.background = speedColor(mph ?? 0);
    }
    if (bus.braking !== entry.braking) button.classList.toggle("braking", entry.braking = bus.braking);
    if (bus.faded !== entry.faded) { // moved a long way: appear there instead of sliding across town
      entry.faded = bus.faded;
      button.querySelector("svg").animate([{opacity: 0}, {opacity: 1}], 700);
    }
  }
  if (visible !== entry.shown) {
    visible ? marker.addTo(map) : marker.remove();
    entry.shown = visible;
    if (!visible && selected?.bus === entry) select(null);
  }
}

// Around a chosen bus, show nearby signs even when zoomed further out.
const nearKeys = {};
function drawNearbySigns() {
  const bus = selected?.bus?.marker.getLngLat();
  for (const [id, points] of [["stop-signs", signs.stop_signs], ["signals", signs.signals]]) {
    const near = bus ? points.flatMap((p, i) => bus.distanceTo(new maplibregl.LngLat(...p)) < NEAR_M ? [i] : []) : [];
    if (String(near) === nearKeys[id]) continue;
    nearKeys[id] = String(near);
    map.setFilter(`${id}-near`, ["in", ["get", "i"], ["literal", near]]);
  }
}

let brakeKey = "";
function drawBraking() {
  const marks = entries().filter(e => e.shown && e.bus.brake).map(e => ({e, ...e.bus.brake}));
  const key = marks.map(m => `${m.e.id}:${m.from.toFixed(0)}:${m.to.toFixed(0)}`).join();
  if (key === brakeKey) return;
  brakeKey = key;
  map.getSource("braking").setData(collection(marks.map(m => {
    const length = ((m.to - m.from) % m.e.route.path.len + m.e.route.path.len) % m.e.route.path.len;
    return length > 0.5 && length < 400 && {type: "Feature", properties: {}, geometry: {type: "LineString", coordinates: slice(m.e.route.path, m.from, m.from + length)}};
  }).filter(Boolean)));
}

function frame(dt) {
  if (mode === "live") {
    const t = now();
    for (const e of live.values()) {
      const fresh = t - e.bus.time <= MAX_AGE_S;
      drawEntry(e, t, fresh);
      if (!fresh) live.delete(e.id);
    }
    return;
  }
  if (sim.playing) {
    sim.t += dt * sim.rate;
    if (sim.t > Number($("time").max)) { sim.t = Number($("time").min); placeSimulated(); }
  }
  for (const e of simulated) {
    const running = e.bus.running(sim.t);
    if (running && !e.shown) e.bus.place(sim.t);
    drawEntry(e, sim.t, running);
  }
}

// ---- modes ----
function setMode(next) {
  if (next === mode) return;
  select(null);
  for (const e of entries()) { e.marker.remove(); e.shown = false; }
  mode = next;
  document.body.dataset.mode = mode;
  $("mode-live").setAttribute("aria-pressed", String(mode === "live"));
  $("mode-sim").setAttribute("aria-pressed", String(mode === "sim"));
  $("player").hidden = mode === "live";
  if (mode === "sim") {
    showError(null); // the simulation doesn't use the feed
    if (!simulated.length)
      for (const r of routes.values())
        assignVehicles(r.trip).forEach((starts, i) => simulated.push(makeEntry(`${r.key}-${i}`, r, new SimulatedBus(r.path, r.features, r.trip, starts))));
    const t = secondsToday();
    sim.t = t > 7 * 3600 && t < 17 * 3600 ? t : 8 * 3600;
    placeSimulated();
    drawPlayer();
  } else {
    for (const e of live.values()) e.bus.catchUp(now());
    poll();
  }
  showStatus();
}
function placeSimulated() {
  for (const e of simulated) if (e.bus.running(sim.t)) e.bus.place(sim.t);
  drawPlayer();
}
function drawPlayer() {
  $("play").setAttribute("aria-label", sim.playing ? "Pause" : "Play");
  $("play").classList.toggle("playing", sim.playing);
  if (document.activeElement !== $("time") || sim.playing) $("time").value = sim.t;
  setText($("clock"), clock(sim.t));
}

function showStatus() {
  if (mode === "sim") return setText($("status"), "Simulated from the timetable");
  if (!feedLoaded) return;
  setText($("status"), `${plural([...live.values()].filter(e => e.shown).length, "bus", "buses")} live, movement estimated`);
}

let pollTimer;
async function poll() {
  clearTimeout(pollTimer);
  if (mode !== "live") return;
  try {
    const data = await getJSON("api/buses");
    clockOffset = data.now - Date.now() / 1000;
    services = data.services;
    $("recording").hidden = !data.recording;
    for (const b of data.buses) {
      if (!live.has(b.id)) {
        const route = routes.get(b.route) || null;
        live.set(b.id, makeEntry(b.id, route, new LiveBus(route && route.path, route ? route.features : [], route?.trip)));
      }
      live.get(b.id).bus.report(b, now());
    }
    if (!data.error || live.size) feedLoaded = true;
    if (mode === "live") {
      showError(data.error);
      if (!feedLoaded) setText($("status"), "No live positions");
    }
  } catch (e) {
    console.error(e);
    if (mode === "live") showError("Can't reach the local server. Is app.py still running?");
  }
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, POLL_MS);
}

// ---- details card ----
function select(next) {
  selected = next;
  focusRoute();
  $("card").hidden = !next;
  map.setFilter("stop-selected", ["==", ["get", "id"], next?.stop?.id ?? ""]);
  if (!next) return;
  $("details").replaceChildren(...(next.bus ? busCard(next.bus) : next.stop ? stopCard(next.stop) : segmentCard(next.segment)));
  $("card").scrollTop = 0;
  refreshCard();
  if (next.bus) { // go to the bus, leaving room for the card on a phone
    map.easeTo({center: next.bus.marker.getLngLat(), zoom: Math.max(map.getZoom(), 15), duration: 500,
      offset: isPhone() ? [0, (150 - $("card").offsetHeight) / 2] : [0, 0]});
  }
  if (next.stop) uncover([next.stop.lon, next.stop.lat]);
}

// Slide the map if the details card landed on top of the thing just tapped.
function uncover(lngLat) {
  const p = map.project(lngLat), c = $("card").getBoundingClientRect(), pad = 30;
  if (p.x < c.left - pad || p.x > c.right + pad || p.y < c.top - pad || p.y > c.bottom + pad) return;
  map.panBy(isPhone() ? [0, p.y - c.top + 2 * pad] : [p.x - c.left + 2 * pad, 0]);
}

const bar = color => {
  const b = el("div", {className: "bar"});
  b.style.setProperty("--route", color);
  return b;
};

function busCard({route}) {
  return [bar(route ? route.color : "#6b7280"), el("h2", {textContent: route ? route.name : "Bus, route unknown"}),
    el("p", {id: "doing"}), el("p", {id: "running", className: "running", hidden: true}), el("p", {id: "age"})];
}

function segmentCard(s) {
  const {mph, actual} = speedOf(s), others = segments.filter(o => o.route === s.route);
  const mean = key => others.reduce((n, o) => n + o[key] * o.miles, 0) / others.reduce((n, o) => n + o.miles, 0);
  const row = (name, key) => el("tr", {}, el("th", {scope: "row", textContent: name}),
    el("td", {textContent: s[key].toFixed(1)}), el("td", {textContent: mean(key).toFixed(1)}));
  return [bar(s.route.color), el("h2", {textContent: title(s)}),
    el("p", {textContent: s.route.name + (isSlow(s) ? ". One of the slowest stretches shown." : "")}),
    el("p", {className: "big", textContent: `${mph.toFixed(1)} mph`}),
    el("p", {className: "note", textContent: actual ? "Average of recorded positions, stops included."
      : `Scheduled, not actual: ${s.miles} miles in ${s.minutes} minutes, stops included.`}),
    el("table", {}, el("thead", {}, el("tr", {}, el("th", {textContent: "Per mile"}), el("th", {textContent: "Here"}), el("th", {textContent: "Route"}))),
      el("tbody", {}, row("Traffic signals", "signals_per_mile"), row("Stop signs", "signs_per_mile"), row("Bus stops", "stops_per_mile"))),
    el("p", {className: "note", textContent: "A clue, not proof. Traffic and boarding also slow buses, and a sign may not apply to the bus's direction."
      + (s.unclear ? ` ${plural(s.unclear, "sign or signal", "signs or signals")} counted here ${s.unclear === 1 ? "has" : "have"} no clear direction on the map.` : "")})];
}

const chicago = new Intl.DateTimeFormat("en-US", {timeZone: "America/Chicago", hourCycle: "h23",
  hour: "numeric", minute: "numeric", second: "numeric"});
function secondsToday() {
  const p = Object.fromEntries(chicago.formatToParts(now() * 1000).map(x => [x.type, Number(x.value)]));
  return p.hour * 3600 + p.minute * 60 + p.second;
}
function clock(s) {
  const h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

// A saved street photo of the stop, with its age and credit.
function photo(stop) {
  const p = photos[stop.id];
  if (!p) return [];
  const [year, month] = p.date.split("-").map(Number);
  const when = new Date(year, month - 1).toLocaleDateString("en-US", {month: "short", year: "numeric"});
  const figure = el("figure", {className: "photo"},
    el("img", {src: `stops/${encodeURIComponent(stop.id)}.jpg`, alt: `Street near ${stop.name}`, onerror: () => figure.remove()}),
    el("figcaption", {}, `${when}. `, el("a", {href: p.link, target: "_blank", rel: "noopener", textContent: "KartaView"}), ", ",
      el("a", {href: "https://creativecommons.org/licenses/by-sa/4.0/", target: "_blank", rel: "noopener", textContent: "CC BY-SA"})));
  return [figure];
}

// Google's street photos. The embed needs a key; the link never does.
function streetView(stop) {
  const at = `${stop.lat},${stop.lon}`;
  const link = el("a", {className: "street-link", target: "_blank", rel: "noopener", textContent: "Open in Google Street View",
    href: `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${encodeURIComponent(at)}`});
  if (!mapsKey) return [link];
  return [el("iframe", {className: "street", title: `Street View near ${stop.name}`, allowFullscreen: true,
    referrerPolicy: "strict-origin-when-cross-origin",
    src: `https://www.google.com/maps/embed/v1/streetview?key=${encodeURIComponent(mapsKey)}&location=${encodeURIComponent(at)}`}), link];
}

// Each live bus due at the stop on this route, soonest first: minutes away, and how it is running.
function estimates(key, stop) {
  const t = now();
  return [...live.values()].filter(e => e.route?.key === key)
    .map(e => ({at: arrival(e.bus, e.route.trip, stop.id, t), running: punctuality(e)})).filter(x => x.at !== null)
    .map(x => ({minutes: Math.max(0, Math.round((x.at - t) / 60)), running: x.running}))
    .sort((a, b) => a.minutes - b.minutes)
    .filter((x, i, all) => !i || x.minutes !== all[i - 1].minutes);
}

// "3 min ahead of schedule", or null if we can't say. The timetable is in whole minutes, so 1 either way is on time.
function punctuality({bus, route}) {
  if (mode !== "live" || !route || !services.length) return null;
  const s = ahead(bus, route.trip, now(), secondsToday());
  if (s === null) return null;
  const m = Math.round(Math.abs(s) / 60);
  return m <= 1 ? "On time" : s > 0 ? `${m} min ahead of schedule` : `${m} min late`;
}

const wait = m => m < 1 ? "now" : m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ""}`;

function stopCard(stop) {
  const lines = Object.entries(stop.times).map(([key, byService]) => {
    const r = routes.get(key);
    const all = [...new Set(Object.values(byService).flat())].sort((a, b) => a - b);
    const line = el("div", {className: "line"}, el("h3", {}, el("i"), r.name), el("p", {className: "eta", hidden: true}), el("p", {className: "running", hidden: true}), el("p", {className: "next"}),
      el("details", {}, el("summary", {textContent: `All ${all.length} scheduled times`}),
        el("ul", {className: "times"}, ...all.map(s => el("li", {textContent: clock(s)})))));
    line.style.setProperty("--route", r.color);
    line.dataset.key = key;
    return line;
  });
  return [el("h2", {textContent: stop.name}), ...photo(stop),
    el("p", {className: "note", textContent: mode === "live"
      ? "Green times are estimates from each bus's last report and the timetable, not traffic." : "Scheduled times, not live predictions."}),
    ...streetView(stop),
    ...(lines.length ? lines : [el("p", {className: "line", textContent: "No scheduled times for this stop."})])];
}

function ago(s) {
  s = Math.max(0, Math.round(s));
  return s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m ${s % 60}s ago`;
}

function refreshCard() {
  if (selected?.bus) {
    const {bus} = selected.bus, mph = shownMph(bus);
    setText($("doing"), bus.waiting ? `Stopped at ${REASON[bus.waiting]}` : mph === null ? "Waiting for update"
      : mph < 1 ? "Stopped" : `${bus.braking ? "Braking, " : ""}${mph} mph`);
    const running = punctuality(selected.bus);
    $("running").hidden = !running;
    setText($("running"), running ?? "");
    const state = mode === "live" ? bus.freshness(now()) : "simulated", age = ago(now() - bus.time);
    $("age").dataset.state = state;
    setText($("age"), state === "simulated" ? "Simulated" : state === "idle" ? `Idle, updated ${age}`
      : state === "old" ? `No update for ${age.replace(" ago", "")}` : state === "unknown" ? `?? Last heard ${age}` : state === "recent" && bus.driver ? `Predicted, last report ${age}` : `Updated ${age}`);
  } else if (selected?.stop) {
    const t = mode === "live" ? secondsToday() : sim.t;
    for (const line of $("details").querySelectorAll(".line[data-key]")) {
      const byService = selected.stop.times[line.dataset.key];
      const due = mode === "live" ? estimates(line.dataset.key, selected.stop) : [], eta = line.querySelector(".eta");
      eta.hidden = !due.length;
      setText(eta, !due.length ? "" : `Bus at about ${clock(t + due[0].minutes * 60)} (${wait(due[0].minutes)})`
        + (due.length > 1 ? `, then ${due.slice(1).map(({minutes: m}) => `${clock(t + m * 60)} (${wait(m)})`).join(", ")}` : ""));
      const running = line.querySelector(".running");
      running.hidden = !due[0]?.running;
      setText(running, due[0]?.running ?? "");
      const today = (mode === "live" ? services.flatMap(s => byService[s] || []) : Object.values(byService).flat()).sort((a, b) => a - b);
      const next = today.filter(s => s >= t).slice(0, 3);
      setText(line.querySelector(".next"), !today.length ? "No service today"
        : !next.length ? "No more buses today" : `Scheduled: ${clock(next[0])} (${wait(Math.floor(next[0] / 60) - Math.floor(t / 60))})`
          + (next.length > 1 ? `, then ${next.slice(1).map(clock).join(", ")}` : ""));
    }
  }
}

// ---- start ----
let signs;
async function start() {
  const [network, found, config, style] = await Promise.all([getJSON("api/network"), getJSON("api/speeds"),
    getJSON("api/config").catch(() => ({})),
    getJSON(STYLE).catch(e => { console.error(e); return BLANK; })]);
  measured = found;
  mapsKey = config.maps_key || "";
  photos = config.photos || {};
  // One icon per corner on the map, however many signs are there.
  const thin = points => points.reduce((kept, p) => {
    const at = new maplibregl.LngLat(...p);
    return kept.some(k => at.distanceTo(new maplibregl.LngLat(...k)) < 35) ? kept : [...kept, p];
  }, []);
  signs = {stop_signs: thin(network.signs.stop_signs), signals: thin(network.signs.signals)};
  for (const r of network.routes) {
    if (!/^#[0-9a-f]{6}$/i.test(r.color)) r.color = "#666666";
    const route = {...r, path: buildPath(r.shape), features: makeFeatures(r)};
    routes.set(r.key, route);
    r.segments.forEach((s, index) => segments.push({...s, index, route, id: segments.length, line: slice(route.path, s.start, s.end)}));
  }
  for (const s of network.stops) stops.set(s.id, s);
  const starts = network.routes.flatMap(r => [r.trip.starts[0], r.trip.starts.at(-1) + r.trip.seconds.at(-1)]);
  $("time").min = Math.min(...starts);
  $("time").max = Math.max(...starts);

  const bounds = new maplibregl.LngLatBounds();
  network.routes.forEach(r => r.shape.forEach(p => bounds.extend(p)));
  map = new maplibregl.Map({container: "map", style, bounds, dragRotate: false, pitchWithRotate: false, maxPitch: 0,
    fitBoundsOptions: {padding: isPhone() ? {top: 210, right: 24, bottom: 90, left: 24} : {top: 48, right: 64, bottom: 64, left: 328}}});
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.NavigationControl({showCompass: false}), "bottom-right");
  map.on("load", () => {
    addLayers();
    drawControls();
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) for (const e of live.values()) e.bus.catchUp(now());
    });
    let last = performance.now(), slowTick = 0;
    const loop = t => {
      frame(Math.min((t - last) / 1000, 0.25));
      last = t;
      if (t - slowTick > 200) {
        slowTick = t;
        drawBraking();
        drawNearbySigns();
        refreshCard();
        showStatus();
        if (mode === "sim") drawPlayer();
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    poll();
  });
}
start().catch(e => {
  console.error(e);
  showError("The map could not start. Check that app.py is running and that you are online.");
});
