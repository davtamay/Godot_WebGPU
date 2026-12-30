"""Optional CPU ColorVideoVDP analysis of a pinned, constant-rate SDR shot."""
import argparse
from importlib.metadata import version
import json
import math
from pathlib import Path
import sys

import numpy as np

from capture_sequence import read, region, require


def load_shot(plan, reference_root, candidate_root):
    require(plan.get("version") == 1 and plan.get("layout") == "mono", "Use one mono capture per eye")
    frames = plan["frames"]
    require(isinstance(frames, list) and 2 <= len(frames) <= 4096, "Expected a continuous clip")
    size = plan["size"]
    require(len(size) == 2 and all(type(n) is int and 0 < n <= 16384 for n in size), "Invalid frame size")
    crop = plan.get("crop", [0, 0, *size])
    roi = region(crop, size)
    w, h = crop[2] - crop[0], crop[3] - crop[1]
    require(min(w, h) >= 64 and w * h * len(frames) <= 64 * 1024 * 1024, "Use a shorter shot or native crop")
    fps = plan["fps"]
    require(type(fps) in (int, float) and math.isfinite(fps) and 1 <= fps <= 240, "Invalid playback rate")
    require(plan["display"] in {"standard_fhd", "standard_4k", "standard_hmd"}, "Use a documented preset")
    labels, paths, pins = set(), [set(), set()], []
    buffers = [np.empty((len(frames), h, w, 3), dtype=np.uint8) for _ in range(2)]
    for i, frame in enumerate(frames):
        name = frame["id"]
        require(isinstance(name, str) and name.strip() and name not in labels, "Invalid or repeated frame")
        require(type(frame.get("tick")) is int and frame["tick"] == frames[0]["tick"] + i, "Nonconsecutive ticks")
        require(frame.get("cut", False) is False, "Split the input at camera cuts")
        labels.add(name)
        pair = {"id": name, "tick": frame["tick"]}
        for arm, (field, root) in enumerate([("reference", reference_root), ("candidate", candidate_root)]):
            path = (root / frame[field]).resolve()
            require(path not in paths[arm], "Repeated capture path")
            paths[arm].add(path)
            rgb, digest = read(root, frame[field], size)
            require(digest == frame[field + "_sha256"], "Changed " + field + " frame " + name)
            buffers[arm][i] = rgb[roi]
            pair[field] = digest
        pins.append(pair)
    return buffers, {"fps": fps, "display": plan["display"], "crop": crop, "size": size, "frames": pins}


def measure(plan, reference_root, candidate_root, threads=2):
    """Return one score for the sequence. No per-frame score averaging."""
    (ref, test), report = load_shot(plan, reference_root, candidate_root)
    require(type(threads) is int and 1 <= threads <= 16, "Invalid CPU thread count")
    import torch
    import pycvvdp

    torch.set_num_threads(threads)
    with torch.inference_mode():
        metric = pycvvdp.cvvdp(display_name=report["display"], device=torch.device("cpu"), quiet=True)
        value, _ = metric.predict(test, ref, dim_order="FHWC", frames_per_second=report["fps"])
    score = float(value.item())
    require(math.isfinite(score), "Non-finite metric")
    report.update(jod=score, cvvdp=version("cvvdp"), torch=version("torch"), device="cpu")
    return report


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    for name in ("manifest", "reference", "candidate"):
        ap.add_argument(name, type=Path)
    ap.add_argument("--report", required=True, type=Path)
    ap.add_argument("--threads", default=2, type=int)
    args = ap.parse_args()
    try:
        result = measure(json.loads(args.manifest.read_bytes()), args.reference, args.candidate, args.threads)
        with args.report.open("x", encoding="utf-8") as output:
            json.dump(result, output, indent=2, allow_nan=False)
        print(f'{len(result["frames"])} frames, {result["fps"]} fps, {result["display"]}, {result["jod"]:.5f} JOD')
    except (ValueError, KeyError, TypeError, OSError, ImportError, RuntimeError) as exc:
        print(f"Motion review failed: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
