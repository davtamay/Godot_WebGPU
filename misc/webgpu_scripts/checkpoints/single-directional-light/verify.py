"""Recheck the selection, sample coverage and paired GPU comparisons without a browser."""

from collections import Counter
from hashlib import sha256
import json
import math
from pathlib import Path
from statistics import mean, median
import sys
from zipfile import ZipFile


HERE = Path(__file__).resolve().parent
ORDERS = ("forward", "reverse")
COUNTS = [(64, "sun"), (2, "sun"), (64, ""), (2, "sun,cast"), (64, "sun,cast")]
EXTRA = {"sun,second", "sun,decal", "sun,probe", "sun,spot", "sun,map", "sun,fog",
         "sun,ssr", "sun,shadow", "sun,skyhigh", ""}
EXPECTED = {"generic", "current", "lit", "repeat", "off"}


def med(values):
    return round(median(values), 3)


def fixture(observation):
    feature = observation["feature"]
    images = set()
    eligible = feature.startswith("sun") and feature not in {"sun,second", "sun,decal", "sun,probe"}
    for name in ("off", "on"):
        item = observation["states"][name]
        draw = item["draws"]
        assert (draw["width"], draw["height"], draw["instances"], draw["triangles"]) == (2118, 853, 3, 26)
        assert (draw["color"], draw["depthLoad"]) == ("rgba16float", "load")
        bits = int("spot" not in feature) + 4 * int(eligible and name == "on")
        checks = item["checks"]
        assert set(checks["flags"]) == {bits}, (name, feature)
        assert set(checks["hashes"]) == EXPECTED - {"off"}
        images.update(checks["hashes"].values())
        images.add(checks["hash"])
    assert len(images) == 1
    return {"hdr": images.pop(), "eligible": eligible}


def check_rows(rows, expected):
    assert len(rows) == 40
    for r in rows:
        assert set(r) == expected and all(math.isfinite(t) and t > 0 for t in r.values())
    for key in expected:
        assert Counter(list(r).index(key) for r in rows) == {i: 8 for i in range(5)}


def timings(rows):
    check_rows(rows, EXPECTED)
    return {
        "medianUs": {k: med(r[k] for r in rows) for k in sorted(EXPECTED)},
        "pairedSavingUs": {k: med(r[k] - r["lit"] for r in rows) for k in ("current", "off", "repeat")},
    }


def cross_engine(case, previous, images, refs):
    n, info, rows = case["n"], case["info"], case["rows"]
    assert set(info) == {"godot", "pc", "pcMath"}
    for name, item in info.items():
        draw, c = item["draws"], item["checks"]
        assert draw["draws"] == (2 if name == "godot" else 3)
        assert (draw["instances"], draw["triangles"], draw["width"], draw["height"]) == (3, 26, 2118, 853)
        assert draw["depthLoad"] == "load" and draw["color"] == "rgba16float"
        assert c["covered"] == 1331726 and c["hash"] != previous[name]["checks"]["hash"]
        assert refs.setdefault((name, n), c["hash"]) == c["hash"]
        if name == "godot":
            assert set(c["flags"]) == {5}
            if n:
                assert c["hash"] == images[f"{n} sun"]
        else:
            sun = item["sun"]
            assert sun["enabled"] and not sun["shadows"] and sun["type"] == "directional" and sun["intensity"] == 0.5
            assert math.dist(sun["direction"], [-0.14845251, -0.81915204, -0.55403229]) < 0.00001
            clusters = item["clusters"]["clusters"]
            assert (not clusters and not n) or (len(clusters) == 1 and clusters[0]["submitted"] == clusters[0]["peak"] == n)
        for field in ("ids", "flat", "shared"):
            assert c[field] == info["godot"]["checks"][field] == previous[name]["checks"][field]
    modes = {"generic", "current", "godot", "pc", "pcMath"}
    check_rows(rows, modes)
    pairs = (("current", "godot"), ("current", "pc"), ("godot", "pc"), ("godot", "pcMath"), ("pcMath", "pc"))
    return {
        "medianUs": {k: med(r[k] for r in rows) for k in sorted(modes)},
        "pairedUs": {a + "Minus" + b: med(r[a] - r[b] for r in rows) for a, b in pairs},
    }


def route(report, diagnostic, reversed_order):
    assert report["complete"] and report["rehearsal"]
    assert report["reverse"] == reversed_order
    assert report["size"] == [1614, 650] and report["meta"]["adapter"] == "WebGPU"
    quality = report["meta"]["fidelity"]
    assert quality["scale"] == 1 and quality["msaa"] == 4
    assert all(quality[k] for k in ("ssao", "ssil", "dir_shadows", "spot_shadows"))
    assert report["outcome"]["saved"] == 6 and report["outcome"]["content_wait_seconds"] == 0
    gpu = report["gpu"]
    assert not gpu["pending"] and not gpu["errors"] and len(gpu["samples"]) == len(gpu["checks"])
    assert report["passesPerBatch"] == (8 if diagnostic else 16)
    candidates = ["lists", "sun", "both", "all"] if diagnostic else ["generic"]
    modes = ["stock", *candidates, "control"]
    if reversed_order:
        modes.reverse()
    assert set(r["phase"] for r in gpu["samples"]) == {"forest", "laboratory"}
    output = {}
    for phase in ("forest", "laboratory"):
        frames = [f for f in gpu["samples"] if f["phase"] == phase]
        checks = [c for c in gpu["checks"] if c["phase"] == phase]
        assert len(checks) == len(frames) == (18 if phase == 'forest' else 21)
        costs = {k: [] for k in modes}
        savings = {k: [] for k in candidates}
        controls, reference, first_half, last_half = [], [], [], []
        for i, (f, c) in enumerate(zip(frames, checks)):
            assert c["sampleIndex"] == i and c["groups"] > 0
            assert c["seen"] == 1614 * 650 * 4 and c["self"] == c["stockRepeat"] == c["candidate"] == 0
            assert c["mismatches"] == [0] * len(candidates)
            assert (c["directional"], c["scene"], c["screen"]) == (1, 25, 11)
            assert f["counts"]["sky"] == 1 and f["counts"]["geometry"] > 0
            assert c["changed"]["stock"] == 0
            for k in candidates:
                assert c["changed"][k] == f["counts"]["geometry"]
            shift = i % len(modes)
            order = modes[shift:] + modes[:shift]
            assert f["order"] == order + order[::-1]
            assert len(f["ms"]) == 2 * len(modes) and all(math.isfinite(t) and t > 0 for t in f["ms"])
            by_mode = {k: [t * 1000 for arm, t in zip(f["order"], f["ms"]) if arm == k] for k in modes}
            for k in modes:
                costs[k].append(mean(by_mode[k]))
            base = (costs["stock"][-1] + costs["control"][-1]) / 2
            controls.append(costs["control"][-1] - costs["stock"][-1])
            reference.append(base)
            for k in candidates:
                delta = base - costs[k][-1]
                savings[k].append(delta if diagnostic else -delta)
            if not diagnostic:
                for half, dest in enumerate([first_half, last_half]):
                    dest.append(by_mode["generic"][half] - (by_mode["stock"][half] + by_mode["control"][half]) / 2)
        output[phase] = {
            "frames": len(frames),
            "samplesPerComparison": sum(c["seen"] for c in checks),
            "minGeometryDraws": min(f["counts"]["geometry"] for f in frames),
            "maxGeometryDraws": max(f["counts"]["geometry"] for f in frames),
            "medianPassUs": {k: med(v) for k, v in costs.items()},
            "nativeMedianUs": med(reference),
            "pairedSavingUs": {k: med(v) for k, v in savings.items()},
            "framesFaster": {k: sum(t > 1e-6 for t in v) for k, v in savings.items()},
            "samePipelineMedianUs": med(controls),
            "samePipelineMedianAbsoluteUs": med(map(abs, controls)),
        }
        if not diagnostic:
            output[phase]["medianSavingPercent"] = med(100 * x / t for x, t in zip(savings["generic"], costs["generic"]))
            output[phase]["firstLastHalfUs"] = [med(first_half), med(last_half)]
    return output


def verify(archive):
    def read(name):
        return json.loads(archive.read(f"high-view/{name}.json"))

    def digest(name):
        return sha256(archive.read(name)).hexdigest()

    pinned = read("native-build")
    game = read("build")
    assert pinned["engine"] == game["base"] and pinned["template"] == game["template"]
    assert pinned["delta"] == game["changes"] == digest("high-view/engine.patch")
    assert pinned["on"]["index.wasm"] == pinned["off"]["index.wasm"] == game["game"]["index.wasm"]
    assert pinned["off"]["index.pck"] != pinned["on"]["index.pck"]
    assert game["sameContent"] == 2979 and game["exportedShaders"] > 0
    prototype = read("pilot-forward")
    assert prototype["build"]["game"]["probe.js"] == digest("recorder/probe.js")
    assert prototype["build"]["game"]["index.pck"] == game["sourcePack"]
    base = prototype["results"]["high"]
    result = {"build": game, "browser": base["browser"], "pilot": route(base, True, False)}
    image_refs, cross_refs = {}, {}
    prior = json.loads(archive.read("fixed-material/direct-forward.json"))
    previous = {c["n"]: c["info"] for c in prior["cases"]}
    manifest = json.loads(archive.read("recorder/parity/manifest.json"))
    assert manifest["fixture"] == digest("project/light_workloads.json")
    assert manifest["probe"] == digest("recorder/fixture-probe.js")
    assert manifest["commonShader"] == digest("recorder/parity/common.wgsl")
    for order in ORDERS:
        reverse = order == "reverse"
        data = read("native-" + order)
        replay = read("high-" + order)
        assert data["pinned"] == pinned and replay["build"] == game
        assert data["browser"] == replay["results"]["high"]["browser"] == base["browser"]
        assert replay["results"]["high"]["meta"]["fidelity"] == base["meta"]["fidelity"]
        assert replay["results"]["high"]["build"] == game["game"]
        item = result[order] = {"route": route(replay["results"]["high"], False, reverse), "fixtures": {}}
        assert [(o["n"], o["feature"]) for o in data["observations"]] == (COUNTS[::-1] if reverse else COUNTS)
        for o in data["observations"]:
            image = fixture(o)
            key = f"{o['n']} {o['feature']}".strip()
            assert image_refs.setdefault(key, image["hdr"]) == image["hdr"]
            item["fixtures"][key] = {**image, **timings(o["rows"])}
        comparison = read("direct-" + order)
        assert comparison["build"] == pinned and comparison["browser"] == base["browser"]
        assert comparison["manifest"] == prior["manifest"] == manifest
        assert comparison["sources"]["scene"] == digest("recorder/parity/pc/scene.js")
        assert comparison["sources"]["depth"] == digest("recorder/parity/pc/depth.js")
        assert comparison["reverse"] == reverse
        assert [c["n"] for c in comparison["cases"]] == ([64, 2, 0] if reverse else [0, 2, 64])
        item["direct"] = {str(c["n"]): cross_engine(c, previous[c["n"]], image_refs, cross_refs)
                          for c in comparison["cases"]}
    audit = read("cache-audit")
    entries = audit["entries"]
    on, off, aligned = (entries[k] for k in ("on", "off", "alignedOff"))
    assert on.keys() == off.keys() == aligned.keys()
    assert [k for k in on if on[k] != off[k]] == audit["independentChanged"]
    assert len(audit["independentChanged"]) == 3 and audit["cacheSlots"] == [19]
    assert sum(k.startswith(".godot/shader_cache/") for k in on) == 159
    assert [k for k in on if on[k] != aligned[k]] == ["project.binary"]
    assert off["project.binary"] == aligned["project.binary"]
    controlled = read("aligned/native-forward")
    matched = read("aligned/native-build")
    assert controlled["pinned"] == matched and controlled["browser"] == base["browser"]
    assert matched["on"] == pinned["on"] and matched["delta"] == pinned["delta"]
    assert matched["off"]["index.wasm"] == pinned["on"]["index.wasm"]
    assert matched["off"]["index.js"] == pinned["on"]["index.js"]
    assert matched["off"]["index.pck"] not in {pinned[k]["index.pck"] for k in ("on", "off")}
    assert [(o["n"], o["feature"]) for o in controlled["observations"]] == [COUNTS[i] for i in (1, 2, 4)]
    result["controlledPair"] = {}
    for o in controlled["observations"]:
        image = fixture(o)
        key = f"{o['n']} {o['feature']}".strip()
        assert image["hdr"] == image_refs[key]
        result["controlledPair"][key] = {**image, **timings(o["rows"])}
    extras = read("native-features")
    assert extras["pinned"] == pinned
    assert Counter(o["feature"] for o in extras["observations"]) == Counter(EXTRA)
    result["featureChecks"] = {}
    for o in extras["observations"]:
        assert o["n"] == 2 and not o["rows"]
        image = fixture(o)
        name = o["feature"] or "no directional light"
        assert image["hdr"] != image_refs["2 sun"]
        result["featureChecks"][name] = image
    switch = read("switch")
    assert switch["pinned"]["on"]["index.wasm"] == pinned["on"]["index.wasm"]
    frames = switch["frames"]
    assert [f["mark"] for f in frames] == [50, 130, 210]
    assert [set(f["flags"]) for f in frames] == [{1}, {5}, {1}]
    plain = result["featureChecks"]["no directional light"]["hdr"]
    assert [f["hash"] for f in frames] == [plain, image_refs["2 sun"], plain]
    result["liveSwitch"] = frames
    return result


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable Python assertions")
    evidence = HERE / "evidence.zip"
    with ZipFile(evidence) as archive:
        assert archive.testzip() is None
        result = verify(archive)
    result["archive"] = sha256(evidence.read_bytes()).hexdigest()
    reference = HERE / "results.json"
    if "--record" in sys.argv:
        reference.write_bytes((json.dumps(result, indent=2) + "\n").encode())
    assert result == json.loads(reference.read_bytes())
    print("Verified both routes, paired GPU timings, selection and image controls.")
