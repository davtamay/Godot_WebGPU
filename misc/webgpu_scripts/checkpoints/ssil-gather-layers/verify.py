"""Recheck exported SSIL bindings, layer parity, paired GPU intervals and route totals."""
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
from statistics import median
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
HASH = "0c26f5dd84b64426453f8c552d28050756c7f860c62b5ff494ea8d9bd0fefd9a"
GATHER = "481e987febf3bb7c5708338b8c1735dc19404795d7312acebff334bd3ccb0eb7"
PREVIOUS = "b185c87f24b495223db4ea73c12df436b5d29d899f6677d266214770167fe54d"

def need(condition, label):
    if not condition:
        raise ValueError(label)


def digest(data):
    return sha256(data).hexdigest()


def summary(rows):
    keys = sorted(set().union(*(set(r) for r in rows)))
    return {k: median([r[k] for r in rows if k in r]) for k in keys}


def rounded(x):
    if isinstance(x, dict):
        return {k: rounded(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [rounded(v) for v in x]
    return round(x, 6) if isinstance(x, float) else x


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
        need(d["base"] == GATHER and d["changed"] == digest(json.loads(files["layered-flat.json"])["shaders"][0].encode()), "layer shader")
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


def check_op(op, width, height, half, start, layered):
    depth = 4 if layered else 1
    div = 4 if half else 2
    w, h = (width + div - 1) // div, (height + div - 1) // div
    need(op["args"] == [(w + 7) // 8, (h + 7) // 8, depth], "workgroups")
    for name, fmt in (("dest", "rgba16float"), ("edge", "r32float")):
        want = [w, h, 4, fmt, "2d-array" if layered else "2d", start, depth, 0]
        need(op[name][1:] == want, name)
    need(op["depth"][1:] == [(width + 1) // 2, (height + 1) // 2, 4, "r32float", "2d-array", 0, 4, half], "depth")
    for name, fmt in (("normal", "rgba8unorm"), ("history", "rgba16float")):
        need(op[name][1:] == [width, height, 1, fmt, "2d", 0, 1, 0], name)


def fixture(run, arm, stereo):
    enabled = not arm.startswith("original")
    special = arm != "solo"
    width, height = (513, 337) if stereo else (385, 243)
    if stereo:
        xr = run["aux"]["xr"]
        need(xr["views"] == 2 and xr["layers"] == 1 and xr["subImages"] >= 252, "XR session")
    schedule = [(q, h) for q in (0, 1, 0, 2, 3, 4, 3, 1, 2) for h in (1, 0)]
    need([s["name"] for s in run["steps"]] == [f"{q} {h}" for q, h in schedule], "tier order")
    for step, (tier, half) in zip(run["steps"], schedule):
        layered = enabled and 1 <= tier <= 3
        slices = [0] if layered else [0, 3] if tier == 0 else [0, 1, 2, 3]
        pattern = [(int(layered), i) for i in slices]
        if tier == 4:
            pattern = [(k + int(enabled), i) for k in (1, 2) for i in slices]
        ops = step["ops"]
        need(len(ops) == len(pattern) * 14 * (2 if stereo else 1), "dispatch count")
        for j, op in enumerate(ops):
            shader, start = pattern[j % len(pattern)]
            constants = {"0": max(tier - 1, 0)} if special and tier != 4 else {}
            need(op["index"] == shader and op["constants"] == constants, "pipeline")
            check_op(op, width, height, half, start, layered)
        z = 4 if special and tier else 1
        need(step["blurs"] and all(a[2] == z for a in step["blurs"]), "blur layout")
    return sum(len(s["ops"]) for s in run["steps"])


def exports(files, m):
    build = json.loads(files["build.json"])
    need(build["commit"].startswith("8f5aae8dba") and digest(files["depth-mip-writers.patch"]) == build["depth_patch"], "depth patch")
    need(digest(files["engine.patch"]) == m["changes"], "source identity")
    a, b = m["stock"], m["layered"]
    need(all(a[k] == b[k] for k in ("wasm", "js")) and a["pck"] != b["pck"], "exports")
    need(len(m["different"]) == 2 and m["different"][0].startswith(".godot/shader_cache/SsilShaderRD/")
         and m["different"][1] == "project.binary" and m["identicalContentEntries"] == 2979, "pack delta")
    counts, shaders = {}, {}
    for arm in ("original", "combined", "solo", "combinedxr", "originalxr", "stock", "layered"):
        stereo = arm.endswith("xr")
        name = arm + ("-stereo" if stereo else "-flat")
        run = json.loads(files[name + ".json"])
        need(not run["errors"] and run["device"] == ["nvidia", "blackwell"] and run["wasm"] == a["wasm"], name)
        shaders[arm] = [digest(s.encode()) for s in run["shaders"]]
        if arm in ("stock", "layered"):
            need(run["pck"] == m[arm]["pck"], "game pack")
            step = next(s for s in run["steps"] if s["name"] == "forest")
            need(len(step["ops"]) >= 4 and len(shaders[arm]) == 1, "forest sample")
            for j, op in enumerate(step["ops"]):
                check_op(op, 1614, 650, 1, j % 4 if arm == "stock" else 0, arm == "layered")
        else:
            counts[arm] = fixture(run, arm, stereo)
    need(shaders["original"] == shaders["originalxr"] and shaders["combined"] == shaders["combinedxr"], "XR shaders")
    need(shaders["stock"] == [GATHER] and shaders["layered"] != [GATHER], "base shader")
    need(shaders["solo"] == [GATHER, shaders["layered"][0]] + shaders["original"][1:], "unspecialized")
    need(shaders["combined"][:1] + shaders["combined"][2:] == shaders["original"], "fallback shaders")
    return counts, [shaders[arm][:2] for arm in ("solo", "combined")]


def eye_results(run, hashes, source):
    need(run["hashes"] == hashes and run["input"] == source and not run["errors"], "view shader / input")
    cases = {}
    for test in run["tests"]:
        special, tier, width, height, half, eye = (test[k] for k in ("special", "tier", "W", "H", "half", "eye"))
        div = 4 if half else 2
        w, h = (width + div - 1) // div, (height + div - 1) // div
        need(test["guarded"] and test["w"] == w and test["h"] == h and len(test["results"]) == 2, "guard")
        key = special, tier, (width, height), half, eye
        need(key not in cases, "duplicate eye")
        cases[key] = []
        for r, b in zip(test["results"], (8, 4)):
            need(r["stock"] == r["candidate"] and len(bytes.fromhex(r["stock"])) == 32
                 and r["bytes"] == w * h * 4 * b and not r["diff"], "view output")
            cases[key].append(r["stock"])
    sizes = [(385, 243), (513, 337), (129, 65)]
    need(set(cases) == set(product(range(2), range(3), sizes, range(2), range(2))), "eye coverage")
    for (spec, q, size, half, eye), pair in cases.items():
        need(pair == cases[1 - spec, q, size, half, eye], "specialization parity")
        other = cases[spec, q, size, half, 1 - eye]
        need(pair[0] != other[0] and (q == 0 or pair[1] != other[1]), "distinct eyes")
    return len(cases)


def routes(files, m):
    data = json.loads(files["gameplay.json"])
    need([r["arm"] for r in data] == ["stock", "layered", "layered", "stock"], "route order")
    ready = data[0]["ready"]
    state = ready["fidelity"]["state"]
    need(ready["engine"] == m["base"] and ready["renderer"] == "forward_plus" and ready["quality"] == "high"
         and state["scale"] == 1 and state["ssil"] and state["msaa"] == 4, "quality")
    for arm in ("stock", "layered"):
        need(json.loads(files[arm + "-flat.json"])["ready"] == ready, "same render configuration")
    phases = ("forest", "laboratory", "extraction")
    out = {}
    for arm in ("stock", "layered"):
        runs = [r for r in data if r["arm"] == arm]
        for r in runs:
            need(not r["errors"] and r["size"] == [1614, 650] and r["ready"] == ready, "route export")
            meta, end = r["meta"], r["outcome"]
            need(meta["adapter"] == "WebGPU" and not meta["measure_render_time"] and meta["fidelity"] == state, "timing")
            need(end["saved"] == 6 and end["stage"] == 2 and end["content_wait_seconds"] == 0
                 and 64 <= end["route_seconds"] < 65, "route completion")
        def describe(names):
            rows = [r["phases"][p] for r in runs for p in names]
            need(all(p["frames"] > 0 and 0 < p["mean_ms"] <= p["max_ms"] for p in rows), "frame counts")
            frames = sum(p["frames"] for p in rows)
            return dict(frames=frames, mean_ms=sum(p["frames"] * p["mean_ms"] for p in rows) / frames,
                        max_ms=max(p["max_ms"] for p in rows), over_33_ms=sum(p["over_33_ms"] for p in rows),
                        over_50_ms=sum(p["over_50_ms"] for p in rows))
        out[arm] = {p: describe([p]) for p in phases}
        out[arm]["gameplay"] = describe(phases)
    return out


def rechecks(runs, ready):
    need([r["arm"] for r in runs] == ["layered", "stock", "stock", "layered", "stock", "layered", "layered", "stock"],
         "recheck order")
    out = []
    for r in runs:
        need(not r["errors"] and r["ready"] == ready and not r["meta"]["measure_render_time"], "recheck")
        pacing = r["pacing"]
        start, end = (pacing["marks"][k] for k in ("forest", "laboratory"))
        ticks = pacing["ticks"]
        gaps = [b - a for a, b in zip(ticks, ticks[1:])]
        need(len(gaps) > 300 and min(gaps) > 0 and start <= ticks[0] < ticks[-1] <= end
             and 18000 < end - start < 21000, "forest interval")
        events = [e[0] for e in pacing["events"] if start <= e[1] < end]
        out.append(dict(arm=r["arm"], intervals=len(gaps), max_ms=max(gaps),
                        over_50_ms=sum(t > 50 for t in gaps), long_tasks=events.count("longtask"),
                        long_animation_frames=events.count("long-animation-frame")))
    return out


def depth_results(files):
    def mismatches(a, b):
        need(len(a["frames"]) == len(b["frames"]), "readback coverage")
        return [i for i, (x, y) in enumerate(zip(a["frames"], b["frames"])) if x != y]

    counts = {}
    for prefix in ("", "corrected/"):
        renders = json.loads(files[prefix + "interleave.json"])
        repeated = json.loads(files[prefix + "repeat.json"])
        depth = json.loads(files[prefix + "depth.json"])
        for name, run in list(repeated.items()) + list(depth.items()):
            base = renders[name.rstrip("12")]
            need(not run["errors"] and all(run[k] == base[k] for k in ("wasm", "pck", "steps")), "same exports")
        for label in ("originalxr", "combinedxr"):
            a, b = repeated[label + "1"], repeated[label + "2"]
            n = len(mismatches(a, b))
            need(len(a["frames"]) == 72 and n == (0 if prefix else 15), "stereo repeat")
            counts[prefix + label + "_repeat_differences"] = n
            if prefix:
                need(a["frames"] == renders[label]["frames"], "consistent corrected repeats")
            shots = depth[label]["frames"]
            keys = [(i, f, level) for i in (8, 9, 10, 11) for f in (1, 14)
                    for level in range(1 if i in (8, 10) else 0, 5)]
            need([(r["index"], r["frame"], r["level"]) for r in shots] == keys, "depth schedule")
            for r in shots:
                w, h = 257 >> r["level"], 169 >> r["level"]
                need(r["width"] == w and r["height"] == h and r["bytes"] == w * h * 4 * 4
                     and r["nonzero"] and len(bytes.fromhex(r["hash"])) == 32, "depth readback")
        diff = mismatches(depth["originalxr"], depth["combinedxr"])
        expected = [i for i, (step, _, level) in enumerate(keys) if level >= (4 if step in (8, 10) else 3)]
        need(diff == ([] if prefix else expected), "coarse depth levels")
        counts[prefix + "depth_differences"] = len(diff)
    before = json.loads(files["depth.json"])
    after = json.loads(files["corrected/depth.json"])
    for arm in before:
        need(mismatches(before[arm], after[arm]) == expected, "finer mip changes")
    return counts


def swaps(files):
    data = json.loads(files["swap.json"])
    base = json.loads(files["interleave.json"])
    new = json.loads(files["corrected/interleave.json"])
    ref = data["corrected"]
    old = data["untouched"]
    need(len(ref["modules"]) == len(old["modules"]) == 7, "variant count")
    diff = [i for i, (a, b) in enumerate(zip(ref["modules"], old["modules"])) if a != b]
    need(diff == [2, 3, 6], "depth-only replacement")
    for name, run in data.items():
        arm = "combinedxr" if name == "combinedxr" else "originalxr"
        source = new[arm] if name == "corrected" else base[arm]
        need(not run["errors"] and all(run[k] == source[k] for k in ("pck", "wasm", "steps")), "swap identity")
        if name != "corrected":
            need(run["modules"] == old["modules"], "original inputs to swap")
        mismatch = sum(a != b for a, b in zip(run["frames"], new["originalxr"]["frames"]))
        need(len(run["frames"]) == 72 and mismatch == (15 if name == "untouched" else 0), "single-variable check")
    return diff


def interleaved(files, prefix):
    data = json.loads(files[prefix + "interleave.json"])
    checked = 0
    for suffix, mode, eyes, width, height in (("", "flat", 1, 385, 243), ("xr", "stereo", 2, 513, 337)):
        for label in ("original", "combined"):
            arm = label + suffix
            run = data[arm]
            receipt = json.loads(files[arm + "-" + mode + ".json"])
            need(not run["errors"] and (prefix or all(receipt[k] == run[k] for k in ("pck", "wasm"))), "image export")
            need(run["steps"] == [dict(name=s["name"], count=14 * eyes) for s in receipt["steps"]], "frame counts")
            frames = run["frames"]
            schedule = list(product(range(18), (1, 14), range(eyes)))
            need([(s["index"], s["frame"], s["eye"]) for s in frames] == schedule, "readback schedule")
            for image in frames:
                need((image["width"], image["height"]) == (width, height) and image["bytes"] == width * height * 8
                     and image["nonzero"] > 0 and len(bytes.fromhex(image["hash"])) == 32, "image size")
            need(len({s["hash"] for s in frames}) > 4, "image variation")
        a = data["original" + suffix]["frames"]
        diff = sum(x != y for x, y in zip(a, frames))
        need(diff == (14 if suffix and not prefix else 0), "interleaved images")
        checked += len(frames) - diff
    return checked


def analyze(files):
    m = json.loads(files["manifest.json"])
    counts, hashes = exports(files, m)
    times = layer_results(files)
    input_hash = json.loads(files["layers-forward.json"])["cases"][0]["sha"]
    eyes = eye_results(json.loads(files["views.json"]), hashes, input_hash)
    result = dict(pck_growth=m["layered"]["size"] - m["stock"]["size"], dispatches=counts,
                  guarded_eye_tests=eyes, initial_image_matches=interleaved(files, ""),
                  corrected_image_matches=interleaved(files, "corrected/"), depth=depth_results(files),
                  changed_depth_variants=swaps(files),
                  isolated=times, routes=routes(files, m))
    ready = json.loads(files["gameplay.json"])[0]["ready"]
    result["browser_forest"] = rechecks(json.loads(files["forest.json"]), ready)
    return rounded(result)


def negative_checks(files):
    cases = (
        ("combined-flat", ("steps", 2, "ops", 0, "args", 2), 1),
        ("combinedxr-stereo", ("steps", 2, "ops", 0, "edge", 6), 4),
        ("original-flat", ("steps", 10, "ops", 0, "index"), -1),
        ("layers-reverse", ("cases", 0, "matches", 0, "diff"), 1),
        ("layers-forward", ("cases", 1, "observations", 1, "elapsed", 1), 0),
        ("views", ("tests", 2, "guarded"), False),
        ("corrected/interleave", ("combined", "frames", 0, "hash"), "00" * 32),
        ("swap", ("originalxr", "frames", 0, "hash"), "00" * 32),
        ("gameplay", (1, "outcome", "saved"), 5),
        ("forest", (1, "errors"), ["lost"]),
    )
    for name, path, value in cases:
        key = name + ".json"
        obj = node = json.loads(files[key])
        for part in path[:-1]:
            node = node[part]
        node[path[-1]] = value
        try:
            analyze({**files, key: json.dumps(obj).encode()})
        except ValueError:
            continue
        raise AssertionError("Accepted damaged recording " + name)
    print(f"Rejected {len(cases)} altered receipts.")


def main():
    path = ROOT / "evidence.zip"
    need(digest(path.read_bytes()) == HASH, "archive")
    with ZipFile(path) as z:
        files = {n: z.read(n) for n in z.namelist()}
    result = analyze(files)
    negative_checks(files)
    expected = ROOT / "results.json"
    if sys.argv[1:] == ["--write"]:
        expected.write_text(json.dumps(result, indent=2) + "\n", encoding="utf8")
    need(json.loads(expected.read_bytes()) == result, "summary")
    print("Verified the release exports, tier transitions, 72 guarded views, 64 frozen outputs and route receipts.")


if __name__ == "__main__":
    main()
