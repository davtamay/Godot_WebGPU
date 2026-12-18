"""Verify immutable compute replay receipts and reconstruct the paired GPU timings."""
from collections import Counter, defaultdict
from hashlib import sha256
from itertools import groupby
import json
from pathlib import Path
from statistics import median
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
PARENT = "e4e1d40c95212cbf3747b86a855ddd9e7771b61c3ba6ae948be14a67d0d79635"
HASH = "6ba8d130090ad33b827fd7301c8886acbc845d59ab4027e89718a24d7874046a"
GATHER = "481e987febf3bb7c5708338b8c1735dc19404795d7312acebff334bd3ccb0eb7"
PREVIOUS = "b185c87f24b495223db4ea73c12df436b5d29d899f6677d266214770167fe54d"
EFFECTS = {"Resolve": "resolve", "SsEffectsDownsample": "downsample", "VolumetricFogProcess": "fog",
           "Ssao": "ao", "SsaoBlur": "ao", "SsaoInterleave": "ao",
           "Ssil": "il", "SsilBlur": "il", "SsilInterleave": "il"}


def need(condition, label):
    if not condition:
        raise ValueError(label)


def digest(data):
    return sha256(data).hexdigest()


def load():
    archive = ROOT / "evidence.zip"
    parent = ROOT.parent / "throughput-control" / "evidence.zip"
    need(digest(archive.read_bytes()) == HASH, "archive")
    need(digest(parent.read_bytes()) == PARENT, "parent")
    with ZipFile(archive) as z:
        files = {k: z.read(k) for k in z.namelist()}
    need((ROOT / "layers.mjs").read_text(encoding="utf-8") == files["layers.mjs"].decode().replace("\r\n", "\n"),
         "layered prototype")
    with ZipFile(parent) as z:
        need(json.loads(z.read("manifest.json")) == json.loads(files["manifest.json"]), "build manifest")
        baseline = json.loads(z.read("native.json"))["meta"]
    return files, baseline


def outputs(p, counters, mixed=False):
    targets = {}
    for r in p["targets"]:
        name, level = map(int, r["key"].split("/"))
        obj = p["resources"][str(name)]
        if len(obj) == 3:
            need(level == 0 and obj[2] & 4, "buffer usage")
            valid = size = obj[1]
        else:
            _, fmt, w, h, layers, levels, samples, usage, dimension = obj
            need(level < levels and samples == 1 and usage & 1, "texture usage")
            w, h = max(1, w >> level), max(1, h >> level)
            if dimension == "3d":
                layers = max(1, layers >> level)
            need([w, h, layers] == r["extent"], "subresource extent")
            width = w * {"r32float": 4, "rgba8unorm": 4, "rgba16float": 8}[fmt]
            size = ((width + 255) // 256) * 256 * h * layers
            valid = width * h * layers
        need(size == r["size"] and valid == r["valid"] and r["key"] not in targets, "comparison coverage")
        targets[r["key"]] = r
    need(targets, "missing outputs")
    expected = Counter({("negative", "control"): 1})
    for k in targets:
        obj = p["resources"][k.split("/")[0]]
        if len(obj) == 3:
            expected["stable-buffer", k] += 1
        for label in ("split-once", "native"):
            expected[label, k] += 1
        if mixed:
            expected["changed-once", k] += 1
            for i in (0, 11):
                for label in ("stock", "layered"):
                    expected[f"{label}-{i}", k] += 2
            continue
        for i in (0, 3):
            for label in ("full", "split", "ranges", "repeat"):
                expected[f"{label}-{i}", k] += 1
    for j, batch in enumerate(p["ranges"]):
        for k in batch["writes"]:
            if mixed:
                if batch["label"] == "SsilShaderRD":
                    expected["changed-direct", k] += 1
                continue
            for i in (0, 3):
                expected[f"range-{j}-{i}", k] += 1
    need(Counter((t["tag"], t["key"]) for t in p["tests"]) == expected, "comparison schedule")
    for t in p["tests"]:
        if t["tag"] == "negative":
            need(t["groups"] == 1 and t["mismatch"] == 1, "sensitivity")
            counters["negative"] += 1
        else:
            r = targets[t["key"]]
            need(t["groups"] == (r["size"] + 1023) // 1024 and t["mismatch"] == 0, "output parity")
            counters["matches"] += 1
            counters["checked_bytes"] += r["valid"]
            if t["tag"] == "native":
                counters["native_checks"] += 1
                counters["native_bytes"] += r["valid"]


def ranges(p):
    idx, writes = 0, set()
    batches = []
    for pid, group in groupby(p["ops"], lambda x: x["pid"]):
        group = list(group)
        program = p["programs"][str(pid)]
        name = program["label"]
        need(len(bytes.fromhex(program["sha"])) == 32 and name.endswith("ShaderRD"), "program")
        changed = set()
        for op in group:
            need(name == op["label"] and all(v > 0 for v in op["args"]), "dispatch")
            for b in op["binds"]:
                if b:
                    for binding, obj, kind, view in p["entries"][str(b[0])]:
                        if kind in ("storage", "write-only", "read-write"):
                            level = view.get("baseMipLevel", 0) if isinstance(view, dict) else 0
                            changed.add(f"{obj}/{level}")
        need(changed, "range without output")
        batches.append(dict(first=idx, count=len(group), label=name, pid=pid, writes=sorted(changed)))
        idx += len(group)
        writes.update(changed)
    need(writes == {r["key"] for r in p["targets"]}, "output set")
    need(batches == [dict(b, writes=sorted(b["writes"])) for b in p["ranges"]], "range order")
    return [b["label"].removesuffix("ShaderRD") for b in batches]


def timing(p, rows, reverse, rotation):
    labels = ranges(p)
    need(p["schedule"] == dict(rounds=4, reps=32, block=96), "schedule")
    order = ["full", "split", "ranges", "repeat"]
    intervals = iter(p["intervals"])
    for i in range(-1, 4):
        shift = -i % 4 if rotation else i
        sequence = order if i < 0 else order[shift:] + order[:shift]
        for kind in reversed(sequence) if reverse or (rotation and i == -1) else sequence:
            for j in range(len(labels) if kind == "ranges" else 1):
                block = kind == "ranges"
                t = next(intervals)
                n = 96 if block else 32
                tag = "r" + str(j) if block else kind
                multipass = len(labels) if kind == "split" else 1
                need((t["tag"], t["round"], t["n"], t["count"]) == (tag, i, n, n * multipass), "interval")
                need(t["ns"] > 0 and t["ns"] % 65536 == 0, "timestamp")
                if i == -1:
                    continue
                us = t["ns"] / (n * 1000)
                if block:
                    label = labels[j]
                    rows[i]["dispatch_" + label] += us
                    rows[i]["sum"] += us
                    rows[i][EFFECTS[label]] += us
                    if label == "VolumetricFogProcess":
                        sha = p["programs"][str(p["ranges"][j]["pid"])]["sha"]
                        rows[i]["fog_" + sha[:8]] += us
                else:
                    rows[i][tag] += us
    need(next(intervals, None) is None, "unmatched interval")


def summary(rows):
    keys = sorted(set().union(*(set(r) for r in rows)))
    return {k: median([r[k] for r in rows if k in r]) for k in keys}


def samples(files, baseline, identifier):
    source = "replay.js" if identifier == "reverse" else "replay-initial.js"
    need(files["replay-initial.js"].replace(b"round===-1?order:", b"round===-1?order.slice():") == files["replay.js"], "order fix")
    version = digest(files["capture.js"] + b"\n" + files[source])
    d = json.loads(files[identifier + ".json"])
    need(d["complete"] and not d["errors"] and d["mode"] == ("reverse" if identifier == "rotation" else identifier), "completion")
    need(d["version"] == version and d["gpu"] == ["nvidia", "blackwell"], "workstation")
    need(d["meta"] == baseline, "engine, profile or fidelity")
    need([s["target"] for s in d["shots"]] == [14, 26, 32, 38, 44, 54], "capture schedule")
    need([s["phase"] for s in d["shots"]] == ["forest"] + 4 * ["laboratory"] + ["extraction"], "phases")
    counters, pooled, lab, shots = Counter(), [], [], []
    for shot in d["shots"]:
        need(0 <= shot["seconds"] - shot["target"] < 2.5, "time")
        rows = [Counter() for _ in range(4)]
        operations = Counter()
        for p in shot["passes"]:
            outputs(p, counters)
            timing(p, rows, identifier == "reverse", identifier == "rotation")
            counters["passes"] += 1
            counters["dispatches"] += len(p["ops"])
            counters["ranges"] += len(p["ranges"])
            for op in p["ops"]:
                key = op["label"].removesuffix("ShaderRD")
                operations[key] += 1
                if key == "Ssil":
                    need(p["programs"][str(op["pid"])]["sha"] == GATHER, "SSIL program")
                    need(op["args"] == [51, 21, 1], "SSIL shape")
        need(operations.pop("Resolve", 0) in (0, 1), "resolve")
        need(operations == Counter(SsEffectsDownsample=1, Ssao=4, Ssil=4, SsaoBlur=8, SsilBlur=16,
                                   VolumetricFogProcess=5, SsaoInterleave=1, SsilInterleave=1), "coverage")
        for row in rows:
            row["split_minus_full"] = row["split"] - row["full"]
            row["repeat_minus_full"] = row["repeat"] - row["full"]
            row["range_sum_minus_full"] = row["sum"] - row["full"]
            row["abs_repeat_delta"] = abs(row["repeat_minus_full"])
            row["il_percent"] = 100 * row["il"] / row["sum"]
            row["gather_percent"] = 100 * row["dispatch_Ssil"] / row["sum"]
        pooled.extend(rows)
        if shot["phase"] == "laboratory":
            lab.extend(rows)
        shots.append(dict(seconds=shot["seconds"], phase=shot["phase"], frame=shot["frame"],
                          pass_sizes=[len(p["ops"]) for p in shot["passes"]], median_us=summary(rows)))
    return dict(counts=dict(counters), shots=shots, median_us=summary(pooled), lab_median_us=summary(lab))


def pair(order, elapsed, n, trial, reverse):
    pattern = [1, 0, 0, 1] if bool(trial & 1) != reverse else [0, 1, 1, 0]
    need(order == pattern and len(elapsed) == 4 and all(t > 0 and t % 65536 == 0 for t in elapsed), "pair")
    a, b = [sum(t for k, t in zip(order, elapsed) if k == arm) / (2000 * n) for arm in range(2)]
    return dict(stock=a, other=b, saving=a - b, percent=100 * (a - b) / a, absolute=abs(a - b))


def paired_summary(cases):
    def summarize(rows):
        return dict(median_us=summary(rows), positive=sum(r["saving"] > 0 for r in rows),
                    equal=sum(r["saving"] == 0 for r in rows), blocks=len(rows))
    return dict(all=summarize([r for rows in cases.values() for r in rows]),
                cases={key: summarize(rows) for key, rows in cases.items()})


def layer_results(files):
    prior = ROOT.parent / "gather-quality" / "evidence.zip"
    need(digest(prior.read_bytes()) == PREVIOUS, "gather evidence")
    inputs = {}
    with ZipFile(prior) as z:
        for name in ("stock", "fused"):
            data = json.loads(z.read(name + "-capture.json"))
            if name == "stock":
                need(digest(data["programs"]["SsilShaderRD"].encode()) == GATHER, "gather baseline")
            for shot in data["shots"]:
                inputs[name + "-" + str(shot["target"])] = shot["sha"]
    need(len(inputs) == 8, "frozen inputs")
    all_hashes = {}
    out = {}
    for mode in ("forward", "reverse", "control"):
        d = json.loads(files["layers-" + mode + ".json"])
        need(d["mode"] == mode and d["gpu"] == ["nvidia", "blackwell"] and not d["errors"], mode)
        need(d["base"] == GATHER and d["changed"] == digest(files["layered.wgsl"]), "layer shader")
        order = list(inputs)
        if mode == "reverse":
            order.reverse()
        need(order == [c["tag"] for c in d["cases"]], "frame order")
        cases = {}
        for c in d["cases"]:
            tag = c["tag"]
            need(inputs[tag] == c["sha"] and len(c["matches"]) == 8, "input identity")
            need(c["iterations"] == 64 and len(c["observations"]) == 24, "paired blocks")
            for i, row in enumerate(c["matches"]):
                need(row["bytes"] == 404 * 163 * (8 if i < 4 else 4), "output length")
                need(row["diff"] == 0 and row["base"] == row["layered"], "layer parity")
                need((row["negative"] > 0) == (i % 4 == 3), "missing-layer control")
                need(all_hashes.setdefault((tag, i), row["base"]) == row["base"], "unstable pixels")
            cases[tag] = [pair(o["order"], o["elapsed"], 64, i, mode == "reverse")
                          for i, o in enumerate(c["observations"])]
        out[mode] = paired_summary(cases)
    out["unique_checks"] = len(all_hashes)
    return out


def mixed(files, baseline, name):
    alt = json.dumps(files["layered.wgsl"].decode(), ensure_ascii=False, separators=(",", ":")).encode()
    code = b"window.alternative=" + alt + b";\n" + files["mix-capture.js"] + b"\n" + files["mix-replay.js"]
    data = json.loads(files[name + ".json"])
    need(data["version"] == digest(code) and data["mode"] == name, "in-pass version")
    need(data["meta"] == baseline and data["gpu"] == ["nvidia", "blackwell"], "in-pass build")
    need(data["complete"] and not data["errors"], "in-pass completion")
    need([s["target"] for s in data["shots"]] == [14, 26, 32, 38, 44, 54], "in-pass route")
    cases, lab, counter = {}, {}, Counter()
    schedule = []
    for shot in data["shots"]:
        need(0 <= shot["seconds"] - shot["target"] < 2.5, "capture time")
        p, = shot["passes"]
        labels = ranges(p)
        need(labels.count("Ssil") == 1, "SSIL range")
        g = p["ranges"][labels.index("Ssil")]
        need(g["count"] == 4 and p["programs"][str(g["pid"])]["sha"] == GATHER, "unrecognized gather")
        need(len(g["writes"]) == 2 and len(p["headers"]) == 4, "outputs and headers")
        for i, h in enumerate(p["headers"]):
            need(h[:4] == [1614, 650, i, 1] and h[28:30] == [i & 1, i >> 1], "Z mapping")
            need(len(h) == 32 and h[4:28] == p["headers"][0][4:28], "common parameters")
        outputs(p, counter, mixed=True)
        need(p["schedule"] == dict(trials=12, reps=32) and len(p["intervals"]) == 56, "mixed schedule")
        rows = []
        for trial in range(-2, 12):
            start = (trial + 2) * 4
            block = p["intervals"][start:start+4]
            need(all(t["round"] == trial and t["n"] == t["count"] == 32 for t in block), "mixed timing")
            obs = pair([("stock", "layered").index(t["tag"]) for t in block], [t["ns"] for t in block],
                       32, trial, name == "mixreverse")
            if trial >= 0:
                rows.append(obs)
        cases[str(shot["target"])] = rows
        if shot["phase"] == "laboratory":
            lab[str(shot["target"])] = rows
        schedule.append((shot["seconds"], shot["phase"], len(p["ops"])))
    need(len(lab) == 4, "laboratory coverage")
    return dict(**paired_summary(cases), laboratory=paired_summary(lab)["all"], counts=dict(counter),
                positions=schedule)


def rounded(x):
    if isinstance(x, dict):
        return {k: rounded(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [rounded(v) for v in x]
    return round(x, 6) if isinstance(x, float) else x


def tamper_checks(files, baseline):
    def change(d):
        d["shots"][0]["passes"][0]["tests"][-1]["mismatch"] += 1

    cases = [
        ("forward", change),
        ("forward", lambda d: d["shots"][0]["passes"][0]["tests"].pop()),
        ("forward", lambda d: d["shots"][0]["passes"][0]["tests"][0].update(mismatch=0)),
        ("reverse", lambda d: d["shots"][0]["passes"][0]["intervals"][0].update(tag="wrong")),
        ("reverse", lambda d: d["meta"]["fidelity"].update(scale=0.5)),
        ("mixforward", lambda d: d["shots"][0]["passes"][0]["headers"][1].__setitem__(2, 0)),
        ("mixreverse", lambda d: d["shots"][0]["passes"][0]["intervals"].pop()),
        ("layers-forward", lambda d: d["cases"][0]["matches"][0].update(diff=2)),
    ]
    for name, mutate in cases:
        altered = files.copy()
        data = json.loads(files[name + ".json"])
        mutate(data)
        altered[name + ".json"] = json.dumps(data).encode()
        try:
            if name.startswith("mix"):
                mixed(altered, baseline, name)
            elif name.startswith("layers"):
                layer_results(altered)
            else:
                samples(altered, baseline, name)
        except ValueError:
            continue
        raise AssertionError("accepted corrupted recording " + name)
    print("Rejected", len(cases), "altered recordings.")


def main():
    files, baseline = load()
    results = {
        "isolated": layer_results(files),
        "attribution": {n: samples(files, baseline, n) for n in ("forward", "reverse", "rotation")},
        "in_pass": {n: mixed(files, baseline, n) for n in ("mixforward", "mixreverse", "mixcontrol")},
    }
    tamper_checks(files, baseline)
    results = rounded(results)
    path = ROOT / "results.json"
    if sys.argv[1:] == ["--write"]:
        path.write_text(json.dumps(results, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    need(json.loads(path.read_bytes()) == results, "results")
    for section, names in (("isolated", ["forward", "reverse", "control"]),
                           ("in_pass", ["mixforward", "mixreverse", "mixcontrol"])):
        print(section, "paired savings (us)", [results[section][n]["all"]["median_us"]["saving"] for n in names])
    print("Verified source, captures, output checks, ordering and paired timings.")


if __name__ == "__main__":
    main()
