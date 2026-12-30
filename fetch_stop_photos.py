#!/usr/bin/env python3
"""Save one street photo per bus stop from KartaView. Run by hand, rarely: python3 fetch_stop_photos.py

Photos go to static/stops/ and their details to data/stop-photos.json. The app only reads the saved files.
Stops that already have a photo are skipped; delete a photo to fetch it again.
Photos (c) KartaView contributors, CC BY-SA 4.0: https://kartaview.org/terms
"""
import json
import shutil
import subprocess
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import app
from fetch_road_signs import bearing

FOLDER = app.PHOTOS
RADIUS_M = 100
IDEAL_M = 18      # far enough back for the stop to be in the picture
TRIES = 6         # photos to try per stop; some of KartaView's servers are down
WIDTH = 720


def get(url, timeout=20):
    request = urllib.request.Request(url, headers={"User-Agent": "stop-photo-fetch"})
    with urllib.request.urlopen(request, timeout=timeout) as r:
        return r.read()


def nearby(stop):
    url = ("https://api.kartaview.org/2.0/photo/?itemsPerPage=100"
           f"&lat={stop['lat']}&lng={stop['lon']}&radius={RADIUS_M}")
    return (json.loads(get(url)).get("result") or {}).get("data") or []


def rank(stop, photos):
    """Best first: looking towards the stop from a little way back, and newer if otherwise alike."""
    here, found = (stop["lon"], stop["lat"]), []
    for p in photos:
        if p["autoImgProcessingResult"] != "BLURRED" or p["visibility"] != "public" or not p["shotDate"]:
            continue  # only photos with faces and plates blurred
        at = (float(p["lng"]), float(p["lat"]))
        away = app._metres(at, here)
        turn = abs((bearing(at, here) - float(p["heading"]) + 180) % 360 - 180) if away > 4 else 45
        age = 2026 - int(p["shotDate"][:4])
        found.append((abs(away - IDEAL_M) + turn * 0.5 + age * 2, away, p))
    return sorted(found, key=lambda x: x[0])


def save(stop):
    target = FOLDER / f"{stop['id']}.jpg"
    try:
        ranked = rank(stop, nearby(stop))
    except (OSError, ValueError) as e:
        print("Could not look up", stop["name"], e)
        return None
    for _, away, p in ranked[:TRIES]:
        try:
            body = get(p["imageLthUrl"])
        except OSError:
            continue
        if not body.startswith(b"\xff\xd8"):
            continue
        target.write_bytes(body)
        if shutil.which("sips"):  # macOS: shrink to what the card needs
            subprocess.run(["sips", "--resampleWidth", str(WIDTH), "-s", "formatOptions", "70", str(target)],
                           capture_output=True)
        return {"date": p["shotDate"][:7], "metres": round(away),
                "link": f"https://kartaview.org/details/{int(p['sequenceId'])}/{int(p['sequenceIndex'])}/track-info"}
    return None


def main():
    FOLDER.mkdir(exist_ok=True)
    known = app.load_photos()
    stops = [s for s in app.load_gtfs(app.GTFS)[0]["stops"] if s["times"] and s["id"] not in known]
    began = time.time()
    with ThreadPoolExecutor(6) as pool:
        for stop, details in zip(stops, pool.map(save, stops)):
            if details:
                known[stop["id"]] = details
    app.PHOTO_LIST.write_text(json.dumps(known, indent=1, sort_keys=True) + "\n")
    print(f"{len(known)} stops have a photo ({time.time() - began:.0f} s)")


if __name__ == "__main__":
    main()
