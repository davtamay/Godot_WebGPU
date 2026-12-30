#!/usr/bin/env python3
"""Validate a measured covered startup and emit the optional project-specific profile.

This tool cannot infer a camera, pixel hash, demand signature or device tier.
The inputs come from a trusted project recording. Never copy a profile between builds.
"""
import argparse
import hashlib
import json
import re
from pathlib import Path


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, separators=(",", ":"), allow_nan=False)


def validate(pack, pck, proof, late, schedule):
    lines = pack.read_bytes().splitlines()
    header, body = map(json.loads, lines[:2])
    if len(lines) != 3 or header["version"] != 1 or not json.loads(lines[2]):
        raise ValueError("The late path requires a trimmed pipeline pack")
    if proof["pack"] != digest(pack.read_bytes()) or proof["renderPlan"] != late["sha"]:
        raise ValueError("Recording belongs to a different pack or render plan")
    if late["pack"] != proof["pack"] or digest(late["data"].encode()) != late["sha"]:
        raise ValueError("Wrong descriptor identity")
    rows = json.loads(late["data"])
    if any(rows[key] != header[key] for key in ("engine", "canvas", "features")) or rows["v"] != 1:
        raise ValueError("Wrong device or engine")
    if len(late["data"]) > 2 * 1024 * 1024 or not 1 <= len(rows["rows"]) <= 4:
        raise ValueError("Descriptor count or size out of range")
    if proof["late"] != [-4096 - i for i in range(len(rows["rows"]))]:
        raise ValueError("Unexpected post-verification order")
    if proof["file"] != pck.name or not 0 < pck.stat().st_size <= 2**31:
        raise ValueError("Invalid data file")
    with pck.open("rb") as data:
        hashes = [digest(chunk) for chunk in iter(lambda: data.read(8388608), b"")]
    if len(hashes) < 2 or hashes != proof["blocks"] or len(hashes) != proof["parts"]:
        raise ValueError("Wrong pack parts")
    if not all(re.fullmatch("[0-9a-f]{64}", proof[key]) for key in ("pixels", "signature")):
        raise ValueError("Missing frame evidence")
    profile = proof["profile"]
    if profile["canvas"] != header["canvas"] or profile["samples"] != 4 or proof["format"] != "rgba8unorm":
        raise ValueError("Incompatible target")
    if not (proof["width"] >= 64 and proof["width"] % 64 == 0 and proof["height"] > 0
            and proof["width"] * proof["height"] <= 2097152):
        raise ValueError("Unsupported readback dimensions")
    if not isinstance(proof["sample"], str) or not proof["sample"]:
        raise ValueError("Missing camera sample")
    sync, deferred = schedule["sync"], schedule["deferred"]
    count = len(body["pipelines"])
    if (type(sync) is not int or not 1 <= sync <= min(proof["requests"], 32)
            or not proof["requests"] <= proof["lookups"] <= 192 or not proof["requests"] <= proof["expected"]
            or proof["expected"] + len(deferred) != count or len(set(deferred)) != len(deferred)
            or len(deferred) > 128 or any(row.get("group") for row in body["pipelines"])
            or any(type(i) is not int or i < proof["requests"] or i >= count for i in deferred)):
        raise ValueError("Invalid schedule")
    focused = schedule.get("scene_only", False)
    if type(focused) is not bool:
        raise ValueError("scene_only must be a boolean")
    measured = dict(sync=sync, deferred=deferred, scene_only=focused)
    if "workers" in schedule:
        sizes = schedule["workers"]
        if not (isinstance(sizes, list) and len(sizes) == 2 and
                all(type(count) is int and 0 < count <= 1024 for count in sizes) and sizes[0] <= sizes[1]):
            raise ValueError("Expected [godotPoolSize, emscriptenPoolSize] from the recording")
        measured["workers"] = sizes[:]
    return dict(proof, schedule=measured)


def generate(pack, pck, proof, late, schedule):
    plan = validate(pack, pck, proof, late, schedule)
    # The optional trim table is included inside the verified descriptor data.
    return """(function () {
    const p = JSON.parse(%s);
    Object.freeze(p.blocks);
    Object.freeze(p.late);
    Object.freeze(p.profile);
    Object.freeze(p.schedule.deferred);
    if (p.schedule.workers) Object.freeze(p.schedule.workers);
    Object.freeze(p.schedule);
    window.__webgpuFirstRender = Object.freeze(JSON.parse(%s));
    window.__godotReadyPlan = Object.freeze(p);
}());
""" % (encode(encode(plan)), encode(encode(late)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("pack", "pck", "proof", "late", "schedule", "output"):
        parser.add_argument(key, type=Path)
    args = parser.parse_args()
    js = generate(args.pack, args.pck, *(json.loads(arg.read_bytes()) for arg in (args.proof, args.late, args.schedule)))
    with args.output.open("x", encoding="utf-8", newline="\n") as out:
        out.write(js)
