#!/usr/bin/env python3
"""Prepare local WebGPU startup options from a private export and a first-scene capture."""
import argparse
import hashlib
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


def exported_parts(path):
    """Write optional siblings next to an export. Serve them with the same access and cache controls."""
    if path.suffix != ".pck" or not 8 * 1024**2 < path.stat().st_size <= 2 * 1024**3:
        raise ValueError("Expected a main PCK over 8 MiB, at most 2 GiB")
    hashes = []
    with path.open("rb") as src:
        while part := src.read(8 * 1024**2):
            digest = hashlib.sha256(part).hexdigest()
            target = path.with_name(path.name + "." + digest + ".pck")
            if target.exists():
                if target.read_bytes() != part:
                    raise ValueError("Corrupt existing part")
            else:
                with target.open("xb") as dst:
                    dst.write(part)
            hashes.append(digest)
    return hashes


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--recording", type=Path, help="Console log from ?recordpipelines=fresh&record_images=1")
    parser.add_argument("--pack", type=Path, help="Export versioned main pack parts next to a private uncompressed PCK")
    args = parser.parse_args()
    options = {}
    if args.recording:
        options["firstImageHints"] = first_images(args.recording.read_text(encoding="utf-8").splitlines())
    if args.pack:
        options["mainPackParts"] = exported_parts(args.pack)
    print(json.dumps(options))
