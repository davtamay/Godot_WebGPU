#!/usr/bin/env python3
"""Prepare local WebGPU startup options from a private export and a first-scene capture."""
import argparse
import json
import re
from pathlib import Path


def first_images(lines):
    # Keep first-use order. No bytes or textures are reused from the recording.
    result = []
    for line in lines:
        if not line.startswith("WGPU_IMAGE "):
            continue
        name = line[len("WGPU_IMAGE "):].rstrip()
        if len(name) <= 255 and re.fullmatch(r"res://\.godot/imported/[A-Za-z0-9_. -]+\.ctex", name) and ".." not in name and name not in result:
            result.append(name)
            if len(result) == 128:
                break
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--recording", type=Path, help="Console log from ?recordpipelines=fresh&record_images=1")
    args = parser.parse_args()
    options = {}
    if args.recording:
        options["firstImageHints"] = first_images(args.recording.read_text(encoding="utf-8").splitlines())
    print(json.dumps(options))
