"""Segment speeds, signs along routes, and the optional recorder of actual speeds."""
import csv
import datetime as dt
import math
import threading
import time
from zoneinfo import ZoneInfo

TZ = ZoneInfo("America/Chicago")
M = 111320
KX = M * math.cos(math.radians(31.32))  # must match static/motion.js
MIN_SEGMENT_S = 300     # schedule times are whole minutes, so average over at least this
NEAR_M = 15             # a sign this close to the route line counts as on it
SAME_WAY = 40           # degrees between a sign's direction and the bus's
MIN_DAYS = 14           # days of recordings before measured speeds are used
MIN_SAMPLES = 10        # ...and passes needed for each segment and time band
BANDS = [("early", 0, 9), ("late-morning", 9, 12), ("afternoon", 12, 15), ("late", 15, 24)]


class Path:
    def __init__(self, lonlats):
        self.p = [(lon * KX, lat * M) for lon, lat in lonlats]
        self.cum = [0.0]
        for a, b in zip(self.p, self.p[1:]):
            self.cum.append(self.cum[-1] + math.dist(a, b))
        self.length = self.cum[-1]

    def passes(self, lon, lat, reach):
        """Each time the route comes within reach of a point: (distance along, offset, heading)."""
        x, y = lon * KX, lat * M
        found, best = [], None
        for i, (a, b) in enumerate(zip(self.p, self.p[1:])):
            dx, dy = b[0] - a[0], b[1] - a[1]
            l2 = dx * dx + dy * dy
            if not l2:
                continue
            t = max(0, min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2))
            off = math.hypot(x - a[0] - t * dx, y - a[1] - t * dy)
            if off <= reach:
                if best is None or off < best[1]:
                    best = (self.cum[i] + t * math.sqrt(l2), off, math.degrees(math.atan2(dx, dy)) % 360)
            elif best:
                found.append(best)
                best = None
        if best:
            found.append(best)
        return found

    def gap(self, a, b):
        g = b - a
        return g - round(g / self.length) * self.length


def turn(a, b):
    return abs((a - b + 540) % 360 - 180)


def place_stops(path, coords, seconds):
    """Distance along the route of each visit, in order, choosing between repeat passes."""
    total = (seconds[-1] - seconds[0]) or 1
    options = []
    for i, (lon, lat) in enumerate(coords):
        if i == 0:
            options.append([(0.0, 0.0)])
            continue
        if i == len(coords) - 1 and coords[i] == coords[0]:
            options.append([(path.length, 0.0)])
            continue
        found = path.passes(lon, lat, 60) or [min(path.passes(lon, lat, math.inf), key=lambda f: f[1])]
        due = (seconds[i] - seconds[0]) / total
        options.append([(d, off + 300 * abs(d / path.length - due)) for d, off, _ in found])
    # Cheapest choice that never goes backward (heavily penalised rather than forbidden).
    best = [[(cost, None) for _, cost in options[0]]]
    for i in range(1, len(options)):
        row = []
        for d, cost in options[i]:
            row.append(min((best[-1][k][0] + cost + (0 if d > p else 1000 + p - d), k)
                           for k, (p, _) in enumerate(options[i - 1])))
        best.append(row)
    k = min(range(len(best[-1])), key=lambda j: best[-1][j][0])
    chosen = []
    for i in range(len(options) - 1, -1, -1):
        chosen.append(options[i][k][0])
        k = best[i][k][1]
    chosen.reverse()
    for i in range(1, len(chosen)):
        chosen[i] = max(chosen[i], chosen[i - 1])
    return chosen


def signs_on(path, signs):
    """Signs the bus meets on this route. Ones that clearly face other traffic are dropped."""
    found = []
    for kind, items in (("sign", signs["stop_signs"]), ("signal", signs["signals"])):
        rows = []
        for s in items:
            for d, _, heading in path.passes(s["lon"], s["lat"], NEAR_M):
                ways = s["headings"]
                if ways and min(turn(heading, w) for w in ways) > SAME_WAY:
                    continue
                clear = len(ways) == 1 or (not ways and s.get("clear", True))
                rows.append({"d": round(d, 1), "kind": kind, "clear": clear,
                             "junction": s.get("junction"), "heading": round(heading)})
        rows.sort(key=lambda r: r["d"])
        merged = []
        for r in rows:  # several map points often describe one stop line or one set of lights
            last = merged[-1] if merged else None
            reach = 60 if kind == "signal" else 25
            if last and r["d"] - last["d"] < reach and r["junction"] == last["junction"]:
                last["clear"] = last["clear"] or r["clear"]
            else:
                merged.append(r)
        found += merged
    return sorted(found, key=lambda r: r["d"])


def segments(visits, seconds, names, signs):
    """Join hops until each stretch is long enough for whole-minute times to mean something."""
    cuts = [0]
    for i in range(1, len(visits)):
        if seconds[i] - seconds[cuts[-1]] >= MIN_SEGMENT_S:
            cuts.append(i)
    if cuts[-1] != len(visits) - 1:
        if len(cuts) > 1:
            cuts.pop()
        cuts.append(len(visits) - 1)
    out = []
    for a, b in zip(cuts, cuts[1:]):
        start, end = visits[a], visits[b]
        miles = (end - start) / 1609.34
        inside = [s for s in signs if start <= s["d"] < end]
        per = lambda n: round(n / miles, 1) if miles else 0
        out.append({
            "start": round(start, 1), "end": round(end, 1), "from": names[a], "to": names[b],
            "miles": round(miles, 2), "minutes": (seconds[b] - seconds[a]) / 60,
            "scheduled_mph": round(miles / ((seconds[b] - seconds[a]) / 3600), 1),
            "signals_per_mile": per(sum(s["kind"] == "signal" for s in inside)),
            "signs_per_mile": per(sum(s["kind"] == "sign" for s in inside)),
            "stops_per_mile": per(b - a), "unclear": sum(not s["clear"] for s in inside),
        })
    return out


# ---------------------------------------------------------------- recorder

FIELDS = ["time", "bus", "route", "lon", "lat", "speed", "course", "along"]


class Recorder:
    """Saves positions the app has already fetched. Only created when recording is switched on."""

    def __init__(self, file, paths):
        self.file, self.paths = file, paths
        self.last = {}
        self.lock = threading.Lock()

    def add(self, buses):
        with self.lock:
            rows = []
            for b in buses:
                old = self.last.get(b["id"])
                if b["route"] not in self.paths or (old and b["time"] <= old["time"]):
                    continue
                along = locate(self.paths[b["route"]], b, old)
                self.last[b["id"]] = {"time": b["time"], "along": along}
                rows.append([round(b["time"], 1), b["id"], b["route"], b["lon"], b["lat"],
                             b["speed"], b["course"], "" if along is None else round(along, 1)])
            if not rows:
                return
            self.file.parent.mkdir(parents=True, exist_ok=True)
            new = not self.file.exists()
            with self.file.open("a", newline="") as f:
                w = csv.writer(f)
                if new:
                    w.writerow(FIELDS)
                w.writerows(rows)


def locate(path, bus, old):
    best = None
    for d, off, heading in path.passes(bus["lon"], bus["lat"], 80):
        score = off
        if (bus["speed"] or 0) > 1 and bus["course"] is not None:
            score += turn(bus["course"], heading) * 0.6
        if old and old["along"] is not None:
            score += min(abs(path.gap(old["along"], d)), 1500) * 0.02
        if best is None or score < best[0]:
            best = (score, d)
    return best and best[1]


def measured(file, routes, paths):
    """Average recorded speed for each route, segment and time band."""
    if not file.exists():
        return {"days": 0, "needed": MIN_DAYS, "ready": False, "routes": {}}
    totals, days, last = {}, set(), {}
    segs = {r["key"]: r["segments"] for r in routes}
    with file.open(newline="") as f:
        for row in csv.DictReader(f):
            try:
                t = float(row["time"])
                d = float(row["along"]) if row["along"] else None
            except (TypeError, ValueError):
                continue  # a half-written line
            key = row["route"]
            if key not in segs:
                continue
            when = dt.datetime.fromtimestamp(t, TZ)
            days.add(when.date())
            old = last.get(row["bus"])
            last[row["bus"]] = (t, d)
            if not old or d is None or old[1] is None or not 0 < t - old[0] <= 180:
                continue
            path, seconds = paths[key], t - old[0]
            moved = path.gap(old[1], d)
            if moved < -30 or moved > 30 * seconds:
                continue
            ends = [min(x, path.length - x) for x in (old[1], d)]
            if moved < 30 and max(ends) < 80:
                continue  # waiting at the end of the line
            moved = max(0, moved)
            band = next(n for n, a, b in BANDS if a <= when.hour < b)
            for i, s in enumerate(segs[key]):
                share = 0
                for lap in (0, path.length):
                    lo, hi = max(old[1], s["start"] + lap), min(old[1] + moved, s["end"] + lap)
                    if hi > lo:
                        share += hi - lo
                    elif moved == 0 and s["start"] + lap <= old[1] < s["end"] + lap:
                        share = None
                        break
                if share == 0:
                    continue
                part = seconds if share is None else seconds * share / moved
                for name in ("all", band):
                    c = totals.setdefault((key, i, name), [0, 0, set()])
                    c[0] += share or 0
                    c[1] += part
                    c[2].add((row["bus"], int(t // 900)))  # one pass is counted once
    out = {}
    if len(days) >= MIN_DAYS:
        for (key, i, name), (metres, seconds, seen) in totals.items():
            if len(seen) >= MIN_SAMPLES and seconds:
                out.setdefault(key, {}).setdefault(name, {})[i] = round(metres / seconds * 2.23694, 1)
    return {"days": len(days), "needed": MIN_DAYS, "ready": bool(out), "routes": out}


class MeasuredSpeeds:
    """Works the averages out at most once an hour."""

    def __init__(self, file, routes, paths):
        self.args, self.lock, self.at, self.value = (file, routes, paths), threading.Lock(), None, None

    def get(self):
        with self.lock:
            if self.at is None or time.monotonic() - self.at > 3600:
                self.value, self.at = measured(*self.args), time.monotonic()
            return self.value
