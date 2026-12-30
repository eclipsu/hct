// Route geometry and bus movement. No map or page code here, so it can be tested alone.
// Everything a bus does between two reports is an estimate.

export const PREDICT_S = 150;  // never guess further ahead than this; reports are often 60 to 150 s apart
const FRESH_S = 10, OLD_S = PREDICT_S, SILENT_S = 180; // age of the last report, for the bus card
const SNAP_M = 80;             // farther than this from the route: show the raw position
const MOVING = 1;              // m/s; below this the reported course means little
const DRIFT_M = 100;           // smaller errors are absorbed by driving a little slower or faster
const FAR_M = 1200;            // beyond this, fade the bus out and in instead of driving it there

const ACCEL = 0.9, BRAKE = 0.9, HARDEST = 2.5;  // m/s²
const TOP = 18;                // m/s, about 40 mph
const ROLL = 6;                // m/s, passing a stop the real bus is known to be beyond
const LOOK = 200;              // metres ahead to look for places to stop
const DWELL = {stop: 8, sign: 3};
const STEP = 0.1;              // seconds

const CYCLE = 80, RED = 40;    // modeled signal timing, seconds

const M = 111320, KX = M * Math.cos(31.32 * Math.PI / 180); // must match speeds.py
export const toXY = (lon, lat) => [lon * KX, lat * M];
export const toLonLat = (x, y) => [x / KX, y / M];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function buildPath(lonlats) {
  const p = lonlats.map(([lon, lat]) => toXY(lon, lat)), cum = [0];
  for (let i = 1; i < p.length; i++)
    cum.push(cum[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
  return {p, cum, len: cum[cum.length - 1]};
}

export const wrap = (path, d) => ((d % path.len) + path.len) % path.len;

function indexAt(cum, d) {
  let lo = 1, hi = cum.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < d) lo = mid + 1; else hi = mid; }
  return lo;
}

export function pointAt(path, distance) {
  const d = wrap(path, distance), {p, cum} = path, i = indexAt(cum, d);
  const a = p[i - 1], b = p[i], t = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
  return {x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t,
    heading: (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180 / Math.PI + 360) % 360};
}

// The stretch of route between two distances, as [lon, lat] points.
export function slice(path, from, to) {
  const out = [pointAt(path, from)];
  const start = wrap(path, from), length = to - from;
  for (let i = indexAt(path.cum, start), lap = 0; ; i++) {
    if (i >= path.p.length) { i = 0; lap += path.len; }
    if (path.cum[i] + lap - start >= length) break;
    out.push({x: path.p[i][0], y: path.p[i][1]});
  }
  out.push(pointAt(path, to));
  return out.map(q => toLonLat(q.x, q.y));
}

// Signed distance along the route, the short way round.
export function gap(path, from, to) {
  const g = to - from;
  return g - Math.round(g / path.len) * path.len;
}

// Distance along the route for a reported position, or null if it is off the route.
export function snap(path, x, y, course, speed, previous) {
  let best = null;
  for (let i = 1; i < path.p.length; i++) {
    const a = path.p[i - 1], b = path.p[i], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    if (!l2) continue;
    const t = clamp(((x - a[0]) * dx + (y - a[1]) * dy) / l2, 0, 1);
    const off = Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
    if (off > SNAP_M) continue;
    const d = path.cum[i - 1] + t * Math.sqrt(l2);
    let score = off;
    if (speed > MOVING && course !== null) { // prefer the side of the road going the bus's way
      const heading = Math.atan2(dx, dy) * 180 / Math.PI;
      score += Math.abs(((course - heading + 540) % 360 + 360) % 360 - 180) * 0.6;
    }
    if (previous !== null) score += Math.min(Math.abs(gap(path, previous, d)), 1500) * 0.02;
    if (!best || score < best.score) best = {score, d};
  }
  return best && best.d;
}

// Modeled, not real: red for half of each cycle, with crossing directions taking turns.
export function isRed(signal, t) {
  const offset = ((signal.junction ?? 0) * 37) % CYCLE;
  const northSouth = Math.abs(((signal.heading % 180) + 180) % 180 - 90) > 45;
  return ((t + offset + (northSouth ? CYCLE / 2 : 0)) % CYCLE + CYCLE) % CYCLE < RED;
}

// Everything a bus may stop for, in route order. Signs with an unclear direction are left out.
export function makeFeatures(route) {
  const stops = route.trip.along.slice(0, -1).map(d => ({kind: "stop", d}));
  return [...stops, ...route.signs.filter(s => s.clear)].sort((a, b) => a.d - b.d)
    .filter((f, i, all) => !i || f.d - all[i - 1].d > 0.05); // two in one spot would trap a bus
}

// Drives along a route with gentle acceleration and braking.
export class Driver {
  constructor(path, features, d, v = 0) {
    Object.assign(this, {path, features, d, v, a: 0, hold: null, served: null, reason: null});
  }

  // want: speed to aim for. behind: metres ahead the real bus has already covered.
  step(t, dt, want, behind = 0) {
    if (this.hold) {
      const {feature, until} = this.hold;
      if (feature.kind === "signal" ? isRed(feature, t) : t < until) { this.v = this.a = 0; return; }
      this.served = feature;
      this.hold = this.reason = null;
    }
    let limit = want, next = null, nearest = null;
    for (const f of this.features) {
      const ahead = wrap(this.path, f.d - this.d);
      if (ahead > LOOK || f === this.served) continue;
      if (f.kind === "signal" && (ahead < behind || !isRed(f, t))) continue;
      if (this.v > 1.5 && this.v * this.v / (2 * Math.max(ahead, 0.01)) > HARDEST) continue; // too late
      const roll = ahead < behind ? ROLL : 0;
      const allowed = Math.sqrt(roll * roll + 2 * BRAKE * ahead);
      if (allowed < limit) { limit = allowed; next = f; }
      if (!roll && (!nearest || ahead < nearest.ahead)) nearest = {f, ahead};
    }
    let a = (limit - this.v) / 0.7;
    if (next && this.v > limit - 0.4) a -= BRAKE;
    a = clamp(a, -HARDEST, ACCEL);
    this.a += (a - this.a) * Math.min(1, dt / 0.3);
    this.v = Math.max(0, this.v + this.a * dt);
    if (this.v === 0 && this.a < 0) this.a = 0;
    this.reason = next;
    const move = this.v * dt;
    if (nearest && (move >= nearest.ahead || (nearest.ahead < 0.7 && this.v < 1.5))) {
      this.d = nearest.f.d;
      this.v = this.a = 0;
      this.hold = {feature: nearest.f, until: t + (DWELL[nearest.f.kind] ?? 0)};
      this.reason = nearest.f;
    } else {
      this.d = wrap(this.path, this.d + move);
    }
  }

  get braking() { return !this.hold && this.a < -0.3 && this.v > 0.3; }
}

// Shared by live and simulated buses: remembers where the current braking began.
class Moving {
  constructor(path, features) {
    Object.assign(this, {path, features, driver: null, brake: null, pos: null, faded: 0});
  }

  track() {
    const d = this.driver;
    if (d.braking) {
      if (!this.brake || this.brake.done) this.brake = {from: d.d, to: d.d, done: false};
      this.brake.to = d.d;
    } else if (this.brake) {
      if (d.v > 0.5) this.brake.done = true;       // moving off again
      if (d.v > 4) this.brake = null;
    }
  }

  get speed() { return this.driver ? this.driver.v : null; }
  get braking() { return !!this.driver?.braking; }
  get waiting() { return this.driver?.hold?.feature.kind ?? null; }
  get brakingFor() { return this.braking ? this.driver.reason?.kind ?? "other" : null; }
}

// Timetabled seconds into the trip at a distance along the route.
function secondsAt({along, seconds}, d) {
  const i = clamp(along.findIndex(a => a > d), 1, along.length - 1);
  const part = clamp((d - along[i - 1]) / ((along[i] - along[i - 1]) || 1), 0, 1);
  return seconds[i - 1] + part * (seconds[i] - seconds[i - 1]);
}

// Timetabled average speed over the next few minutes, stops included, m/s.
function scheduledPace(trip, d) {
  const {along, seconds} = trip, end = seconds[seconds.length - 1], span = Math.min(300, end);
  const from = Math.min(secondsAt(trip, d), end - span);
  const at = s => {
    const i = clamp(seconds.findIndex(x => x > s), 1, seconds.length - 1);
    return along[i - 1] + (along[i] - along[i - 1]) * clamp((s - seconds[i - 1]) / ((seconds[i] - seconds[i - 1]) || 1), 0, 1);
  };
  return (at(from + span) - at(from)) / span;
}

const KEEP_S = 3 * 3600;       // how much recent movement to remember
const HALF_LIFE_S = 1200;      // older movement counts for less
const BIN_M = 200;
const TYPICAL = 6.2;           // m/s, stops included: where to start before anything is measured
const LATE_S = 300;
const TRUST_M = 400;           // metres of evidence at which a stretch's own pace counts as much as the general one

// Recent real movement of every bus. Pace is seconds per metre, so time stuck or at stops is included.
export class History {
  constructor() { this.moves = new Map(); this.last = new Map(); }

  add(id, route, {lon, lat, time, speed, course}) {
    const old = this.last.get(id);
    if (old && time <= old.time) return;
    const d = snap(route.path, ...toXY(lon, lat), course, speed ?? 0, old?.d ?? null);
    if (d === null) { this.last.delete(id); return; }
    const took = old ? time - old.time : Infinity, went = old ? gap(route.path, old.d, d) : 0;
    const still = went < 15 ? (old?.still ?? 0) + 1 : 0;
    this.last.set(id, {d, time, still});
    const atEnd = Math.abs(gap(route.path, d, 0)) < 80 || (old && Math.abs(gap(route.path, old.d, 0)) < 80);
    if (took > 300 || went < -30 || went / took > 30 || still > 2 || atEnd) return; // gap, glitch, break or layover
    const list = (this.moves.get(route.key) ?? []).filter(m => time - m.time < KEEP_S);
    list.push({id, time, from: old.d, went: Math.max(0, went), took});
    this.moves.set(route.key, list);
  }

  // Seconds to cover the route from one distance to another.
  travel(route, from, to, id, now) {
    const weigh = m => 0.5 ** (Math.max(0, now - m.time) / HALF_LIFE_S);
    const total = list => list.reduce((s, m) => ({t: s.t + m.took * weigh(m), d: s.d + m.went * weigh(m)}), {t: 0, d: 0});
    const all = total([...this.moves.values()].flat());
    // Each level leans on the wider one until it has evidence of its own: all buses, this route, this bus.
    const lean = (s, wider, metres) => (s.t + wider * metres) / (s.d + metres);
    const moves = this.moves.get(route.key) ?? [];
    const general = lean(total(moves), lean(all, 1 / TYPICAL, 1000), 1000);
    const own = lean(total(moves.filter(m => m.id === id && now - m.time < 600)), general, 1500);
    let seconds = 0;
    for (let at = from; at < to; at += BIN_M) {
      const end = Math.min(to, at + BIN_M), here = {t: 0, d: 0};
      for (const m of moves) {
        const start = at + gap(route.path, at, m.from), shared = Math.min(end, start + m.went) - Math.max(at, start);
        if (m.went < 1 ? start < at || start >= end : shared <= 0) continue;
        const part = m.went < 1 ? 1 : shared / m.went;
        here.t += m.took * part * weigh(m);
        here.d += m.went * part * weigh(m);
      }
      const near = 0.5 ** ((at - from) / 1500); // this bus's own pace says most about the road just ahead
      seconds += (end - at) * lean(here, own * near + general * (1 - near), TRUST_M);
    }
    return seconds;
  }
}

export class LiveBus extends Moving {
  constructor(path, features, trip = null, paceAhead = () => null) {
    super(path, features);
    this.trip = trip;
    this.paceAhead = paceAhead; // measured m/s from a distance onwards, or null
    this.slide = null;      // a glide along the route to a corrected position
    this.time = -Infinity;  // when the position was reported, epoch seconds
    this.on = null;         // reported distance along the route, or null if off it
    this.blend = [0, 0];    // fading offset that hides switches between raw and on-route
    this.at = null;         // time the drawing has reached
  }

  report({lon, lat, time, speed, course}, now) {
    if (time <= this.time) return;
    const raw = toXY(lon, lat);
    // Some trackers keep repeating an old speed while parked.
    const parked = this.raw && Math.hypot(raw[0] - this.raw[0], raw[1] - this.raw[1]) < 15;
    this.stillFor = parked || !(speed > MOVING) ? (this.stillFor ?? 0) + 1 : 0;
    const waited = time - this.time;
    this.time = time;
    this.reported = speed;
    this.raw = raw;
    if (course !== null) this.course = course;
    const before = this.on, moving = this.stillFor ? 0 : speed;
    this.on = this.path && snap(this.path, ...raw, course, moving, this.on);
    // A reported speed is one instant. If the bus has hardly got anywhere, it is in traffic.
    const covered = before !== null && this.on !== null ? Math.max(0, gap(this.path, before, this.on)) / waited : Infinity;
    const crawl = Math.max(2, covered * 2.5), v = Math.min(moving, crawl);
    this.at ??= now;
    if (this.on === null) {
      this.driver = this.guess = this.brake = this.slide = null;
      this.rebase();
      return;
    }
    // Average speed to expect, stops included: half how it has been going, half what buses have been doing on
    // the road ahead. The timetable stands in only until there is something measured.
    const planned = this.paceAhead(this.on, now) ?? (this.trip && scheduledPace(this.trip, this.on)), recent = waited < 300 ? covered : Infinity;
    const usual = planned ?? v * 0.7;
    this.pace = Math.min(crawl, Math.max(2, Number.isFinite(recent) ? (recent + usual) / 2 : usual));
    this.origin = new Driver(this.path, this.features, this.on, v);
    this.cruise = Math.min(TOP, crawl);
    if (!v) {
      const place = this.features.find(f => Math.abs(gap(this.path, this.on, f.d)) < 40);
      const atEnd = Math.abs(gap(this.path, this.on, 0)) < 80;
      // Newly stopped somewhere buses stop briefly: assume it sets off again. Otherwise it stays.
      if (place && !atEnd && this.stillFor === 1) this.origin.hold = {feature: place, until: time + (DWELL[place.kind] ?? 0)};
      else this.cruise = 0;
    }
    this.guess = this.estimate(Infinity); // where to drive to by the limit
    if (before === null) {
      this.restart(now);
      this.rebase();
      return;
    }
    // Compare with where the bus is drawn now. Small errors are driven off; larger ones glide.
    const shown = this.driver.d + this.offset(now), target = this.estimate(now);
    const error = gap(this.path, target.d, shown);
    if (Math.abs(error) <= DRIFT_M && !this.slide) return;
    this.driver = target;
    this.brake = this.slide = null;
    if (Math.abs(error) > FAR_M) this.faded++;
    else this.slide = {by: error, from: now, lasts: 1.2 + Math.abs(error) / 600};
  }

  // Metres still to glide. Eases in and out once, never past the target.
  offset(now) {
    if (!this.slide) return 0;
    const k = clamp((now - this.slide.from) / this.slide.lasts, 0, 1);
    if (k === 1) this.slide = null;
    return k === 1 ? 0 : this.slide.by * (1 - k * k * (3 - 2 * k));
  }

  // Where the bus should be by a given time, going no further than the limit.
  estimate(until) {
    const bus = Object.assign(new Driver(this.path, this.features, 0), this.origin);
    const end = Math.min(until, this.time + PREDICT_S);
    let gone = 0;
    for (let t = this.time; t < end; t += STEP) {
      const allowed = BRAKE * Math.max(0, this.time + PREDICT_S - 1 - t); // slow to a halt by the limit
      const late = this.pace * (t - this.time) - gone, before = bus.d;   // makes up for time spent at stops
      const want = Math.min(this.cruise, Math.max(2, this.pace * 1.3 + late * 0.05));
      bus.step(t, Math.min(STEP, end - t), Math.min(want, allowed));
      gone += gap(this.path, before, bus.d);
    }
    return bus;
  }

  restart(now) {
    this.driver = this.estimate(now);
    this.brake = this.slide = null;
  }

  base() {
    if (this.driver) return pointAt(this.path, this.driver.d + this.offset(this.at));
    return {x: this.raw[0], y: this.raw[1], heading: this.course ?? null};
  }

  // The position source changed: start from where the bus is drawn and ease across.
  rebase() {
    this.blend = [0, 0];
    if (!this.pos) return;
    const next = this.base(), dx = this.pos.x - next.x, dy = this.pos.y - next.y;
    if (Math.hypot(dx, dy) < FAR_M) this.blend = [dx, dy]; else this.faded++;
  }

  // After the tab was hidden, go straight to the current estimate.
  catchUp(now) {
    if (this.guess) this.restart(now);
    this.blend = [0, 0];
    this.at = now;
  }

  advance(now) {
    const elapsed = now - this.at;
    while (this.at < now) {
      const dt = Math.min(STEP, now - this.at);
      if (this.driver) this.drive(this.at, dt);
      this.at += dt;
    }
    if (elapsed > 0) {
      const fade = Math.exp(-elapsed * 0.6);
      this.blend = this.blend.map(b => b * fade);
    }
    const base = this.base();
    this.pos = {x: base.x + this.blend[0], y: base.y + this.blend[1], heading: base.heading};
    return this.pos;
  }

  drive(t, dt) {
    const g = gap(this.path, this.driver.d, this.guess.d);
    // Spread the distance over the time left, so the bus keeps rolling until the next report.
    const pace = Math.max(0, g) / Math.max(10, this.time + PREDICT_S - t);
    const want = Math.min(TOP, pace * 1.3, Math.sqrt(2 * BRAKE * Math.max(0, g - 1)));
    const behind = Math.max(0, gap(this.path, this.driver.d, this.on));
    this.driver.step(t, dt, want, pace > 6 && behind > 60 ? behind : 0); // no time for full stops if far behind
    this.track();
  }

  // How far to trust the position: by age of the last report, unless the bus is parked or silent.
  freshness(now) {
    const age = now - this.time;
    if (age >= SILENT_S) return "unknown";
    if (this.stillFor >= 2) return "idle"; // two reports in a row without moving
    return age < FRESH_S ? "fresh" : age < OLD_S ? "recent" : "old";
  }

  get outOfDate() { return this.at > this.time + PREDICT_S; }
  // Standing still only because the estimate has run out, not because the bus is known to be stopped.
  get unsure() { return this.outOfDate && !!this.driver && !this.stillFor && Math.abs(this.driver.v) < 0.3; }
}

// One vehicle working through its timetabled trips.
export class SimulatedBus extends Moving {
  constructor(path, features, trip, starts) {
    super(path, features);
    Object.assign(this, {trip, starts, length: trip.seconds[trip.seconds.length - 1]});
  }

  // Where the timetable puts it: trip number, distance and pace.
  due(t) {
    let k = 0;
    while (k + 1 < this.starts.length && this.starts[k + 1] <= t) k++;
    const {along, seconds} = this.trip, s = clamp(t - this.starts[k], 0, this.length);
    const i = clamp(indexAt(seconds, s), 1, seconds.length - 1);
    const pace = (along[i] - along[i - 1]) / ((seconds[i] - seconds[i - 1]) || 1);
    return {k, d: along[i - 1] + pace * (s - seconds[i - 1]), pace};
  }

  running(t) { return t >= this.starts[0] && t <= this.starts[this.starts.length - 1] + this.length; }

  // Jump to a time, for the slider.
  place(t) {
    const due = this.due(t);
    this.k = due.k;
    this.done = due.d;               // distance into the current trip
    this.driver = new Driver(this.path, this.features, wrap(this.path, due.d), 0);
    this.brake = null;
    this.at = t;
    this.faded++;
  }

  advance(t) {
    while (this.at < t) {
      const dt = Math.min(STEP, t - this.at);
      this.drive(this.at, dt);
      this.at += dt;
    }
    this.pos = pointAt(this.path, this.driver.d);
    return this.pos;
  }

  drive(t, dt) {
    const due = this.due(t), left = this.path.len - this.done;
    if (left < 1.5) { // end of the line: wait for the next trip
      this.driver.v = this.driver.a = 0;
      this.driver.d = 0;
      this.driver.hold = null;
      this.brake = null;
      if (due.k > this.k) { this.k++; this.done = 0; this.driver.served = this.features[0]; }
      return;
    }
    const late = (due.k - this.k) * this.path.len + due.d - this.done; // metres behind the timetable
    const want = Math.min(clamp(due.pace * 1.3 + late * 0.05, 4, TOP), Math.sqrt(2 * BRAKE * left));
    const before = this.driver.d;
    this.driver.step(t, dt, want);
    this.done += Math.max(0, gap(this.path, before, this.driver.d));
    this.track();
  }
}

// A recent position on the route, not idle, and not at the terminal waiting for its next departure.
const underWay = (bus, now) => bus.on !== null && ["fresh", "recent", "old"].includes(bus.freshness(now))
  && Math.abs(gap(bus.path, bus.on, 0)) >= 80;

// Seconds ahead of the timetable at the last report (negative: late), or null. Compares with the nearest
// scheduled trip, so a bus more than half the time between trips late looks early for the next one.
export function ahead(bus, trip, now, secondsToday) {
  if (!underWay(bus, now)) return null;
  const reported = secondsToday - (now - bus.time), into = secondsAt(trip, bus.on);
  return trip.starts.map(s => s + into - reported)
    .reduce((best, d) => best === null || Math.abs(d) < Math.abs(best) ? d : best, null);
}

// When a live bus should next reach a stop, epoch seconds: its last report plus how long buses have really been
// taking over that road. If it has passed the stop, that means its next loop, which it won't start before
// the next departure time (starts, epoch seconds). Null if it is off its route or has no loop left today.
export function arrival(bus, route, stopId, now, history, id, starts) {
  if (bus.on === null || now - bus.time > 600) return null;
  const {along, stops} = route.trip, from = bus.stillFor >= 2 ? now : bus.time; // idle: as if it left now
  const waiting = Math.abs(gap(bus.path, bus.on, 0)) < 80;
  const next = waiting ? -1 : stops.findIndex((s, i) => s === stopId && along[i] > bus.on);
  if (next >= 0) return from + history.travel(route, bus.on, along[next], id, now);
  const first = stops.indexOf(stopId);
  const back = waiting ? from : from + history.travel(route, bus.on, bus.path.len, id, now);
  const start = starts.find(s => s >= back - LATE_S); // running late, it goes straight out again
  if (first < 0 || start === undefined) return null;
  return Math.max(back, start) + (first ? history.travel(route, 0, along[first], id, now) : 0);
}

// Join trips into vehicles: a bus takes the next trip that starts after it gets back.
export function assignVehicles(trip) {
  const length = trip.seconds[trip.seconds.length - 1], vehicles = [];
  for (const start of trip.starts) {
    const free = vehicles.find(v => v[v.length - 1] + length <= start);
    free ? free.push(start) : vehicles.push([start]);
  }
  return vehicles;
}
