#!/usr/bin/env python3
"""The browser must unpack a pack's WebP images to the very pixels the engine would.

Builds a pack-like file with opaque, transparent and lossless images, unpacks them with
libwebp (Pillow), and compares with first_images.js in Chromium.

usage: python test-first-images.py PLAYWRIGHT_PROJECT_ROOT
"""

import hashlib
import io
import json
import os
import struct
import subprocess
import sys
import tempfile

from PIL import Image

SMALLEST = 128


def texture(images):
    """A .ctex holding one WebP image a mipmap."""
    width, height = images[0][0]
    out = b"GST2" + struct.pack("<IIIII", 1, width, height, 0, 0xFFFFFFFF) + bytes(12)
    out += struct.pack("<IHHII", 2, width, height, len(images) - 1, 4)
    for _, data in images:
        out += struct.pack("<I", len(data)) + data
    return out


def picture(size, alpha, seed):
    """Colored noise in blocks: hard edges are where color conversions differ."""
    state = seed
    small = Image.new("RGBA", (size // 8, size // 8))
    for y in range(size // 8):
        for x in range(size // 8):
            state = (state * 1103515245 + 12345) & 0x7FFFFFFF
            small.putpixel((x, y), (state >> 4 & 255, state >> 12 & 255, state >> 20 & 255, state >> 8 & 255 if alpha else 255))
    return small.resize((size, size), Image.NEAREST).convert("RGBA" if alpha else "RGB")


def main():
    expected = []
    pack = b"GDPC" + bytes(108)
    for seed, (alpha, lossless) in enumerate([(False, False), (False, True), (True, False), (True, True)]):
        images = []
        size = 512
        while size >= 32:
            buffer = io.BytesIO()
            picture(size, alpha, seed * 1000 + size).save(buffer, "WEBP", lossless=lossless, quality=86)
            data = buffer.getvalue()
            data += bytes(-len(data) % 2)
            images.append(((size, size), data))
            if size >= SMALLEST and not alpha:
                pixels = Image.open(io.BytesIO(data)).convert("RGBA").tobytes()
                expected.append(hashlib.sha256(pixels).hexdigest())
            size //= 2
        pack += bytes(-len(pack) % 32) + texture(images)
    pack += bytes(64)
    with tempfile.TemporaryDirectory() as folder:
        pack_path = os.path.join(folder, "game.pck")
        expected_path = os.path.join(folder, "expected.json")
        with open(pack_path, "wb") as f:
            f.write(pack)
        with open(expected_path, "w", encoding="utf-8") as f:
            json.dump(expected, f)
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "test-first-images.mjs")
        return subprocess.run(["node", script, sys.argv[1], pack_path, expected_path], check=False).returncode


if __name__ == "__main__":
    sys.exit(main())
