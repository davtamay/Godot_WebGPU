"""Add selected fragment recipes to a verified covered-demand packet."""

import argparse
import hashlib
import json
from pathlib import Path
import runpy


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def attach(pack, packet, indices, tools):
    """Index the original pipelines first, then the covered render descriptors."""
    data = packet["data"]
    if digest(data.encode()) != packet["sha"] or len(data) > 65536:
        raise ValueError("Invalid demand digest or size")
    spec = json.loads(data)
    if spec["v"] != 1 or spec["base"] != digest(pack):
        raise ValueError("Demand does not describe this pipeline pack")
    _, body, trim = map(json.loads, pack.splitlines())
    n = len(body["pipelines"])
    covered = spec["rows"]
    if n != spec["count"] or n != len(trim["pipelines"]) or not 1 <= len(covered) <= 16:
        raise ValueError("Pipeline counts disagree")
    if not 1 <= len(indices) <= 16 or len(set(indices)) != len(indices):
        raise ValueError("Choose one to sixteen unique ordinals")
    group = {"modules": body["modules"], "rows": [], "trim": []}
    for i in indices:
        if type(i) is not int or not 0 <= i < n + len(covered):
            raise ValueError("Invalid pipeline ordinal")
        if i < n and (trim["pipelines"][i] or {}).get("fragment"):
            raise ValueError("Already specialized")
        item = body["pipelines"][i] if i < n else covered[i - n]
        stage = dict(item["desc"].get("fragment", {}))
        if item["kind"] != "render" or stage.get("entryPoint") != "main":
            raise ValueError("Expected an explicit render fragment stage")
        stage["module"] = stage["module"]["m"]
        if type(stage["module"]) is not int or not 0 <= stage["module"] < len(body["modules"]):
            raise ValueError("Bad module reference")
        group["rows"].append({"d": {"fragment": stage}, "stages": {}, "index": i})
    compiler = Path(__file__).resolve().parents[1] / "prepare-webgpu-groups.py"
    runpy.run_path(str(compiler))["trim_fragments"](group, tools)
    modules, rows = [], []
    for row in group["rows"]:
        fragment = row["stages"].get("fragment")
        if not fragment:
            raise ValueError(f"Could not specialize pipeline {row['index']}")
        source = group["trim"][fragment["m"]]
        if source not in modules:
            modules.append(source)
        rows.append(dict(index=row["index"], m=modules.index(source), entryPoint=fragment["entryPoint"]))
    result = dict(v=1, covered=packet["sha"], count=n, modules=modules, rows=rows)
    text = json.dumps(result, separators=(",", ":"), sort_keys=True)
    if len(text) > 524288:
        raise ValueError("Specializations exceed the loader budget")
    return dict(packet, fragments=dict(data=text, sha=digest(text.encode())))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("pack", "packet", "tools", "output"):
        parser.add_argument(name, type=Path)
    parser.add_argument("indices", type=int, nargs="+")
    args = parser.parse_args()
    value = attach(args.pack.read_bytes(), json.loads(args.packet.read_bytes()), args.indices, args.tools)
    with args.output.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, separators=(",", ":"))
