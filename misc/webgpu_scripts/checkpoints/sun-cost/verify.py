"""Check the frozen-pixel data, alternate draws and exact renderer selections offline."""

import json
from hashlib import sha256
from math import dist, isfinite
from pathlib import Path
from statistics import median
import sys
from zipfile import ZipFile


HERE = Path(__file__).resolve().parent
COUNTS = (0, 2, 64)
ORDERS = ("forward", "reverse")
DIAGNOSTICS = "lit repeat sh opacity one env one+sh env+sh one+env+sh mask+env+sh brdf sunoff".split()
EMPTY = "point point+env point+sh point+env+sh point+env+sh+mask flat".split()
DIRECT = "old withOmni current godot pc pcMath".split()
FEATURES = {
    "sun,second": 1, "sun,decal": 1, "sun,probe": 1, "sun,spot": 12,
    "sun,map": 13, "sun,fog": 5, "sun,ssr": 5, "sun,shadow": 13, "sun,skyhigh": 5,
    "sun,cast": 5, "sun,cast,zero": 13, "sun,cast,tiny": 5, "sun,mask": 13, "sun": 13, "": 1,
}


def sequence(rows, names, repeat, reverse):
    width = len(names)
    assert len(rows) == width * repeat
    for i, row in enumerate(rows):
        order = names.copy()
        if reverse != ((i // width + 1) % 2 == 0):
            order.reverse()
        slot = i % width
        assert list(row) == order[slot:] + order[:slot]
        assert all(isfinite(v) and v > 0 for v in row.values())


def med(values):
    return round(median(values), 3)


def draw(item, godot):
    d = item["draws"]
    assert (d["width"], d["height"], d["triangles"], d["instances"]) == (2118, 853, 26, 3)
    assert (d["color"], d["depthLoad"]) == ("rgba16float", "load")
    assert d["draws"] == (2 if godot else 3)


def validate(z):
    def data(name):
        return json.loads(z.read(name + ".json"))

    def digest(name):
        return sha256(z.read(name)).hexdigest()

    build = data("sun-cost/native-build")
    previous = data("high-view/native-build")
    prior_results = data("high-view/direct-forward")
    prior = {case["n"]: case["info"] for case in prior_results["cases"]}
    assert build["delta"] == digest("sun-cost/engine.patch")
    assert build["on"]["index.wasm"] == build["off"]["index.wasm"] != previous["on"]["index.wasm"]
    assert build["on"]["index.pck"] != build["off"]["index.pck"]
    assert prior_results["build"] == previous
    manifest = data("recorder/manifest")
    assert manifest["probe"] == digest("recorder/probe.js")
    assert manifest["fixture"] == digest("project/light_workloads.json")
    assert manifest["commonShader"] == digest("recorder/common.wgsl")
    result = {"build": build, "priorWasm": previous["on"]["index.wasm"], "browser": prior_results["browser"]}
    for order in ORDERS:
        scan, direct = (data(f"sun-cost/{name}-{order}") for name in ("scan", "direct"))
        reverse = order == "reverse"
        assert direct["build"] == build and direct["prior"] == scan["build"] == previous
        for report in (scan, direct):
            assert report["browser"] == result["browser"] and report["reverse"] == reverse
            assert report["manifest"] == manifest
            assert report["sources"]["scene"] == digest("recorder/pc/scene.js")
            assert report["sources"]["depth"] == digest("recorder/pc/depth.js")
            assert [case["n"] for case in report["cases"]] == list(COUNTS[::-1] if reverse else COUNTS)
        tests = result[order] = {}
        for probe, case in zip(scan["cases"], direct["cases"]):
            n = case["n"]
            measured = case["info"]
            assert set(measured) == {"old", "godot", "pc", "pcMath"}
            for name, item in [("diagnostic", probe["info"]["godot"]), *measured.items()]:
                pc = name in ("pc", "pcMath")
                draw(item, not pc)
                c = item["checks"]
                assert c["covered"] == 1331726
                for key in ("ids", "shared", "flat"):
                    assert c[key] == prior[n]["godot"]["checks"][key]
                assert c["hash"] == prior[n][name if pc else "godot"]["checks"]["hash"]
                if pc:
                    sun = item["sun"]
                    assert sun["type"] == "directional" and sun["enabled"] and not sun["shadows"]
                    assert sun["intensity"] == 0.5 and dist(sun["direction"], [-0.14845251, -0.81915204, -0.55403229]) < 0.00001
                    clusters = item["clusters"]["clusters"]
                    assert (not n and not clusters) or (len(clusters) == 1 and clusters[0]["submitted"] == clusters[0]["peak"] == n)
                else:
                    expected = 5 if name != "godot" else 13 if n else 29
                    assert set(c["flags"]) == {expected}
            names = DIAGNOSTICS if n else DIAGNOSTICS + EMPTY
            checks = probe["info"]["godot"]["checks"]
            images = checks["images"]
            assert set(images) == set(names)
            changed = {k for k, v in images.items() if v != checks["hash"]}
            assert changed == ({"sunoff", "brdf"} if n else {"sunoff", "brdf", "flat"})
            sequence(probe["rows"], names, 3 if n else 2, reverse)
            rows = case["rows"]
            sequence(rows, DIRECT, 8, reverse)
            pairs = (("old", "godot"), ("current", "godot"), ("withOmni", "godot"),
                     ("godot", "pc"), ("godot", "pcMath"), ("old", "pc"))
            tests[str(n)] = {
                "hdr": checks["hash"],
                "diagnosticSavingUs": {k: med(r["lit"] - r[k] for r in probe["rows"]) for k in names},
                "diagnosticImageChanged": sorted(changed),
                "passUs": {k: med(r[k] for r in rows) for k in DIRECT},
                "pairedUs": {a + "Minus" + b: med(r[a] - r[b] for r in rows) for a, b in pairs},
                "pairedPercent": med(100 * (r["old"] - r["godot"]) / r["old"] for r in rows),
                "fasterRounds": sum(r["old"] > r["godot"] for r in rows),
            }
    initial = data("fixed-material/direct-forward")["cases"][0]
    assert initial["n"] == 0
    for order in ORDERS:
        remaining = data("sun-cost/remaining-" + order)
        assert remaining["browser"] == result["browser"] and remaining["reverse"] == (order == "reverse")
        assert remaining["build"] == build and remaining["manifest"] == manifest
        case, = remaining["cases"]
        assert case["n"] == 0
        modes = ["lit", "noSun", "flat", "shared"]
        names = [arm + "." + mode for mode in modes for arm in ("godot", "pc")]
        rows = case["rows"]
        sequence(rows, names, 8, order == "reverse")
        for name in ("godot", "pc"):
            item = case["info"][name]
            draw(item, name == "godot")
            c = item["checks"]
            assert c["covered"] == 1331726 and c["hash"] != c["noSun"]
            for key in ("flat", "ids", "shared", "hash"):
                assert c[key] == prior[0][name]["checks"][key]
            assert c["noSun"] == initial["info"][name]["checks"]["hash"]
        result[order]["remaining"] = {
            "medianUs": {name: med(r[name] for r in rows) for name in names},
            "pairedGapUs": {m: med(r["godot." + m] - r["pc." + m] for r in rows) for m in modes},
            "sunDeltaUs": {k: med(r[k + ".lit"] - r[k + ".noSun"] for r in rows) for k in ("godot", "pc")},
        }
    features = data("sun-cost/native-features")
    aligned = data("sun-cost/aligned/native-build")
    audit = data("sun-cost/export-audit")
    assert aligned["on"] == build["on"] and aligned["delta"] == build["delta"]
    assert aligned["off"]["index.wasm"] == aligned["on"]["index.wasm"]
    assert aligned["off"]["index.js"] == aligned["on"]["index.js"]
    assert audit["on"]["project.binary"] != audit["off"]["project.binary"]
    assert audit["aligned"] == {**audit["on"], "project.binary": audit["off"]["project.binary"]}
    assert sum(k.startswith(".godot/shader_cache/") for k in audit["on"]) == 159
    assert features["pinned"] == aligned and features["browser"] == result["browser"]
    assert [o["feature"] for o in features["observations"]] == list(FEATURES)
    verified = result["features"] = {}
    for o in features["observations"]:
        feature = o["feature"]
        assert o["n"] == 2 and not o["rows"]
        images = set()
        for arm in ("on", "off"):
            item = o["states"][arm]
            draw(item, True)
            c = item["checks"]
            bits = FEATURES[feature] if arm == "on" else int("spot" not in feature)
            assert set(c["flags"]) == {bits}, feature
            assert set(c["hashes"]) == {"lit", "repeat", "current", "generic"}
            images.update(c["hashes"].values())
            images.add(c["hash"])
        assert len(images) == 1, feature
        verified[feature or "no sun"] = {"flags": FEATURES[feature], "hdr": images.pop()}
    sun = verified["sun"]["hdr"]
    plain = verified["no sun"]["hdr"]
    assert sun == result["forward"]["2"]["hdr"] != plain
    assert verified["sun,mask"]["hdr"] == plain
    assert verified["sun,cast,zero"]["hdr"] == sun
    for f in ("sun,second", "sun,decal", "sun,probe", "sun,spot", "sun,map", "sun,fog",
              "sun,ssr", "sun,shadow", "sun,skyhigh", "sun,cast", "sun,mask"):
        assert verified[f]["hdr"] != sun
    switch = data("sun-cost/switch")
    assert switch["browser"] == result["browser"]
    assert switch["pinned"]["on"]["index.wasm"] == build["on"]["index.wasm"]
    frames = switch["frames"]
    assert [f["mark"] for f in frames] == [50, 130, 210, 290, 370]
    assert [set(f["flags"]) for f in frames] == [{1}, {13}, {29}, {13}, {1}]
    assert [f["hash"] for f in frames] == [plain, sun, result["forward"]["0"]["hdr"], sun, plain]
    result["transition"] = frames
    return result


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable assertions for verification.")
    path = HERE / "evidence.zip"
    with ZipFile(path) as z:
        assert z.testzip() is None
        result = validate(z)
    result["archive"] = sha256(path.read_bytes()).hexdigest()
    record = HERE / "results.json"
    if "--record" in sys.argv:
        record.write_bytes((json.dumps(result, indent=2) + "\n").encode())
    assert result == json.loads(record.read_bytes())
    print("Verified both orders, HDR comparisons, lighting controls and live transitions.")
