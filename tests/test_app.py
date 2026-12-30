import datetime as dt
import io
import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import app

NETWORK, CALENDAR, EXCEPTIONS = app.load_gtfs(app.GTFS)
KEYS = [r["key"] for r in NETWORK["routes"]]


def feature(name, stamp):
    return {"attributes": {"full_name": name, "location_timestamp": stamp * 1000, "speed": 5, "course": 90},
            "geometry": {"x": -89.3, "y": 31.3}}


class Schedule(unittest.TestCase):
    def times(self, stop, route):
        s = next(s for s in NETWORK["stops"] if s["name"] == stop and route in s["times"])
        return next(iter(s["times"][route].values()))

    def test_counts(self):
        self.assertEqual((len(NETWORK["routes"]), len(NETWORK["stops"])), (7, 190))

    def test_every_route_is_a_loop(self):
        for r in NETWORK["routes"]:
            self.assertEqual(r["shape"][0], r["shape"][-1], r["key"])
            self.assertLess(app._metres(r["shape"][-2], r["shape"][-1]), 60, "closing piece")

    def test_green_repeats_every_30_minutes(self):
        t = self.times("Walmart @ 49", "green")
        self.assertEqual((t[0], t[-1], len(t)), (6 * 3600 + 31 * 60, 18 * 3600 + 60, 24))
        self.assertEqual({b - a for a, b in zip(t, t[1:])}, {1800})
        # 10 minutes after the start, in the sample trip and in every repeat
        self.assertEqual(self.times("4th St and Eagle Walk", "green")[0], 6 * 3600 + 39 * 60)

    def test_service_days(self):
        on = lambda *d: bool(app.services_on(dt.date(*d), CALENDAR, EXCEPTIONS))
        self.assertTrue(on(2026, 12, 29))
        self.assertFalse(on(2026, 12, 31))  # listed holiday
        self.assertFalse(on(2027, 1, 2))    # Saturday
        self.assertFalse(on(2027, 12, 1))   # after the schedule ends


    def test_next_service_skips_holidays_and_weekends(self):
        after = lambda *d: app.next_service(dt.date(*d), CALENDAR, EXCEPTIONS)
        self.assertEqual(after(2026, 12, 29), "2026-12-30")
        self.assertEqual(after(2026, 12, 30), "2027-01-04")  # two holidays, then a weekend
        self.assertIsNone(after(2027, 12, 1))


class Feed(unittest.TestCase):
    def test_names(self):
        got = [b["route"] for b in app.parse_buses(
            [feature(n, 1) for n in ("hct blue1", "hct Gold1", "hct red", "hct shredder")], KEYS)]
        self.assertEqual(got, ["blue", "gold", "red", None])

    def test_one_request_per_interval(self):
        for fail in (False, True):
            clock, calls = [0.0], []

            def fetch():
                calls.append(clock[0])
                time.sleep(0.05)
                if fail:
                    raise app.FeedError("down")
                return []

            cache = app.FeedCache(fetch, lambda: clock[0])
            with mock.patch("sys.stderr", io.StringIO()):
                for t in (0, 9.9, 10):
                    clock[0] = t
                    threads = [threading.Thread(target=cache.get) for _ in range(40)]
                    [x.start() for x in threads]
                    [x.join() for x in threads]
            self.assertEqual(calls, [0, 10])

    def test_refusal_stops_requests(self):
        clock, calls = [0.0], []

        def fetch():
            calls.append(1)
            raise app.FeedError("refused", True)

        cache = app.FeedCache(fetch, lambda: clock[0])
        with mock.patch("sys.stderr", io.StringIO()):
            for t in (0, 60, 1e6):
                clock[0] = t
                self.assertIn("Requests have stopped", cache.get()[1])
        self.assertEqual(len(calls), 1)

    def test_refusals_are_recognised(self):
        http = urllib.error.HTTPError("u", 403, "no", {}, None)
        body = io.BytesIO(json.dumps({"error": {"code": 499, "message": "Token Required"}}).encode())
        for reply in ({"side_effect": http}, {"return_value": body}):
            with mock.patch("urllib.request.urlopen", **reply), self.assertRaises(app.FeedError) as e:
                app.fetch_feed()
            self.assertTrue(e.exception.refused)

    def test_server_hides_old_positions(self):
        t = dt.datetime(2026, 12, 29, 10, tzinfo=app.TZ).timestamp()
        cache = app.FeedCache(lambda: [feature("hct blue1", t - 599), feature("hct red", t - 601)])
        server = ThreadingHTTPServer(("127.0.0.1", 0),
                                     app.make_handler(NETWORK, CALENDAR, EXCEPTIONS, cache, lambda: t))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{server.server_port}"
            with urllib.request.urlopen(url + "/api/buses") as r:
                data = json.load(r)
            self.assertEqual([b["id"] for b in data["buses"]], ["hct blue1"])
            with self.assertRaises(urllib.error.HTTPError) as e:
                urllib.request.urlopen(url + "/../app.py")
            self.assertEqual(e.exception.code, 404)
            e.exception.close()
        finally:
            server.shutdown()
            server.server_close()

    def test_recent_reports_are_kept_once_and_expire(self):
        recent, bus = app.Recent(), {"id": "x", "time": 1000}
        recent.add([bus], 1000)
        recent.add([bus, {"id": "x", "time": 1060}], 1060)
        self.assertEqual([b["time"] for b in recent.get()], [1000, 1060])
        recent.add([], 1030 + app.RECENT_S)
        self.assertEqual([b["time"] for b in recent.get()], [1060])

    def test_serves_listed_photos_only(self):
        photos = app.load_photos()
        listed = next(iter(photos))
        server = ThreadingHTTPServer(("127.0.0.1", 0), app.make_handler(
            NETWORK, CALENDAR, EXCEPTIONS, app.FeedCache(lambda: []), photos={listed: photos[listed]}))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/stops/"
            with urllib.request.urlopen(url + listed + ".jpg") as r:
                self.assertTrue(r.read().startswith(b"\xff\xd8"))
            for name in ("nothing.jpg", "../app.js", "../../app.py"):
                with self.assertRaises(urllib.error.HTTPError) as e:
                    urllib.request.urlopen(url + name)
                self.assertEqual(e.exception.code, 404)
                e.exception.close()
        finally:
            server.shutdown()
            server.server_close()


class Speeds(unittest.TestCase):
    def test_every_trip_on_a_route_has_the_same_running_times(self):
        # The app says time of day makes no difference to scheduled speed. This is why.
        import csv, zipfile
        patterns = {}
        with zipfile.ZipFile(app.GTFS) as z:
            read = lambda n: list(csv.DictReader(io.TextIOWrapper(z.open(n), "utf-8-sig")))
            route = {t["trip_id"]: t["route_id"] for t in read("trips.txt")}
            trips = {}
            for r in sorted(read("stop_times.txt"), key=lambda r: int(r["stop_sequence"])):
                trips.setdefault(r["trip_id"], []).append(app._seconds(r["departure_time"]))
        for trip, t in trips.items():
            patterns.setdefault(route[trip], set()).add(tuple(b - t[0] for b in t))
        self.assertEqual({len(p) for p in patterns.values()}, {1})

    def test_segments_cover_each_route(self):
        for r in NETWORK["routes"]:
            s, length = r["segments"], app.speeds.Path(r["shape"]).length
            self.assertEqual(s[0]["start"], 0)
            self.assertAlmostEqual(s[-1]["end"], length, delta=0.2)
            for a, b in zip(s, s[1:]):
                self.assertEqual(a["end"], b["start"])
            self.assertTrue(all(x["minutes"] >= 5 and 4 < x["scheduled_mph"] < 45 for x in s), r["key"])
            self.assertEqual(r["trip"]["along"], sorted(r["trip"]["along"]))

    def test_signs_facing_other_traffic_are_left_out(self):
        k = lambda x, y: [x / app.speeds.KX, y / app.speeds.M]
        path = app.speeds.Path([k(0, 0), k(1000, 0)])  # eastbound
        lon, lat = k(500, 5)
        sign = lambda *h, **kw: {"lon": lon, "lat": lat, "headings": list(h), **kw}
        got = lambda s: [x["clear"] for x in app.speeds.signs_on(path, {"stop_signs": [s], "signals": []})]
        self.assertEqual(got(sign(95)), [True])
        self.assertEqual(got(sign(270)), [])            # oncoming traffic
        self.assertEqual(got(sign(0)), [])              # cross street
        self.assertEqual(got(sign(90, 270)), [False])   # direction not mapped
        self.assertEqual(got(sign(clear=False)), [False])


class Recording(unittest.TestCase):
    """Made-up positions only."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.file = Path(folder.name) / "positions.csv"
        self.route = next(r for r in NETWORK["routes"] if r["key"] == "brown")
        self.path = app.speeds.Path(self.route["shape"])
        self.paths = {"brown": self.path}

    def drive(self, days, speed):
        recorder = app.speeds.Recorder(self.file, self.paths)
        for day in range(days):
            start = dt.datetime(2027, 1, 4, 7, tzinfo=app.TZ).timestamp() + day * 86400
            for i in range(int(3 * 3600 / 60)):
                d = (i * 60 * speed) % self.path.length
                k = next(k for k, c in enumerate(self.path.cum) if c > d)
                (x1, y1), (x2, y2) = self.path.p[k - 1], self.path.p[k]
                f = (d - self.path.cum[k - 1]) / (self.path.cum[k] - self.path.cum[k - 1])
                recorder.add([{"id": "test", "route": "brown", "time": start + i * 60,
                               "lon": (x1 + (x2 - x1) * f) / app.speeds.KX,
                               "lat": (y1 + (y2 - y1) * f) / app.speeds.M, "speed": speed,
                               "course": app.speeds.math.degrees(app.speeds.math.atan2(x2 - x1, y2 - y1)) % 360}])
        return app.speeds.measured(self.file, [self.route], self.paths)

    def test_needs_two_weeks(self):
        got = self.drive(13, 7)
        self.assertEqual((got["days"], got["ready"], got["routes"]), (13, False, {}))

    def test_measures_the_true_speed(self):
        got = self.drive(14, 7)
        self.assertTrue(got["ready"])
        everything = got["routes"]["brown"]["all"]
        self.assertEqual(len(everything), len(self.route["segments"]))
        for mph in everything.values():
            self.assertAlmostEqual(mph, 7 * 2.23694, delta=0.5)
        self.assertNotIn("late", got["routes"]["brown"])  # nothing was recorded then

    def test_off_by_default(self):
        with mock.patch.dict("os.environ", {}, clear=True), \
                mock.patch.object(app, "ThreadingHTTPServer") as server, \
                mock.patch.object(app.speeds, "Recorder") as recorder, mock.patch("builtins.print"):
            server.return_value.serve_forever.side_effect = KeyboardInterrupt
            app.main()
        recorder.assert_not_called()


if __name__ == "__main__":
    unittest.main()
