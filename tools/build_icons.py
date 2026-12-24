#!/usr/bin/env python3
"""Draw the home-screen icons (radar rings) with the standard library only."""
import math
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BG, RING, BLIP = (13, 17, 23), (63, 185, 80), (240, 200, 60)


def png(size):
    rows = bytearray()
    c = size / 2
    for y in range(size):
        rows.append(0)
        for x in range(size):
            r = math.hypot(x + 0.5 - c, y + 0.5 - c) / size
            ring = max(0.0, *(1 - abs(r - k) / 0.012 for k in (0.12, 0.23, 0.34)))
            blip = max(0.0, min(1.0, (0.055 - math.hypot(x / size - 0.63, y / size - 0.36)) * size / 2))
            px = [b + (f - b) * min(1, ring) for b, f in zip(BG, RING)]
            rows += bytes(round(p + (f - p) * blip) for p, f in zip(px, BLIP))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    head = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", head) + chunk(b"IDAT", zlib.compress(bytes(rows), 9)) + chunk(b"IEND", b"")


for size in (180, 192, 512):
    (ROOT / f"icon-{size}.png").write_bytes(png(size))
