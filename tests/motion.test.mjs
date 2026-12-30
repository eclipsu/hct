import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {History, LiveBus, SimulatedBus, Driver, ahead, arrival, assignVehicles, buildPath, gap, isRed, makeFeatures, pointAt, slice, toLonLat, wrap}
  from "../static/motion.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const network = JSON.parse(execFileSync("python3", ["-B", "-c",
  "import app,json;print(json.dumps(app.load_gtfs(app.GTFS)[0]))"], {cwd: root, maxBuffer: 1e8}));

const square = buildPath([[0, 0], [2500, 0], [2500, 2500], [0, 2500], [0, 0]]
  .map(([x, y]) => toLonLat(x - 8490000, y + 3486000)));
const near = (a, b, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

function report(path, d, time, speed, side = 0) {
  const p = pointAt(path, d), [lon, lat] = toLonLat(p.x, p.y + side);
  return {lon, lat, time, speed, course: p.heading};
}
// Runs at 30 frames a second and returns what was drawn.
function run(bus, from, seconds) {
  const seen = [];
  for (let i = 1; i <= seconds * 30; i++) {
    bus.advance(from + i / 30);
    seen.push({d: bus.driver?.d, v: bus.speed, x: bus.pos.x, y: bus.pos.y, braking: bus.braking});
  }
  return seen;
}
function assertSmooth(seen, top = 18.5) {
  for (let i = 1; i < seen.length; i++) {
    const moved = Math.hypot(seen[i].x - seen[i - 1].x, seen[i].y - seen[i - 1].y);
    assert.ok(moved <= (seen[i].gliding ? 20 : top / 30 + 0.75), `moved ${moved} m in one frame`);
  }
}

test("brakes gently, stops at a bus stop, waits, and pulls away gently", () => {
  const stop = {kind: "stop", d: 400}, driver = new Driver(square, [stop], 0, 0);
  let stopped = null, left = null, hardest = 0, quickest = 0, braked = false;
  for (let t = 0; t < 90; t += 0.1) {
    const v = driver.v;
    driver.step(t, 0.1, 12);
    if (!driver.hold) hardest = Math.min(hardest, (driver.v - v) / 0.1);
    quickest = Math.max(quickest, (driver.v - v) / 0.1);
    if (driver.braking && !stopped) braked = true;
    if (driver.hold && stopped === null) { stopped = t; near(driver.d, 400, 0.01); near(v, 0, 1.6); }
    if (stopped !== null && !driver.hold && left === null) left = t;
  }
  assert.ok(braked && stopped !== null);
  near(left - stopped, 8, 0.3);
  assert.ok(hardest > -1.5, `braked at ${hardest}`);
  assert.ok(quickest <= 0.91);
  assert.ok(driver.d > 700);
});

test("stops for red, not for green", () => {
  const signal = {kind: "signal", d: 300, junction: 0, heading: 90};
  const from = start => {
    const driver = new Driver(square, [signal], 200, 8);
    let waited = 0;
    for (let t = start; t < start + 60; t += 0.1) {
      driver.step(t, 0.1, 8);
      if (driver.hold) { waited += 0.1; assert.ok(isRed(signal, t)); }
    }
    return waited;
  };
  const red = [...Array(80).keys()].find(t => isRed(signal, t) && !isRed(signal, t - 1));
  assert.ok(from(red) > 15);
  assert.equal(from(red + 40), 0);
  const share = [...Array(800).keys()].filter(t => isRed(signal, t)).length / 800;
  near(share, 0.5, 0.01);
});

test("keeps moving between reports, but predicts no more than 150 seconds ahead", () => {
  const bus = new LiveBus(square, []);
  bus.report(report(square, 1000, 0, 10), 0);
  const seen = run(bus, 0, 240);
  assertSmooth(seen);
  assert.ok(seen.slice(5 * 30, 120 * 30).every(s => s.v > 2));
  near(seen.at(-1).d, seen[150 * 30].d, 10); // rolls to a halt
  assert.ok(seen.at(-1).d - 1000 < 150 * 10);
  assert.ok(bus.unsure); // stopped being sure, which is not the same as stopped
  bus.report(report(square, seen.at(-1).d + 50, 240, 10), 240);
  run(bus, 240, 5);
  assert.ok(!bus.unsure);
});

test("small backward error: never moves back", () => {
  const bus = new LiveBus(square, []);
  bus.report(report(square, 1000, 0, 10), 0);
  run(bus, 0, 60);
  const at = bus.driver.d;
  bus.report(report(square, at - 80, 60, 0), 60);
  const seen = run(bus, 60, 30);
  for (let i = 1; i < seen.length; i++) assert.ok(gap(square, seen[i - 1].d, seen[i].d) >= 0);
  near(seen.at(-1).d, at, 20); // it may roll to a stop
});

for (const off of [-400, 400]) test(`${off} m error: one smooth glide, no overshoot or bounce`, () => {
  const bus = new LiveBus(square, []);
  bus.report(report(square, 1000, 0, 10), 0);
  run(bus, 0, 60);
  const drawn = bus.pos, target = wrap(square, bus.driver.d + off);
  bus.report(report(square, target, 60, 0), 60);
  let last = Math.abs(off), step = 0;
  for (let i = 1; i <= 90; i++) {
    bus.advance(60 + i / 30);
    if (i === 1) assert.ok(Math.hypot(bus.pos.x - drawn.x, bus.pos.y - drawn.y) < 2); // starts gently
    const left = bus.offset(bus.at) * Math.sign(-off);
    assert.ok(left <= last + 1e-6 && left >= 0, "it must only ever close in");
    if (i > 1) assert.ok(Math.abs((last - left) - step) < 1.5, "its speed must change gradually");
    step = last - left;
    last = left;
  }
  near(last, 0, 0);
  near(bus.driver.d, target, 6);
  assert.equal(bus.faded, 0);
});

test("parked tracker that keeps repeating a speed stays put", () => {
  const bus = new LiveBus(square, []);
  for (let k = 0; k < 4; k++) {
    bus.report(report(square, 3000, k * 60, 5), k * 60);
    run(bus, k * 60, 60);
  }
  assert.ok(gap(square, 3000, bus.driver.d) <= 110);
});

test("in traffic it crawls, whatever speed the tracker reports", () => {
  const bus = new LiveBus(square, []);
  let fastest = 0;
  for (let k = 0; k < 6; k++) {
    bus.report(report(square, 3000 + k * 40, k * 60, 10), k * 60);
    const seen = run(bus, k * 60, 60);
    if (k > 1) fastest = Math.max(fastest, ...seen.map(s => s.v));
  }
  assert.ok(fastest < 3, `reached ${fastest} m/s`);
});

test("carries on past the end of a loop", () => {
  const bus = new LiveBus(square, []);
  bus.report(report(square, 9900, 0, 10), 0);
  assertSmooth(run(bus, 0, 100));
  assert.ok(bus.driver.d > 100 && bus.driver.d < 900, `at ${bus.driver.d}`);
});

test("leaves and rejoins the route without a jump", () => {
  const bus = new LiveBus(square, []);
  bus.report(report(square, 1000, 0, 0), 0);
  let seen = run(bus, 0, 5);
  bus.report(report(square, 1000, 5, 0, 300), 5);
  assert.equal(bus.on, null);
  seen = seen.concat(run(bus, 5, 20));
  for (let i = 1; i < seen.length; i++) assert.ok(Math.abs(seen[i].y - seen[i - 1].y) < 8);
  near(seen.at(-1).y - seen[0].y, 300, 1);
});

test("a slice of route runs across the join", () => {
  const s = slice(square, 9900, 10100);
  assert.ok(s.length >= 3 && s.length <= 5);
});

for (const route of network.routes) {
  const path = buildPath(route.shape), features = makeFeatures(route);

  test(`${route.key}: a day's live reports are followed without a jump`, () => {
    // A stand-in for the real bus, which stops at different places from the estimate.
    let random = 7;
    const rnd = () => (random = random * 16807 % 2147483647) / 2147483647;
    const real = features.filter(() => rnd() < 0.5);
    const truth = new Driver(path, real, 500, 5), bus = new LiveBus(path, features, route.trip);
    let t = 0, drawn = 0, worst = 0, rolling = 0, idle = 0, wasGliding = false;
    const seen = [];
    const draw = until => {
      for (; drawn < until; drawn += 1 / 30) {
        bus.advance(drawn);
        seen.push({x: bus.pos.x, y: bus.pos.y, gliding: !!bus.slide || wasGliding});
        wasGliding = !!bus.slide;
        if (bus.speed > 0.5) rolling++;
        else if (!bus.waiting) idle++;
      }
    };
    for (let k = 0; k < 40; k++) {
      const sent = report(path, truth.d, t, truth.v);
      const arrives = t + 5 + rnd() * 15, next = t + 55 + rnd() * 20;
      if (k) draw(arrives); else drawn = arrives;
      bus.report(sent, drawn);
      draw(next);
      for (; t < next; t += 0.1) truth.step(t, 0.1, 11);
      worst = Math.max(worst, Math.abs(gap(path, bus.driver.d, truth.d)));
    }
    assertSmooth(seen);
    assert.equal(bus.faded, 0);
    const total = rolling + idle;
    assert.ok(idle / total < 0.1, `stood still for no reason ${Math.round(100 * idle / total)}% of the time`);
    assert.ok(worst < 1200, `fell ${worst} m away`);
  });

  test(`${route.key}: a simulated day keeps to the timetable`, () => {
    const vehicles = assignVehicles(route.trip);
    assert.equal(vehicles.flat().length, route.trip.starts.length);
    const bus = new SimulatedBus(path, features, route.trip, vehicles[0]);
    const start = vehicles[0][0];
    bus.place(start);
    let late = 0, last = bus.advance(start);
    for (let t = start + 1; t < start + 3 * 3600; t++) {
      const p = bus.advance(t);
      assert.ok(Math.hypot(p.x - last.x, p.y - last.y) < 20);
      last = p;
      const due = bus.due(t);
      late = Math.max(late, (due.k - bus.k) * path.len + due.d - bus.done);
    }
    const mean = path.len / bus.length;
    assert.ok(late / mean < 300, `fell ${Math.round(late / mean)} s behind the timetable`);
  });
}

test("tags a bus by the age of its report, and as idle or unknown", () => {
  const bus = new LiveBus(square, []);
  bus.report(report(square, 100, 1000, 8), 1005);
  assert.deepEqual([1005, 1010, 1149, 1150, 1179, 1180].map(t => bus.freshness(t)),
    ["fresh", "recent", "recent", "old", "old", "unknown"]);
  bus.report(report(square, 100, 1200, 0), 1205); // stopped once: not idle yet if it was moving before
  bus.report(report(square, 100, 1260, 0), 1265);
  assert.equal(bus.freshness(1265), "idle");
  assert.equal(bus.freshness(1440), "unknown");
  bus.report(report(square, 500, 1450, 8), 1452);
  assert.equal(bus.freshness(1452), "fresh");
});

const loop = {key: "loop", path: square, trip: {along: [0, 6000, 10000], seconds: [0, 60, 120], stops: ["a", "b", "a"]}};
// One bus driving the square at a given pace, reporting every minute.
function drive(history, id, from, to, start, speed) {
  let t = start;
  for (let d = from; d <= to; d += speed * 60, t += 60) history.add(id, loop, report(square, d, t, speed));
  return t - 60;
}

test("arrivals come from measured speeds, not the timetable", () => {
  for (const speed of [4, 9]) { // the timetable above claims 100 m/s
    const history = new History(), t = drive(history, "one", 500, 3000, 0, speed), bus = new LiveBus(square, []);
    const at = history.last.get("one").d;
    bus.report(report(square, at, t, speed), t + 5);
    near(arrival(bus, loop, "b", t + 5, history, "one", []) - t, (6000 - at) / speed, 30);
    assert.equal(arrival(bus, loop, "b", t + 700, history, "one", []), null);     // report too old
    assert.equal(arrival(bus, loop, "nowhere", t + 5, history, "one", [t + 9999]), null);
    near(arrival(bus, loop, "b", t + 5, new History(), "one", []) - t, (6000 - at) / 6.2, 10); // nothing measured yet
  }
});

test("a passed stop is predicted for the next loop, after the next departure", () => {
  const history = new History(), bus = new LiveBus(square, []), at = starts => arrival(bus, loop, "b", 1005, history, "one", starts);
  bus.report(report(square, 7000, 1000, 6), 1005);
  const back = 1000 + 3000 / 6.2, out = 6000 / 6.2;
  near(at([500, back + 600]), back + 600 + out, 10);    // early: waits for its departure
  near(at([500, back - 120]), back + out, 10);          // a bit late: goes straight out
  assert.equal(at([500]), null);                        // that was the last loop
  const parked = new LiveBus(square, []);
  parked.report(report(square, 10, 1000, 0), 1005);
  near(arrival(parked, loop, "b", 1005, history, "two", [1300]), 1300 + out, 10);
});

test("a jam met by one bus delays the prediction for the next", () => {
  const time = jam => {
    const history = new History();
    let t = drive(history, "first", 500, 3000, 0, 8);
    t = drive(history, "first", history.last.get("first").d + 60, 4500, t + 60, jam);
    t = drive(history, "first", history.last.get("first").d + 60, 7000, t + 60, 8);
    drive(history, "second", 500, 2000, t - 180, 8);
    return history.travel(loop, 2000, 6000, "second", t);
  };
  assert.ok(time(1.5) > time(8) + 200, `${time(1.5)} against ${time(8)}`);
});

test("old movement counts for less, and breaks don't count", () => {
  const history = new History();
  drive(history, "slow", 500, 4000, 0, 3);
  const t = drive(history, "quick", 500, 4000, 7200, 9);
  near(history.travel(loop, 1000, 4000, "quick", t), 3000 / 9, 40);
  const before = history.travel(loop, 1000, 4000, "other", t);
  for (let k = 0; k < 30; k++) history.add("parked", loop, report(square, 2000, t + k * 60, 0));
  assert.ok(history.travel(loop, 1000, 4000, "other", t) < before + 200);
});

for (const r of network.routes) test(`${r.key}: knows a bus running ahead, on time or late`, () => {
  const path = buildPath(r.shape), {along, seconds, starts} = r.trip;
  const i = along.findIndex((d, k) => { // a stop where the snap is not in doubt
    const b = new LiveBus(path, []);
    b.report(report(path, d, 0, 8), 5);
    return k > 3 && Math.abs(b.on - d) < 5;
  });
  assert.ok(i > 0);
  for (const early of [240, 0, -240]) {
    const bus = new LiveBus(path, []), clock = starts[2] + seconds[i] - early; // seconds of the day at the report
    bus.report(report(path, along[i], 1000, 8), 1005);
    near(ahead(bus, r.trip, 1020, clock + 20), early, 15);
    assert.equal(ahead(bus, r.trip, 1300, clock + 300), null);
  }
});
