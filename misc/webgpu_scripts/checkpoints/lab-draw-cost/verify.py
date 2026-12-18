"""Validate the lab replay and recalculate its paired GPU timings. Python stdlib only."""
from bisect import bisect_right
from collections import Counter
from copy import deepcopy
from hashlib import sha256
from pathlib import Path
from statistics import median
from zipfile import ZipFile
import json
import sys

ROOT = Path(__file__).resolve().parent
HERE = "2c5f970d75b0a54d5810c4b36fe2037310983fc073602742f367547404c091ea"
PRIOR = "874c61c9aa9c9752fc56c21e2ef350eef771a54611bd7758ff769d752ec69e43"
HISTORY = "0777a94ff290fae636f163d5aefcc90dcd2f76a3b27bb87191d074b533d0ae2a"
MODES = ["candidate", "stock", "rest", "eligibleStock", "sky", "repeat"]
FULL = {"candidate", "stock", "eligibleStock", "repeat"}
BIT = 1 << 17
BUDGET = 1000 / 60


def check(value, detail):
    if not value:
        raise ValueError(detail)


def digest(data):
    return sha256(data).hexdigest()


def archive(path, expected, files=None):
    check(digest(path.read_bytes()) == expected, path.name)
    with ZipFile(path) as z:
        return {k: z.read(k) for k in files or z.namelist()}


def catalog(files):
    candidate = json.loads(files["candidate-pipeline.json"])
    stock = json.loads(files["stock-pipeline.json"])
    pairs = {}

    def source(key):
        data = files["wgsl/" + key + ".wgsl"]
        check(digest(data) == key, "shader digest")
        return data

    for fragment, match in json.loads(files["match.json"]).items():
        for i, j in match["pairs"]:
            d = deepcopy(candidate[i])
            check(i not in pairs and d["fragment"]["module"] == fragment, "identity")
            pairs[i] = j
            v = source(d["vertex"]["module"])
            f = source(fragment)
            old = b"var<uniform      > draw_call"
            check(v.count(old) == f.count(old) == 1, "uniform declaration")
            check(v.replace(old, b"var<storage, read> draw_call") == source(stock[j]["vertex"]["module"]), "vertex")
            check(b"draw_call" not in source(match["stock"]), "original fragment reads spare words")
            d["vertex"]["module"] = stock[j]["vertex"]["module"]
            d["fragment"]["module"] = match["stock"]
            for stage in ["vertex", "fragment"]:
                d[stage]["constants"]["1"] &= ~BIT
            slot = d["layout"][0][-1]
            check(slot["binding"] == 510 and slot["buffer"]["type"] == "uniform" and
                  slot["buffer"]["hasDynamicOffset"] and slot["visibility"] == 3, "draw binding")
            slot["visibility"] = 1
            slot["buffer"]["type"] = "read-only-storage"
            check(d == stock[j], "other pipeline state changed")
    check(len(pairs) == len(set(pairs.values())) == 16, "pipeline mapping")
    return {i: bool(candidate[i]["fragment"]["constants"]["1"] & BIT) for i in pairs}


def run(data, files, previous, variant, reverse):
    check(data["complete"] and not data["errors"] and data["visible"] == "visible", "page")
    check(data["harness"] == digest(files["lab.js"]) and data["runner"] == digest(files["run.mjs"]), "recorder")
    check(data["batch"] == 48 and data["reverse"] == reverse, "run order")
    check(data["build"] == previous["build"] == json.loads(files["play-build.json"]), "build")
    check(data["ready"] == previous["ready"] and data["meta"] == previous["reports"][0]["metadata"], "route")
    check(data["meta"]["quality"] == "high" and data["meta"]["msaa"] == 4, "quality")
    check(data["phases"][-1]["phase"] == "laboratory", "lab")
    gpu = data["gpu"]
    check(not gpu["errors"] and not gpu["pending"] and gpu["timestamp"] and gpu["arch"] == "blackwell", "GPU")
    check(len(gpu["lab"]) == 24, "frames")
    rows = []
    for i, frame in enumerate(gpu["lab"]):
        check(frame["index"] == i and [frame["width"], frame["height"]] == [1614, 650], "frame")
        checks = frame["checks"]
        check(set(checks) == FULL and all(x == {"diff": 0, "seen": 4 * 1614 * 650}
                                         for x in checks.values()), "HDR")
        c = frame["detail"]
        eligible = c["eligible"]["draws"]
        draws = frame["counts"]["geometry"]
        check(draws == eligible + 4 and c["otherUniform"]["draws"] == 4 and
              c["other"]["draws"] == 0 and c["sky"]["draws"] == 1, "draw counts")
        check(not any(c[k]["indirect"] or c[k]["bundled"] for k in ["otherUniform", "eligible"]), "direct draws")
        actual = c["byPipeline"]
        check(sum(actual.values()) == draws and
              sum(n for p, n in actual.items() if variant[int(p)]) == eligible, "eligibility")
        check(frame["commands"] == dict(stock=draws, eligibleStock=eligible, rest=eligible,
                                        sky=draws, repeat=0, candidate=0), "replay substitutions")
        order = MODES[::-1] if reverse else MODES
        k = i % len(order)
        half = order[k:] + order[:k]
        check(frame["order"] == half + half[::-1], "counterbalance")
        stamps = frame["ns"]
        check(len(stamps) == 13 and all(isinstance(x, int) and x > 0 for x in stamps), "GPU clock")
        # Keep durations as integer nanoseconds until after the paired difference.
        total = Counter()
        for mode, ns in zip(frame["order"], stamps[1:]):
            total[mode] += ns
        rows.append((total, c))
    return rows


def summarize(rows):
    unit = 2 * 48 * 1000
    def delta(a, b):
        values = [r[a] - r[b] for r, c in rows]
        return dict(median_us=median(values) / unit, median_abs_us=median(map(abs, values)) / unit,
                    positive=sum(v > 0 for v in values), ties=values.count(0), negative=sum(v < 0 for v in values))

    def share(key):
        return median(c["eligible"][key] / (c["eligible"][key] + c["otherUniform"][key]) for r, c in rows)

    counts = Counter()
    for r, c in rows:
        counts.update(c["byPipeline"])
    return dict(frames=len(rows), eligible_draws=sum(c["eligible"]["draws"] for r, c in rows),
                geometry_draws=sum(counts.values()), by_pipeline=dict(counts),
                eligible_share={k: share(k) for k in ["draws", "instances", "triangles"]},
                median_us={k: median(r[k] for r, c in rows) / unit for k in MODES},
                eligible_marginal=delta("candidate", "rest"),
                marginal_share=median((r["candidate"] - r["rest"]) / r["candidate"] for r, c in rows),
                full_saving=delta("stock", "candidate"), eligible_only_saving=delta("eligibleStock", "candidate"),
                repeat=delta("repeat", "candidate"),
                pass_fraction_saved=median((r["stock"] - r["candidate"]) / r["stock"] for r, c in rows))

def phone(old, meta):
    check(not any(old[k] for k in ("errors", "gpuErrors", "cpuDropped", "interrupted")), "phone trace")
    for k in ("viewport", "msaa", "profile", "fidelity", "quality"):
        check(meta[k] == old["metadata"][k], k)
    pos = old["positions"]
    times = [p["at"] for p in pos]
    check(times == sorted(set(times)), "replay clock")
    phases = {p["phase"]: p["at"] for p in old["phases"]}
    bins = {"early": [], "slow": []}
    for f in old["sampled"]:
        t = f["at"]
        if not phases["laboratory"] <= t < phases["extraction"]:
            continue
        i = bisect_right(times, t)
        a, b = pos[i - 1:i + 1]
        sec = a["seconds"] + (b["seconds"] - a["seconds"]) * (t - a["at"]) / (b["at"] - a["at"])
        key = "early" if 24.5 <= sec < 30 else "slow" if 30.5 <= sec < 42 else None
        if not key:
            continue
        span = f["span"]
        passes = f["passes"]
        check(f["skipped"] == 0 and all(x["t"] + x["ms"] <= y["t"] + 1e-6
                                       for x, y in zip(passes, passes[1:])), "pass timing overlap")
        check(abs(passes[-1]["t"] + passes[-1]["ms"] - span) < 1e-6, "frame span")
        scene, = [p for p in passes if {"SceneForwardClusteredShaderRD", "SkyShaderRD"} <=
                  {old["dictionary"][index] for index in p["l"]}]
        check(scene["size"] == [1614, 650] and scene["samples"] == 4 and scene["format"] == "rgba16float", "scene")
        ms = scene["ms"]
        bins[key].append(dict(second=sec, frame=f["frame"], span_ms=span, scene_ms=ms, before_ms=scene["t"],
                              after_ms=span - ms - scene["t"], outside_ms=span - ms, half_cost_ms=span - ms / 2,
                              needed_fraction=max(0, span - BUDGET) / ms))
    check([len(x) for x in bins.values()] == [4, 9], "history windows")
    result = {"engine": old["metadata"]["engine"], "budget_ms": BUDGET}
    for name, frames in bins.items():
        result[name] = dict(frames=frames, median={k: median(row[k] for row in frames) for k in frames[0]
                                                   if k not in ("second", "frame")},
                            misses={k: sum(f[k] > BUDGET for f in frames)
                                    for k in ("span_ms", "half_cost_ms", "outside_ms")})
    return result


def rounded(value):
    if isinstance(value, float):
        return round(value, 6)
    if isinstance(value, dict):
        return {k: rounded(v) for k, v in value.items()}
    if isinstance(value, list):
        return [rounded(v) for v in value]
    return value


def analyze():
    files = archive(ROOT / "evidence.zip", HERE)
    prior = archive(ROOT.parent / "specular-inputs/evidence.zip", PRIOR, ["candidate-live.json"])
    history = archive(ROOT.parent / "route-hitches/evidence.zip", HISTORY, ["history.json"])
    previous = json.loads(prior["candidate-live.json"])
    variant = catalog(files)
    groups = [run(json.loads(files[name + ".json"]), files, previous, variant, i == 1)
              for i, name in enumerate(["forward", "reverse"])]
    return rounded(dict(forward=summarize(groups[0]), reverse=summarize(groups[1]),
                        pooled=summarize(groups[0] + groups[1]),
                        without_first=summarize(groups[0][1:] + groups[1][1:]),
                        phone=phone(json.loads(history["history.json"]), previous["reports"][0]["metadata"])))


if __name__ == "__main__":
    output = analyze()
    path = ROOT / "results.json"
    if sys.argv[1:] == ["--write"]:
        path.write_bytes((json.dumps(output, indent=2) + "\n").encode())
    else:
        check(json.loads(path.read_bytes()) == output, "summary")
    print("Verified all 48 replays, 192 HDR comparisons, matched pipeline states and archived S25 calculations.")
