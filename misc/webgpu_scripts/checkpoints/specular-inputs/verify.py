"""Recalculate workstation medians and cross-check saved image and build receipts."""
from hashlib import sha256
import json
from math import isfinite
from pathlib import Path
from statistics import median
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
DIGEST = "874c61c9aa9c9752fc56c21e2ef350eef771a54611bd7758ff769d752ec69e43"


def require(ok, label):
    if not ok:
        raise ValueError(label)


def sha(data):
    return sha256(data).hexdigest()


def pair(rows, a, b):
    delta = [round(r[a] - r[b], 6) for r in rows]
    return {
        "median_us": [round(median(r[x] for r in rows), 6) for x in (a, b)],
        "saved_us": round(median(delta), 6),
        "wins": sum(x > 0 for x in delta),
        "n": len(rows),
    }


def check_inputs(test):
    c = test["cases"][0]
    p = c["info"]["pcMath"]["checks"]
    q = c["info"]["godot"]["checks"]
    require(p["covered"] == q["covered"] == 1331726 and p["flat"] == q["flat"], "coverage")
    require(q["shared"] == p["shared"], "shared inputs")
    require(q["meta"]["flags"] == [[0xff000000, 1], [0xff000010, 1], [0xff000000, 1]], "captured flags")
    require(len(q["equality"]) == 34 and not q["rejected"], "diagnostics")
    for key, value in q["equality"].items():
        group = key.split("_")[0]
        expected = {"spec": q["stages"]["specular"]["hash"], "full": q["hash"],
                    "blocked": q["equality"]["blocked_clone"], "baked": q["equality"]["baked_clone"]}
        require(value == expected[group], key)
    require(q["hash"] != q["equality"]["blocked_clone"] == q["equality"]["baked_clone"], "mask response")
    rows = c["rows"]
    results = {}
    for label, pc in [("spec", "pcMath.specular"), ("full", "pcMath.both")]:
        base = f"godot.{label}_native"
        results[label] = {"gap": pair(rows, base, pc)}
        for key in test["labels"]:
            if key.startswith(f"godot.{label}_"):
                results[label][key.split("_")[1]] = pair(rows, base, key)
    return results, q


def compiled(c, family, images):
    checks = {k: v["checks"] for k, v in c["info"].items()}
    image = lambda q: (q["hash"], q["spec"], q["flat"], q["covered"])
    key = c["n"], c["fx"]
    for name, q in checks.items():
        require(images.setdefault(key, image(q)) == image(q), str((key, name)))
        if family in ("match", "safety"):
            require(q["uniform"] == (name == "all"), "wrong binding")
        if family != "safety":
            require(q["covered"] == 1331726 and [x["instances"] for x in q["calls"]] == [1, 2], "draws")
            expected = [name in ("prior", "batch", "all"), name in ("batch", "all")]
            require([x["shared"] for x in q["calls"]] == expected, name)
    rows = c["rows"]
    if family == "safety":
        require(set(checks) == {"control", "all"} and not rows, "feature check")
        return checks["all"]["hash"]
    if family == "native":
        return {k: pair(rows, k + ".lit", "batch.lit") for k in ("base", "prior")}
    if family == "address":
        q = checks["batch"]
        for mode, value in q["images"].items():
            require(value == q["spec" if mode.endswith("Spec") else "hash"], mode)
        require(q["stats"]["entry"]["buffer"]["type"] == "read-only-storage", "source address")
        return {a: pair(rows, "batch." + a, "batch." + b) for a, b in
                [("lit", "copy"), ("copy", "uniform"), ("copySpec", "uniformSpec")]}
    return {k: pair(rows, "control." + k, "all." + k) for k in ("lit", "spec", "repeat", "specRepeat")}


def study(files):
    out, images = {}, {}
    for family, harness, rounds in [("inputs", "input", 52), ("native", "native", 36),
                                     ("address", "address", 40), ("match", "match", 24)]:
        for order in ("forward", "reverse"):
            label = family + "-" + order
            d = json.loads(files[label + ".json"])
            require(sha(files[harness + ".mjs"]) == d["harness"], label)
            require(d["reverse"] == (order == "reverse"), label)
            expected = [0] if family == "inputs" else [0, 4, 14]
            require(sorted(c["n"] for c in d["cases"]) == expected, label)
            for c in d["cases"]:
                rows = c["rows"]
                require(len(rows) == rounds and all(set(r) == set(rows[0]) and
                        all(isfinite(x) and x > 0 for x in r.values()) for r in rows), label)
            if family == "inputs":
                out[label], q = check_inputs(d)
                ref = q["hash"], q["stages"]["specular"]["hash"], q["flat"], q["covered"]
                require(images.setdefault((0, "sun"), ref) == ref, "sun reference")
            else:
                for arm, build in d["build"].items():
                    require(build == json.loads(files[arm + "-build.json"]), "manifest " + arm)
                out[label] = {str(c["n"]): compiled(c, family, images) for c in d["cases"]}
    return out, images

def features(files, images):
    d = json.loads(files["safety.json"])
    require(sha(files["match.mjs"]) == d["harness"], "feature harness")
    require(d["build"] == json.loads(files["match-forward.json"])["build"], "feature builds")
    hashes = {c["fx"]: compiled(c, "safety", images) for c in d["cases"]}
    require(set(hashes) == {"sunmask", "suncast", "sunshadow", "sunspot", "sundecal", "none"}, "coverage")
    require(hashes["sunmask"] == hashes["none"] != images[0, "sun"][0] != hashes["suncast"], "sun checks")
    require(hashes["sunspot"] != images[4, "sun"][0] != hashes["sundecal"], "local lights and decal")
    return hashes


def materials(files):
    d = json.loads(files["guards/native-forward.json"])
    require(d["pinned"] == json.loads(files["guards/native-build.json"]), "materials build")
    results = {}
    for case in d["observations"]:
        key = case["feature"]
        a, b = (case["states"][k] for k in ["off", "on"])
        require(a["draws"] == b["draws"] and a["draws"]["instances"] == 2048, key)
        require(a["draws"]["color"] == "rgba16float", key)
        require(a["checks"]["hash"] == b["checks"]["hash"], key)
        require(a["checks"]["flat"] == b["checks"]["flat"], key)
        for i, state in enumerate((a, b)):
            checks = state["checks"]
            require(checks["covered"] == 1274382 and checks["colors"] > 100, key)
            require(set(checks["images"].values()) == {checks["hash"]}, key)
            require(bool(checks["stages"]), key)
            for stage in checks["stages"]:
                require(stage["uniform"] == bool(i), key)
                require(stage["flagged"] == (i == 1 and ("equal" in key or "tile" in key)), key)
        results[key] = a["checks"]["hash"]
    require(len(results) == 6, "materials")
    require(len({results[k] for k in ("batch-custom-equal-1", "batch-custom-scale-equal-1",
                                       "batch-custom-scale-split-1")}) == 3, "transform and layer responses")
    return results

def gameplay(files, names):
    build = json.loads(files["play-build.json"])
    for key in ["all", "control"]:
        require(build["changes"] == json.loads(files[key + "-build.json"])["driver_delta"], "driver")
    require(build["changes"] == json.loads(files["guards/native-build.json"])["delta"], "stress code")
    require(build["stock"]["index.wasm"] == build["candidate"]["index.wasm"], "runtime")
    require(build["shaderCounts"] == [104, 104], "shader count")
    require(build["template"] == json.loads(files["control-build.json"])["template"], "template")
    out = {}
    metadata = None
    for name in names:
        game = json.loads(files[name + "-live.json"])
        require(game["build"] == build and game["complete"] and game["visible"] == "visible", name)
        require(not game["errors"] and not game["audit"]["errors"] and game["audit"]["deviceLost"] is None, name)
        candidate = game["arm"] == "candidate"
        require(name.startswith(game["arm"]) and (game["audit"]["both"] > 0) == candidate, name)
        event = game["events"][-1]
        require(event["event"] == "mission_complete" and event["saved"] == 6 and event["seconds"] >= 89.9, name)
        report = game["reports"][0]
        meta = report["metadata"]
        require(meta["quality"] == "high" and meta["msaa"] == 4 and meta["engine"] == build["base"], name)
        require(meta["fidelity"] == game["ready"]["fidelity"]["state"], "fidelity")
        if metadata is None:
            metadata = meta
        require(meta == metadata, "game settings")
        audit = game["audit"]
        record = {"pipelines": audit["created"], "shared_uniform": audit["both"],
                  "ready_ms": round(audit["readyMs"], 2), "phase_ms": round(audit["phaseMs"], 2),
                  "warmup_peak_ms": report["phases"]["warmup"]["max_ms"]}
        for phase in ("forest", "laboratory", "extraction"):
            p = report["phases"][phase]
            require(p["frames"] > 0, name)
            record[phase] = {k: round(p[k], 4) for k in
                             ("mean_ms", "p95_ms", "p99_ms", "max_ms", "frames", "over_33_ms", "over_50_ms")}
        if "back" in name:
            times = game["tailFrames"]
            intervals = [round(b - a, 3) for a, b in zip(times, times[1:])]
            require(len(times) > 1 and min(intervals) >= 0, "animation callbacks")
            record["tail_callbacks"] = {"samples": len(intervals), "median_ms": median(intervals),
                                        "max_ms": max(intervals), "over_50_ms": sum(t > 50 for t in intervals)}
        out[name] = record
    return out


def analyze(files):
    out, images = study(files)
    timed = [json.loads(files["match-" + order + ".json"]) for order in ("forward", "reverse")]
    out["pooled"] = {}
    for n in (0, 4, 14):
        rows = [r for d in timed for c in d["cases"] if c["n"] == n for r in c["rows"]]
        out["pooled"][str(n)] = {
            "opaque": pair(rows, "control.lit", "all.lit"),
            "specular": pair(rows, "control.spec", "all.spec"),
            "noise": pair(rows, "control.lit", "control.repeat"),
        }
    out["features"] = features(files, images)
    out["materials"] = materials(files)
    out["gameplay"] = gameplay(files, ["stock", "candidate", "candidate-back", "stock-back"])
    return out


if __name__ == "__main__":
    archive = ROOT / "evidence.zip"
    require(sha(archive.read_bytes()) == DIGEST, "archive digest")
    with ZipFile(archive) as z:
        results = analyze({k: z.read(k) for k in z.namelist()})
    path = ROOT / "results.json"
    if sys.argv[1:] == ["--write"]:
        path.write_bytes((json.dumps(results, indent=2) + "\n").encode())
    else:
        require(json.loads(path.read_bytes()) == results, "summary")
    print("Verified the archive, paired timings, HDR digests, build identities and mission receipts.")
