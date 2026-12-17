"""Audit the matched sun comparison and recalculate paired GPU costs offline."""
from hashlib import sha256
import json
from math import cos, sin, radians, dist, isfinite
from pathlib import Path
from statistics import median
import struct
import sys
from zipfile import ZipFile


HERE = Path(__file__).resolve().parent
ORDERS = ("forward", "reverse")
FIELDS = ("flat", "ids", "shared")
COUNTS = (0, 2, 64)
MATH = "godot.lit pc.lit pcMath.lit pcMath.stock pcMath.sun pcMath.both".split()
CONTROLS = "white limiter white+limiter mask dfg".split()
EXTRA = "white+mask white+limiter+mask repack rawnormal sunoff sunoff+white".split()
FLAGS = ("repeat fog gi fog+gi ambient limiton ambient+limiton fog+gi+ambient fog+gi+limiton "
         "fog+gi+ambient+limiton fog+gi+ambient+limiton+white").split()


def med(items):
    return round(median(items), 3)


def check_order(rows, modes, blocks, reverse):
    width = len(modes)
    assert len(rows) == width * blocks
    for i, row in enumerate(rows):
        order = modes.copy()
        if reverse != ((i // width + 1) % 2 == 0):
            order.reverse()
        s = i % width
        assert list(row) == order[s:] + order[:s]
        assert all(isfinite(t) and t > 0 for t in row.values())


def audit_inputs(read):
    arms = {k: read(k + "-exact") for k in ("godot", "pc", "pcMath")}
    for reports in arms.values():
        for item in reports:
            assert len(item["counts"]) == 4 and min(item["counts"]) > 0 and sum(item["counts"]) == 1331726
            assert list(struct.unpack("<4I", struct.pack("<4f", *item["values"]))) == item["raw"]
    g, p, m = (arms[k] for k in ("godot", "pc", "pcMath"))
    assert g[0]["raw"] == p[0]["raw"] == m[0]["raw"] == [1070141403] * 3 + [1065353216]
    assert g[1]["raw"] == m[4]["raw"] and p[2]["raw"] == m[2]["raw"]
    assert g[1]["raw"][:3] == p[2]["raw"][:3]
    assert g[1]["raw"][3] == m[5]["raw"][0]
    assert g[2]["raw"][:2] == m[5]["raw"][1:3] and g[2]["raw"][0] == p[2]["raw"][3]
    assert g[2]["values"][2:] == [0, 0] and m[5]["values"][3] == g[0]["values"][3] == 1
    assert 1 - p[3]["values"][0] == g[1]["values"][3]
    assert p[1]["raw"] == m[1]["raw"]
    x, y, z = p[1]["values"][:3]
    a = radians(30)
    assert dist([x, y*cos(a)-z*sin(a), y*sin(a)+z*cos(a)], g[3]["values"][:3]) < 2e-7
    return {"initialSunHalf": {name: read(name + "-input")[0]["lo"][0] for name in ("pc", "godot")},
            "matchedSun": g[0]["values"], "linearAlbedoAndRoughness": g[1]["values"],
            "metallicAndSpecular": g[2]["values"][:2]}


def draw(item, godot):
    d = item["draws"]
    assert (d["width"], d["height"], d["instances"], d["triangles"]) == (2118, 853, 3, 26)
    assert d["color"] == "rgba16float" and d["depthLoad"] == "load"
    assert d["draws"] == (2 if godot else 3)


def measure(z):
    def read(name):
        return json.loads(z.read("sun-math/" + name + ".json"))

    def digest(name):
        return sha256(z.read(name)).hexdigest()

    g = z.read("sun-math/godot-exact.wgsl").decode()

    def span(start, end):
        i = g.index("fn v_" + str(start) + "(")
        return g[i:g.index("fn v_" + str(end) + "(", i)]

    imported = span(68, 70).replace("dfg, SAMPLER_LINEAR_CLAMP,", "godotDfg, godotDfgSampler,") + span(233, 247)
    assert imported.encode() == z.read("sun-math/imported.wgsl")
    pins = json.loads(z.read("sun-cost/native-build.json"))
    prior = json.loads(z.read("sun-cost/direct-forward.json"))
    assert prior["build"] == pins
    manifest = json.loads(z.read("recorder/manifest.json"))
    assert manifest["probe"] == digest("recorder/probe.js")
    assert manifest["fixture"] == digest("project/light_workloads.json")
    assert manifest["commonShader"] == digest("recorder/common.wgsl")
    images = {c["n"]: c["info"]["godot"]["checks"] for c in prior["cases"]}
    report = {"inputs": audit_inputs(read), "browser": prior["browser"], "baseline": pins["on"]["index.wasm"]}
    native = {}
    for order in ORDERS:
        reverse = order == "reverse"
        result = report[order] = {}
        for test in ("math", "flags"):
            data = read(test + "-" + order)
            assert data["build"] == pins and data["reverse"] == reverse
            assert data["browser"] == report["browser"] and data["manifest"] == manifest
            assert data["sources"]["scene"] == digest("recorder/pc/scene.js")
            assert data["sources"]["depth"] == digest("recorder/pc/depth.js")
            files = {"godot": "godot-exact.wgsl", "pc": "pc-exact.wgsl", "donor": "pcMath-exact.wgsl",
                     "imported": "imported.wgsl", "bridge": "bridge.wgsl",
                     "changes": "transplant.js" if test == "math" else "flags.js"}
            assert data["transplant"] == {k: digest("sun-math/" + f) for k, f in files.items()}
            assert [c["n"] for c in data["cases"]] == list(COUNTS[::-1] if reverse else COUNTS)
            for case in data["cases"]:
                n, info, rows = case["n"], case["info"], case["rows"]
                record = result.setdefault(str(n), {})
                assert set(info) == ({"godot", "pc", "pcMath"} if test == "math" else {"godot"})
                for name, item in info.items():
                    draw(item, name == "godot")
                    c = item["checks"]
                    assert c["covered"] == 1331726 and all(c[k] == images[n][k] for k in FIELDS)
                    assert native.setdefault((n, name), c["hash"]) == c["hash"]
                    assert c["source"] == digest("sun-math/" + name + "-exact.wgsl")
                    if name == "godot":
                        assert set(c["flags"]) == {13 if n else 29} and c["hash"] == images[n]["hash"]
                    else:
                        sun = item["sun"]
                        assert not sun["shadows"] and sun["enabled"] and sun["type"] == "directional"
                        assert sun["intensity"] == 1.5707963267948966
                        assert dist(sun["direction"], [-0.14845251, -0.81915204, -0.55403229]) < 1e-5
                        clusters = item["clusters"]["clusters"]
                        assert (not n and not clusters) or (len(clusters) == 1 and clusters[0]["submitted"] == clusters[0]["peak"] == n)
                diag = info["godot"]["checks"]["images"]
                controls = FLAGS if test == "flags" else CONTROLS + ([] if n else EXTRA)
                assert set(diag) == set(controls)
                differences = {k for k, v in diag.items() if v != images[n]["hash"]}
                assert differences == (set() if test == "flags" else {"dfg"} if n else {"dfg", "rawnormal", "sunoff", "sunoff+white"})
                modes = (["godot.lit"] if test == "flags" else MATH) + ["godot." + k for k in controls]
                check_order(rows, modes, 2 if n == 64 else 4, reverse)
                record[test + "SavingUs"] = {k: med(r["godot.lit"] - r["godot." + k] for r in rows) for k in controls}
                if test == "math":
                    pc, donor = info["pc"]["checks"], info["pcMath"]["checks"]
                    assert pc["hash"] == donor["images"]["stock"] != donor["images"]["sun"]
                    assert donor["hash"] != donor["images"]["both"]
                    assert (donor["images"]["both"] == donor["images"]["sun"]) == (n == 0)
                    for mode in ("sun", "both"):
                        assert native.setdefault((n, mode), donor["images"][mode]) == donor["images"][mode]
                    record["passUs"] = {k: med(r[k] for r in rows) for k in MATH}
                    record["changed"] = sorted(differences)
                    pairs = [("pcMath.sun", "pcMath.stock"), ("pcMath.both", "pcMath.lit"),
                             ("pcMath.stock", "pc.lit"), ("godot.lit", "pc.lit"), ("godot.lit", "pcMath.both")]
                    record["pairedUs"] = {a + " minus " + b: med(r[a] - r[b] for r in rows) for a, b in pairs}
    new = read("native-build")
    assert new["delta"] == digest("sun-math/engine.patch")
    assert new["on"]["index.wasm"] == new["off"]["index.wasm"] != pins["on"]["index.wasm"]
    report["candidate"] = new
    for order in ORDERS:
        reverse = order == "reverse"
        direct = read("direct-" + order)
        comparison = read("math-" + order)
        assert direct["build"] == new and direct["prior"] == pins and direct["reverse"] == reverse
        assert direct["browser"] == report["browser"] and direct["manifest"] == manifest
        assert direct["sources"] == comparison["sources"]
        assert direct["transplant"] == {k: comparison["transplant"][k] for k in ("changes", "bridge", "imported")}
        assert [o["n"] for o in direct["cases"]] == list(COUNTS[::-1] if reverse else COUNTS)
        for case in direct["cases"]:
            n, info, rows = case["n"], case["info"], case["rows"]
            assert set(info) == {"old", "godot", "pc", "pcMath"}
            for name, item in info.items():
                godot = name in ("old", "godot")
                draw(item, godot)
                c = item["checks"]
                assert c["covered"] == 1331726 and all(c[k] == images[n][k] for k in FIELDS)
                assert c["hash"] == native[n, "godot" if godot else name]
                if godot:
                    assert set(c["flags"]) == {(13 if n else 29) + (32 if name == "godot" else 0)}
                else:
                    assert item["sun"] == comparison["cases"][0]["info"][name]["sun"]
                    clusters = item["clusters"]["clusters"]
                    assert (not n and not clusters) or (len(clusters) == 1 and clusters[0]["submitted"] == clusters[0]["peak"] == n)
            assert info["pcMath"]["checks"]["both"] == native[n, "both"]
            modes = ["old", "repeat", "current", "godot", "pc", "pcMath"]
            check_order(rows, modes, 8, reverse)
            pairs = [("old", "godot"), ("current", "godot"), ("repeat", "godot"),
                     ("godot", "pc"), ("godot", "pcMath"), ("old", "pc")]
            report[order][str(n)]["compiled"] = {
                "medianUs": {k: med(r[k] for r in rows) for k in modes},
                "pairedUs": {a + " minus " + b: med(r[a] - r[b] for r in rows) for a, b in pairs},
                "pairedPercent": med(100 * (r["old"] - r["godot"]) / r["old"] for r in rows),
                "fasterRounds": sum(r["old"] > r["godot"] for r in rows),
                "controlSpreadUs": med(abs(r["godot"] - r["repeat"]) for r in rows),
            }
    audit = read("export-audit")
    changed, = read("aligned/slots")
    assert read("aligned/slots")[changed] == [22, [20]]
    assert [k for k, h in audit["on"].items() if k.endswith(".cache") and h != audit["off"][k]] == [changed]
    for arm in ("on", "off"):
        assert digest(f"sun-math/original-{arm}.gdsc") == audit[arm][changed]
    aligned = read("aligned/native-build")
    assert audit["aligned"] == {**audit["on"], "project.binary": audit["off"]["project.binary"]}
    assert audit["off"]["project.binary"] != audit["on"]["project.binary"]
    assert aligned["on"] == new["on"] and aligned["delta"] == new["delta"]
    for k in ("index.wasm", "index.js"):
        assert aligned["on"][k] == aligned["off"][k]
    report["matchedShaders"] = sum(k.startswith(".godot/shader_cache/") for k in audit["on"])
    assert report["matchedShaders"] > 100
    features = read("native-features")
    assert features["pinned"] == aligned and features["browser"] == report["browser"]
    expected = {"sun": 45, "sun,color": 45, "sun,volume": 13, "sun,sdfgi": 13, "sun,cast": 5,
                "sun,skyhigh": 5, "sun,fog": 5, "sun,map": 45, "sun,spot": 44, "sun,second": 1, "": 1}
    assert [x["feature"] for x in features["observations"]] == list(expected)

    def feature_hash(case, ordinal=None):
        feature = case["feature"]
        assert case["n"] == 2 and not case["rows"]
        refs = set()
        for arm in ("on", "off"):
            state = case["states"][arm]
            draw(state, True)
            if ordinal is not None:
                assert state["draws"]["seen"] == ordinal
            c = state["checks"]
            assert set(c["flags"]) == {expected[feature] if arm == "on" else int(feature != "sun,spot")}
            assert set(c["hashes"]) == {"lit", "repeat", "current", "generic"}
            refs.update(c["hashes"].values())
            refs.add(c["hash"])
        assert len(refs) == 1
        return refs.pop()

    hashes = report["features"] = {c["feature"] or "no sun": feature_hash(c) for c in features["observations"]}
    startup = report["sdfgiPasses"] = {}
    for ordinal in (6, 48):
        data = read(f"native-sdfgi-{ordinal}")
        assert data["pinned"] == aligned and data["browser"] == report["browser"]
        case, = data["observations"]
        assert case["feature"] == "sun,sdfgi"
        assert list(case["states"]) == (["on", "off"] if ordinal == 6 else ["off", "on"])
        startup[str(ordinal)] = feature_hash(case, ordinal)
    assert startup["6"] != startup["48"] == hashes["sun,sdfgi"] != hashes["sun,color"]
    plain, volume = hashes["sun,color"], hashes["sun,volume"]
    assert volume != plain and hashes["sun"] == images[2]["hash"]
    switch = read("switch")
    assert switch["pinned"]["on"]["index.wasm"] == new["on"]["index.wasm"]
    assert switch["browser"] == report["browser"]
    frames = switch["frames"]
    assert [f["mark"] for f in frames] == [50, 130, 210, 290, 370]
    assert [set(f["flags"]) for f in frames] == [{45}, {13}, {45}, {13}, {45}]
    assert [f["hash"] for f in frames] == [plain, volume, plain, volume, plain]
    report["liveSwitch"] = frames
    return report


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable assertions")
    path = HERE / "evidence.zip"
    with ZipFile(path) as archive:
        assert archive.testzip() is None
        result = measure(archive)
    result["archive"] = sha256(path.read_bytes()).hexdigest()
    record = HERE / "results.json"
    if "--record" in sys.argv:
        record.write_bytes((json.dumps(result, indent=2) + "\n").encode())
    assert result == json.loads(record.read_bytes())
    print("Verified input calibration, lighting functions, timings, HDR comparisons and pipeline selection.")
