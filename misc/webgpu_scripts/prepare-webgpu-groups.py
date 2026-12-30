#!/usr/bin/env python3
"""Build versioned WebGPU render groups from an ordinary grouped recording."""
import argparse
import copy
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_pack(path):
    lines = path.read_bytes().splitlines()
    if len(lines) not in (2, 3):
        raise ValueError("Expected a recorded or exported pipeline pack")
    header, body = map(json.loads, lines[:2])
    if header["version"] != 1 or not header["engine"] or not isinstance(body["pipelines"], list):
        raise ValueError("Missing recording engine revision or pipeline list")
    return header, body


def add(values, value):
    if value not in values:
        values.append(value)
    return values.index(value)


def ref(values, n):
    if type(n) is not int or not 0 <= n < len(values):
        raise ValueError("Invalid recording reference")
    return values[n]


def startup(recording, target):
    """Omit only named render rows. Compute and unsupported rows stay in the startup pack."""
    header, data = read_pack(recording)
    main = {key: [] for key in ("modules", "pls", "bgls", "pipelines")}
    for row in data["pipelines"]:
        if row.get("group") and row["kind"] == "render" and isinstance(row["desc"].get("layout"), dict):
            continue
        saved = copy.deepcopy(row)
        saved.pop("group", None)
        d = saved["desc"]
        if isinstance(d.get("layout"), dict):
            layout = ref(data["pls"], d["layout"]["p"])
            entries = [{"g": add(main["bgls"], ref(data["bgls"], item["g"]))} for item in layout]
            d["layout"] = {"p": add(main["pls"], entries)}
        for stage in ("vertex", "fragment", "compute"):
            if stage in d:
                text = ref(data["modules"], d[stage]["module"]["m"])
                d[stage]["module"] = {"m": add(main["modules"], text)}
        main["pipelines"].append(saved)
    with target.open("xb") as output:
        output.write(encode(header) + b"\n" + encode(main))
    return len(main["pipelines"])


def trim_fragments(group, tools):
    """Specialize only the missing fragment variants. Retain full source for exact lookup and fallback."""
    tint, opt = (next((p for p in (tools / name, tools / (name + ".exe")) if p.is_file()), None)
                 for name in ("tint-trim", "spirv-opt"))
    if not tint or not opt:
        raise FileNotFoundError("Expected tint-trim and spirv-opt in the tools directory")
    memo = {}
    for row in group["rows"]:
        state = row["d"].get("fragment")
        if not state or "fragment" in row["stages"]:
            continue
        code = ref(group["modules"], state["module"])
        entry = state.get("entryPoint", "")
        values = state.get("constants", {})
        if (not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", entry) or not isinstance(values, dict)
                or len(values) > 64 or len(code) > 524288
                or not all(re.fullmatch(r"[0-9]{1,5}", k) and type(v) is int and 0 <= v < 2**32
                           for k, v in values.items())):
            continue
        overrides = ",".join(f"{k}={v}" for k, v in values.items())
        key = (code, entry, overrides)
        if key not in memo:
            memo[key] = None
            with tempfile.TemporaryDirectory(prefix="godot-group-") as folder:
                wd = Path(folder)
                (wd / "source.wgsl").write_bytes(code.encode())
                options = ["--overrides", overrides] if overrides else []
                commands = (
                    [tint.resolve(), "--format", "spirv", "--disable-robustness=true", "--entry-point", entry,
                     *options, "-o", "full.spv", "source.wgsl"],
                    [opt.resolve(), "--target-env=vulkan1.1", "--preserve-interface", "-O", "full.spv", "-o", "small.spv"],
                    [tint.resolve(), "--format", "wgsl", "--allow-non-uniform-derivatives", "-o", "small.wgsl", "small.spv"],
                )
                try:
                    for cmd in commands:
                        subprocess.run(cmd, cwd=wd, check=True, timeout=30, capture_output=True,
                                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                    shader = (wd / "small.wgsl").read_text(encoding="utf-8")
                except (OSError, subprocess.SubprocessError):
                    continue
                match = re.search(r"@fragment\s+fn\s+(\w+)", shader)
                if match and len(shader) < len(code) and len(group["trim"]) < 256:
                    memo[key] = dict(m=add(group["trim"], shader), entryPoint=match[1])
        if memo[key] is not None:
            row["stages"]["fragment"] = memo[key]


def build(recording, pack, output, profile=None, tools=None, existing=()):
    header, data = read_pack(recording)
    exported, body = read_pack(pack)
    if exported != header or any(row.get("group") for row in body["pipelines"]):
        raise ValueError("Use a matching, ungrouped startup pack from this export")
    base = digest(pack.read_bytes())
    groups = {}
    for row in data["pipelines"]:
        name = row.get("group")
        d = copy.deepcopy(row["desc"])
        if not name or row["kind"] != "render" or not isinstance(d.get("layout"), dict):
            continue
        if not isinstance(name, str) or len(name) > 96 or name == "__proto__":
            raise ValueError("Invalid group name")
        g = groups.setdefault(name, dict(v=1, header=header, group=name, base=base, layouts=[], modules=[], trim=[], rows=[]))
        layout = ref(data["pls"], d["layout"]["p"])
        d["layout"] = add(g["layouts"], [ref(data["bgls"], item["g"]) for item in layout])
        for stage in ("vertex", "fragment"):
            if stage in d:
                module = ref(data["modules"], d[stage]["module"]["m"])
                d[stage]["module"] = add(g["modules"], module)
        add(g["rows"], dict(d=d, stages={}))
    for path in existing:
        raw = path.read_bytes()
        group = json.loads(raw)
        name = group["group"]
        if (path.name != "group-" + digest(raw) + ".json" or group["base"] != base or group["header"] != header
                or group["v"] != 1 or not isinstance(name, str) or not 0 < len(name) <= 96 or name == "__proto__"
                or name in groups or not 0 < len(group["rows"]) <= 128 or len(group["trim"]) > 256):
            raise ValueError("Invalid, incompatible or duplicate group: " + str(path))
        groups[name] = group
    if not groups:
        raise ValueError("No named render pipelines with explicit layouts in this recording")
    manifest = dict(v=1, base=base, groups={})
    calibration = dict(base=base, entries={})
    files = {}
    for name, group in groups.items():
        if tools:
            trim_fragments(group, tools)
        raw = encode(group)
        if len(raw) > 16 * 1024 * 1024 or len(group["rows"]) > 128 or len(group["modules"]) > 256 or len(group["layouts"]) > 128:
            raise ValueError("Split this group before exporting: " + name)
        sha = digest(raw)
        manifest["groups"][name] = {"sha": sha, "bytes": len(raw)}
        files["group-" + sha + ".json"] = raw
        if profile and name in profile:
            timing = profile[name]
            if not 0 < timing["ms"] < 15000 or not 0 <= timing["margin"] <= 5000:
                raise ValueError("Invalid observed preparation time or margin")
            calibration["entries"][sha] = dict(ms=timing["ms"], margin=timing["margin"])
    if profile and set(profile) - groups.keys():
        raise ValueError("Unknown group in calibration")
    # External script, loaded before the constructor. Use JSON.parse to preserve
    # data keys. Never put unescaped scene names or shader text into HTML.
    def bind(name, value):
        return b"window[" + encode(name) + b"]=JSON.parse(" + encode(encode(value).decode()) + b");\n"
    files["webgpu-groups.js"] = bind("__godotRenderGroups", manifest) + bind("__godotGateProfile", calibration)
    output.mkdir(parents=True, exist_ok=True)
    for name, raw in files.items():
        path = output / name
        if path.exists() and path.read_bytes() != raw:
            raise FileExistsError("Use a fresh staging directory: " + str(path))
    for name, raw in files.items():
        if not (output / name).exists():
            with (output / name).open("xb") as f:
                f.write(raw)
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    start = sub.add_parser("startup", help="Write a fresh ungrouped startup pack before exporting")
    start.add_argument("recording", type=Path)
    start.add_argument("target", type=Path)
    groups = sub.add_parser("groups", help="Bind recorded groups to the final exported pack")
    groups.add_argument("recording", type=Path)
    groups.add_argument("pack", type=Path)
    groups.add_argument("output", type=Path)
    groups.add_argument("--timings", type=Path, help="Measured milliseconds and margin per group")
    groups.add_argument("--fragment-tools", type=Path, help="Optional Tint / SPIRV-Tools folder. Recheck image fidelity.")
    groups.add_argument("--include", action="append", type=Path, default=[], help="Add a distinct same-pack group JSON")
    args = parser.parse_args()
    if args.command == "startup":
        print(startup(args.recording, args.target), "initial pipelines")
    else:
        timings = json.loads(args.timings.read_bytes()) if args.timings else None
        print(json.dumps(build(args.recording, args.pack, args.output, timings, args.fragment_tools, args.include), indent=2))
