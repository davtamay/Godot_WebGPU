"""Compare matched RGBA isolated crown sweeps and shadow-only receiver frames."""

import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image


def pair(base, paths):
    if not isinstance(paths, list) or len(paths) != 2:
        raise ValueError("Each frame must have a control and a candidate")
    values = []
    for path in paths:
        with Image.open(base / path) as image:
            if image.mode != "RGBA":
                raise ValueError("Expected RGBA captures")
            values.append(np.array(image))
    if values[0].shape != values[1].shape:
        raise ValueError("Frame sizes differ")
    return values


def track(samples):
    areas = np.asarray(samples, dtype=float)
    if (
        areas.ndim != 1
        or len(areas) < 20
        or not np.isfinite(areas).all()
        or np.any(areas <= 0)
    ):
        raise ValueError("Provide at least 20 positive areas")
    step = 200 * np.abs(np.diff(areas)) / np.maximum(2, areas[1:] + areas[:-1])
    return {
        "p95": float(np.percentile(step, 95)),
        "peak": float(step.max()),
        "min_area": float(areas.min()),
    }


def evaluate(base, manifest):
    records = {}
    if not manifest.get("shots") or not manifest.get("receivers"):
        raise ValueError("Provide shots and shadow-only receiver pairs")
    for name, frames in manifest["shots"].items():
        samples = [[], []]
        size = None
        for paths in frames:
            for i, frame in enumerate(pair(base, paths)):
                if size is not None and size != frame.shape:
                    raise ValueError("Raster changed during shot")
                size = frame.shape
                alpha = frame[:, :, 3]
                if (
                    alpha[0].any()
                    or alpha[-1].any()
                    or alpha[:, 0].any()
                    or alpha[:, -1].any()
                ):
                    raise ValueError(
                        "Crown must be isolated within a transparent border"
                    )
                samples[i].append(float(alpha.sum()) / 255)
        control, candidate = map(track, samples)
        records[name] = {
            "control": control,
            "candidate": candidate,
            "p95_regression": candidate["p95"] > control["p95"],
            "peak_regression": candidate["peak"] > control["peak"],
        }
    receivers = []
    for paths in manifest["receivers"]:
        a, b = pair(base, paths)
        masks = []
        for frame in (a, b):
            green = frame[:, :, 1].astype(np.int16)
            mask = green < green[0, 0] - 13
            if not mask.any():
                raise ValueError("No shadow detected on the receiver")
            masks.append(mask)
        receivers.append(
            {
                "changed_pixels": int(np.any(a != b, axis=2).sum()),
                "max_delta": int(np.abs(a.astype(np.int16) - b).max()),
                "shadow_mask_changes": int(np.count_nonzero(masks[0] != masks[1])),
            }
        )
    return {
        "shots": records,
        "receivers": receivers,
        "review": any(
            r["peak_regression"] or r["p95_regression"] for r in records.values()
        )
        or any(r["changed_pixels"] for r in receivers),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    args = parser.parse_args()
    try:
        result = evaluate(args.manifest.parent, json.loads(args.manifest.read_bytes()))
    except (ValueError, TypeError, KeyError, OSError) as exc:
        parser.error(str(exc))
    print(json.dumps(result, indent=2, allow_nan=False))
    return int(result["review"])


if __name__ == "__main__":
    raise SystemExit(main())
