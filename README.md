# Radar

The last hour of US weather radar, loaded fast. One static page: no accounts, ads, server or dependencies.

## Run it

    python3 -m http.server 8137 --bind 127.0.0.1

Then open http://localhost:8137.

## How it works

- **Data:** NOAA/NWS MRMS base reflectivity (`conus_bref_qcd`), lower 48 only, straight from
  `opengeo.ncep.noaa.gov`. No API key. NOAA publishes a frame about every 2 minutes and keeps 2 hours.
- **Zoomed in:** under about 60 miles across, it switches to the nearest NEXRAD station's own
  super-resolution reflectivity (`<id>_sr_bref`, ~250 m near the station) and names it in the corner. If
  no station is within ~90 miles, or the nearest has no usable image or nothing newer than 20 minutes, it
  stays on the national view and says so. Station data is unfiltered, so expect clutter close to the radar.
- **Faint echoes:** 10 dBZ and below is hidden by default, because it often doesn't reach the ground and
  draws circles around each station. The **Faint** button shows it (flurries, drizzle) without downloading
  again. NOAA's server refuses custom colours, so `faint.js` makes those colours transparent in each PNG's
  palette. The colours were measured against raw MRMS numbers; an unrecognised colour stays visible.
- **Speed:** one image per frame instead of map tiles, about one frame per 4 minutes, not at finer detail
  than the radar has. A small rough image comes first, then the newest frame, then every other frame, then
  the rest. Above 500 KB/s everything downloads at once; below that, three at a time. A download is only
  abandoned after 15 seconds with no data. The settings are at the top of `app.js`.
- **Refresh:** every 2 minutes while the page is visible; only new frames are downloaded.
- **Failures are shown, not hidden:** a banner appears if NOAA doesn't answer or its newest frame is
  over 15 minutes old (20 for a single station), because an empty map would otherwise look like "no rain".
- **Privacy:** location and last view stay in the browser's localStorage. NOAA sees which map area is
  requested. Never commit a home location; this repo is meant to be public.

## Files

- `index.html`, `app.js`, `faint.js`: the whole app
- `map.json`: state and county lines, built by `tools/build_map.py` (US Census data via us-atlas)
- `stations.json`: NEXRAD station names and positions, built by `tools/build_stations.py` (NWS list)
- `icon-*.png`: built by `tools/build_icons.py`

## Decisions (2026-12-24)

- **GitHub Pages, not the homelab:** radar matters most in storms, when home power may be out.
- **NOAA, not RainViewer:** RainViewer has 10-minute frames and caps zoom at 7.
- **Iowa State (IEM)** is a viable backup source; not wired in.
