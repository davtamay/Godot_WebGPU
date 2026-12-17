"""Recalculate the single-sun light-read comparison from its raw workstation captures."""
import gzip
from hashlib import sha256
import json
import math
from pathlib import Path
from statistics import median
import sys
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
W, H, COVERED = 2118, 853, 1331726
ARMS = ["old", "godot", "pc", "pcMath"]
MODES = ["old", "repeat", "buffer", "godot", "pc", "pcMath"]
TESTS = [("local", 64), ("overlap", 2), ("overlap", 64), ("overlap", 0)]


def sha(data):
    return sha256(data).hexdigest()


def med(values):
    return round(median(values), 4)


def timing(rows, reverse):
    assert len(rows) == 48
    for i, r in enumerate(rows):
        modes = MODES.copy()
        if reverse != ((i // 6 + 1) % 2 == 0):
            modes.reverse()
        s = i % 6
        assert list(r) == modes[s:] + modes[:s]
        assert all(math.isfinite(t) and 0 < t < 1e5 for t in r.values())

    pairs = [("old", "godot"), ("buffer", "godot"), ("repeat", "godot"),
             ("old", "pc"), ("old", "pcMath"), ("godot", "pc"), ("godot", "pcMath")]
    return {
        "passUs": {k: med(r[k] for r in rows) for k in MODES},
        "pairedUs": {a + " minus " + b: med(r[a] - r[b] for r in rows) for a, b in pairs},
        "percentSaved": med(100 * (r["old"] - r["godot"]) / r["old"] for r in rows),
        "absoluteRepeatUs": med(abs(r["repeat"] - r["godot"]) for r in rows),
        "fasterThan": {k: sum(r["godot"] < r[k] for r in rows) for k in MODES if k != "godot"},
    }


def local_masks(read, audit, arm):
    masks = []
    assert len(audit["hashes"]) == 4
    for k, digest in enumerate(audit["hashes"]):
        data = gzip.decompress(read("sun-reads/" + arm + "-" + str(k) + ".gz"))
        assert len(data) == W * H * 4 and sha(data) == digest
        masks.append(int.from_bytes(data, "little"))
    assert all(not (masks[k+2] & ~masks[k]) for k in range(2))
    assert [sum(m.bit_count() for m in pair) for pair in (masks[:2], masks[2:])] == audit["totals"]
    return masks


def compare_masks(a, b, fixture):
    # Decode the only differing radius classification, including its membership in both candidate sets.
    assert a[3] == b[3]
    different = a[2] ^ b[2]
    assert different.bit_count() == 1 and different & b[2]
    assert different & a[0] and different & b[0]
    sample, light = divmod(different.bit_length() - 1, 32)
    y, x = divmod(sample, W)
    assert (x, y, light) == (1439, 591, 10)
    assert fixture["camera"] == dict(position=[0, 4, 6], pitch=-30, fov=70, near=0.05, far=4000)
    f = 2 * math.tan(math.radians(35)) / H
    dx, dy = (x + .5 - W/2) * f, (H/2 - y - .5) * f
    c = math.cos(math.radians(30))
    t = 4 / (.5 - dy*c)
    point = [t*dx, 0, 6 - t*(c + .5*dy)]
    assert point[2] > 0  # The ray hits the floor before either box.
    row = fixture["local"][light]
    delta = math.dist(point, row["position"]) - row["radius"]
    assert 0 < delta < .00001
    return {"pixel": [x, y], "light": light, "floor": point, "distanceMinusRadius": delta,
            "godotOnlyCandidates": sum((u & ~v).bit_count() for u, v in zip(a[:2], b[:2])),
            "playCanvasOnlyCandidates": sum((v & ~u).bit_count() for u, v in zip(a[:2], b[:2]))}


def validate_item(item, name, work, n, reference):
    d, c = item["draws"], item["checks"]
    godot = name in ("godot", "old")
    assert (d["width"], d["height"], d["instances"], d["triangles"]) == (W, H, 3, 26)
    assert d["color"] == "rgba16float" and d["depthLoad"] == "load"
    assert d["draws"] == (2 if godot else 3)
    assert c["covered"] == COVERED
    assert c["flat"] == reference["flat"] and c["shared"] == reference["shared"]
    assert set(c["images"]) == ({"lit", "repeat", "buffer"} if name == "godot" else {"lit", "repeat"})
    assert set(c["images"].values()) == {c["hash"]}
    if godot:
        assert set(c["flags"]) == {45 if n else 61}
        assert set(c["reads"]) == {2 if name == "godot" else 0}
    else:
        sun = item["sun"]
        assert sun["type"] == "directional" and sun["intensity"] == math.pi/2 and sun["enabled"] and not sun["shadows"]
        assert math.dist(sun["direction"], [-.14845251, -.81915204, -.55403229]) < 1e-6
        clusters = item["clusters"]["clusters"]
        if n:
            group, = clusters
            assert group["submitted"] == n
            assert 1 <= group["peak"] <= n
            if n == 64 or work == "overlap":
                assert group["peak"] == (23 if work == "local" else n)
        else:
            assert clusters == []
    a = c["audit"]
    assert 0 <= a["maxError"] <= (1 if godot else 500)
    assert len(a["hist"]) == len(a["totals"]) == 2
    assert len(a["hashes"]) == 4
    for hist, total in zip(a["hist"], a["totals"]):
        assert len(hist) == 65 and sum(hist) == COVERED
        assert all(isinstance(v, int) and v >= 0 for v in hist)
        assert sum(i*v for i, v in enumerate(hist)) == total
        if work == "overlap":
            assert hist[n] == COVERED
    if work == "overlap":
        assert a["hashes"][:2] == a["hashes"][2:]
    return c

def measure(z, sequences=None):
    def raw(name):
        return z.read("sun-reads/" + name)

    def load(name):
        return json.loads(raw(name + ".json"))

    if sequences is None:
        sequences = [(s, o) for s in ("direct", "density") for o in ("forward", "reverse")]
    build = load("native-build")
    assert build["engine"].startswith("79bbe29430") and build["delta"] == sha(b"")
    assert build["off"]["index.wasm"] == build["on"]["index.wasm"]
    assert build["off"]["index.pck"] != build["on"]["index.pck"]
    prior = json.loads(z.read("sun-math/direct-forward.json"))
    assert build["on"]["index.wasm"] == prior["build"]["on"]["index.wasm"]
    fixture = json.loads(z.read("project/light_workloads.json"))
    assert sha(z.read("project/light_workloads.json")) == prior["manifest"]["fixture"]
    for src, k in [("probe.js", "probe"), ("common.wgsl", "commonShader")]:
        assert sha(z.read("recorder/" + src)) == prior["manifest"][k]
    for src, k in [("pc/scene.js", "scene"), ("pc/depth.js", "depth")]:
        assert sha(z.read("recorder/" + src)) == prior["sources"][k]
    result = {"engine": build["engine"], "browser": prior["browser"], "cases": {}}
    previous = json.loads(z.read("occupancy-desktop.summary.json"))
    result["priorVisits"] = {k: round(v["point"]["mean"], 2) for k, v in previous.items() if k in ("forest", "laboratory")}
    assert result["priorVisits"] == {"forest": 0.22, "laboratory": 1.91}
    reference = {}
    sources = {name: raw(name + ".wgsl") for name in ARMS}
    assert sources["old"].count(b"textureLoad(omni_light_tex") == 0
    assert sources["godot"].count(b"textureLoad(omni_light_tex") == 2
    assert b"omni_color = lights.data[*(idx)].color;" in sources["old"]
    assert b"omni_color = color_attenuation.xyz;" in sources["godot"]
    assert b"unpack2x16float" in sources["pc"]
    for suite, order in sequences:
        reverse = order == "reverse"
        data = load(suite + "-" + order)
        assert data["browser"] == prior["browser"] and data["build"] == build
        assert data["manifest"] == prior["manifest"] and data["reverse"] == reverse
        assert data["harness"] == sha(raw(suite + ".mjs"))
        assert data["sources"]["lut"] == prior["sources"]["lut"]
        assert data["transplant"]["changes"] == sha(raw("transplant.js") + b"\n" + raw("audit.js"))
        for k in ("imported", "bridge"):
            assert data["transplant"][k] == prior["transplant"][k] == sha(raw(k + ".wgsl"))
        tests = TESTS if suite == "direct" else [("local", 4), ("local", 14)]
        assert [(c["work"], c["n"]) for c in data["cases"]] == (tests[::-1] if reverse else tests)
        for case in data["cases"]:
            work, n, info = case["work"], case["n"], case["info"]
            code = work + "-" + str(n)
            assert list(info) == (ARMS[::-1] if reverse else ARMS)
            prev = next(o["info"] for o in prior["cases"] if o["n"] == (n if work == "overlap" else 64))
            checks = {a: validate_item(info[a], a, work, n, prev["godot"]["checks"]) for a in ARMS}
            for a, c in checks.items():
                assert c["source"] == sha(sources[a])
                assert len(bytes.fromhex(c["hash"])) == 32
            assert checks["godot"]["hash"] == checks["old"]["hash"]
            assert checks["godot"]["audit"] == checks["old"]["audit"]
            assert checks["pc"]["audit"] == checks["pcMath"]["audit"]
            assert checks["pcMath"]["both"] != checks["pcMath"]["hash"]
            assert checks == reference.setdefault(code, checks)
            record = result["cases"].setdefault(code, {})
            if work == "overlap":
                assert checks["godot"]["hash"] == prev["godot"]["checks"]["hash"]
                assert checks["pc"]["audit"]["hashes"] == checks["godot"]["audit"]["hashes"]
                assert (checks["pc"]["hash"] == prev["pc"]["checks"]["hash"]) == (n == 0)
                if not n:
                    assert checks["pcMath"]["both"] == prev["pcMath"]["checks"]["both"]
            elif "lights" not in record:
                masks = [local_masks(z.read, checks[a]["audit"], str(n) + "-" + a) for a in ("godot", "pc")]
                if n in (14, 64):
                    record["boundary"] = compare_masks(*masks, fixture)
                else:
                    assert masks[0][2:] == masks[1][2:]
                if n < 64:
                    # Fixture prefixes retain the original per-light cutoff classification.
                    eligible = int.from_bytes(((1 << n)-1).to_bytes(4, "little") * (W*H), "little")
                    for a, planes in zip(("godot", "pc"), masks):
                        full = int.from_bytes(gzip.decompress(raw("64-" + a + "-2.gz")), "little")
                        assert planes[2] == (full & eligible) and planes[3] == 0
                        assert not (planes[0] & ~eligible) and not planes[1]
            assert order not in record
            record[order] = timing(case["rows"], reverse)
            record["images"] = {a: checks[a]["hash"] for a in ARMS}
            record["images"]["both"] = checks["pcMath"]["both"]
            record["lights"] = {}
            for a in ("godot", "pc"):
                audit = checks[a]["audit"]
                total, inside = audit["totals"]
                record["lights"][a] = {"tested": total, "inRange": inside, "testedPerPixel": round(total/COVERED, 4),
                                       "inRangePerPixel": round(inside/COVERED, 4), "maxRGBErrorMillionths": audit["maxError"]}
    return result


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable assertions")
    archive = HERE / "evidence.zip"
    with ZipFile(archive) as source:
        assert source.testzip() is None
        result = measure(source)
    result["archive"] = sha(archive.read_bytes())
    summary = HERE / "results.json"
    if "--record" in sys.argv:
        summary.write_bytes((json.dumps(result, indent=2) + "\n").encode())
    assert result == json.loads(summary.read_bytes())
    print("Verified release inputs, light masks, calibrated HDR controls, order and paired GPU timing.")
