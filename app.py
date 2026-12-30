#!/usr/bin/env python3
"""Unofficial live bus map for Hub City Transit. Local use only.

Run:  python3 app.py        then open http://localhost:8000
Recording of actual speeds is off. HCT_RECORD=1 turns it on; get the city's approval first.
"""
import csv
import datetime as dt
import io
import json
import math
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import speeds

HERE = Path(__file__).resolve().parent
GTFS = HERE / "data" / "hct-gtfs.zip"
SIGNS = HERE / "data" / "road-signs.json"
PHOTOS = HERE / "static" / "stops"
PHOTO_LIST = HERE / "data" / "stop-photos.json"
RECORDING = HERE / "data" / "recorded-positions.csv"
TZ = speeds.TZ

# Layer 1 (latest positions) only. The Tracks layer holds history: never query it.
FEED = (
    "https://utility.arcgis.com/usrsvcs/servers/b02066689d504f5f9428029f7268e060"
    "/rest/services/Hosted/8bd5047cc5bf4195887cc5237cf0d3e0_Track_View/FeatureServer/1/query"
    "?where=1%3D1&outFields=full_name,location_timestamp,speed,course&outSR=4326&f=json"
)
MIN_INTERVAL_S = 10       # never ask the feed more often than this
RECORD_EVERY_S = 30      # how often the recorder looks at the shared cache
RECENT_S = 3 * 3600       # how long to remember reports for predictions, in memory only
MAX_AGE_S = 600           # hide positions older than this

# GTFS has pure green and yellow for these two, which vanish on a light map.
COLOR_OVERRIDES = {"green": "#119933", "gold": "#c9a200"}


# ---------------------------------------------------------------- GTFS

def _seconds(text):
    h, m, s = text.strip().split(":")
    return int(h) * 3600 + int(m) * 60 + int(s)


def _metres(a, b):
    return math.hypot((a[0] - b[0]) * speeds.KX, (a[1] - b[1]) * speeds.M)


def _off_line(p, a, b):
    kx = speeds.KX
    ax, ay = (a[0] - p[0]) * kx, (a[1] - p[1]) * 111320
    dx, dy = (b[0] - a[0]) * kx, (b[1] - a[1]) * 111320
    t = max(0, min(1, -(ax * dx + ay * dy) / ((dx * dx + dy * dy) or 1)))
    return math.hypot(ax + t * dx, ay + t * dy)


def trim_repeat(points):
    """Cut a shape that completes a loop and then repeats its start (Green does)."""
    if len(points) < 3 or _metres(points[0], points[-1]) < 60:
        return points
    total = sum(_metres(a, b) for a, b in zip(points, points[1:]))
    run = 0
    for i in range(1, len(points)):
        run += _metres(points[i - 1], points[i])
        if run > total / 2 and _metres(points[0], points[i]) < 3:
            tail = points[i:]
            if all(min(_off_line(p, a, b) for a, b in zip(points, points[1:i])) < 40 for p in tail):
                return points[: i + 1]
    return points


def load_gtfs(path, signs_file=SIGNS):
    signs = json.loads(signs_file.read_text())
    with zipfile.ZipFile(path) as z:
        names = set(z.namelist())

        def rows(name):
            if name not in names:
                return []
            with z.open(name) as f:
                return list(csv.DictReader(io.TextIOWrapper(f, "utf-8-sig")))

        shapes = {}
        for r in sorted(rows("shapes.txt"), key=lambda r: int(r["shape_pt_sequence"])):
            shapes.setdefault(r["shape_id"], []).append(
                [round(float(r["shape_pt_lon"]), 6), round(float(r["shape_pt_lat"]), 6)])
        routes_raw, trips = rows("routes.txt"), rows("trips.txt")
        stops_raw, calendar = rows("stops.txt"), rows("calendar.txt")
        exceptions, frequencies = rows("calendar_dates.txt"), rows("frequencies.txt")
        times = {}
        for r in sorted(rows("stop_times.txt"), key=lambda r: int(r["stop_sequence"])):
            times.setdefault(r["trip_id"], []).append(r)

    routes, key_of = [], {}
    for r in routes_raw:
        key = r["route_short_name"].split()[0].lower()
        key_of[r["route_id"]] = key
        # Use the shape that most trips run.
        used = [t["shape_id"] for t in trips if t["route_id"] == r["route_id"]]
        shape = trim_repeat(shapes[max(set(used), key=used.count)])
        if shape[0] != shape[-1]:
            shape = shape + [shape[0]]  # published loops stop a few metres short of closing
        routes.append({
            "key": key, "name": r["route_short_name"], "long_name": r["route_long_name"],
            "color": COLOR_OVERRIDES.get(key, "#" + (r["route_color"] or "666666")),
            "shape": shape,
        })

    where = {x["stop_id"]: (float(x["stop_lon"]), float(x["stop_lat"])) for x in stops_raw}
    called = {x["stop_id"]: x["stop_name"].strip() for x in stops_raw}
    by_key = {r["key"]: r for r in routes}

    repeats = {}
    for f in frequencies:
        repeats.setdefault(f["trip_id"], []).append(f)
    departures = {}  # stop -> route -> service -> {seconds}
    for t in trips:
        visits = times.get(t["trip_id"], [])
        if not visits:
            continue
        first = _seconds(visits[0]["departure_time"])
        starts = [first]
        if t["trip_id"] in repeats:
            starts = [s for f in repeats[t["trip_id"]]
                      for s in range(_seconds(f["start_time"]), _seconds(f["end_time"]),
                                     int(f["headway_secs"]))]
        route = by_key[key_of[t["route_id"]]]
        if "trip" not in route:  # every trip on a route has the same running times (tested)
            seconds = [_seconds(v["departure_time"] or v["arrival_time"]) - first for v in visits]
            path = speeds.Path(route["shape"])
            along = speeds.place_stops(path, [where[v["stop_id"]] for v in visits], seconds)
            route["signs"] = speeds.signs_on(path, signs)
            route["segments"] = speeds.segments(
                along, seconds, [called[v["stop_id"]] for v in visits], route["signs"])
            route["trip"] = {"along": [round(d, 1) for d in along], "seconds": seconds, "starts": [],
                             "stops": [v["stop_id"] for v in visits]}
        route["trip"]["starts"] = sorted(route["trip"]["starts"] + starts)
        # A loop's last visit is the arrival back at its first stop, not a departure.
        if visits[-1]["stop_id"] == visits[0]["stop_id"]:
            visits = visits[:-1]
        for v in visits:
            clock = v["departure_time"] or v["arrival_time"]
            if not clock:
                continue
            bucket = (departures.setdefault(v["stop_id"], {})
                      .setdefault(key_of[t["route_id"]], {})
                      .setdefault(t["service_id"], set()))
            bucket.update(s + _seconds(clock) - first for s in starts)

    stops = [{
        "id": s["stop_id"], "name": s["stop_name"].strip(),
        "lon": float(s["stop_lon"]), "lat": float(s["stop_lat"]),
        "times": {k: {sv: sorted(v) for sv, v in by.items()}
                  for k, by in departures.get(s["stop_id"], {}).items()},
    } for s in stops_raw]
    paths = [speeds.Path(r["shape"]) for r in routes]
    near = {k: [[s["lon"], s["lat"]] for s in signs[k]
                if any(p.passes(s["lon"], s["lat"], speeds.NEAR_M) for p in paths)]
            for k in ("stop_signs", "signals")}
    return {"routes": routes, "stops": stops, "signs": near}, calendar, exceptions


def services_on(day, calendar, exceptions):
    stamp, weekday = day.strftime("%Y%m%d"), day.strftime("%A").lower()
    active = {c["service_id"] for c in calendar
              if c[weekday] == "1" and c["start_date"] <= stamp <= c["end_date"]}
    for e in exceptions:
        if e["date"] == stamp:
            (active.add if e["exception_type"] == "1" else active.discard)(e["service_id"])
    return sorted(active)


def next_service(day, calendar, exceptions):
    """The next date after this one with any service, or None if the schedule runs out."""
    for n in range(1, 31):
        later = day + dt.timedelta(days=n)
        if services_on(later, calendar, exceptions):
            return later.isoformat()
    return None


# ---------------------------------------------------------------- live feed

class FeedError(Exception):
    def __init__(self, message, refused=False):
        super().__init__(message)
        self.refused = refused


def fetch_feed():
    try:
        with urllib.request.urlopen(FEED, timeout=10) as r:
            data = json.loads(r.read())
    except urllib.error.HTTPError as e:
        if e.code in (401, 403, 429):
            raise FeedError(f"The bus feed refused access (HTTP {e.code}).", True) from e
        raise FeedError(f"The bus feed returned an error (HTTP {e.code}).") from e
    except (OSError, ValueError) as e:
        raise FeedError("The bus feed could not be reached or sent an unreadable reply.") from e
    # ArcGIS often reports a refusal inside an HTTP 200 reply.
    if not isinstance(data, dict) or "error" in data:
        err = data.get("error") if isinstance(data, dict) else None
        code = err.get("code") if isinstance(err, dict) else None
        if code in (401, 403, 429, 498, 499):
            raise FeedError(f"The bus feed refused access (code {code}).", True)
        raise FeedError(f"The bus feed returned an error (code {code}).")
    if not isinstance(data.get("features"), list):
        raise FeedError("The bus feed sent an unexpected reply.")
    return data["features"]


def _number(value):
    return value if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0 else None


def parse_buses(features, route_keys):
    pattern = re.compile(r"\b(" + "|".join(map(re.escape, route_keys)) + r")\s*\d*\b", re.I)
    buses = []
    for f in features:
        a, g = f.get("attributes") or {}, f.get("geometry") or {}
        stamp, lon, lat = a.get("location_timestamp"), g.get("x"), g.get("y")
        if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in (stamp, lon, lat)):
            continue
        name = str(a.get("full_name") or "bus")
        match = pattern.search(name)
        buses.append({
            "id": name.lower(), "route": match.group(1).lower() if match else None,
            "lon": lon, "lat": lat, "time": stamp / 1000,
            "speed": _number(a.get("speed")), "course": _number(a.get("course")),
        })
    return buses


class FeedCache:
    """Shares one upstream request between every browser, failures included.

    If the feed refuses access, no more requests are made until the app is restarted.
    """

    def __init__(self, fetch, clock=time.monotonic):
        self._fetch, self._clock = fetch, clock
        self._lock = threading.Lock()
        self._next = -math.inf
        self._features, self._error = [], None

    def get(self):
        with self._lock:
            if self._clock() >= self._next:
                wait = MIN_INTERVAL_S
                try:
                    self._features, self._error = self._fetch(), None
                except FeedError as e:
                    self._error = str(e)
                    if e.refused:
                        wait = math.inf
                        self._error += " Requests have stopped. Restart app.py to try again."
                    print("Feed error:", e, file=sys.stderr)
                finally:
                    self._next = self._clock() + wait
            return self._features, self._error


class Recent:
    """The last few hours of reports, for arrival predictions. Never saved; gone when the app stops."""

    def __init__(self):
        self._lock, self._reports = threading.Lock(), {}

    def add(self, buses, now):
        with self._lock:
            for b in buses:
                self._reports[b["id"], b["time"]] = b
            self._reports = {k: b for k, b in self._reports.items() if now - b["time"] <= RECENT_S}

    def get(self):
        with self._lock:
            return sorted(self._reports.values(), key=lambda b: b["time"])


# ---------------------------------------------------------------- web server

def load_photos():
    """Details of saved stop photos, by stop id. Only photos that are really there."""
    if not PHOTO_LIST.exists():
        return {}
    return {k: v for k, v in json.loads(PHOTO_LIST.read_text()).items() if (PHOTOS / f"{k}.jpg").is_file()}


STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/motion.js": ("motion.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}


def make_handler(network, calendar, exceptions, cache, now=time.time, measured=None, recording=False, maps_key="", photos=None):
    photos = photos or {}
    photo_paths = {f"/stops/{k}.jpg": PHOTOS / f"{k}.jpg" for k in photos}  # nothing else is served
    network_body = json.dumps(network, separators=(",", ":")).encode()
    route_keys = [r["key"] for r in network["routes"]]
    recent = Recent()

    def live():
        features, error = cache.get()
        t = now()
        today = dt.datetime.fromtimestamp(t, TZ).date()
        buses = [b for b in parse_buses(features, route_keys) if t - b["time"] <= MAX_AGE_S]
        recent.add(buses, t)
        return json.dumps({"now": t, "recording": recording, "error": error, "buses": buses,
                           "next_service": next_service(today, calendar, exceptions),
                           "services": services_on(today, calendar, exceptions)}).encode()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            path = self.path.split("?")[0]
            if path == "/api/buses":
                self.reply(200, "application/json", live())
            elif path == "/api/recent":
                self.reply(200, "application/json", json.dumps(recent.get()).encode())
            elif path == "/api/network":
                self.reply(200, "application/json", network_body)
            elif path == "/api/config":
                self.reply(200, "application/json", json.dumps({"maps_key": maps_key, "photos": photos}).encode())
            elif path == "/api/speeds":
                found = measured.get() if measured else {"days": 0, "needed": speeds.MIN_DAYS,
                                                         "ready": False, "routes": {}}
                self.reply(200, "application/json", json.dumps(found).encode())
            elif path in photo_paths:
                self.reply(200, "image/jpeg", photo_paths[path].read_bytes())
            elif path in STATIC:
                name, kind = STATIC[path]
                self.reply(200, kind, (HERE / "static" / name).read_bytes())
            else:
                self.reply(404, "text/plain", b"Not found")

        def reply(self, code, kind, body):
            try:
                self.send_response(code)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass  # the browser went away

        def log_message(self, *args):
            pass

    return Handler


def record_forever(cache, recorder, route_keys, calendar, exceptions):
    while True:
        if services_on(dt.datetime.now(TZ).date(), calendar, exceptions):
            features, error = cache.get()
            if not error:
                try:
                    recorder.add(parse_buses(features, route_keys))
                except OSError as e:
                    print("Could not save positions:", e, file=sys.stderr)
        time.sleep(RECORD_EVERY_S)


def main():
    port = int(os.environ.get("PORT", 8000))
    network, calendar, exceptions = load_gtfs(GTFS)
    paths = {r["key"]: speeds.Path(r["shape"]) for r in network["routes"]}
    recording = os.environ.get("HCT_RECORD") == "1"
    cache = FeedCache(fetch_feed)
    handler = make_handler(network, calendar, exceptions, cache, recording=recording,
                           maps_key=os.environ.get("GOOGLE_MAPS_KEY", ""), photos=load_photos(),
                           measured=speeds.MeasuredSpeeds(RECORDING, network["routes"], paths))
    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), handler)
    except OSError as e:
        sys.exit(f"Could not use port {port} ({e.strerror}). Try: PORT=8001 python3 app.py")
    server.daemon_threads = True
    if recording:
        print(f"RECORDING bus positions to {RECORDING}", flush=True)
        threading.Thread(target=record_forever, daemon=True, args=(
            cache, speeds.Recorder(RECORDING, paths), list(paths), calendar, exceptions)).start()
    print(f"Unofficial Hub City Transit map: http://localhost:{port}  (Ctrl+C to stop)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print()


if __name__ == "__main__":
    main()
