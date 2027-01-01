"""Attach measured offscreen work to a verified first-view demand packet."""

import argparse
import hashlib
import json
from pathlib import Path

FORMATS = {"rgb10a2unorm", "rg11b10ufloat", "r16float", "rg16float", "r32float", "rg32float"}


def eligible(entry):
    desc = entry["desc"]
    targets = desc.get("fragment", {}).get("targets")
    return (
        entry["kind"] == "render"
        and "vertex" in desc
        and type(desc.get("layout", {}).get("p")) is int
        and isinstance(targets, list)
        and (targets or "depthStencil" in desc)
        and all(target and target.get("format") in FORMATS for target in targets)
    )


def annotate(pack, packet, samples, *, demand_only=False):
    """Use view and transition request counters ordered by original pipeline ordinal."""
    header, body, *_ = pack.splitlines()
    canvas = json.loads(header)["canvas"]
    pipelines = json.loads(body)["pipelines"]
    base = hashlib.sha256(pack).hexdigest()
    if hashlib.sha256(packet["data"].encode()).hexdigest() != packet["sha"]:
        raise ValueError("Changed input packet")
    plan = json.loads(packet["data"])
    count = len(pipelines)
    if plan["v"] != 1 or plan["base"] != base or plan["count"] != count or not plan["rows"]:
        raise ValueError("Demand packet does not match pack")
    if any(p.get("group") for p in pipelines):
        raise ValueError("Named groups already own scheduling")
    if not samples:
        raise ValueError("Missing first-view observations")
    workers = samples[0]["workers"]
    if type(workers) is not int or workers <= 0:
        raise ValueError("Invalid worker count")
    for sample in samples:
        if sample["base"] != base or sample["canvas"] != canvas or sample["workers"] != workers:
            raise ValueError("Mixed pack, canvas or worker counts")
        counters = sample["requests"]
        if not isinstance(counters, list) or len(counters) != count + len(plan["rows"]):
            raise ValueError("Incomplete pipeline coverage")
        if any(type(n) is not int or n < 0 for n in counters) or not any(counters[:count]):
            raise ValueError("Invalid first-view demand")
    order = [
        i for i, entry in enumerate(pipelines)
        if eligible(entry) and all(s["requests"][i] == 0 for s in samples)
    ]
    if not order or 3 * len(order) > count:
        raise ValueError("No bounded schedule for these observations")
    plan["after"] = {"workers": workers, "canvas": canvas, "order": order}
    if demand_only:
        plan["after"]["demandOnly"] = True
    data = json.dumps(plan, separators=(",", ":"))
    if len(data) > 65536:
        raise ValueError("Packet exceeds loader limit")
    return {"data": data, "sha": hashlib.sha256(data.encode()).hexdigest()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("pack", "packet", "samples"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--demand-only", action="store_true", help="Use after recording the entire latency-sensitive route")
    args = parser.parse_args()
    result = annotate(args.pack.read_bytes(), json.loads(args.packet.read_bytes()), json.loads(args.samples.read_bytes()),
                      demand_only=args.demand_only)
    print(json.dumps(result, separators=(",", ":")))
