# Hub City Transit bus speed map (unofficial)

A local map of Hattiesburg's bus speeds and live buses. Not affiliated with Hub City Transit.
Please don't deploy it.

    python3 app.py

Then open http://localhost:8000. If that port is busy: `PORT=8001 python3 app.py`.
It needs Python 3.9 or later and an internet connection, and no packages or API keys.

## What is real and what isn't

- **Route colors** are scheduled speeds from the timetable, not actual ones. The timetable uses whole
  minutes, so stops are grouped into stretches of at least 5 minutes. Every trip on a route has the same
  running times, so time of day changes nothing until there are measured speeds.
- **Live buses** are real reports, about a minute apart. Motion and speed between reports are estimated,
  for at most 150 seconds, from recent bus speeds. A new report
  corrects the position with a short glide. After 150 seconds no speed is shown.
- **Simulation** follows the timetable and doesn't use the feed. Red lights are modeled in both modes.
- **Signs and signals per mile** are a clue to slow stretches, not proof.

- **The update status**, shown when you click a live bus, is the age of its last report: green under 10 s, amber while
  its position is predicted (to 150 s), red to 3 min,
  "??" after that. "idle" means two or more reports in a row without moving. Red means no recent report, not
  that the bus is stuck.
- **Arrival times** use the bus's last reported position and how fast buses have really been covering the road
  ahead, from the last 3 hours of reports, newest counting most. Until there are reports it assumes 14 mph, stops
  included. For a bus that has passed the stop it is the next loop, which starts no earlier than the timetable's
  departure. The buffer is only in memory, fills while someone has the map open, and is gone when the app stops.
- **Ahead, on time or late** compares a bus's last report with the nearest scheduled trip, so a very late bus can
  look early for the next one.

## Stop photos

Stop cards show a street photo from KartaView where one exists, with its date. Many are from 2017 to 2019.
`python3 fetch_stop_photos.py` fetches missing ones into `static/stops/`.

The card also links to Google Street View. To show the photo in the card, use a Maps Embed API key:

    GOOGLE_MAPS_KEY=your-key python3 app.py

Browsers can see this key, so in Google Cloud restrict it to the Maps Embed API and to your site's address.

## Recording actual speeds: off by default

Only turn this on if the city approves:

    HCT_RECORD=1 python3 app.py

It saves positions to `data/recorded-positions.csv` on service days, reading the shared feed every
30 seconds even when no browser is open. Measured speeds replace scheduled ones after 14 days of data,
wherever a stretch has at least 10 passes. Delete the file to discard everything.

## Rules it follows

One feed request per 10 seconds at most, shared by all viewers, layer 1 only. If the feed refuses access,
requests stop until you restart the app.

## Files

- `app.py`: server, timetable and feed cache. `speeds.py`: segments, signs along routes, recorder.
- `static/motion.js`: how buses move. `static/app.js`: map and page.
- `static-redesign/`: an alternative look, not used by the app.
- `data/hct-gtfs.zip`: the schedule, valid to 2027-09-23. Replace it and restart to update.
- `data/road-signs.json`: stop signs and signals. `python3 fetch_road_signs.py` refreshes it.

Tests: `python3 -m unittest discover tests` and `node --test tests/motion.test.mjs`

## Credits

Stop photos: (c) KartaView contributors, CC BY-SA 4.0, resized.
Stop signs, signals and streets: (c) OpenStreetMap contributors, ODbL,
https://www.openstreetmap.org/copyright. Street map: OpenFreeMap and OpenMapTiles.
Schedule: Hub City Transit GTFS, published by TransLoc.
