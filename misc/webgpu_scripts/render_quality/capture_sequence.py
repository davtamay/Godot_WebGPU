#!/usr/bin/env python3
"""Compare matched SDR frames without masking motion, shadows or differences between eyes."""

import argparse
import json
import math
import sys
from hashlib import sha256
from io import BytesIO
from pathlib import Path

import numpy as np
from PIL import Image

# Display-space code levels except for the clipping fraction. Tune for the
# codec and capture route using repeated controls, never the candidate.
DEFAULTS = {
    "mean_rgb": 2,
    "local_rgb": 16,
    "local_darkening": 12,
    "local_brightening": 12,
    "p99_luma": 10,
    "clipping_change": 0.01,
    "local_temporal": 12,
    "local_stereo": 12,
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def limit(value):
    require(type(value) in (int, float) and math.isfinite(value) and value >= 0, "Invalid limit")
    return value


def region(rect, size):
    require(len(rect) == 4 and all(type(v) is int for v in rect), "Expected integer rectangle")
    left, top, right, bottom = rect
    require(0 <= left < right <= size[0] and 0 <= top < bottom <= size[1], "Rectangle outside eye")
    return np.s_[top:bottom, left:right]


def read(root, name, size):
    path = (root / name).resolve()
    require(path.is_relative_to(root.resolve()), "Capture outside root")
    raw = path.read_bytes()
    with Image.open(BytesIO(raw)) as im:
        require(
            list(im.size) == size and im.mode in ("RGB", "RGBA") and not getattr(im, "is_animated", False),
            f"Expected one RGB or RGBA frame at the declared resolution: {name}",
        )
        if im.mode == "RGBA":
            require(im.getchannel("A").getextrema() == (255, 255), "Composite transparent images first")
        return np.asarray(im.convert("RGB")), sha256(raw).hexdigest()


def hotspot(values, window, offset):
    """Mean over every possible square, including features straddling grid cells."""
    require(type(window) is int and 0 < window <= min(values.shape), "Window does not fit")
    sums = np.pad(values.cumsum(0, dtype=np.float64).cumsum(1), ((1, 0), (1, 0)))
    n = window
    response = sums[n:, n:] - sums[n:, :-n] - sums[:-n, n:] + sums[:-n, :-n]
    y, x = np.unravel_index(response.argmax(), response.shape)
    return float(response[y, x]) / (n * n), [int(x) + offset[0], int(y) + offset[1]]


def perceptual(reference, candidate, options, window, rect, maps, tag):
    """Load FLIP only when requested. Process each eye independently in sRGB."""
    require(isinstance(options, dict) and set(options) <= {"ppd", "max_mean", "max_local"}, "Invalid FLIP options")
    ppd = limit(options["ppd"])
    require(1 <= ppd <= 300, "Expected FLIP pixels per degree in [1, 300]")
    try:
        from importlib.metadata import version

        import flip_evaluator
    except ImportError as exc:
        raise ValueError("FLIP requested. Install flip-evaluator in the analysis environment") from exc

    def srgb(a):
        return np.ascontiguousarray(a, dtype=np.float32) / 255.0

    errors, _, _ = flip_evaluator.evaluate(
        srgb(reference),
        srgb(candidate),
        "LDR",
        inputsRGB=True,
        applyMagma=False,
        computeMeanError=False,
        parameters={"ppd": float(ppd)},
    )
    require(errors.shape == (*candidate.shape[:2], 1) and np.isfinite(errors).all(), "Invalid FLIP map")
    errors = errors[:, :, 0]
    local, at = hotspot(errors, window, rect)
    result = {
        "version": version("flip-evaluator"),
        "ppd": ppd,
        "mean": float(errors.mean(dtype=np.float64)),
        "local": local,
        "window": at,
        "p99": float(np.percentile(errors, 99)),
        "peak": float(errors.max()),
    }
    if maps is not None:
        maps.mkdir(parents=True, exist_ok=True)
        filename = tag + ".npy"
        with (maps / filename).open("xb") as out:
            np.save(out, errors, allow_pickle=False)
        result["map"] = filename
    return result


def analyze(reference, candidate, previous, probes, rect, window, limits, prior_probes=None):
    """Compare one cropped eye. previous is the preceding signed luma error."""
    require(reference.shape == candidate.shape, "Mismatched eye dimensions")
    weights = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
    a = reference @ weights
    b = candidate @ weights
    residual = b - a
    channels = np.abs(candidate.astype(np.int16) - reference)
    peak = int(channels.max())
    rgb = channels.mean(axis=2)
    del channels

    def white(image):
        return np.all(image >= 252, axis=2).mean()

    def black(image):
        return np.all(image <= 3, axis=2).mean()

    measures = {
        "mean_rgb": float(rgb.mean()),
        "p99_luma": float(np.percentile(np.abs(residual), 99)),
        "clipping_change": float(
            max(abs(white(reference) - white(candidate)), abs(black(reference) - black(candidate)))
        ),
    }
    windows = {}
    for name, values in (
        ("local_rgb", rgb),
        ("local_darkening", np.maximum(-residual, 0)),
        ("local_brightening", np.maximum(residual, 0)),
    ):
        measures[name], windows[name] = hotspot(values, window, rect)
    if previous is not None:
        # Remove the matching camera/animation change before looking for pops.
        measures["local_temporal"], windows["local_temporal"] = hotspot(np.abs(residual - previous), window, rect)
    failures = [name for name, value in measures.items() if value > limits[name]]
    subjects = {}
    x, y, right, bottom = rect
    for name, probe in probes.items():
        require(
            set(probe)
            <= {
                "rect",
                "max_delta",
                "anchor",
                "max_contrast_delta",
                "max_step",
                "min_luma",
                "dark_below",
                "max_dark_fraction",
            },
            "Unknown probe field: " + name,
        )
        px, py, u, v = probe["rect"]
        sample = region([px - x, py - y, u - x, v - y], (right - x, bottom - y))
        delta = float(residual[sample].mean(dtype=np.float64))
        subjects[name] = {
            "reference": float(a[sample].mean(dtype=np.float64)),
            "candidate": float(b[sample].mean(dtype=np.float64)),
            "delta": delta,
        }
        if abs(delta) > limit(probe["max_delta"]):
            failures.append("probe:" + name)
        if "min_luma" in probe and subjects[name]["candidate"] < limit(probe["min_luma"]):
            failures.append("dim:" + name)
        if "dark_below" in probe or "max_dark_fraction" in probe:
            threshold = limit(probe["dark_below"])
            allowed = limit(probe["max_dark_fraction"])
            require(threshold <= 255 and allowed <= 1, "Invalid probe darkness limits")
            fraction = float((b[sample] < threshold).mean())
            subjects[name]["dark_fraction"] = fraction
            if fraction > allowed:
                failures.append("dark:" + name)
    for name, probe in probes.items():
        subject = subjects[name]
        anchor = probe.get("anchor")
        contrast = subject["delta"]
        if anchor is not None:
            require(anchor in subjects and anchor != name, "Invalid probe anchor for " + name)
            contrast -= subjects[anchor]["delta"]
            subject["anchor"] = anchor
        subject["contrast_delta"] = contrast
        if "max_contrast_delta" in probe:
            require(anchor is not None, "Missing probe anchor for " + name)
            if abs(contrast) > limit(probe["max_contrast_delta"]):
                failures.append("contrast:" + name)
        if "max_step" in probe:
            maximum = limit(probe["max_step"])
            subject["step_limit"] = maximum
            if prior_probes is not None:
                prior = prior_probes.get(name, {})
                require(
                    prior.get("step_limit") == maximum and prior.get("anchor") == anchor,
                    "Changed tracked probe: " + name,
                )
                step = contrast - prior["contrast_delta"]
                subject["step"] = step
                if abs(step) > maximum:
                    failures.append("step:" + name)
    for name, prior in (prior_probes or {}).items():
        if "step_limit" in prior:
            require("step_limit" in subjects.get(name, {}), "Lost tracked probe: " + name)
    return residual, {
        "max_channel": peak,
        "changed_pixels": int(np.count_nonzero(rgb)),
        "metrics": {k: round(v, 6) for k, v in measures.items()},
        "windows": windows,
        "probes": subjects,
        "failures": failures,
    }


def evaluate(plan, reference_root, candidate_root, flip_maps=None):
    require(plan.get("version") == 1 and plan["frames"], "Missing frames or unsupported version")
    size = plan["size"]
    require(len(size) == 2 and all(type(k) is int and k > 0 for k in size), "Invalid image size")
    layout = plan.get("layout", "mono")
    require(layout in ("mono", "side_by_side"), "Unsupported layout")
    eyes = ["left", "right"] if layout == "side_by_side" else ["mono"]
    width = size[0] // len(eyes)
    require(width * len(eyes) == size[0], "Unequal eye widths")
    rect = plan.get("crop", [0, 0, width, size[1]])
    crop = region(rect, (width, size[1]))
    window = plan.get("window", 12)
    limits = DEFAULTS.copy()
    for key, value in plan.get("limits", {}).items():
        require(key in limits, "Unknown limit: " + key)
        limits[key] = limit(value)
    previous = {}
    prior_probes = {}
    require(flip_maps is None or "flip" in plan, "FLIP maps require FLIP settings")
    results = {}
    passed = True
    for frame in plan["frames"]:
        label = frame["id"]
        require(isinstance(label, str) and label and label not in results, "Duplicate or missing frame id")
        require(type(frame.get("cut", False)) is bool, "cut must be boolean")
        if frame.get("cut"):
            previous.clear()
            prior_probes.clear()
        reference, sha = read(reference_root, frame["reference"], size)
        candidate, current = read(candidate_root, frame["candidate"], size)
        if "reference_sha256" in frame:
            require(sha == frame["reference_sha256"], "Baseline changed: " + label)
        probes = frame.get("probes", {})
        require(set(probes).issubset(eyes), "Unknown eye in probes")
        cap = frame.get("max_channel", 255)
        require(type(cap) is int and 0 <= cap <= 255, "max_channel must be in [0, 255]")
        result = {
            "reference_sha256": sha,
            "candidate_sha256": current,
            "max_channel_limit": cap,
            "eyes": {},
            "failures": [],
        }
        for i, eye in enumerate(eyes):
            r = reference[:, i * width : (i + 1) * width][crop]
            c = candidate[:, i * width : (i + 1) * width][crop]
            require(np.any(r != r[0, 0]), f"Uniform reference image: {label}/{eye}")
            previous[eye], metrics = analyze(
                r, c, previous.get(eye), probes.get(eye, {}), rect, window, limits, prior_probes.get(eye)
            )
            prior_probes[eye] = metrics["probes"]
            if "flip" in plan:
                options = plan["flip"]
                metrics["flip"] = perceptual(r, c, options, window, rect, flip_maps, f"{len(results):06d}-{eye}")
                for key in ("mean", "local"):
                    field = "max_" + key
                    if field in options and metrics["flip"][key] > limit(options[field]):
                        metrics["failures"].append("flip:" + key)
            if metrics["max_channel"] > cap:
                metrics["failures"].append("max_channel")
            if not np.any(c != c[0, 0]):
                metrics["failures"].append("uniform_candidate")
            result["eyes"][eye] = metrics
            result["failures"].extend(eye + "/" + name for name in metrics["failures"])
        if len(eyes) == 2:
            require(
                not np.array_equal(reference[:, :width][crop], reference[:, width:][crop]),
                "Stereo reference contains duplicate eyes",
            )
            if np.array_equal(candidate[:, :width][crop], candidate[:, width:][crop]):
                result["failures"].append("duplicate_eyes")
            stereo, at = hotspot(np.abs(previous["left"] - previous["right"]), window, rect)
            result["local_stereo"] = round(stereo, 6)
            result["stereo_window"] = at
            if stereo > limits["local_stereo"]:
                result["failures"].append("local_stereo")
        results[label] = result
        passed = passed and not result["failures"]
    return {"pass": passed, "limits": limits, "window": window, "layout": layout, "crop": rect, "frames": results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--flip-maps", type=Path, help="Save per-eye FLIP error arrays as .npy (exclusive create)")
    args = parser.parse_args()
    try:
        plan = json.loads(args.manifest.read_bytes())
        result = evaluate(plan, args.reference, args.candidate, args.flip_maps)
        data = json.dumps(result, indent=2, allow_nan=False)
        if args.report:
            output = args.report.resolve()
            require(output != args.manifest.resolve(), "Refusing manifest overwrite")
            for frame in plan["frames"]:
                for name in ("reference", "candidate"):
                    require(output != (getattr(args, name) / frame[name]).resolve(), "Refusing capture overwrite")
            args.report.write_text(data + "\n", encoding="utf-8")
            print("PASS" if result["pass"] else "CHANGES", len(result["frames"]), "frames")
        else:
            print(data)
        return 0 if result["pass"] else 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, RuntimeError) as exc:
        print(f"Invalid capture evidence: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
