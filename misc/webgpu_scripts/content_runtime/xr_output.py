"""Offline inventory of sequential stereo WebGPU attachment traces, no GPU required."""
from collections import Counter
import argparse
import json
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def identity(view):
    return view["id"], view["z"], view["mip"]


def inspect_frame(frame, target, fragments):
    """Trace each projection writer back to the latest resolved view in submission order."""
    counts = Counter()
    resolves = {}
    eyes = {}
    side_band = set()
    for index, step in enumerate(frame["passes"]):
        kind = step["type"]
        counts[kind] += 1
        if kind.startswith("copy"):
            for end in ("source", "destination"):
                if step.get(end):
                    side_band.add(step[end]["id"])
            continue
        require(kind in ("render", "compute"), "unknown command")
        if kind == "compute":
            continue
        for color in step["colors"]:
            view = color["view"]
            resolved = color.get("resolve")
            if resolved:
                counts["resolves"] += 1
                require(resolved["s"] == 1 and view["s"] > 1 and
                        all(view[k] == resolved[k] for k in ("w", "h", "fmt")), "invalid resolve")
                resolves[identity(resolved)] = (index, color, step)
            else:
                resolves.pop(identity(view), None)
            if view["id"] != target["id"]:
                require(not resolved or resolved["id"] != target["id"], "direct projection resolve")
                continue
            z = view["z"]
            require(z in (0, 1) and z not in eyes and view["n"] == 1 and view["mip"] == 0,
                    "expected one writer for each stereo slice")
            require(view["s"] == 1 and view["fmt"] == target["fmt"] and color["store"] == "store"
                    and len(step["colors"]) == 1 and step["draws"] == 1 and len(step["pipes"]) == 1,
                    "unexpected projection pass")
            inputs = {identity(v): v for v in step["used"].values()}
            sources = set(inputs).intersection(resolves)
            require(len(sources) == 1, "ambiguous or missing resolved source")
            key = next(iter(sources))
            sampled = inputs.pop(key)
            source_index, source, scene = resolves[key]
            require(source_index > max((e["finalPass"] for e in eyes.values()), default=-1),
                    "stale scene resolve reused across eyes")
            require(all(view[k] == sampled[k] == target[k] for k in ("w", "h")), "scaled result")
            pipe = fragments[step["pipes"][0]]
            target_desc = pipe["targets"][0]
            require(target_desc["format"] == view["fmt"] and pipe.get("src"), "missing final shader")
            eyes[z] = dict(scenePass=source_index, finalPass=index, sceneDraws=scene["draws"],
                           scene=source["view"], sceneLoad=source["load"], sceneStore=source["store"],
                           depth=scene.get("depth"), resolved=sampled, projection=view,
                           otherBindings=list(inputs.values()),
                           formatChange=sampled["fmt"] != view["fmt"], layerLoad=color["load"],
                           finalPipe=step["pipes"][0], blend=bool(target_desc.get("blend")),
                           writeMask=target_desc.get("writeMask", 15))
    require(set(eyes) == {0, 1}, "incomplete stereo output")
    tracked = {e[k]["id"] for e in eyes.values() for k in ("scene", "resolved", "projection")}
    require(not side_band.intersection(tracked), "additional color copy dependency")
    return dict(entry=frame["entry"], frame=frame["frame"], label=frame["label"], counts=dict(counts),
                eyes=[eyes[0], eyes[1]])


def analyze(trace, proof=None):
    require(trace["frames"] and not trace["missing"], "empty or incomplete trace")
    targets = {o["entry"]: o["target"] for o in trace["outputs"]}
    require(len(targets) == len(trace["outputs"]) and all(t["n"] == 2 for t in targets.values()),
            "expected one stereo layer per session")
    frames = []
    eye_checks = []
    for f in trace["frames"]:
        result = inspect_frame(f, targets[f["entry"]], trace["fragments"])
        frames.append(result)
        if "eyes" in f:
            measured = f["eyes"]
            require(len(set(measured["hash"])) == 2 and min(measured["lit"]) > 0
                    and measured["diff"] > 0, "unverified stereo image")
            eye_checks.append(dict(label=f["label"], entry=f["entry"], **measured))
    require(eye_checks and {(r["entry"], r["label"]) for r in frames}
            == {(c["entry"], c["label"]) for c in eye_checks},
            "missing stage readback")
    first = frames[0]["eyes"][0]["projection"]
    require(all(all(eye["projection"][k] == first[k] for k in ("w", "h", "fmt"))
                for f in frames for eye in f["eyes"]), "split traces by projection format and size")
    checked = None
    if proof is not None:
        checked = check_proof(frames, proof)
    return dict(stageChecks=eye_checks, sentinelEyes=checked, frames=frames)


def check_proof(frames, proof):
    """Require an independent same-size sentinel replay for every sampled stage and slice."""
    def key(f, z):
        return f["label"], f["entry"], z

    totals = Counter(key(f, eye["projection"]["z"]) for f in frames for eye in f["eyes"])
    require(Counter(key(p, p["z"]) for p in proof) == totals, "sentinel coverage mismatch")
    require(len({(p["entry"], p["frame"], p["z"]) for p in proof}) == len(proof), "duplicate replay")
    target = frames[0]["eyes"][0]["projection"]
    require(target["fmt"] == "rgba8unorm", "unsupported proof format")
    require(all(not e["blend"] and e["writeMask"] == 15 and e["layerLoad"] == "load"
                for f in frames for e in f["eyes"]), "unsupported initial projection state")
    for p in proof:
        w, h = p["w"], p["h"]
        require((w, h) == (target["w"], target["h"]), "proof size mismatch")
        require(all(p[name] == 0 for name in ("diff0", "diff1", "diffClear")), "sentinel mismatch")
        for state in (["setViewport", 0, 0, w, h, 0, 1], ["setScissorRect", 0, 0, w, h]):
            require([op for op in p["ops"] if isinstance(op, list) and op and op[0] == state[0]]
                    == [state], "missing full coverage evidence")
    return len(proof)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("trace", type=Path)
    cli.add_argument("--proof", type=Path)
    args = cli.parse_args()
    inventory = analyze(json.loads(args.trace.read_bytes()), args.proof and json.loads(args.proof.read_bytes()))
    print(json.dumps(inventory, indent=2))
