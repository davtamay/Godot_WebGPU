"""Qualify a reference pair before computing any perceptual score."""

import argparse
import hashlib
import json
import math
import re
from pathlib import Path

from PIL import Image

# Evidence identities must describe the same canonical inputs on both sides.
CONTRACT = (
    "geometry",
    "materials",
    "lighting",
    "exposure",
    "post_effects",
    "camera_clip",
    "actors_and_animation",
    "hud",
    "display_transform",
)


def _unit(value):
    length = math.hypot(*value)
    if not math.isfinite(length) or length < 1e-8:
        raise ValueError("Invalid camera basis")
    return [x / length for x in value]


def _xyz(value):
    if len(value) != 3 or not all(math.isfinite(v) for v in value):
        raise ValueError("Expected a finite 3D vector")
    return value


def _cross(a, b):
    x, y, z = a
    u, v, w = b
    return [y * w - z * v, z * u - x * w, x * v - y * u]


def _angle(a, b):
    a = _unit(a)
    b = _unit(b)
    return math.degrees(
        math.atan2(
            math.hypot(*_cross(a, b)), sum(x * y for x, y in zip(a, b, strict=True))
        )
    )


def camera_report(route, receipt, size):
    if (
        len(route) != 7
        or not all(math.isfinite(v) for v in route)
        or not 1 <= route[6] <= 179
    ):
        raise ValueError("Invalid route")
    if len(size) != 2 or min(size) < 1:
        raise ValueError("Invalid size")
    forward = _unit([route[i + 3] - route[i] for i in range(3)])
    up = _unit(_cross(_cross(forward, [0, 1, 0]), forward))
    hfov = math.degrees(
        2 * math.atan(math.tan(math.radians(route[6]) * 0.5) * size[0] / size[1])
    )
    error = {
        "meters": math.dist(route[:3], _xyz(receipt["position"])),
        "view_degrees": _angle(forward, _xyz(receipt["direction"])),
        "roll_or_pitch_degrees": _angle(up, _xyz(receipt["up"])),
        "vfov_degrees": abs(receipt["vertical_fov"] - route[6]),
        "hfov_degrees": abs(receipt["horizontal_fov"] - hfov),
    }
    if not all(math.isfinite(v) for v in error.values()):
        raise ValueError("Invalid comparison")
    # 1 mm and 0.01 degree are diagnostic thresholds, not pixel guarantees.
    return {
        "error": error,
        "matched": bool(
            receipt.get("applied", True) is True
            and list(receipt["size"]) == list(size)
            and receipt["scale"] == 1
            and error["meters"] <= 0.001
            and max(v for k, v in error.items() if k.endswith("degrees")) <= 0.01
        ),
    }


def qualify(base, manifest):
    route = manifest["route"]
    frames = []
    for side in ("reference", "candidate"):
        item = manifest[side]
        path = base / item["image"]
        with Image.open(path) as im:
            size = im.size
            im.verify()
        file_hash = hashlib.sha256(path.read_bytes()).hexdigest()
        frames.append(
            {
                "image": str(path),
                "sha256": file_hash,
                "size": list(size),
                "camera": camera_report(route, item["receipt"], size)
                if item.get("receipt")
                else None,
            }
        )
    failures = []
    if frames[0]["size"] != frames[1]["size"]:
        failures.append("raster")
    for frame, side in zip(frames, ("reference", "candidate"), strict=True):
        item = manifest[side]
        if file_hash_invalid(item, frame):
            failures.append(side + "_identity")
        if not frame["camera"] or not frame["camera"]["matched"]:
            failures.append(side + "_camera")
    for key in CONTRACT:
        a = manifest["reference"].get("contract", {}).get(key)
        b = manifest["candidate"].get("contract", {}).get(key)
        if not isinstance(a, str) or not re.fullmatch(r"[0-9a-f]{64}", a) or a != b:
            failures.append(key)
    return {"frames": frames, "blockers": failures, "eligible_for_review": not failures}


def file_hash_invalid(item, frame):
    return item.get("sha256") != frame["sha256"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    args = parser.parse_args()
    try:
        result = qualify(
            args.manifest.parent, json.loads(args.manifest.read_text(encoding="utf8"))
        )
    except (ValueError, OSError, TypeError, KeyError) as exc:
        parser.error(str(exc))
    print(json.dumps(result, indent=2, allow_nan=False))
    return 0 if result["eligible_for_review"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
