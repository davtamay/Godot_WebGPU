#!/usr/bin/env python3
"""Audit Godot ArrayMesh index-only LODs for exact preservation of surface borders.

An accepted level preserves this topology test only. It still needs projected
error, material, animation and visual tests before runtime use.
"""

import argparse
import json
import math
import sys
from collections import defaultdict
from hashlib import sha256
from pathlib import Path

import numpy as np


def require(condition, message):
    if not condition:
        raise ValueError(message)


def array(blob, span, dtype, width):
    start, count = span
    require(
        type(start) is int and type(count) is int and start >= 0 and count > 0 and start + count <= len(blob),
        "Invalid byte span",
    )
    require(count % (np.dtype(dtype).itemsize * width) == 0, "Truncated row")
    return np.frombuffer(blob, dtype, count=count // np.dtype(dtype).itemsize, offset=start).reshape(-1, width)


def keys(a, b):
    return (a.astype(np.uint64) << 32) | b.astype(np.uint64)


def topology(points, index):
    require(len(index) > 0 and index.min() >= 0 and index.max() < len(points), "Index outside source surface")
    # Test incidence on the original index space. Welding by position here
    # would hide cracks between two sides of a UV or hard-normal split.
    a = index.ravel()
    b = np.roll(index, -1, axis=1).ravel()
    _, first, counts = np.unique(keys(np.minimum(a, b), np.maximum(a, b)), return_index=True, return_counts=True)
    first = first[counts == 1]
    border = keys(a[first], b[first])
    # Guard against a new fold that pairs two equal directions on one edge.
    _, directed_count = np.unique(keys(a, b), return_counts=True)
    triangles = points[index].astype(np.float64)
    normal = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    return {
        "border": border,
        "nonmanifold": int(np.count_nonzero(counts > 2)),
        "repeated_direction": int(np.count_nonzero(directed_count > 1)),
        "degenerate": int(np.count_nonzero(np.all(normal == 0, axis=1))),
    }


def classify(surfaces):
    """Categorize the original index borders using coincident geometric edges."""
    positions = []
    owners = []
    for owner, (points, topo) in enumerate(surfaces):
        edge = topo["border"]
        i = np.stack([edge >> 32, edge & 0xFFFFFFFF], axis=1)
        positions.append(points[i].reshape(-1, 3))
        owners.append(np.full(len(edge), owner))
    _, ids = np.unique(np.concatenate(positions), axis=0, return_inverse=True)
    i, j = ids.reshape(-1, 2).T
    geo = keys(np.minimum(i, j), np.maximum(i, j))
    _, inverse, counts = np.unique(geo, return_inverse=True, return_counts=True)
    source = np.concatenate(owners)
    low = np.full(len(counts), len(surfaces))
    high = np.full(len(counts), -1)
    np.minimum.at(low, inverse, source)
    np.maximum.at(high, inverse, source)
    # 0 = open, 1 = split indices, 2 = separate surface/material slots.
    kinds = np.where(low[inverse] != high[inverse], 2, (counts[inverse] > 1).astype(int))
    return np.split(kinds, np.cumsum([len(s) for s in owners[:-1]]))


def totals(kinds):
    return dict(zip(("open", "split", "surface"), np.bincount(kinds, minlength=3).tolist()))


def compare(original, candidate, kinds):
    missing = ~np.isin(original["border"], candidate["border"])
    extra = len(candidate["border"]) - len(missing) + int(missing.sum())
    failures = []
    if missing.any():
        failures.append("protected_border_lost")
    if extra:
        failures.append("new_border")
    # A count-only comparison cannot certify a relocation of an existing
    # non-manifold or degenerate feature. Reject those inputs conservatively.
    for name in ("nonmanifold", "repeated_direction", "degenerate"):
        if original[name] or candidate[name]:
            failures.append(name)
    return {
        "pass": not failures,
        "failures": failures,
        "missing": totals(kinds[missing]),
        "added": extra,
        "example_missing_edges": [[int(k) >> 32, int(k) & 0xFFFFFFFF] for k in original["border"][missing][:4]],
        "candidate_defects": {k: v for k, v in candidate.items() if k != "border"},
    }


def audit(inventory, blob):
    meshes = defaultdict(list)
    seen = set()
    for s in inventory["surfaces"]:
        name = (s["scene"], s["name"])
        require(all(isinstance(t, str) and t for t in name), "Invalid scene or mesh identifier")
        require(type(s["surface"]) is int and s["surface"] >= 0, "Invalid surface index")
        require((*name, s["surface"]) not in seen, "Ambiguous surface identity")
        seen.add((*name, s["surface"]))
        meshes[name].append(s)
    results = []
    checked = passed = 0
    for (scene, name), surfaces in meshes.items():
        full = []
        for s in surfaces:
            points = array(blob, s["points"], "<f4", 3)
            require(np.isfinite(points).all(), "Nonfinite positions")
            base = array(blob, s["indices"], "<i4", 3)
            full.append((points, topology(points, base)))
        for s, (points, original), kinds in zip(surfaces, full, classify(full)):
            row = {
                "scene": scene,
                "mesh": name,
                "surface": s["surface"],
                "material": s.get("material"),
                "alpha": s.get("alpha"),
                "deformed": s.get("deformed"),
                "base_triangles": s["indices"][1] // 12,
                "borders": totals(kinds),
                "base_defects": {k: v for k, v in original.items() if k != "border"},
                "levels": [],
            }
            previous = -1
            for hint, span, width in s["lods"]:
                require(type(width) is int and width in (2, 4), "Invalid LOD index width")
                require(
                    type(hint) in (float, int) and math.isfinite(hint) and hint >= 0 and hint > previous,
                    "LOD hints must be finite, nonnegative and strictly increasing",
                )
                previous = hint
                lod = array(blob, span, "<u" + str(width), 3)
                result = compare(original, topology(points, lod), kinds)
                row["levels"].append(dict(result, hint=hint, triangles=len(lod)))
                checked += 1
                passed += int(result["pass"])
            results.append(row)
    require(checked > 0, "No LOD levels to check")
    return {
        "pass": checked == passed,
        "checked": checked,
        "passed": passed,
        "buffer_sha256": sha256(blob).hexdigest(),
        "surfaces": results,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inventory", type=Path)
    parser.add_argument("buffer", type=Path)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    try:
        raw = args.inventory.read_bytes()
        result = audit(json.loads(raw), args.buffer.read_bytes())
        result["inventory_sha256"] = sha256(raw).hexdigest()
        data = json.dumps(result, indent=2, allow_nan=False)
        if args.report:
            require(
                args.report.resolve() not in (args.inventory.resolve(), args.buffer.resolve()),
                "Refusing input overwrite",
            )
            args.report.write_text(data + "\n", encoding="utf-8")
            print(f"{result['passed']} / {result['checked']} levels preserved borders and passed topology checks")
        else:
            print(data)
        return 0 if result["pass"] else 1
    except (OSError, KeyError, TypeError, ValueError, OverflowError, AttributeError) as exc:
        print(f"Invalid LOD evidence: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
