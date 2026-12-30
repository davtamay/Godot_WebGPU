"""Assemble local GPU test files. No image codec or renderer required."""
import argparse
import json
from pathlib import Path
import struct

from package import package
from test import fixture


def pattern():
    """BC3 opaque blocks with distinct endpoints across rows, columns and mips."""
    result = bytearray()
    for mip in range(10):
        blocks = max(1, 128 >> mip)
        for y in range(blocks):
            for x in range(blocks):
                color = ((x + 3 * mip) & 31) << 11 | ((y + mip) & 63) << 5 | ((x ^ y) & 31)
                result += struct.pack("<BB6xHHI", 255, 0, color, 0, 0)
    return result


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("out", type=Path)
    cli.add_argument("--ctex", type=Path)
    args = cli.parse_args()
    pins = []
    for name, pair in [("checks", {19: 137, 31: 151}), ("prism", {22: 145, 35: 157})]:
        variants = []
        if args.ctex:
            for path in sorted(args.ctex.glob(name + ".png-*.ctex")):
                source = path.read_bytes()
                kind, w, h, last, fmt = struct.unpack_from("<IHHII", source, 36)
                if (source[:8], kind, w, h, last) != (b"GST2\x01\0\0\0", 0, 512, 512, 9):
                    raise ValueError("Expected the original D609 512x512 fixture")
                vk = pair[fmt]
                dest = args.out / f"{vk}.ktx2"
                dest.write_bytes(fixture(vk, payload=source[52:]))
                variants.append(dest)
            if len(variants) != 2:
                raise ValueError("Expected both compressed variants for " + name)
        else:
            if name == "prism":
                break
            name = "synthetic-bc3"
            dest = args.out / "bc3.ktx2"
            dest.write_bytes(fixture(137, payload=pattern()))
            variants.append(dest)
        pins.append(dict(name=name, pin=package(variants, args.out)))
    print(json.dumps(pins))
