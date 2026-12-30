#!/usr/bin/env python3
"""Refresh data/road-signs.json from OpenStreetMap. Run by hand, rarely: python3 fetch_road_signs.py

The app only reads the saved file; it never calls the Overpass API itself.
Data (c) OpenStreetMap contributors, ODbL: https://www.openstreetmap.org/copyright
"""
import json
import math
import urllib.parse
import urllib.request

import app

OUT = app.HERE / "data" / "road-signs.json"
MARGIN = 0.01        # degrees around the routes
SAME_JUNCTION_M = 45  # signal points this close share one set of lights


def bearing(a, b):
    kx = math.cos(math.radians(a[1]))
    return math.degrees(math.atan2((b[0] - a[0]) * kx, b[1] - a[1])) % 360


def headings(node, tags, ways, where):
    """Travel directions the sign applies to. An empty list means every direction."""
    if len(ways) != 1:
        return []  # on a junction itself
    way = ways[0]
    ids, i = way["nodes"], way["nodes"].index(node)
    a, b = ids[max(0, i - 1)], ids[min(len(ids) - 1, i + 1)]
    forward = bearing(where[a], where[b])
    direction = tags.get("traffic_signals:direction") or tags.get("direction")
    oneway = way.get("tags", {}).get("oneway")
    if direction == "forward" or oneway == "yes":
        return [round(forward)]
    if direction == "backward" or oneway == "-1":
        return [round((forward + 180) % 360)]
    return [round(forward), round((forward + 180) % 360)]


def main():
    points = [p for r in app.load_gtfs(app.GTFS)[0]["routes"] for p in r["shape"]]
    lons, lats = zip(*points)
    box = f"{min(lats)-MARGIN:.4f},{min(lons)-MARGIN:.4f},{max(lats)+MARGIN:.4f},{max(lons)+MARGIN:.4f}"
    query = (f'[out:json][timeout:50];node[highway~"^(stop|traffic_signals)$"]({box})->.n;'
             ".n out;way(bn.n)[highway]->.w;.w out body;node(w.w);out skel qt;")
    request = urllib.request.Request(
        "https://overpass-api.de/api/interpreter",
        urllib.parse.urlencode({"data": query}).encode(),
        {"User-Agent": "local-bus-map/1.0 (occasional manual download)"})
    with urllib.request.urlopen(request, timeout=60) as r:
        reply = json.load(r)
    if reply.get("remark"):
        raise SystemExit(f"Overpass did not finish: {reply['remark']}")

    where, ways_at, signs = {}, {}, {}
    for e in reply["elements"]:
        if e["type"] == "node":
            where[e["id"]] = (e["lon"], e["lat"])
            if e.get("tags", {}).get("highway") in ("stop", "traffic_signals"):
                signs[e["id"]] = e
        else:
            for n in set(e["nodes"]):
                ways_at.setdefault(n, []).append(e)

    stops, signals, junctions = [], [], []
    for i, e in sorted(signs.items()):
        item = {"id": i, "lon": e["lon"], "lat": e["lat"],
                "headings": headings(i, e["tags"], ways_at.get(i, []), where)}
        if e["tags"]["highway"] == "stop":
            # A plain stop tag on a junction doesn't say who has to stop.
            item["clear"] = bool(item["headings"]) or e["tags"].get("stop") == "all"
            stops.append(item)
        else:
            here = (e["lon"], e["lat"])
            for k, members in enumerate(junctions):
                if any(app._metres(here, m) < SAME_JUNCTION_M for m in members):
                    members.append(here)
                    item["junction"] = k
                    break
            else:
                item["junction"] = len(junctions)
                junctions.append([here])
            signals.append(item)
    if not stops or not signals:
        raise SystemExit("Overpass returned no signs or no signals; keeping the old file.")
    OUT.write_text(json.dumps({
        "attribution": "(c) OpenStreetMap contributors, ODbL, https://www.openstreetmap.org/copyright",
        "as_of": reply["osm3s"]["timestamp_osm_base"], "stop_signs": stops, "signals": signals,
    }, separators=(",", ":")))
    print(f"{len(stops)} stop signs, {len(signals)} signal points at {len(junctions)} junctions, "
          f"as of {reply['osm3s']['timestamp_osm_base']}")


if __name__ == "__main__":
    main()
