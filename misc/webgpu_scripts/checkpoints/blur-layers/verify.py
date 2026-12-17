"""Verify the workstation clock and Forward+ layered blur experiment offline."""

import json
from collections import Counter, defaultdict
from hashlib import sha256
from pathlib import Path
from statistics import mean, median
from zipfile import ZipFile

SCENES = ("forest", "laboratory", "extraction")


def verify_exports(read):
    m = json.loads(read("manifest.json"))
    assert all(m["stock"][k] == m["fused"][k] for k in ("js", "wasm"))
    assert m["identicalContentEntries"] == 2979 and m["stock"]["pck"] != m["fused"]["pck"]
    assert sha256(read("engine.patch")).hexdigest() == m["changes"]
    diff = m["afterAlignment"]
    assert len(diff) == 5 and "project.binary" in diff
    previous = json.loads(read("baseline.json"))
    for effect in ("SsaoBlur", "SsilBlur"):
        assert previous["reference"][effect] == previous["stock"][effect]
        assert sum(k.startswith(".godot/shader_cache/" + effect + "ShaderRD/") for k in diff) == 2
    records = [json.loads(read(arm + "-blur.json")) for arm in ("stock", "fused")]
    assert records[0]["ready"] == records[1]["ready"]
    for i, r in enumerate(records):
        assert not r["errors"] and not r["consoleErrors"]
        assert r["ready"]["engine"] == m["base"] and r["ready"]["quality"] == "high"
        assert r["ready"]["msaa"] == 4 and r["ready"]["fidelity"]["state"]["scale"] == 1
        assert len(r["frames"]) == 4 and r["frames"][1] == r["frames"][2]
        assert len(r["programs"]) == 3
        for code in r["programs"]:
            assert ("texture_storage_2d_array<" in code) == bool(i)
            assert ("texture_2d_array<" in code) == bool(i)
        assert previous[r["arm"]]["pack"] == m[r["arm"]]["pck"]
        for frame in r["frames"][1:]:
            assert len(frame) == (6 if i else 24)
            for j, op in enumerate(frame):
                step = j if i else j // 4
                ref = records[0]["frames"][1][step * 4]
                assert op["id"] == step // 2 and op["name"] == ("Ssao" if step < 2 else "Ssil")
                assert op["args"] == [51, 21, 4 if i else 1]
                assert op["sampler"] == ref["sampler"]
                assert op["params"][0] == ref["params"][0]
                assert abs(op["params"][2] - 1 / 404) < 1e-9 and abs(op["params"][3] - 1 / 163) < 1e-9
                for binding in ["src", "dst"] + (["edges"] if step >= 2 else []):
                    t = op[binding]
                    assert t["layer"] == (0 if i else j % 4) and t["n"] == (4 if i else 1)
                    assert t["size"] == [404, 163, 4] and t["format"] == ref[binding]["format"]


def verify_timings(read):
    captures = json.loads(read("source-quick.json"))["cases"]
    saved = json.loads(read("previous-hashes.json"))
    assert len(captures) == 8 and all([m["hash"] for m in x["matches"]] == saved[x["tag"]] for x in captures)
    summary = {}
    reference = None
    for title in ["quick", "forward", "reverse", "control"]:
        reverse = title == "reverse"
        report = json.loads(read("blur-" + title + ".json"))
        assert not report["errors"] and report["rejectedMissingLayer"]
        assert report["control"] == (title == "control") and report["reverse"] == reverse
        hashes = {}
        tags = [x["tag"] for x in captures]
        if reverse:
            tags.reverse()
        assert [c["tag"] for c in report["cases"]] == ["min", "pair", "first", "tail", "wide"] + tags
        for test in report["cases"]:
            rows = test["matches"]
            assert len(rows) == 6
            assert [m["step"] for m in rows] == list(range(6)) and all(m["diff"] == 0 for m in rows)
            assert sum(x["n"] for x in rows) == test["w"] * test["h"] * 4 * (4 * 2 + 8 * 4)
            hashes[test["tag"]] = [m["hash"] for m in rows]
            if test["tag"] in tags:
                assert [test["w"], test["h"], test["layers"], test["base"]] == [404, 163, 4, 0]
        if reference is None:
            reference = hashes
        assert reference == hashes
        if title == "quick":
            assert not report["times"]
            continue
        scopes = ["combined"] if title == "control" else ["combined", "ao", "il"]
        assert [(r["tag"], r["scope"]) for r in report["times"]] == [(t, k) for t in tags for k in scopes]
        summary[title] = {}
        for scope in scopes:
            by_frame, pairs = {}, []
            for row in report["times"]:
                if row["scope"] != scope:
                    continue
                block = []
                assert row["iterations"] == 64 and len(row["observations"]) == 24
                for j, o in enumerate(row["observations"]):
                    assert o["order"] == ([1, 0, 0, 1] if (j % 2) != reverse else [0, 1, 1, 0])
                    assert len(o["elapsed"]) == 4 and min(o["elapsed"]) > 0
                    a, b = [sum(t for i, t in zip(o["order"], o["elapsed"]) if i == arm) / 128000 for arm in (0, 1)]
                    pairs.append((a, b, a - b))
                    block.append(a - b)
                by_frame[row["tag"]] = median(block)
            assert len(pairs) == 192
            a, b, diff = map(median, zip(*pairs))
            summary[title][scope] = dict(stockUs=a, candidateUs=b, pairedSavingUs=diff, byFrameUs=by_frame,
                                          positiveBlocks=sum(p[2] > 0 for p in pairs))
            print(f"{title} {scope}    {a:.3f} -> {b:.3f} us    paired saving {diff:.3f} us")
    return summary



def rate(ticks):
    return (len(ticks) - 1) * 1000 / (ticks[-1][0] - ticks[0][0])


def verify_clock(read):
    report = {}
    probe = json.loads(read("probe.json"))
    assert [x["mode"] for x in probe] == ["normal", "vsync", "fast", "both", "normal"]
    report["baseline"] = [dict(mode=x["mode"], idleHz=rate(x["idle"]), drawHz=rate(x["draw"])) for x in probe]
    for f in ["clock", "paced-clock", "worker-clock", "worker240-clock", "lab-clock"]:
        for trace in json.loads(read(f + ".json")):
            assert not trace["errors"]
            fg = [x for x in trace["callbacks"] if x[2] == "forest"]
            browser = [x for x in trace["browser"] if x[1] == "forest"]
            report.setdefault(trace["mode"], []).append(dict(fps=rate(fg), nativeHz=rate(browser), ticks=mean(x[3] for x in fg)))
    assert len(report["lab"]) == 2
    for x in report["lab"]:
        assert 59.5 < x["fps"] < 60.5 and x["ticks"] < 1.05
    return report


def profile(read, arm):
    d = json.loads(read(arm + "-profile.json"))
    manifest = json.loads(read("manifest.json"))
    baseline = json.loads(read("baseline.json"))
    assert d["pck"] == baseline[arm]["pack"]
    if arm != "reference":
        assert d["wasm"] == manifest[arm]["wasm"]
    assert not d["errors"] and not d["consoleErrors"] and d["outcome"]["saved"] == 6
    assert d["canvas"] == [1614, 650] and d["ready"]["quality"] == "high" and d["ready"]["msaa"] == 4
    result = {}
    for scene in SCENES:
        samples = defaultdict(list)
        group_counts = Counter()
        for f in d["frames"]:
            if [p["phase"] for p in d["phases"] if p["at"] <= f["at"]][-1] != scene:
                continue
            assert not f["skippedPasses"]
            costs = Counter()
            for p in f["passes"]:
                labels = "-".join(p["labels"]).replace("ShaderRD", "")
                if p["kind"] == "compute":
                    if any(k in labels for k in ["Ssil", "Ssao", "VolumetricFog"]):
                        key = "effects"
                    elif "Skeleton" in labels:
                        key = "particles"
                    elif "Resolve" in labels:
                        key = "resolve"
                    elif labels == "Copy":
                        key = "post"
                    else:
                        key = "other compute"
                    for pipe, x, y, z in p["dispatches"]:
                        if (x, y) == (51, 21):
                            group_counts[z] += 1
                elif p["format"] == "depth16unorm":
                    key = "shadow"
                elif p["format"] == "rgba16float":
                    key = "sky" if "Sky" in labels else "transparent" if p["colorResolve"] else "opaque"
                elif p["samples"] == 4:
                    key = "normals" if p["size"][0] == 1614 else "cluster"
                else:
                    key = labels or "other"
                costs[key] += p["ms"]
            for key, value in costs.items():
                samples[key].append(value)
            samples["span"].append(f["spanMs"])
            samples["sum"].append(f["sumMs"])
        assert len(samples["span"]) >= 40
        result[scene] = dict(n=len(samples["span"]), avgMs={k: mean(v) for k, v in samples.items()},
                             dispatches={str(k): v for k, v in group_counts.items()})
        print(arm, scene, result[scene]["n"], "GPU span", round(mean(samples["span"]), 3),
              "effects", round(mean(samples["effects"]), 3), dict(group_counts))
    return result


def verify_routes(read):
    m = json.loads(read("manifest.json"))
    runs = json.loads(read("lab-gameplay.json"))
    assert [r["arm"] for r in runs] == ["stock", "fused", "fused", "stock"]
    results = []
    for i, r in enumerate(runs, 1):
        assert r["ready"] == runs[0]["ready"] and r["size"] == [1614, 650] and r["mode"] == "lab"
        assert r["ready"]["quality"] == "high" and r["ready"]["msaa"] == 4 and r["ready"]["fidelity"]["state"]["scale"] == 1
        assert r["meta"]["engine"] == m["base"] and not r["meta"]["measure_render_time"] and not r["errors"]
        outcome = r["result"]["outcome"]
        assert outcome["stage"] == 2 and outcome["saved"] == 6 and not outcome["content_wait_seconds"]
        raw = read(f"lab-timing-{i}.json")
        assert sha256(raw).hexdigest() == r["trace"]
        trace = json.loads(raw)
        assert trace["mode"] == "lab" and not trace["errors"]
        summary = {}
        for scene in ["route", *SCENES]:
            names = SCENES if scene == "route" else [scene]
            fg = [x for x in trace["callbacks"] if x[2] in names]
            browser = [x for x in trace["browser"] if x[1] in names]
            duration = sorted(b - a for a, b, _, _ in fg)
            rows = [r["result"]["phases"][s] for s in names]
            summary[scene] = dict(Hz=rate(fg), browserHz=rate(browser), callbackMs=median(duration),
                                  p95callbackMs=duration[int(len(fg) * .95)], ticksPerDraw=mean(x[-1] for x in fg),
                                  intervalMs=sum(x["mean_ms"] * x["frames"] for x in rows) / sum(x["frames"] for x in rows),
                                  over33=sum(x["over_33_ms"] for x in rows), over50=sum(x["over_50_ms"] for x in rows))
        results.append(summary)
        t = summary["route"]
        print(r["arm"], round(t["Hz"], 3), round(t["browserHz"], 3), round(t["callbackMs"], 3), t["over33"])
    return results
def transitions(read):
    m = json.loads(read("manifest.json"))
    pairs = [[q, 4 - q] for q in (2, 3, 0, 1, 4, 3, 2)]
    for arm in ["tiers", "original"]:
        data = json.loads(read("transitions-" + arm + ".json"))
        assert not data["errors"] and not data["consoleErrors"]
        assert data["wasm"] == m["stock"]["wasm"] and [r["pair"] for r in data["records"]] == pairs
        assert len(data["programs"]) == 6
        for i, key in enumerate(["Ssao", "Ssil"]):
            for row in data["records"]:
                tier = row["pair"][i]
                use_array = arm == "tiers" and tier != 0
                last = row[key][-12:]
                assert len(last) == 12
                for x in last:
                    assert x["args"][2] == (4 if use_array else 1)
                    assert ("texture_2d_array" in data["programs"][x["index"]]) == use_array
    normal, wide = [json.loads(read("blur-" + name + ".json")) for name in ("quick", "wide")]
    assert wide["rejectedMissingLayer"] and not wide["errors"] and len(wide["cases"]) == 13
    for a, b in zip(normal["cases"], wide["cases"]):
        assert a["tag"] == b["tag"] and a["matches"][2:] == b["matches"][2:]
        assert len(b["matches"]) == 6 and all(x["diff"] == 0 for x in b["matches"])
        if a["w"] == 404:
            assert a["matches"][0]["hash"] != b["matches"][0]["hash"]


def verify(read):
    verify_exports(read)
    transitions(read)
    profiles = {arm: profile(read, arm) for arm in ("reference", "stock", "fused")}
    for s in SCENES:
        for arm in ("stock", "fused"):
            p = profiles[arm][s]
            assert p["dispatches"]["1"] == (11 if arm == "fused" else 35) * p["n"]
            assert p["dispatches"].get("4", 0) == (6 if arm == "fused" else 0) * p["n"]
    samples = json.loads(read("frequency.json"))
    clocks = {}
    for arm in ("stock", "fused"):
        values = [int(r[4]) for r in samples if r[0] == arm and r[1] in SCENES]
        clocks[arm] = [min(values), max(values)]
    return dict(clock=verify_clock(read), gpu=verify_timings(read), sampledMHz=clocks,
                profile=profiles, routes=verify_routes(read))


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with Python assertions enabled.")
    here = Path(__file__).resolve().parent
    with ZipFile(here / "evidence.zip") as archive:
        assert archive.testzip() is None
        assert verify(archive.read) == json.loads((here / "results.json").read_bytes())
    print("Workstation checkpoint verified.")
