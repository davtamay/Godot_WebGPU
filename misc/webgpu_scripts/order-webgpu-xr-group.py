#!/usr/bin/env python3
"""Order an XR destination by measured compile time without moving startup slots."""

import argparse
import hashlib
import json
import math
from pathlib import Path


def order_group(raw, profile, group):
    if not isinstance(group, str) or not group.strip() or len(group) > 96:
        raise ValueError("Invalid destination name")
    if profile["pack"] != hashlib.sha256(raw).hexdigest():
        raise ValueError("Timing data belongs to a different pack")
    lines = raw.splitlines()
    if len(lines) != 3 or json.loads(lines[0])["version"] != 1:
        raise ValueError("Expected a trimmed v1 pipeline pack")
    body, trim = map(json.loads, lines[1:])
    source = body["pipelines"]
    if len(source) != len(trim["pipelines"]):
        raise ValueError("Trim slots do not match the original pipelines")
    selected = [i for i, entry in enumerate(source) if entry.get("group") == group]
    if not selected:
        raise ValueError("Unknown destination")
    timings = {}
    for row in profile["details"]:
        index = row["index"]
        if type(index) is not int or not 0 <= index < len(source) or index in timings:
            raise ValueError("Invalid or repeated slot")
        if row["kind"] != source[index]["kind"]:
            raise ValueError("Mismatched pipeline kind")
        ms = row["elapsed_ms"]
        if type(ms) not in (float, int) or not math.isfinite(ms) or ms < 0:
            raise ValueError("Invalid elapsed time")
        timings[index] = ms
    if not timings.keys() >= set(selected):
        raise ValueError("Incomplete timing data for this destination")

    # Stable on ties. Move each optional trim record with its source descriptor.
    ranked = sorted(selected, key=lambda i: -timings[i])
    for table in (body, trim):
        old = table["pipelines"][:]
        for dst, src in zip(selected, ranked):
            table["pipelines"][dst] = old[src]
    return b"\n".join([lines[0]] + [
        json.dumps(table, separators=(",", ":"), allow_nan=False).encode() for table in (body, trim)
    ])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pack", type=Path)
    parser.add_argument("timings", type=Path)
    parser.add_argument("group")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    result = order_group(args.pack.read_bytes(), json.loads(args.timings.read_bytes()), args.group)
    with args.output.open("xb") as f:
        f.write(result)
    print(hashlib.sha256(result).hexdigest())
