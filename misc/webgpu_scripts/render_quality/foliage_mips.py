#!/usr/bin/env python3
"""Check stored RGBA8 mip chains against a shader's alpha scissor threshold."""

import argparse
import json
import math
import sys
from hashlib import sha256
from pathlib import Path

import numpy as np


def levels(raw, width, height):
    """Godot Image.get_data(), RGBA8 with the complete chain to 1x1."""
    if not (0 < width <= 16384 and 0 < height <= 16384 and max(width, height) > 1):
        raise ValueError("Invalid mip chain dimensions")
    offset = 0
    while True:
        size = width * height * 4
        if offset + size > len(raw):
            raise ValueError("Incomplete RGBA8 mip chain")
        yield np.frombuffer(raw, dtype=np.uint8, count=size, offset=offset).reshape(height, width, 4)[:, :, 3]
        offset += size
        if width == height == 1:
            break
        width = max(width // 2, 1)
        height = max(height // 2, 1)
    if offset != len(raw):
        raise ValueError("Trailing data after mip chain")


def bilinear(alpha, x, y, address="clamp"):
    """Normalized UVs and the declared address mode. Process bounded strips."""
    h, w = alpha.shape
    x = x * w - 0.5
    y = y * h - 0.5
    i = np.floor(x).astype(int)
    j = np.floor(y).astype(int)
    fx = x - i
    fy = y - j

    def index(value, extent):
        if address == "repeat":
            return value % extent
        if address == "clamp":
            return value.clip(0, extent - 1)
        raise ValueError("Expected clamp or repeat addressing")

    i0, i1 = index(i, w), index(i + 1, w)

    def row(indices):
        line = index(indices, h)[:, None]
        return alpha[line, i0] * (1 - fx) + alpha[line, i1] * fx

    return row(j) * (1 - fy[:, None]) + row(j + 1) * fy[:, None]


def sampled(alpha, next_alpha, cutoff, band, address="clamp"):
    """Sample at least twice per texel per axis at integer and halfway LODs."""
    h, w = alpha.shape
    counts = np.zeros(3, dtype=np.int64)
    histogram = np.zeros(256, dtype=np.int64)
    middle = 0
    # Extra subpixel phases on tiny levels keep coverage quantization below 0.1%.
    sx, sy = max(32, 2 * w), max(32, 2 * h)
    x = (np.arange(sx) + 0.5) / sx
    for top in range(0, sy, 32):
        y = (np.arange(top, min(top + 32, sy)) + 0.5) / sy
        a = bilinear(alpha, x, y, address)
        histogram += np.bincount(a.astype(np.uint8).ravel(), minlength=256)
        for i, t in enumerate((cutoff - band, cutoff, cutoff + band)):
            counts[i] += np.count_nonzero(a >= t)
        if next_alpha is not None:
            middle += np.count_nonzero((a + bilinear(next_alpha, x, y, address)) * 0.5 >= cutoff)
    total = sx * sy
    coverage = histogram[::-1].cumsum()[::-1] / total
    return float(counts[1] / total), float((counts[0] - counts[2]) / total), middle / total, coverage


def audit(
    raw,
    width,
    height,
    cutoff,
    *,
    address="clamp",
    band=2,
    min_texels=32,
    max_drift=0.05,
    max_step=0.05,
    max_sensitive=0.05,
):
    """Measure delivered alpha. No synthetic mip generation or texture edits."""
    if not (0 < cutoff < 1 and 0 <= band < min(cutoff, 1 - cutoff) * 255):
        raise ValueError("Expected a normalized cutoff and a valid band in byte levels")
    if not 1 <= min_texels <= width * height or any(not 0 <= v <= 1 for v in (max_drift, max_step, max_sensitive)):
        raise ValueError("Invalid texel or fraction limits")
    chain = list(levels(raw, width, height))
    result = []
    failures = []
    previous = None
    for k, alpha in enumerate(chain):
        next_alpha = chain[k + 1] if k + 1 < len(chain) else None
        filtered, sensitive, middle, coverage = sampled(alpha, next_alpha, cutoff * 255, band, address)
        if k == 0:
            base = filtered
        active = alpha.size >= min_texels
        row = {
            "lod": k,
            "size": [alpha.shape[1], alpha.shape[0]],
            "gated": active,
            "center": float((alpha >= cutoff * 255).mean()),
            "filtered": filtered,
            "sensitive": sensitive,
            "drift": filtered - base,
        }
        if next_alpha is not None:
            row["half_lod"] = middle
        if previous is not None:
            row["step"] = filtered - previous["filtered"]
            # A counterfactual per-level cutoff helps diagnose authoring issues.
            # Do not apply it to the measured transitions or the pass criteria.
            nearest = min(range(1, 256), key=lambda t: (abs(coverage[t] - base), abs(t - cutoff * 255)))
            row["closest_byte_cutoff"] = nearest
            row["coverage_at_closest"] = float(coverage[nearest])
        flags = []
        if filtered in (0, 1):
            flags.append("empty" if filtered == 0 else "solid")
        if abs(filtered - base) > max_drift:
            flags.append("drift")
        if sensitive > max_sensitive:
            flags.append("sensitive")
        if previous is not None:
            if abs(row["step"]) > max_step:
                flags.append("step")
            mid = previous["half_lod"]
            if abs(mid - base) > max_drift or max(abs(mid - filtered), abs(mid - previous["filtered"])) > max_step:
                flags.append("transition")
        row["flags"] = flags
        if active:
            failures.extend(f"{k}/{flag}" for flag in flags)
        previous = row
        result.append(row)
    return {
        "pass": not failures,
        "failures": failures,
        "sha256": sha256(raw).hexdigest(),
        "cutoff": cutoff,
        "address": address,
        "first_passing_byte": math.ceil(255 * cutoff),
        "band": band,
        "min_texels": min_texels,
        "max_drift": max_drift,
        "max_step": max_step,
        "max_sensitive": max_sensitive,
        "levels": result,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rgba", type=Path)
    parser.add_argument("--size", nargs=2, type=int, required=True, metavar=("WIDTH", "HEIGHT"))
    parser.add_argument("--cutoff", type=float, required=True)
    parser.add_argument("--address", choices=("clamp", "repeat"), default="clamp")
    parser.add_argument("--band", type=int, default=2, help="Scissor threshold uncertainty in 8-bit levels")
    parser.add_argument("--min-texels", type=int, default=32)
    parser.add_argument("--max-drift", type=float, default=0.05)
    parser.add_argument("--max-step", type=float, default=0.05)
    parser.add_argument("--max-sensitive", type=float, default=0.05)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    try:
        report = audit(
            args.rgba.read_bytes(),
            *args.size,
            args.cutoff,
            address=args.address,
            band=args.band,
            min_texels=args.min_texels,
            max_drift=args.max_drift,
            max_step=args.max_step,
            max_sensitive=args.max_sensitive,
        )
        data = json.dumps(report, indent=2, allow_nan=False)
        if args.report:
            if args.report.resolve() == args.rgba.resolve():
                raise ValueError("Refusing texture overwrite")
            args.report.write_text(data + "\n", encoding="utf-8")
            print("PASS" if report["pass"] else "CHANGES", len(report["levels"]), "levels")
        else:
            print(data)
        return 0 if report["pass"] else 1
    except (OSError, ValueError, OverflowError) as exc:
        print(f"Invalid foliage evidence: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
