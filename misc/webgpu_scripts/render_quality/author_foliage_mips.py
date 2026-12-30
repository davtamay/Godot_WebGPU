#!/usr/bin/env python3
"""Author a separate RGBA8 cutout candidate at explicitly selected LODs."""

import argparse
import json
import math
import sys
from pathlib import Path

import foliage_mips as foliage
import numpy as np


def eligible(alpha):
    # At least two samples per dimension. Never manufacture a binary mask for
    # a collapsed level or extrapolate detail past the authored chain.
    return alpha.size >= 8 and min(alpha.shape) >= 2


def scaled(alpha, gain, threshold):
    """Q8.8 gain, round half up. Keep endpoints and each original cutout decision."""
    adjusted = (alpha.astype(np.int32) * gain + 128) // 256
    adjusted = np.where(alpha < threshold, adjusted.clip(1, threshold - 1), adjusted.clip(threshold, 254))
    return np.where((alpha == 0) | (alpha == 255), alpha, adjusted).astype(np.uint8)


def fit(alpha, cutoff, address, target, current):
    """Search monotonically from identity to 0.5x or 1.5x in 1/256 increments."""
    threshold = math.ceil(cutoff * 255)
    direction = 1 if target > current else -1
    if current == target:
        return 256, alpha
    values = {}

    def measure(amount):
        if amount not in values:
            candidate = scaled(alpha, 256 + direction * amount, threshold)
            values[amount] = foliage.sampled(candidate, None, cutoff * 255, 2, address)[:2]
        return values[amount][0]

    def first_reaching(value):
        lo, hi = 0, 129
        while lo < hi:
            mid = (lo + hi) // 2
            if direction * (measure(mid) - value) >= 0:
                hi = mid
            else:
                lo = mid + 1
        return lo

    edge = first_reaching(target)
    choices = {0, min(edge, 128), max(0, edge - 1)}
    best = min(choices, key=lambda n: (abs(measure(n) - target), n))
    if best == 0:
        return 256, alpha
    # A wide plateau can put many samples just inside the cutoff at its
    # boundary. Check the middle and both ends for sensitivity before choosing.
    value = measure(best)
    first = first_reaching(value)
    last = first_reaching(math.nextafter(value, direction * math.inf)) - 1
    choices = {first, (first + last) // 2, last}
    for n in choices:
        measure(n)
    gain = 256 + direction * min(choices, key=lambda n: (values[n][1], n))
    return gain, scaled(alpha, gain, threshold)


def transition(fine, coarse, cutoff, address):
    """Check the full transition at eighth-LOD intervals on a separate denser grid."""
    h, w = fine.shape
    nx, ny = max(128, 4 * w), max(128, 4 * h)
    x = (np.arange(nx) + 0.5) / nx
    counts = np.zeros(9, dtype=np.int64)
    for top in range(0, ny, 32):
        y = (np.arange(top, min(top + 32, ny)) + 0.5) / ny
        a = foliage.bilinear(fine, x, y, address)
        b = foliage.bilinear(coarse, x, y, address)
        for i in range(9):
            counts[i] += np.count_nonzero(a * (8 - i) + b * i >= cutoff * 255 * 8)
    return (counts / (nx * ny)).tolist()


def author(raw, width, height, cutoff, address, selected):
    """Return reviewed candidate bytes or None and a before/after report."""
    before = foliage.audit(raw, width, height, cutoff, address=address, min_texels=8)
    original = list(foliage.levels(raw, width, height))
    if not selected or len(set(selected)) != len(selected):
        raise ValueError("Select unique non-base LODs")
    for k in selected:
        if type(k) is not int or not 0 < k < len(original) or not eligible(original[k]):
            raise ValueError(f"Invalid or collapsed target LOD {k}")
    target = before["levels"][0]["filtered"]
    if target in (0, 1):
        raise ValueError("Expected a partly covered cutout texture")
    out = bytearray(raw)
    chain = list(foliage.levels(out, width, height))
    edits = []
    issues = []
    for k in sorted(selected):
        current = before["levels"][k]["filtered"]
        gain, candidate = fit(original[k], cutoff, address, target, current)
        changed = int(np.count_nonzero(original[k] != candidate))
        if changed:
            chain[k][:] = candidate
        edits.append({"lod": k, "gain_q8": gain, "changed_alpha": changed})
    after = foliage.audit(out, width, height, cutoff, address=address, min_texels=8)
    issues.extend(after["failures"])
    if before["sha256"] == after["sha256"]:
        issues.append("no_improvement")
    transitions = []
    for k in sorted({j for level in selected for j in (level - 1, level)}):
        prior = transition(original[k], original[k + 1], cutoff, address)
        updated = transition(chain[k], chain[k + 1], cutoff, address)
        gated = eligible(chain[k + 1])
        transitions.append({"from": k, "gated": gated, "before": prior, "after": updated})
        if gated and max(abs(v - target) for v in updated) > after["max_drift"]:
            issues.append(f"{k}/transition_drift")
        if gated and max(abs(b - a) for a, b in zip(updated, updated[1:])) > after["max_step"]:
            issues.append(f"{k}/transition_step")
    tail = [i for i, a in enumerate(chain) if not eligible(a)]
    report = {
        "candidate_ready": not issues,
        "failures": issues,
        "edits": edits,
        "untouched_tail": tail,
        "before": before,
        "after": after,
        "eighth_lod_transitions": transitions,
    }
    return (bytes(out) if not issues else None), report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rgba", type=Path)
    parser.add_argument("--size", nargs=2, type=int, required=True, metavar=("WIDTH", "HEIGHT"))
    parser.add_argument("--cutoff", type=float, required=True)
    parser.add_argument("--address", choices=("clamp", "repeat"), required=True)
    parser.add_argument("--levels", nargs="+", type=int, required=True)
    parser.add_argument("--output", type=Path, required=True, help="New raw RGBA8 chain")
    parser.add_argument("--report", type=Path, required=True, help="New JSON report")
    args = parser.parse_args()
    try:
        paths = [args.rgba, args.output, args.report]
        if len({p.resolve() for p in paths}) != 3 or args.output.exists() or args.report.exists():
            raise ValueError("Use separate, new output and report paths")
        candidate, report = author(args.rgba.read_bytes(), *args.size, args.cutoff, args.address, args.levels)
        with args.report.open("x", encoding="utf-8") as file:
            json.dump(report, file, indent=2, allow_nan=False)
            file.write("\n")
        if candidate is None:
            print("REJECTED", report["failures"])
            return 1
        with args.output.open("xb") as file:
            file.write(candidate)
        print("CANDIDATE", report["after"]["sha256"], "review untouched tail", report["untouched_tail"])
        return 0
    except (OSError, ValueError, OverflowError) as exc:
        print(f"Invalid authoring request: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
