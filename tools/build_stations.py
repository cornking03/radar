#!/usr/bin/env python3
"""Build stations.json (lower-48 NEXRAD radars) from the NWS station list.

Usage: python3 tools/build_stations.py stations.geojson
Source: https://api.weather.gov/radar/stations (public domain)
"""
import json
import sys
from pathlib import Path

rows = []
for f in json.loads(Path(sys.argv[1]).read_text())["features"]:
    p = f["properties"]
    lon, lat = f["geometry"]["coordinates"][:2]
    if p.get("stationType") == "WSR-88D" and -125 < lon < -66 and 24 < lat < 50:
        rows.append([p["id"], p["name"], round(lon, 4), round(lat, 4)])
dest = Path(__file__).resolve().parent.parent / "stations.json"
dest.write_text("[\n" + ",\n".join(json.dumps(r) for r in sorted(rows)) + "\n]\n")
print(f"{dest}: {len(rows)} stations, {dest.stat().st_size} bytes")
