#!/usr/bin/env python3
"""Build map.json (state + county lines, lower 48) from us-atlas TopoJSON.

Usage: python3 tools/build_map.py counties-10m.json
Source: https://cdn.jsdelivr.net/npm/us-atlas@3.0.1/counties-10m.json
        (US Census Bureau boundaries, repackaged by us-atlas, ISC license)

Each line is a flat list of delta-encoded integers [x, y, dx, dy, ...];
lon = x * scale[0] + translate[0], lat = y * scale[1] + translate[1].
"""
import json
import sys
from pathlib import Path

SKIP = {"02", "15", "60", "66", "69", "72", "78"}  # AK, HI, territories


def arc_ids(node):
    if isinstance(node, int):
        yield node if node >= 0 else ~node
    else:
        for child in node:
            yield from arc_ids(child)


def used(topo, name):
    return {
        i
        for g in topo["objects"][name]["geometries"]
        if str(g.get("id", ""))[:2] not in SKIP
        for i in arc_ids(g.get("arcs", []))
    }


topo = json.loads(Path(sys.argv[1]).read_text())
state = used(topo, "states")
county = used(topo, "counties") - state
flat = lambda ids: [[n for pt in topo["arcs"][i] for n in pt] for i in sorted(ids)]
out = {**topo["transform"], "state": flat(state), "county": flat(county)}
dest = Path(__file__).resolve().parent.parent / "map.json"
dest.write_text(json.dumps(out, separators=(",", ":")))
print(f"{dest}: {len(state)} state lines, {len(county)} county lines, {dest.stat().st_size} bytes")
