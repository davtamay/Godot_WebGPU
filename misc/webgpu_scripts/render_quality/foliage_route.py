#!/usr/bin/env python3
"""Rasterize bent foliage cards along a perspective orbit to test the cutout handoff."""

import argparse
import json
import math
import sys
from hashlib import sha256
from pathlib import Path

import foliage_mips
import numpy as np


def raster(cards, eye, target, viewport, fov):
    """Pixel-center samples of two parallelograms per card with perspective-correct UVs."""
    width, height = viewport
    forward = target - eye
    forward /= np.linalg.norm(forward)
    right = np.cross(forward, [0, 1, 0])
    right /= np.linalg.norm(right)
    down = np.cross(forward, right)
    focal = height / (2 * math.tan(math.radians(fov) * 0.5))
    camera = np.stack((right * focal + forward * (width / 2), down * focal + forward * (height / 2), forward))
    points = (cards - eye) @ camera.T
    if np.any(points[:, :, 2] <= 0):
        raise ValueError("Keep the entire test crown in front of the camera")
    halves = np.concatenate([points[:, :4], points[:, 2:]], axis=0)
    offsets = np.repeat([0.0, 0.5], len(cards))
    p = halves[:, 0]
    transform = np.stack((halves[:, 2] - p, halves[:, 1] - p, p), axis=2)
    # A homography maps local (s, v, 1) to screen (x*z, y*z, z).
    xy = halves[:, :, :2] / halves[:, :, 2, None]
    low = np.clip(np.floor(xy.min(axis=1)).astype(int), 0, viewport)
    high = np.clip(np.ceil(xy.max(axis=1)).astype(int), 0, viewport)
    count = (high - low).prod(axis=1)
    good = (count > 0) & (np.abs(np.linalg.det(transform)) > 1e-8)
    count = count[good]
    if count.sum() > 2_000_000:
        raise ValueError("Too many bounding-box samples. Reduce resolution or isolate a smaller crown")
    low = low[good]
    width_px = high[good, 0] - low[:, 0]
    ids = np.repeat(np.arange(len(count)), count)
    local = np.arange(len(ids)) - np.repeat(count.cumsum() - count, count)
    x = low[ids, 0] + local % width_px[ids]
    y = low[ids, 1] + local // width_px[ids]
    inv = np.linalg.inv(transform[good])
    h = inv[ids, :, 0] * (x + 0.5)[:, None] + inv[ids, :, 1] * (y + 0.5)[:, None] + inv[ids, :, 2]
    inside = (h[:, 2] > 0) & (h[:, 0] >= 0) & (h[:, 1] >= 0) & (h[:, 0] < h[:, 2]) & (h[:, 1] < h[:, 2])
    h, ids, x, y = h[inside], ids[inside], x[inside], y[inside]
    if len(h) == 0:
        raise ValueError("Empty frame")
    uv = h[:, :2] / h[:, 2, None]
    derivatives = []
    for axis, pixel in enumerate((x, y)):
        neighbor = h + inv[ids, :, axis] * (1 - 2 * (pixel % 2))[:, None]
        if np.any(np.abs(neighbor[:, 2]) < 1e-12):
            raise ValueError("Degenerate derivative")
        derivatives.append((neighbor[:, :2] / neighbor[:, 2, None] - uv) * [0.5, 1.0])
    uv[:, 0] = uv[:, 0] * 0.5 + offsets[good][ids]
    return uv, derivatives, x + y * width


def trilinear(chain, uv, lod):
    """Clamped linear mip sampler for independent point coordinates."""
    alpha = np.zeros(len(uv))
    for k, image in enumerate(chain):
        take = np.abs(lod - k) < 1
        if not take.any():
            continue
        height, width = image.shape
        x, y = (uv[take] * [width, height] - 0.5).T
        i, j = np.floor(x).astype(int), np.floor(y).astype(int)
        fx, fy = x - i, y - j
        i0, i1 = i.clip(0, width - 1), (i + 1).clip(0, width - 1)
        j0, j1 = j.clip(0, height - 1), (j + 1).clip(0, height - 1)
        upper = image[j0, i0] * (1 - fx) + image[j0, i1] * fx
        lower = image[j1, i0] * (1 - fx) + image[j1, i1] * fx
        alpha[take] += (upper * (1 - fy) + lower * fy) * (1 - np.abs(lod[take] - k))
    return alpha / 255.0


def handoff(uv, footprint_sq, alpha, cutoff, extent, span):
    """CPU counterpart of foliage_handoff.gdshaderinc."""
    x = np.clip((footprint_sq - span[0] ** 2) / (span[1] ** 2 - span[0] ** 2), 0.0, 1.0)
    weight = x * x * (3 - 2 * x)
    p = (uv * 2 - 1) / extent
    envelope = np.clip(cutoff * (2 - (p * p).sum(axis=1)), 0.0, 1.0)
    return alpha * (1 - weight) + envelope * weight


def evaluate(
    raw,
    texture_size,
    cards,
    *,
    cutoff=0.32,
    extent=(1.0, 0.50066),
    span=(32.0, 64.0),
    frames=121,
    distances=(45.0, 240.0),
    angles=(-15.0, 15.0),
    viewport=(1600, 622),
    fov=69.0,
    max_step=0.05,
    max_error=0.05,
):
    if not (
        0 < cutoff < 1
        and 0 < span[0] < span[1]
        and all(0 < v <= 1 for v in extent)
        and 0 < fov < 179
        and 2 <= frames <= 4096
        and all(0 < v <= 16384 for v in viewport)
        and all(math.isfinite(v) for v in (*distances, *angles, *span))
        and min(distances) > 0
        and 0 <= max_step <= 1
        and 0 <= max_error <= 1
    ):
        raise ValueError("Invalid route or material")
    chain = list(foliage_mips.levels(raw, *texture_size))
    cards = np.asarray(cards, dtype=np.float64)
    if cards.ndim != 3 or cards.shape[1:] != (6, 3) or not len(cards) or not np.isfinite(cards).all():
        raise ValueError("Expected cards with six 3D vertices each")
    across = cards[:, 1::2] - cards[:, ::2]
    if not np.allclose(across, across[:, :1], atol=1e-5):
        raise ValueError("Expected two parallelograms per spray")
    target = (cards.min(axis=(0, 1)) + cards.max(axis=(0, 1))) * 0.5
    coverage = foliage_mips.sampled(chain[0], None, cutoff * 255, 0)[0]
    result = []
    for distance, angle in zip(np.linspace(*distances, frames), np.radians(np.linspace(*angles, frames))):
        eye = target + distance * np.array([math.sin(angle), 0, math.cos(angle)])
        uv, gradients, pixels = raster(cards, eye, target, viewport, fov)
        rho = np.maximum(*[np.sum((d * texture_size) ** 2, axis=1) for d in gradients])
        lod = (0.5 * np.log2(np.maximum(rho, 1))).clip(0, len(chain) - 1)
        source = trilinear(chain, uv, lod)
        trial = handoff(uv, rho, source, cutoff, extent, span)
        row = {
            "eye": eye.tolist(),
            "samples": len(pixels),
            "silhouette": int(np.unique(pixels).size),
            "near_samples": int(np.count_nonzero(rho <= span[0] ** 2)),
            "far_samples": int(np.count_nonzero(rho >= span[1] ** 2)),
            "near_changes": int(np.count_nonzero((source != trial) & (rho <= span[0] ** 2))),
        }
        for name, a in (("original", source), ("candidate", trial)):
            mask = a.astype(np.float32) >= np.float32(cutoff)
            reduced = a.astype(np.float16) >= np.float16(cutoff)
            row[name] = {
                "coverage": float(mask.mean()),
                "visible_pixels": int(np.unique(pixels[mask]).size),
                "half_storage_disagreements": int((reduced != mask).sum()),
            }
        result.append(row)
    summary = {}
    for name in ("original", "candidate"):
        values = np.array([r[name]["coverage"] for r in result])
        pixels = np.array([r[name]["visible_pixels"] for r in result])
        steps = np.abs(np.diff(pixels)) / np.maximum(1.0, (pixels[1:] + pixels[:-1]) / 2)
        summary[name] = {
            "mean": float(values.mean()),
            "min": float(values.min()),
            "max": float(values.max()),
            "mean_absolute_error": float(np.abs(values - coverage).mean()),
            "largest_step": float(np.abs(np.diff(values)).max()),
            "p95_relative_silhouette_step": float(np.percentile(steps, 95)),
            "half_storage_disagreements": sum(r[name]["half_storage_disagreements"] for r in result),
        }
    checks = {
        "handoff_reached": any(r["far_samples"] for r in result),
        "near_preserved": not any(r["near_changes"] for r in result),
        "lower_error": summary["candidate"]["mean_absolute_error"] < summary["original"]["mean_absolute_error"],
        "max_error": summary["candidate"]["mean_absolute_error"] <= max_error,
        "max_step": summary["candidate"]["largest_step"] <= max_step,
    }
    failures = [k for k, v in checks.items() if not v]
    return {
        "pass": not failures,
        "failures": failures,
        "max_step": max_step,
        "max_error": max_error,
        "texture_sha256": sha256(raw).hexdigest(),
        "cards": len(cards),
        "viewport": viewport,
        "texture_size": texture_size,
        "fov_y": fov,
        "target": target.tolist(),
        "cutoff": cutoff,
        "extent": extent,
        "span": span,
        "base_coverage": coverage,
        "summary": summary,
        "frames": result,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rgba", type=Path)
    parser.add_argument("cards", type=Path, help="JSON list of six-vertex spray cards")
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--size", type=int, nargs=2, required=True)
    parser.add_argument("--frames", type=int, default=121)
    parser.add_argument("--distances", type=float, nargs=2, default=(45.0, 240.0))
    parser.add_argument("--angles", type=float, nargs=2, default=(-15.0, 15.0))
    parser.add_argument("--viewport", type=int, nargs=2, default=(1600, 622))
    parser.add_argument("--fov", type=float, default=69.0)
    parser.add_argument("--cutoff", type=float, default=0.32)
    parser.add_argument("--extent", type=float, nargs=2, default=(1.0, 0.50066))
    parser.add_argument("--span", type=float, nargs=2, default=(32.0, 64.0))
    parser.add_argument("--max-step", type=float, default=0.05)
    parser.add_argument("--max-error", type=float, default=0.05)
    args = vars(parser.parse_args())
    try:
        geometry = args.pop("cards").read_bytes()
        output = args.pop("report")
        result = evaluate(args.pop("rgba").read_bytes(), args.pop("size"), json.loads(geometry), **args)
        result["cards_sha256"] = sha256(geometry).hexdigest()
        with output.open("x", encoding="utf-8") as file:
            json.dump(result, file, indent=2, allow_nan=False)
            file.write("\n")
        print(result["summary"], "failures", result["failures"])
        return 0 if result["pass"] else 1
    except (OSError, ValueError, TypeError, OverflowError, np.linalg.LinAlgError) as exc:
        print(f"Invalid route evidence: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
