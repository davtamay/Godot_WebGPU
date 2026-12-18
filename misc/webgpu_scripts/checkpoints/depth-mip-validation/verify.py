"""Audit the workstation receipts. Run test-shader.py for a fresh native GPU test."""
from collections import Counter
from hashlib import sha256
from itertools import product
import json
import math
from pathlib import Path
from statistics import median
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
ARCHIVE = "f4d28279942af286b720857c7e2090dd8d3219b7ac2d516995689582c71a8efa"
PARENT = "0c26f5dd84b64426453f8c552d28050756c7f860c62b5ff494ea8d9bd0fefd9a"
MODES = (2, 3, 6)
SIZES = ((32, 32), (65, 67), (126, 98), (257, 129), (513, 337), (1614, 650))


def need(condition, message):
    if not condition:
        raise ValueError(message)


def digest(buf):
    return sha256(buf).hexdigest()


def load():
    data = ROOT / "evidence.zip"
    parent = ROOT.parent / "ssil-gather-layers/evidence.zip"
    need(digest(data.read_bytes()) == ARCHIVE and digest(parent.read_bytes()) == PARENT, "archive integrity")
    with ZipFile(data) as z, ZipFile(parent) as previous:
        files = {p: json.loads(z.read(p)) for p in z.namelist() if p.endswith(".json")}
        need(z.read("depth-mip-writers.patch") == previous.read("depth-mip-writers.patch"), "reviewed change")
        swap = json.loads(previous.read("swap.json"))
        for key, ref in (("base", "untouched"), ("fix", "corrected")):
            for m in MODES:
                need(files["shaders.json"][key][str(m)] == swap[ref]["modules"][m], "candidate identity")
        for name in ("stock", "fix"):
            need(digest(z.read("driver/" + name + ".txt")) == files["inputs.json"][name], "GLSL")
    return files


def samples(files):
    need(files["webprobe.json"] == dict(errors=[], device=["nvidia", "blackwell"]), "WebGPU device")
    cases = [dict(w=w, h=h, mode=m, ortho=bool(o), input=i, tag=f"s{i}m{m}o{o}")
             for (i, (w, h)), m, o in product(enumerate(SIZES), MODES, (0, 1))]
    need(files["cases.json"] == cases, "projection and dimension coverage")
    result = {}
    for api in ("vulkan", "d3d12", "webgpu"):
        out = Counter()
        for c in cases:
            pair = files["measurements.json"][c["tag"]][api]
            div = 2 if c["mode"] == 3 else 1
            w, h = (c["w"]+1)//2//div, (c["h"]+1)//2//div
            need(len(pair["base"]) == len(pair["fix"]) == (5 if c["mode"] == 6 else 4), "mip count")
            for i, (a, b) in enumerate(zip(pair["base"], pair["fix"])):
                need(a["size"] == b["size"] == (w >> i)*(h >> i)*4, "plane size")
                need(a["expected"] == b["expected"] and not b["sentinel"], "reference and coverage")
                out["samples"] += b["size"]
                out["stock_outside"] += a["outside"]
                out["fixed_outside"] += b["outside"]
                out["max_error"] = max(b["maxAbs"], out["max_error"])
                if i < 3:
                    need(a["sha"] == b["sha"] and not a["outside"], "finer level changed")
                if i == 4:
                    need(b["copyMismatch"] == 0 and b["outside"] == 0, "fourth reduction")
                    out["wrong_source_stock"] += a["copyMismatch"]
                if api != "webgpu":
                    need(b["maxUlp"] <= 1.01 and not b["outside"], "native depth precision")
                elif 0 < i < 4:
                    need(not b["localOutside"] and b["localMax"] <= 8, "FP32 stage error")
                    out["stage_max_ulp"] = max(out["stage_max_ulp"], b["localMax"])
                    need(len(b["audit"]) == b["outside"], "account for cumulative error")
                    for x in b["audit"]:
                        v = x["inputs"]
                        weights = [max(1 - (d - min(v))**2, 0) for d in v]
                        local = sum(k*d for k, d in zip(weights, v)) / sum(weights)
                        ulp = 2 ** (math.floor(math.log2(local)) - 23)
                        need(i == 3 and c["ortho"] and x["single"] == x["actual"]
                             and abs(local - x["actual"]) < ulp, "FP32 exception")
                        out["reproduced"] += 1
        need(out["stock_outside"] > 0 and out["fixed_outside"] == out["reproduced"], "sensitivity")
        result[api] = dict(out)
    return result


def labels():
    for effect, q, sizes in product(("ao", "il", "both"), (0, 2, 3, 4), ("00", "11", "01", "10")):
        if effect == "both" or sizes in ("00", "11"):
            yield f"{effect}-{q}-{sizes}", effect, q, sizes


def effects(files, arm, index):
    run = files[f"{arm}{index}.json"]
    build = files[f"{arm}-build.json"]
    need(not run["errors"] and run["device"] == ["nvidia", "blackwell"], "live device")
    need(all(run[k] == build["index."+k] for k in ("wasm", "pck")), "build")
    programs = files["shaders.json"]["base" if arm == "base" else "fix"]
    need(len(run["shaders"]) == 7 and all(s in run["shaders"] for s in programs.values()), "live module")
    expected, steps = {}, []
    for label, effect, q, sizes in labels():
        steps.append(dict(name=label, depth=14, ao=14 if effect != "il" else 0, il=14 if effect != "ao" else 0))
        for kind, frame in product(("ao", "il"), (1, 14)):
            if kind == effect or effect == "both":
                expected[label, kind, frame, 0] = (513, 337, 1, "r32float" if kind == "ao" else "rgba16float")
        if q >= 3:
            for level in range(1 if sizes == "11" else 0, 4 if sizes == "00" else 5):
                expected[label, "depth", 14, level] = (257 >> level, 169 >> level, 4, "r32float")
    need(run["steps"] == steps, "quality transition order")
    images = {}
    for f in run["frames"]:
        key = tuple(f[k] for k in ("label", "kind", "frame", "level"))
        size = tuple(f[k] for k in ("width", "height", "layers", "format"))
        need(key not in images and expected.get(key) == size, "effect coverage")
        need(f["bytes"] == math.prod(size[:3]) * (8 if key[1] == "il" else 4), "image length")
        need(len(bytes.fromhex(f["hash"])) == 32, "digest")
        images[key] = f["hash"]
    need(images.keys() == expected.keys(), "missing frame")
    return images


def live(files):
    runs, native = {}, {}
    for arm, i in product(("base", "fix", "local"), (1, 2)):
        runs[arm, i] = effects(files, arm, i)
        rows = files[f"{arm}-native{i}.json"]
        need([x["label"] for x in rows] == [x[0] for x in labels()], "native sequence")
        need(all(len(x["images"]) == 3 and x["size"] == [513, 337] for x in rows), "native frame coverage")
        native[arm, i] = [k for x in rows for k in x["images"]]
        need(len(set(native[arm, i])) > 10, "native variation")
    for arm, i in product(("fix", "local"), (1, 2)):
        need(runs[arm, i] == runs["fix", 1], "WebGPU repeatability")
        need(native[arm, i] == native["fix", 1], "Vulkan repeatability")
    def differences(a, b):
        return {kind: sum(a[k] != b[k] for k in a if k[1] == kind) for kind in ("ao", "il", "depth")}
    stock = differences(runs["base", 1], runs["base", 2])
    need(stock["depth"] and stock["il"] and stock["ao"] == 0, "stock sensitivity")
    for i in (1, 2):
        for (label, kind, frame, level), original in runs["base", i].items():
            if kind == "ao" or (kind == "depth" and level < 3):
                need(original == runs["local", 1][label, kind, frame, level], "unexpected change")
    return dict(stock_changes=stock, corrected_changes=differences(runs["local", 1], runs["local", 2]),
                web_checks=dict(Counter(k[1] for k in runs["local", 1])), vulkan_checks=len(native["local", 1]),
                vulkan_stock_changes=sum(x != y for x, y in zip(native["base", 1], native["base", 2])))


def timings(files):
    run = files["timing.json"]
    need(not run["errors"] and run["device"] == ["nvidia", "blackwell"], "timing device")
    need([s["c"] for s in run["samples"]] == files["cases.json"][-6::2], "timing inputs")
    result = {}
    for sample in run["samples"]:
        need(sample["sha"] == files["inputs.json"]["in5"] and sample["reps"] == 64, "timing input hash")
        need(len(sample["trials"]) == 32, "trials")
        arms = {"paired": [], "control": []}
        for i, trial in enumerate(sample["trials"]):
            order, times = trial["order"], trial["times"]
            control = i % 4 == 3
            rows = arms["control" if control else "paired"]
            need(trial["control"] == control and order == ([1, 0, 0, 1] if len(rows) % 2 else [0, 1, 1, 0]), "order")
            need(len(times) == 4 and all(t > 0 and t % 65536 == 0 for t in times), "timestamp")
            x, y = [sum(t for k, t in zip(order, times) if k == a) / 128000 for a in (0, 1)]
            rows.append((x, y, x - y))
        result[str(sample["c"]["mode"])] = {
            k: dict(median_us=[round(median(t), 4) for t in zip(*rows)], count=len(rows),
                    positive=sum(r[2] > 0 for r in rows), ties=sum(r[2] == 0 for r in rows))
            for k, rows in arms.items()}
    return result


def audit(files):
    return dict(depth=samples(files), renderer=live(files), timings=timings(files))


def main():
    files = load()
    summary = audit(files)
    for name, path, value in (
        ("measurements.json", ("s3m2o1", "webgpu", "fix", 3, "localOutside"), 1),
        ("measurements.json", ("s0m6o1", "vulkan", "fix", 4, "copyMismatch"), 1),
        ("local2.json", ("frames", 0, "hash"), "00"*32),
        ("local-native2.json", (5, "images", 0), "00"*32),
        ("timing.json", ("samples", 0, "trials", 1, "times", 0), 0),
    ):
        node = files[name]
        for key in path[:-1]:
            node = node[key]
        original = node[path[-1]]
        node[path[-1]] = value
        try:
            audit(files)
        except ValueError:
            pass
        else:
            raise AssertionError("Accepted altered " + name)
        finally:
            node[path[-1]] = original
    path = ROOT / "results.json"
    if sys.argv[1:] == ["--write"]:
        path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf8")
    need(json.loads(path.read_bytes()) == summary, "summary")
    print("Verified shader identity, three GPU backends, frame repeats and timing controls. Rejected five altered reports.")


if __name__ == "__main__":
    main()
