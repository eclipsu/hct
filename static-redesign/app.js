import {LiveBus, SimulatedBus, assignVehicles, buildPath, makeFeatures, pointAt, slice, toLonLat} from "./motion.js";

const POLL_MS = 10000;
const MAX_AGE_S = 600;   // buses are hidden after this
const STALE_S = 180;     // and called out of date after this
const MPH = 2.23694;
const SLOWEST = 5;
const TICK_ZOOM = 13, SIGN_ZOOM = 14;
const UI_MS = 200;
const STYLE = "https://tiles.openfreemap.org/styles/positron";
const BLANK = {version: 8, sources: {}, layers: [{id: "bg", type: "background", paint: {"background-color": "#f3f4f5"}}]};
const CREDIT = 'Stop signs, signals <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>, schedule Hub City Transit GTFS';
const SPEEDS = [[0, "#b3261e", "Under 10", "#fff"], [10, "#d97a1f", "10-14", "#16181b"], [14, "#d9b526", "14-18", "#16181b"],
  [18, "#7d9f45", "18-22", "#16181b"], [22, "#2c7a4b", "22+", "#fff"]];
const BANDS = [["all", "All day"], ["early", "Before 9 AM"], ["late-morning", "9 AM to noon"], ["afternoon", "Noon to 3 PM"], ["late", "After 3 PM"]];
const REASON = {stop: "for a bus stop", sign: "for a stop sign", signal: "for a red light"};
const WAITING = {stop: "At a bus stop", sign: "At a stop sign", signal: "At a red light"};

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};
const paint = (e, color) => { e.style.setProperty("--route", color); return e; };
const setText = (e, text) => { if (e && e.textContent !== text) e.textContent = text; };
const getJSON = async url => {
  const res = await fetch(url, {cache: "no-store"});
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};
const buses = n => `${n} ${n === 1 ? "bus" : "buses"}`;
const collection = features => ({type: "FeatureCollection", features});
const phone = matchMedia("(max-width: 720px)");
const calm = matchMedia("(prefers-reduced-motion: reduce)");

const routes = new Map(), stops = new Map(), segments = [], hidden = new Set();
let map, signs, hours, services = null, nextService = null, clockOffset = 0;
let measured = {days: 0, needed: 14, ready: false, routes: {}};
let band = "all", colorBy = "speed", problem = null; // {title, text}
const now = () => Date.now() / 1000 + clockOffset;

let mode = "live";
const live = new Map();   // id -> marker entry
let simulated = [];
const sim = {t: 8 * 3600, playing: true, rate: 1};
const entries = () => mode === "live" ? [...live.values()] : simulated;

const trail = [];         // views opened from the route list, latest last: {route}, {stop}, {bus} or {segment}
const view = () => trail.at(-1) ?? null;

// ---- words ----
function clock(s) {
  const h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
function age(s) {
  s = Math.max(0, Math.round(s));
  return s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m ago`;
}
const chicago = new Intl.DateTimeFormat("en-US", {timeZone: "America/Chicago", hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric"});
function secondsToday() {
  const p = Object.fromEntries(chicago.formatToParts(now() * 1000).map(x => [x.type, Number(x.value)]));
  return p.hour * 3600 + p.minute * 60 + p.second;
}
const dayName = iso => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {timeZone: "UTC", weekday: "long", month: "long", day: "numeric"});

// ---- speeds ----
function speedOf(s) {
  const actual = measured.routes[s.route.key]?.[band]?.[s.index];
  return actual === undefined ? {mph: s.scheduled_mph, actual: false} : {mph: actual, actual: true};
}
const visibleSegments = () => segments.filter(s => !hidden.has(s.route.key));
const slowest = () => visibleSegments().sort((a, b) => speedOf(a).mph - speedOf(b).mph).slice(0, SLOWEST);
const between = s => `${s.from} to ${s.to}`;

function drawSpeeds() {
  const slow = slowest(), shown = visibleSegments(), actual = shown.filter(s => speedOf(s).actual).length;
  map.getSource("segments").setData(collection(shown.map(s => ({
    type: "Feature", properties: {id: s.id, key: s.route.key, mph: speedOf(s).mph, slow: slow.includes(s)},
    geometry: {type: "LineString", coordinates: s.line}}))));
  setText($("source"), !actual ? "scheduled, not actual" : actual === shown.length ? "measured averages" : "part measured, part scheduled");
  setText($("band-note"), measured.ready ? "Scheduled speeds fill in where there are too few measurements."
    : "No effect yet. Scheduled running times are the same all day.");
  $("slowest").replaceChildren(...slow.map(s => {
    const b = paint(el("button", {type: "button"}, el("span", {textContent: `${s.route.name}: ${between(s)}`}),
      el("span", {textContent: `${Math.round(speedOf(s).mph)} mph`})), s.route.color);
    b.onclick = () => { open({segment: s}); fit(s.line); };
    return el("li", {}, b);
  }));
}

// ---- map ----
function image(width, height, draw) {
  const c = el("canvas", {width: width * 2, height: height * 2}), g = c.getContext("2d");
  g.scale(2, 2);
  draw(g);
  return g.getImageData(0, 0, width * 2, height * 2);
}
const tick = g => { g.fillStyle = "#fff"; g.fillRect(0, 0, 18, 6); g.fillStyle = "#16181b"; g.fillRect(1, 1, 16, 4); };
const stopSign = g => {
  const octagon = (r, color) => {
    g.beginPath();
    for (let i = 0; i < 8; i++) g.lineTo(11 + r * Math.cos((i + 0.5) * Math.PI / 4), 11 + r * Math.sin((i + 0.5) * Math.PI / 4));
    g.closePath();
    g.fillStyle = color;
    g.fill();
  };
  octagon(11, "#fff"); octagon(10, "#3c4249");
  g.fillStyle = "#fff"; g.font = "bold 6.5px Arial, sans-serif"; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText("STOP", 11, 11.5);
};
const signal = g => {
  g.fillStyle = "#fff"; g.fillRect(0, 0, 10, 22);
  g.fillStyle = "#3c4249"; g.fillRect(1, 1, 8, 20);
  g.fillStyle = "#fff"; for (const y of [3, 9, 15]) g.fillRect(3, y, 4, 4);
};

function addLayers() {
  const base = map.getStyle(), layers = base.layers;
  let last = layers.length - 1;
  while (last >= 0 && layers[last].type === "symbol") last--;
  const below = layers[last + 1]?.id, font = layers.map(l => l.layout?.["text-font"]).find(f => Array.isArray(f) && /Regular/.test(f[0]));
  const zoomed = (a, b, c) => ["interpolate", ["linear"], ["zoom"], 11, a, 14, b, 17, c];
  const layout = {"line-join": "round", "line-cap": "butt"}, fade = {"line-opacity-transition": {duration: 160}};

  map.addSource("routes", {type: "geojson", data: collection([...routes.values()].map(r => ({type: "Feature",
    properties: {key: r.key, color: r.color, name: r.name.replace(/ Line$/, "")}, geometry: {type: "LineString", coordinates: r.shape}})))});
  const line = (id, source, color, width, extra = {}) => map.addLayer({id, type: "line", source, layout, ...extra,
    paint: {"line-color": color, "line-width": width, ...fade, ...extra.paint}}, below);
  line("route-edge", "routes", "#fff", zoomed(4.5, 7, 11));
  line("route-line", "routes", ["get", "color"], zoomed(2.5, 4, 7));

  // In the speed view each direction sits to its right, so out-and-back streets show both.
  const offset = {"line-offset": zoomed(1.2, 3, 7)}, off = {layout: {...layout, visibility: "none"}};
  map.addSource("segments", {type: "geojson", data: collection([])});
  line("slow-edge", "segments", "#16181b", zoomed(5.5, 9, 16), {...off, filter: ["get", "slow"], paint: offset});
  line("speed-edge", "segments", "#fff", zoomed(4, 6.5, 12), {...off, filter: ["!", ["get", "slow"]], paint: offset});
  line("speed-line", "segments", ["step", ["get", "mph"], SPEEDS[0][1], ...SPEEDS.slice(1).flatMap(s => s.slice(0, 2))],
    zoomed(2.5, 4.5, 9), {...off, paint: offset});

  map.addSource("braking", {type: "geojson", data: collection([])});
  map.addLayer({id: "braking", type: "line", source: "braking", paint: {"line-color": "#16181b", "line-width": zoomed(5, 8, 13)}});

  map.addImage("tick", image(18, 6, tick), {pixelRatio: 2});
  map.addSource("stops", {type: "geojson", attribution: CREDIT, data: collection([...routes.values()].flatMap(r => r.calls.map(c => {
    const p = pointAt(r.path, c.d);
    return {type: "Feature", properties: {id: c.id, key: r.key, name: stops.get(c.id).name, heading: p.heading},
      geometry: {type: "Point", coordinates: toLonLat(p.x, p.y)}};
  })))});
  const ticks = {"icon-image": "tick", "icon-rotate": ["get", "heading"], "icon-rotation-alignment": "map",
    "icon-allow-overlap": true, "icon-ignore-placement": true};
  map.addLayer({id: "stops", type: "symbol", source: "stops", minzoom: TICK_ZOOM, layout: {...ticks, "icon-size": zoomed(0.6, 0.85, 1.5)}});

  for (const [id, points, w, h, draw] of [["stop-signs", signs.stop_signs, 22, 22, stopSign], ["signals", signs.signals, 10, 22, signal]]) {
    map.addImage(id, image(w, h, draw), {pixelRatio: 2});
    map.addSource(id, {type: "geojson", data: collection(points.map(p => ({type: "Feature", properties: {}, geometry: {type: "Point", coordinates: p}})))});
    map.addLayer({id, type: "symbol", source: id, minzoom: SIGN_ZOOM, layout: {"icon-image": id, "icon-allow-overlap": true,
      "icon-ignore-placement": true, "icon-size": zoomed(0.5, 0.7, 1), "icon-offset": [16, 0]}});
  }
  map.addLayer({id: "stop-selected", type: "symbol", source: "stops", filter: ["==", ["get", "id"], ""], layout: {...ticks, "icon-size": zoomed(1.2, 1.6, 2.2)}});
  if (font && base.glyphs) map.addLayer({id: "route-names", type: "symbol", source: "routes", minzoom: 11.5,
    layout: {"symbol-placement": "line", "symbol-spacing": 280, "text-field": ["get", "name"], "text-font": font, "text-size": 13, "text-offset": [0, 0.9]},
    paint: {"text-color": "#16181b", "text-halo-color": "#fff", "text-halo-width": 2}});

  map.on("click", e => {
    const {x, y} = e.point, box = r => [[x - r, y - r], [x + r, y + r]];
    const near = map.queryRenderedFeatures(box(16), {layers: ["stops"]}).map(f => {
      const p = map.project(f.geometry.coordinates);
      return {f, d: Math.hypot(p.x - x, p.y - y)};
    }).sort((a, b) => a.d - b.d)[0];
    if (near) return open({stop: stops.get(near.f.properties.id)});
    const hit = map.queryRenderedFeatures(box(8), {layers: [colorBy === "speed" ? "speed-line" : "route-line"]})[0];
    if (!hit) return home();
    open(colorBy === "speed" ? {segment: segments[hit.properties.id]} : {route: routes.get(hit.properties.key)});
  });
  for (const id of ["stops", "speed-line", "route-line"]) {
    map.on("mousemove", id, () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; });
  }
  map.on("dragstart", () => { following = false; });
  const labels = () => map.getContainer().classList.toggle("labels", map.getZoom() >= TICK_ZOOM);
  map.on("zoom", labels);
  labels();
  drawMap();
}

const focusKey = () => {
  const v = trail.findLast(v => v.route || v.bus || v.segment);
  return v ? (v.route ?? v.bus?.route ?? v.segment?.route)?.key ?? null : null;
};

// Show what is switched on and fade everything but the chosen route.
function drawMap() {
  const on = [...routes.keys()].filter(k => !hidden.has(k)), focus = focusKey(), speed = colorBy === "speed";
  const shown = ["in", ["get", "key"], ["literal", on]];
  for (const id of ["route-edge", "route-line", "stops", "route-names"]) if (map.getLayer(id)) map.setFilter(id, shown);
  for (const id of ["route-edge", "route-line"]) map.setLayoutProperty(id, "visibility", speed ? "none" : "visible");
  for (const id of ["slow-edge", "speed-edge", "speed-line"]) map.setLayoutProperty(id, "visibility", speed ? "visible" : "none");
  const mine = ["==", ["get", "key"], focus ?? ""], dim = other => focus ? ["case", mine, 1, other] : 1;
  for (const id of ["route-line", "speed-line"]) map.setPaintProperty(id, "line-opacity", dim(0.2));
  for (const id of ["route-edge", "speed-edge", "slow-edge"]) map.setPaintProperty(id, "line-opacity", dim(0));
  for (const id of ["route-edge", "route-line", "speed-edge", "speed-line"]) map.setLayoutProperty(id, "line-sort-key", ["case", mine, 1, 0]);
  map.setPaintProperty("stops", "icon-opacity", dim(0.15));
  if (map.getLayer("route-names")) map.setPaintProperty("route-names", "text-opacity", dim(0));
  map.setFilter("stop-selected", ["all", ["==", ["get", "id"], view()?.stop?.id ?? ""], shown]);
  document.body.dataset.color = colorBy;
}

const covered = () => phone.matches ? Math.min($("panel").offsetHeight, innerHeight * 0.6) : 0;
const padding = () => phone.matches ? {top: 72, right: 24, bottom: covered() + 24, left: 24} : {top: 48, right: 64, bottom: 48, left: 48};
function fit(points) {
  const b = new maplibregl.LngLatBounds();
  points.forEach(p => b.extend(p));
  map.fitBounds(b, {padding: padding(), maxZoom: 15, duration: calm.matches ? 0 : UI_MS});
}
// On a phone, move the map if the panel is over the thing just chosen.
function uncover(lngLat, zoom = 0, side = 24) {
  const p = map.project(lngLat), box = map.getContainer(), bottom = box.clientHeight - covered();
  if (map.getZoom() >= zoom && p.x > side && p.x < box.clientWidth - side && p.y > 80 && p.y < bottom - 64) return;
  map.easeTo({center: lngLat, zoom: Math.max(map.getZoom(), zoom && zoom + 1), offset: [0, -covered() / 2], duration: calm.matches ? 0 : UI_MS});
}

// ---- buses ----
// A shuttle seen from the side, facing right: passenger box, lower cab, windows and wheels.
const BODY = "M-19-12H7a2 2 0 0 1 2 2V-8H12L16-1 19 0a2 2 0 0 1 2 2V7H-20V-11a1 1 0 0 1 1-1Z";

function makeEntry(id, route, bus) {
  const button = el("button", {type: "button", className: "bus"}), color = route ? route.color : "#6b7280";
  // Fixed markup; colors come from the GTFS and are checked when routes load.
  button.innerHTML = `<svg viewBox="-30 -30 60 60" aria-hidden="true">
    <path class="turn" d="M0-30 5.500-21.500H-5.500Z" fill="#16181b" stroke="#fff" stroke-width="2" paint-order="stroke"/>
    <g class="side"><path class="outline" d="${BODY}" stroke-linejoin="round"/>
      <path d="${BODY}" fill="${color}" stroke="#fff" stroke-width="2.500" stroke-linejoin="round" paint-order="stroke"/>
      <path d="M-17-9.500h5v6h-5ZM-10.500-9.500h5v6h-5ZM-4-9.500h5v6h-5ZM2.500-9.500h4.500v6h-4.500ZM9.500-5.500h1.300l2.700 4.500h-4Z" fill="#f4f7f9"/>
      <path d="M-20 1.500H8V3H-20Z" fill="#fff" opacity="0.850"/>
      <path d="M18.500 2.500H21V5h-2.500Z" fill="#fff"/>
      <path class="rear" d="M-23-3h3.500v6H-23Z" fill="#d3121f" stroke="#fff"/>
      <g fill="#16181b" stroke="#fff"><circle cx="-12" cy="7.500" r="4"/><circle cx="13.500" cy="7.500" r="4"/></g>
      <g fill="#c9ced3"><circle cx="-12" cy="7.500" r="1.400"/><circle cx="13.500" cy="7.500" r="1.400"/></g></g></svg><span class="label"><i>${route ? route.name.replace(/[^\w -]/g, "").replace(/ Line$/, "") : "Unknown route"}</i><b></b></span>`;
  const entry = {id, route, bus, button, turn: button.querySelector(".turn"), side: button.querySelector(".side"), label: button.querySelector(".label"), speed: button.querySelector(".label b"),
    name: route ? route.name.replace(/ Line$/, "") : "Unknown route", shown: false, faded: bus.faded,
    marker: new maplibregl.Marker({element: button, subpixelPositioning: true})};
  button.onclick = e => { e.stopPropagation(); open({bus: entry}); };
  return entry;
}
const mphOf = bus => bus.speed === null || bus.unsure ? null : Math.max(0, Math.round(bus.speed * MPH));

function drawEntry(entry, t, running) {
  const {bus, marker, button} = entry;
  if (running) {
    const pos = bus.advance(t);
    marker.setLngLat(toLonLat(pos.x, pos.y));
    entry.turn.style.display = pos.heading === null ? "none" : "";
    if (pos.heading !== null) entry.turn.setAttribute("transform", `rotate(${pos.heading.toFixed(1)})`);
    // Face left or right, but don't flip back and forth on streets that run nearly north-south.
    const east = Math.sin((pos.heading ?? 90) * Math.PI / 180), flip = Math.abs(east) > 0.25 ? east < 0 : entry.flip ?? east < 0;
    if (flip !== entry.flip) entry.side.setAttribute("transform", `scale(${(entry.flip = flip) ? -1 : 1} 1)`);
    const mph = mphOf(bus), old = mode === "live" && t - bus.time > STALE_S;
    // With no current estimate, show the last speed the bus reported, in gray.
    const last = bus.reported === null || bus.reported === undefined ? "No speed" : `Last ${Math.round(bus.reported * MPH)} mph`;
    const text = old ? age(t - bus.time) : mph === null ? last : `${bus.braking ? "Braking " : ""}${mph} mph`;
    if (text !== entry.text) {
      entry.text = text;
      entry.speed.textContent = text;
      button.setAttribute("aria-label", `${route(entry)} bus, ${text}`);
      const [, color, , ink] = SPEEDS.findLast(([from]) => (mph ?? 0) >= from);
      entry.label.style.cssText = old || mph === null ? "" : bus.braking ? "background:#16181b;color:#fff" : `background:${color};color:${ink}`;
    }
    if (bus.braking !== entry.braking) button.classList.toggle("braking", entry.braking = bus.braking);
    if (bus.faded !== entry.faded) { // moved a long way: appear there instead of sliding across town
      entry.faded = bus.faded;
      if (!calm.matches) button.querySelector("svg").animate([{opacity: 0}, {opacity: 1}], UI_MS);
    }
    const focus = focusKey(), level = focus && entry.route?.key !== focus ? 0.25 : old ? 0.6 : 1;
    if (level !== entry.level) {
      marker.setOpacity(String(entry.level = level), String(level));
      button.classList.toggle("faded", level === 0.25);
    }
    const chosen = view()?.bus === entry;
    if (chosen !== entry.chosen) button.classList.toggle("selected", entry.chosen = chosen);
  }
  const visible = running && !hidden.has(entry.route?.key);
  if (visible !== entry.shown) {
    visible ? marker.addTo(map) : marker.remove();
    entry.shown = visible;
    if (!visible && trail.some(v => v.bus === entry)) home();
  }
}
const route = entry => entry.route ? entry.route.name : "Unknown route";

// Put each speed label on whichever side of its bus is free, staying put while it can.
function placeLabels() {
  const zoomed = map.getZoom() >= TICK_ZOOM, bw = zoomed ? 25 : 20, bh = zoomed ? 18 : 14, reach = zoomed ? 34 : 27;
  const size = map.getContainer(), wide = size.clientWidth, high = size.clientHeight - covered();
  const list = entries().filter(e => e.shown && e.level !== 0.25).map(e => ({e, p: map.project(e.marker.getLngLat()), w: e.label.offsetWidth / 2 + 2}))
    .sort((a, b) => !!b.e.chosen - !!a.e.chosen || a.p.y - b.p.y);
  const taken = list.map(({e, p}) => ({e, l: p.x - bw, r: p.x + bw, t: p.y - bh, b: p.y + bh}));
  for (const {e, p, w} of list) {
    const box = side => {
      const x = p.x + (side === "right" ? bw + 8 + w : side === "left" ? -bw - 8 - w : 0), y = p.y + (side === "below" ? reach + 9 : side === "above" ? -reach - 9 : 0);
      return {e, l: x - w, r: x + w, t: y - 10, b: y + 10};
    };
    const cost = side => {
      const a = box(side);
      let n = side === e.sideOfLabel ? -0.5 : 0;
      if (a.l < 0 || a.r > wide || a.t < 0 || a.b > high) n += 3;
      for (const o of taken) if (o.e !== e && a.l < o.r && a.r > o.l && a.t < o.b && a.b > o.t) n++;
      return n;
    };
    const best = ["below", "above", "right", "left"].map(side => ({side, n: cost(side)})).sort((a, b) => a.n - b.n)[0].side;
    if (best !== e.sideOfLabel) e.label.dataset.side = e.sideOfLabel = best;
    taken.push(box(best));
  }
}

let brakeKey = "";
function drawBraking() {
  const focus = focusKey();
  const marks = entries().filter(e => e.shown && e.bus.brake && (!focus || e.route.key === focus)).map(e => ({e, ...e.bus.brake}));
  const key = marks.map(m => `${m.e.id}:${m.from.toFixed(0)}:${m.to.toFixed(0)}`).join();
  if (key === brakeKey) return;
  brakeKey = key;
  map.getSource("braking").setData(collection(marks.map(m => {
    const {path} = m.e.route, length = ((m.to - m.from) % path.len + path.len) % path.len;
    return length > 0.5 && length < 400 && {type: "Feature", properties: {}, geometry: {type: "LineString", coordinates: slice(path, m.from, m.from + length)}};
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
    if (sim.t > hours.end) { sim.t = hours.start; placeSimulated(); }
  }
  for (const e of simulated) {
    const running = e.bus.running(sim.t);
    if (running && !e.shown) e.bus.place(sim.t);
    drawEntry(e, sim.t, running);
  }
}

// ---- modes and feed ----
function setMode(next) {
  if (next === mode) return;
  if (trail.some(v => v.bus)) home();
  for (const e of entries()) { e.marker.remove(); e.shown = false; }
  mode = next;
  $("mode-live").setAttribute("aria-pressed", String(mode === "live"));
  $("mode-sim").setAttribute("aria-pressed", String(mode === "sim"));
  $("player").hidden = mode === "live";
  if (mode === "sim") {
    if (!simulated.length)
      for (const r of routes.values())
        assignVehicles(r.trip).forEach((starts, i) => simulated.push(makeEntry(`${r.key}-${i}`, r, new SimulatedBus(r.path, r.features, r.trip, starts))));
    const t = secondsToday();
    sim.t = t > hours.start + 1800 && t < hours.end - 3600 ? t : 8 * 3600;
    placeSimulated();
  } else {
    for (const e of live.values()) e.bus.catchUp(now());
    poll();
  }
  frame(0);
  render();
  refresh();
}
function placeSimulated() {
  for (const e of simulated) if (e.bus.running(sim.t)) e.bus.place(sim.t);
  drawPlayer();
}
function drawPlayer() {
  setText($("play"), sim.playing ? "Pause" : "Play");
  $("time").value = sim.t;
  $("time").setAttribute("aria-valuetext", clock(sim.t));
  setText($("clock"), clock(sim.t));
}

let pollTimer;
async function poll() {
  clearTimeout(pollTimer);
  if (mode !== "live") return;
  try {
    const data = await getJSON("api/buses");
    clockOffset = data.now - Date.now() / 1000;
    services = data.services;
    nextService = data.next_service;
    $("recording").hidden = !data.recording;
    let added = false;
    for (const b of data.buses) {
      if (!live.has(b.id)) {
        const r = routes.get(b.route) || null;
        live.set(b.id, makeEntry(b.id, r, new LiveBus(r && r.path, r ? r.features : [])));
        added = true;
      }
      live.get(b.id).bus.report(b, now());
    }
    problem = data.error ? {title: "Live positions unavailable", text: data.error} : null;
    if (added && view()?.route) render();
  } catch (e) {
    console.error(e);
    problem = {title: "Map server not responding", text: "Check that app.py is still running."};
  }
  if (mode === "live") refresh();
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, POLL_MS);
}

// ---- panel ----
const latest = key => Math.max(-Infinity, ...[...live.values()].filter(e => !key || e.route?.key === key).map(e => e.bus.time));
const count = key => entries().filter(e => e.shown && e.route?.key === key).length;

function notice() {
  if (mode === "sim") return null;
  if (problem) return {kind: "error", title: problem.title, text: problem.text + (live.size ? " Showing the last known positions." : "")};
  if (!services) return null;
  const t = secondsToday(), next = nextService ? `Next service: ${dayName(nextService)}.` : "The saved schedule has ended.";
  if (!services.length) return {kind: "info", title: "No service today", text: next};
  if (t > hours.end) return {kind: "info", title: "Service has ended for today", text: next};
  if (t < hours.start) return {kind: "info", title: "Service has not started", text: `First bus: ${clock(hours.start)}, scheduled.`};
  if (!live.size) return {kind: "stale", title: "No buses reporting", text: "No positions in the last 10 minutes. Scheduled times still apply."};
  if (now() - latest() > STALE_S) return {kind: "stale", title: "Positions may be out of date", text: `Last report ${age(now() - latest())}.`};
  return null;
}

function routeStatus(key) {
  if (mode === "sim") return count(key) ? [buses(count(key)), "Simulated"] : ["No bus", "At this time"];
  if (!services) return problem ? ["Unavailable", ""] : ["Loading", ""];
  if (count(key)) return [buses(count(key)), age(now() - latest(key))];
  return services.length ? ["No bus", "Reporting"] : ["No service", "Today"];
}

function refresh() {
  if (!routes.size) return;
  const n = notice(), box = $("notice");
  box.hidden = !n;
  if (n) {
    box.dataset.kind = n.kind;
    if (box.dataset.title !== n.title) {
      box.dataset.title = n.title;
      box.replaceChildren(el("strong", {textContent: n.title}), el("p"));
    }
    setText(box.querySelector("p"), n.text);
  } else delete box.dataset.title;

  const shown = entries().filter(e => e.shown).length;
  setText($("status"), mode === "sim" ? "Simulated from the timetable. Not real buses."
    : shown ? `${buses(shown)} reporting. Movement is estimated.` : services || problem ? "No live positions" : "Loading live positions");
  for (const r of routes.values()) {
    const [a, b] = hidden.has(r.key) ? ["Hidden", ""] : routeStatus(r.key);
    setText(r.status[0], a);
    setText(r.status[1], b);
  }
  if (mode === "sim") drawPlayer();
  refreshView();
}

function drawHome() {
  $("routes").replaceChildren(...[...routes.values()].map(r => {
    const box = el("input", {type: "checkbox", checked: true});
    box.setAttribute("aria-label", `Show ${r.name} on the map`);
    r.status = [el("span", {className: "end"}), el("small", {className: "end"})];
    const row = paint(el("button", {type: "button", className: "row"}, el("b", {textContent: r.name}), r.status[0],
      el("small", {textContent: r.long_name}), r.status[1]), r.color);
    row.onclick = () => { open({route: r}); fit(r.shape); };
    const li = el("li", {}, el("label", {}, box), row);
    box.onchange = () => {
      box.checked ? hidden.delete(r.key) : hidden.add(r.key);
      li.classList.toggle("off", !box.checked);
      drawMap();
      drawSpeeds();
      frame(0);
      refresh();
    };
    r.show = () => { if (!box.checked) box.click(); };
    return li;
  }));
  $("routes").removeAttribute("aria-busy");
  $("options").hidden = false;
  $("legend").replaceChildren(...SPEEDS.map(([, color, label]) => {
    const i = el("i");
    i.style.setProperty("--speed", color);
    return el("li", {}, i, label);
  }), );
  $("legend").setAttribute("aria-label", "Miles per hour");
  $("slowest").className = "list";
  $("band").append(...BANDS.map(([value, textContent]) => el("option", {value, textContent})));
  $("band").onchange = () => { band = $("band").value; drawSpeeds(); };
  for (const by of ["route", "speed"]) $(`by-${by}`).onclick = () => {
    colorBy = by;
    for (const k of ["route", "speed"]) $(`by-${k}`).setAttribute("aria-pressed", String(k === by));
    $("speeds").hidden = $("speed-key").hidden = by !== "speed";
    drawMap();
  };
  for (const id of ["stop-signs", "signals"])
    $(`show-${id}`).onchange = e => map.setLayoutProperty(id, "visibility", e.target.checked ? "visible" : "none");
  $("mode-live").onclick = () => setMode("live");
  $("mode-sim").onclick = () => setMode("sim");
  $("play").onclick = () => { sim.playing = !sim.playing; drawPlayer(); };
  $("rate").onchange = () => { sim.rate = Number($("rate").value); };
  $("time").oninput = () => { sim.t = Number($("time").value); placeSimulated(); };
  $("back").onclick = back;
  addEventListener("keydown", e => { if (e.key === "Escape" && view()) back(); });
}

let following = false; // keep a chosen bus in view until the map is dragged
function open(next) {
  const v = view();
  if (v && Object.keys(next).every(k => v[k] === next[k])) return;
  if (next.route && v?.route) trail.pop();
  if (trail.length > 5) trail.splice(1, 1);
  trail.push(next);
  (next.route ?? next.bus?.route ?? next.segment?.route)?.show();
  if (phone.matches && sheet.at === "low") sheet.go("half");
  render(true);
  if (next.stop) uncover([next.stop.lon, next.stop.lat], TICK_ZOOM);
  following = !!next.bus;
  if (next.bus) uncover(next.bus.marker.getLngLat(), TICK_ZOOM + 1);
}
function back() { trail.pop(); render(true); }
function home() { if (trail.length) { trail.length = 0; render(); } }

let homeScroll = 0;
function render(moveFocus = false) {
  const v = view(), inPanel = $("body").contains(document.activeElement), wasHome = !$("home").hidden;
  if (wasHome) homeScroll = $("body").scrollTop;
  $("home").hidden = !!v;
  $("view").hidden = !v;
  $("details").replaceChildren(...(!v ? [] : v.route ? routeView(v.route) : v.stop ? stopView(v.stop) : v.bus ? busView(v.bus) : segmentView(v.segment)));
  $("body").scrollTop = v ? 0 : homeScroll;
  drawMap();
  refresh();
  if (moveFocus && inPanel) (v ? $("back") : $("routes").querySelector(".row")).focus({preventScroll: true});
}

const heading = (name, color, sub) => {
  const block = paint(el("div", {className: "block"}, el("h2", {className: "name", textContent: name}), el("p", {textContent: sub ?? ""})), color);
  block.firstChild.style.margin = "0";
  return block;
};

function routeView(r) {
  const running = entries().filter(e => e.route === r && (mode === "live" || e.bus.running(sim.t)));
  return [heading(r.name, r.color, r.long_name),
    el("h2", {textContent: "Buses"}),
    running.length ? el("ul", {className: "list"}, ...running.map((e, i) => {
      const b = paint(el("button", {type: "button"}, el("span", {textContent: `Bus ${i + 1}`}), el("span")), r.color);
      b.dataset.bus = e.id;
      b.onclick = () => open({bus: e});
      return el("li", {}, b);
    })) : el("p", {className: "note", textContent: mode === "live" ? "No bus reporting on this route." : "No bus at this time."}),
    el("h2", {textContent: "Stops"}),
    el("ol", {className: "list"}, ...r.calls.map(c => {
      const b = el("button", {type: "button", className: "stop"}, el("span", {textContent: stops.get(c.id).name}), el("span"));
      b.dataset.stop = c.id;
      b.onclick = () => open({stop: stops.get(c.id)});
      return el("li", {}, b);
    })),
    el("p", {className: "note", textContent: "Times shown are the next scheduled bus."})];
}

function stopView(stop) {
  const title = el("h2", {className: "name", textContent: stop.name});
  title.style.margin = "8px 0 0";
  const keys = Object.keys(stop.times);
  return [title, ...keys.map(key => {
    const r = routes.get(key), all = [...new Set(Object.values(stop.times[key]).flat())].sort((a, b) => a - b);
    const block = paint(el("section", {className: "block"}, el("h3", {textContent: r.name}), el("p", {className: "what"}),
      el("p", {className: "when"}), el("p", {className: "then"}), el("p", {className: "note reported"}),
      el("details", {}, el("summary", {textContent: "All scheduled times"}), el("ul", {className: "times"}, ...all.map(s => el("li", {textContent: clock(s)}))))), r.color);
    block.dataset.key = key;
    return block;
  }), ...(keys.length ? [] : [el("p", {textContent: "No scheduled times for this stop."})])];
}

const busView = e => [heading(route(e), e.route ? e.route.color : "#6b7280", e.route?.long_name),
  el("table", {}, el("tbody", {}, ...["Speed", "Status", "Updated", "Last reported speed"].filter((_, i) => mode === "live" || i < 2).map(name =>
    el("tr", {}, el("th", {scope: "row", textContent: name}), el("td"))))),
  el("p", {className: "note", textContent: mode === "live"
    ? "Speed and status are estimated between reports. Red lights are modeled, not real."
    : "Simulated from the timetable. Red lights are modeled, not real."})];

function segmentView(s) {
  const {mph, actual} = speedOf(s), others = segments.filter(o => o.route === s.route);
  const mean = key => others.reduce((n, o) => n + o[key] * o.miles, 0) / others.reduce((n, o) => n + o.miles, 0);
  const row = (name, key) => el("tr", {}, el("th", {scope: "row", textContent: name}), el("td", {textContent: s[key].toFixed(1)}), el("td", {textContent: mean(key).toFixed(1)}));
  return [heading(`${mph.toFixed(1)} mph`, s.route.color, `${s.route.name}, ${between(s)}`),
    el("p", {textContent: actual ? "Measured average, stops included." : `Scheduled, not actual. ${s.miles} miles in ${s.minutes} minutes, stops included.`, style: "margin-top:16px"}),
    el("table", {}, el("thead", {}, el("tr", {}, ...["Per mile", "Here", "Route"].map(textContent => el("th", {scope: "col", textContent})))),
      el("tbody", {}, row("Traffic signals", "signals_per_mile"), row("Stop signs", "signs_per_mile"), row("Bus stops", "stops_per_mile"))),
    el("p", {className: "note", textContent: "A clue, not proof. Traffic and boarding also slow buses, and a sign may not apply to the bus's direction."
      + (s.unclear ? ` Counts include ${s.unclear} with no clear direction.` : "")})];
}

function coming(stop, key) {
  const by = stop.times[key] ?? {}, t = mode === "live" ? secondsToday() : sim.t;
  const today = (mode === "live" ? (services ?? []).flatMap(s => by[s] || []) : Object.values(by).flat()).sort((a, b) => a - b);
  return {t, today, next: today.filter(s => s >= t)};
}

function refreshView() {
  const v = view();
  if (!v) return;
  if (v.stop) {
    for (const block of $("details").querySelectorAll("[data-key]")) {
      const {key} = block.dataset, {t, today, next} = coming(v.stop, key), wait = Math.ceil((next[0] - t) / 60);
      setText(block.querySelector(".what"), next.length ? "Next scheduled bus" : "Scheduled");
      setText(block.querySelector(".when"), next.length ? clock(next[0]) + (wait <= 60 ? `, in ${wait} min` : "")
        : mode === "live" && !services ? "Loading" : today.length ? "No more buses today" : "No service today");
      setText(block.querySelector(".then"), next.length > 1 ? `Then ${next.slice(1, 3).map(clock).join(" and ")}` : "");
      setText(block.querySelector(".reported"), mode === "sim" ? "Simulated time" : latest(key) > 0
        ? `${routes.get(key).name} positions updated ${age(now() - latest(key))}` : "No live positions for this route");
    }
  } else if (v.bus) {
    const {bus} = v.bus, mph = mphOf(bus), cells = $("details").querySelectorAll("td");
    const values = [mph === null ? "No estimate" : `${mph} mph, ${mode === "live" ? "estimated" : "simulated"}`,
      bus.speed === null ? "Off its usual route" : bus.unsure ? "Waiting for the next report" : bus.waiting ? WAITING[bus.waiting]
        : bus.brakingFor ? `Braking ${REASON[bus.brakingFor] ?? ""}`.trim() : mph < 1 ? "Stopped" : "Moving",
      mode === "live" && age(now() - bus.time), mode === "live" && (bus.reported === null ? "Not given" : `${Math.round(bus.reported * MPH)} mph`)];
    cells.forEach((c, i) => setText(c, values[i]));
  } else if (v.route) {
    for (const b of $("details").querySelectorAll("[data-bus]")) {
      const e = entries().find(e => e.id === b.dataset.bus), mph = e && mphOf(e.bus);
      setText(b.lastChild, !e ? "Gone" : [mph === null ? "No estimate" : `${mph} mph`, mode === "live" ? age(now() - e.bus.time) : "simulated"].join(", "));
    }
    for (const b of $("details").querySelectorAll("[data-stop]")) {
      const {next} = coming(stops.get(b.dataset.stop), v.route.key);
      setText(b.lastChild, next.length ? clock(next[0]) : "None today");
    }
  }
}

// ---- phone panel ----
const sheet = {
  at: "half",
  sizes: () => ({low: Math.min($("head").offsetHeight + 1, innerHeight * 0.5), half: innerHeight * 0.52, full: innerHeight - 64}),
  go(at) {
    this.at = at;
    $("panel").style.height = phone.matches ? `${this.sizes()[at]}px` : "";
    $("handle").setAttribute("aria-label", at === "full" ? "Make panel smaller" : "Make panel larger");
  },
};
function setUpSheet() {
  const panel = $("panel"), head = $("head");
  let drag = null;
  head.addEventListener("pointerdown", e => {
    if (!phone.matches || e.target.closest("button:not(#handle), input, select")) return;
    drag = {y: e.clientY, height: panel.offsetHeight, moved: 0, lastY: e.clientY, lastT: e.timeStamp, speed: 0};
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener("pointermove", e => {
    if (!drag) return;
    drag.moved = Math.max(drag.moved, Math.abs(e.clientY - drag.y));
    drag.speed = (drag.lastY - e.clientY) / Math.max(1, e.timeStamp - drag.lastT);
    drag.lastY = e.clientY;
    drag.lastT = e.timeStamp;
    if (drag.moved < 5) return;
    panel.classList.add("dragging");
    const {low, full} = sheet.sizes();
    panel.style.height = `${Math.max(low, Math.min(full, drag.height + drag.y - e.clientY))}px`;
  });
  const end = () => {
    if (!drag) return;
    const {moved, speed} = drag;
    drag = null;
    panel.classList.remove("dragging");
    if (moved < 5) return;
    const aim = panel.offsetHeight + speed * 150; // a flick carries it further
    sheet.go(Object.entries(sheet.sizes()).sort((a, b) => Math.abs(a[1] - aim) - Math.abs(b[1] - aim))[0][0]);
    head.dataset.dragged = "1";
    setTimeout(() => delete head.dataset.dragged);
  };
  head.addEventListener("pointerup", end);
  head.addEventListener("pointercancel", end);
  $("handle").addEventListener("click", e => {
    if (!head.dataset.dragged) sheet.go({low: "half", half: "full", full: "low"}[sheet.at]);
  });
  // Pointer capture sends the tap to the header, so listen there as well.
  head.addEventListener("click", e => {
    if (e.target === head && !head.dataset.dragged && phone.matches && e.clientY - panel.getBoundingClientRect().top < 32)
      sheet.go({low: "half", half: "full", full: "low"}[sheet.at]);
  });
  const reset = () => sheet.go(sheet.at);
  addEventListener("resize", reset);
  new ResizeObserver(() => { if (!drag && sheet.at === "low") reset(); }).observe(head);
  reset();
}

// ---- start ----
async function start() {
  setUpSheet();
  const [network, found, style] = await Promise.all([getJSON("api/network"), getJSON("api/speeds"),
    getJSON(STYLE).catch(e => { console.error(e); return BLANK; })]);
  measured = found;
  signs = network.signs;
  for (const s of network.stops) stops.set(s.id, s);
  for (const r of network.routes) {
    if (!/^#[0-9a-f]{6}$/i.test(r.color)) r.color = "#666666";
    const seen = new Set(), path = buildPath(r.shape);
    const calls = r.trip.stops.map((id, i) => ({id, d: r.trip.along[i]})).filter((c, i, all) => i < all.length - 1 && !seen.has(c.id) && seen.add(c.id));
    const item = {...r, path, features: makeFeatures(r), calls};
    routes.set(r.key, item);
    r.segments.forEach((s, index) => segments.push({...s, index, route: item, id: segments.length, line: slice(path, s.start, s.end)}));
  }
  const trips = network.routes.map(r => r.trip);
  hours = {start: Math.min(...trips.map(t => t.starts[0])), end: Math.max(...trips.map(t => t.starts.at(-1) + t.seconds.at(-1)))};
  $("time").min = hours.start;
  $("time").max = hours.end;
  drawHome();
  refresh();

  const bounds = new maplibregl.LngLatBounds();
  network.routes.forEach(r => r.shape.forEach(p => bounds.extend(p)));
  map = new maplibregl.Map({container: "map", style, bounds, dragRotate: false, pitchWithRotate: false, maxPitch: 0, attributionControl: false,
    fadeDuration: calm.matches ? 0 : 160, fitBoundsOptions: {padding: padding()}});
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.AttributionControl({compact: phone.matches}), phone.matches ? "top-left" : "bottom-right");
  if (!phone.matches) map.addControl(new maplibregl.NavigationControl({showCompass: false}), "top-right");
  map.on("load", () => {
    addLayers();
    drawSpeeds();
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) for (const e of live.values()) e.bus.catchUp(now());
    });
    let last = performance.now(), slow = 0;
    const loop = t => {
      // With reduced motion, positions step once a second instead of gliding.
      if (!calm.matches || t - last >= 1000) {
        frame(Math.min((t - last) / 1000, calm.matches ? 1.5 : 0.25));
        last = t;
      }
      if (t - slow > 250) { 
        slow = t;
        drawBraking();
        refresh();
        placeLabels();
        if (following && view()?.bus && !map.isMoving()) uncover(view().bus.marker.getLngLat(), 0, 110);
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    poll();
  });
}
start().catch(e => {
  console.error(e);
  $("status").textContent = "Not loaded";
  $("home").hidden = true;
  const again = el("button", {type: "button", textContent: "Try again"});
  again.onclick = () => location.reload();
  $("notice").hidden = false;
  $("notice").dataset.kind = "error";
  $("notice").replaceChildren(el("strong", {textContent: "The map could not load"}), el("p", {textContent: "Check that app.py is running and that you are online."}), again);
});
