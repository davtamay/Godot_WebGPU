"""Validate the archived inputs, image parity, selector bits and paired GPU timings."""

import hashlib
import json
import math
import sys
from collections import Counter
from pathlib import Path
from statistics import median
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
ARCHIVE = HERE / "evidence.zip"
COUNTS = (0, 2, 64)
ORDERS = ("forward", "reverse")
ACTIVE = {"spot", "shadow", "map", "color"}
FALLBACK = {"decal", "probe", "sun", "skyambient", "skyreflections", "fog", "ao", "ssr", "ssil"}


def timing(rows, arms, candidate):
    assert len(rows) == 40
    assert all(set(r) == set(arms) and all(math.isfinite(t) and t > 0 for t in r.values()) for r in rows)
    for key in arms:
        assert Counter(list(r).index(key) for r in rows) == {i: 8 for i in range(5)}
    out = {
        "medianUs": {k: round(median(r[k] for r in rows), 3) for k in arms},
        "pairedUs": {k: round(median(r[k] - r[candidate] for r in rows), 3) for k in arms if k != candidate},
    }
    if candidate == "godot":
        out["gapsUs"] = {
            a + "Minus" + b: round(median(row[a] - row[b] for row in rows), 3)
            for a, b in (("current", "pc"), ("godot", "pc"), ("godot", "pcMath"), ("pcMath", "pc"))
        }
    return out


def check_draw(draw):
    assert draw["instances"] == 3 and draw["triangles"] == 26
    assert (draw["width"], draw["height"]) == (2118, 853)
    assert (draw["depthLoad"], draw["depth"], draw["color"]) == ("load", "depth24plus-stencil8", "rgba16float")


def check_native(record, active):
    states = record["states"]
    expected = int(record["feature"] != "spot")
    images = set()
    for arm, extra in [("off", 0), ("on", 2 if active else 0)]:
        check_draw(states[arm]["draws"])
        check = states[arm]["checks"]
        assert set(check["flags"]) == {expected + extra}, (arm, record["feature"])
        assert set(check["hashes"]) == {"repeat", "lit", "generic", "current"}
        images.update(check["hashes"].values())
        images.add(check["hash"])
    assert len(images) == 1
    return images.pop()


def check_sweep(doc):
    assert doc["counts"] == list(COUNTS) and doc["batchSize"] == 32
    g, pc = (doc["info"][key] for key in ("godot", "pc"))
    assert g["sweepInfo"]["viewFlags"] == {"scene": 17, "screen": 0, "covered": 1331726}
    for engine in (g, pc):
        check_draw(engine["draws"])
        assert engine["checks"]["covered"] == 1331726
        assert engine["checks"]["invalid"] == engine["checks"]["litMismatch"] == 0
    for key in ("flatHash", "idsHash", "sharedHash"):
        assert g["checks"][key] == pc["checks"][key]
    modes = set(doc["treatments"])
    assert modes == {"godot", "playcanvas"} | {"m" + str(i) for i in (1, 2, 3, 4, 5, 7, 8, 9, 12, 13, 15)}
    rounds = len(modes) * len(COUNTS)
    assert len(doc["rows"]) == rounds**2
    summary = {}
    for n in COUNTS:
        hashes = g["sweepInfo"]["hashes"][str(n)]
        assert set(hashes["checked"]) == modes - {"godot", "playcanvas"}
        assert set(hashes["checked"].values()) == {hashes["hdr"]}
        assert hashes["ids"] == pc["sweepInfo"]["hashes"][str(n)]["ids"]
        summary[str(n)] = {}
        for mode in sorted(modes):
            rows = [r for r in doc["rows"] if r["name"] == mode and r["n"] == n]
            for field in ("round", "slot"):
                assert sorted(r[field] for r in rows) == list(range(rounds))
            assert all(r["elapsedNs"] > 0 for r in rows)
            summary[str(n)][mode] = median(r["elapsedNs"] for r in rows) / 32000
    return summary


def verify(data):
    def load(name):
        return json.loads(data.read("fixed-material/" + name + ".json"))

    def digest(name):
        return hashlib.sha256(data.read(name)).hexdigest()

    build = load("native-build")
    assert build["on"]["index.wasm"] == build["off"]["index.wasm"]
    assert build["on"]["index.pck"] != build["off"]["index.pck"]
    assert build["delta"] == digest("fixed-material/engine.patch")
    result = {"archive": hashlib.sha256(ARCHIVE.read_bytes()).hexdigest(), "build": build}
    historical = Counter()
    for route in ("balanced", "repeat"):
        saved = json.loads(data.read(f"view-flags/native-game-{route}.json"))["results"]["high"]
        assert saved["complete"] and not saved["gpu"]["errors"]
        for frame in saved["gpu"]["checks"]:
            assert frame["scene"] == 25 and frame["screen"] == 11
            assert frame["scene"] & 8 and frame["screen"] & ~8
            historical[frame["phase"]] += 1
    assert historical == {"forest": 36, "laboratory": 42}
    result["previousHighFramesOutsideSelector"] = dict(historical)
    images = {}
    for order in ORDERS:
        sweep, native, direct = (load(prefix + order) for prefix in ("", "native-", "direct-"))
        assert sweep["browser"] == native["browser"] == direct["browser"]
        assert sweep["armLoadOrder"] == (["godot", "pc"] if order == "forward" else ["pc", "godot"])
        assert build == native["pinned"] == direct["build"]
        assert sweep["manifest"] == direct["manifest"]
        assert sweep["manifest"]["fixture"] == digest("project/light_workloads.json")
        assert sweep["manifest"]["probe"] == digest("recorder/probe.js")
        assert sweep["manifest"]["commonShader"] == digest("recorder/common.wgsl")
        assert direct["sources"]["scene"] == digest("recorder/pc/scene.js")
        assert direct["sources"]["depth"] == digest("recorder/pc/depth.js")
        summary = result[order] = {"replayUs": check_sweep(sweep), "native": {}, "direct": {}}
        counts = [0, 2, 64, 16, 1]
        assert [o["n"] for o in native["observations"]] == (counts if order == "forward" else counts[::-1])
        for o in native["observations"]:
            n = str(o["n"])
            image = check_native(o, True)
            assert images.setdefault(n, image) == image
            summary["native"][n] = timing(o["rows"], ("generic", "current", "lit", "repeat", "off"), "lit")
        assert direct["reverse"] == (order == "reverse")
        assert [case["n"] for case in direct["cases"]] == list(COUNTS[::(-1 if direct["reverse"] else 1)])
        for case in direct["cases"]:
            key = str(case["n"])
            info = case["info"]
            assert set(info) == {"godot", "pc", "pcMath"}
            for name, item in info.items():
                check_draw(item["draws"])
                c = item["checks"]
                assert c["covered"] == 1331726
                if name == "godot":
                    assert set(c["flags"]) == {3} and c["hash"] == images[key]
                else:
                    clusters = item["clusters"]["clusters"]
                    assert (not clusters and not case["n"]) or (len(clusters) == 1 and
                            clusters[0]["submitted"] == clusters[0]["peak"] == case["n"])
                if name != "pcMath":
                    assert c["hash"] == sweep["info"][name]["sweepInfo"]["hashes"][key]["hdr"]
            for field in ("flat", "ids", "shared"):
                assert len({item["checks"][field] for item in info.values()}) == 1
            summary["direct"][key] = timing(case["rows"], ("generic", "current", "godot", "pc", "pcMath"), "godot")
    assert len(set(images.values())) == 5
    tests = load("native-features")
    assert tests["pinned"] == build
    assert Counter(o["feature"] for o in tests["observations"]) == Counter(ACTIVE | FALLBACK)
    result["features"] = {}
    for record in tests["observations"]:
        feature = record["feature"]
        assert record["n"] == 2 and not record["rows"]
        image = check_native(record, feature in ACTIVE)
        assert image != images["2"], feature
        result["features"][feature] = {"active": feature in ACTIVE, "hash": image}
    switch = load("switch")
    assert switch["pinned"]["on"]["index.wasm"] == build["on"]["index.wasm"]
    frames = switch["frames"]
    assert [f["mark"] for f in frames] == [50, 130, 210]
    assert [set(f["flags"]) for f in frames] == [{3}, {1}, {3}]
    assert [f["hash"] for f in frames] == [images["2"], result["features"]["sun"]["hash"], images["2"]]
    result["switch"] = frames
    return result


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Use Python with assertions enabled")
    with ZipFile(ARCHIVE) as evidence:
        assert evidence.testzip() is None
        result = verify(evidence)
    reference = HERE / "results.json"
    if "--record" in sys.argv:
        reference.write_bytes((json.dumps(result, indent=2) + "\n").encode())
    assert json.loads(reference.read_bytes()) == result
    print("Verified both orders, native images, light coverage and feature selection.")
