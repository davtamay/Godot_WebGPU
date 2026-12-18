#!/usr/bin/env python3
"""Exercise the current SSAO/SSIL depth shader with a local Vulkan or D3D12 device."""
import argparse
from math import floor, isfinite, log2
from pathlib import Path
import json
import shutil
import struct
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parents[3] / "servers/rendering/renderer_rd/shaders/effects/ss_effects_downsample.glsl"


def reduce_block(values):
    closest = min(values)
    weights = [max(0.0, 1.0 - (v - closest) ** 2) for v in values]
    return sum(w * v for w, v in zip(weights, values)) / sum(weights)


def pyramid(case, source):
    # The renderer deinterleaves the full image into four half-width planes.
    w, h = case["w"], case["h"]
    stride = 2 if case["mode"] == 3 else 1
    cols, rows = (w + 1) // (stride * 2), (h + 1) // (stride * 2)
    planes = []
    for layer in range(4):
        plane = []
        for j in range(rows):
            y = min(h - 1, (2 * j + layer // 2) * stride)
            for i in range(cols):
                x = min(w - 1, (2 * i + layer % 2) * stride)
                z = source[y * w + x]
                plane.append(5.0 - 4.0 * z if case["ortho"] else 1.0 / (1.125 - z))
        planes.append(plane)
    yield planes
    for level in range(1, 5 if case["mode"] == 6 else 4):
        offsets = [j * cols + i for j in range(0, rows - 1, 2) for i in range(0, cols - 1, 2)]
        if level == 4:
            planes = [[plane[k] for k in offsets] for plane in planes]
        else:
            planes = [[reduce_block([p[k], p[k + cols], p[k + 1], p[k + cols + 1]]) for k in offsets]
                      for p in planes]
        yield planes
        cols, rows = cols // 2, rows // 2


def compare(folder, driver, case, source):
    data = (folder / (driver + "-" + case["tag"] + ".bin")).read_bytes()
    offset = 0
    for level, planes in enumerate(pyramid(case, source)):
        for layer, values in enumerate(planes):
            actual = struct.unpack_from(f"<{len(values)}e", data, offset)
            offset += 2 * len(values)
            for i, (want, got) in enumerate(zip(values, actual)):
                # R16F stores may truncate. Internal reductions use full floats.
                ulp = 2.0 ** (floor(log2(want)) - 10)
                if not isfinite(got) or abs(got - want) > 1.01 * ulp:
                    raise ValueError(f"{case['tag']} mip {level} layer {layer} pixel {i} got {got}, expected {want}")
    if offset != len(data):
        raise ValueError("Unexpected output length")
    return offset // 2


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--godot", required=True, type=Path, help="Path to a Godot editor with a GPU driver")
    parser.add_argument("--driver", choices=["vulkan", "d3d12"], default="vulkan")
    parser.add_argument("--shader", type=Path, default=SOURCE)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        (folder / "project.godot").write_text('config_version=5\n[application]\nconfig/name="DepthTest"\n')
        shutil.copyfile(HERE / "probe.gd", folder / "probe.gd")
        cases, sources = [], []
        for i, (w, h) in enumerate([(32, 32), (65, 67), (126, 98), (257, 129)]):
            # Dyadic inputs give predictable clamp-to-edge and projection results.
            z = [((13 * x + 37 * y + x * y % 23) % 48 + 1) / 64 for y in range(h) for x in range(w)]
            sources.append(z)
            (folder / f"in{i}.bin").write_bytes(struct.pack(f"<{len(z)}f", *z))
            for mode in (2, 3, 6):
                for ortho in (False, True):
                    cases.append(dict(input=i, w=w, h=h, mode=mode, ortho=ortho, tag=f"s{i}m{mode}o{int(ortho)}"))
        (folder / "cases.json").write_text(json.dumps(cases))
        log = folder / "run.log"
        subprocess.run([args.godot.resolve(), "--path", folder, "--rendering-driver", args.driver,
                        "--audio-driver", "Dummy", "--resolution", "256x200", "--log-file", log,
                        "--script", "res://probe.gd", "--", args.shader.resolve()], check=True, timeout=90)
        lines = log.read_text(encoding="utf8")
        if "ERROR" in lines or f"PROBE {args.driver} " not in lines:
            raise ValueError(lines[-1000:])
        samples = sum(compare(folder, args.driver, c, sources[c["input"]]) for c in cases)
        print(f"{args.driver} passed {len(cases)} cases and {samples} depth samples")


if __name__ == "__main__":
    main()
