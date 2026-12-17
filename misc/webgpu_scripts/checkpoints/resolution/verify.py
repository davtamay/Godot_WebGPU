"""Offline audit of the calibrated Forward+ resolution and fragment-cost controls."""
import json
from hashlib import sha256
from math import dist, isfinite, pi
from pathlib import Path
from statistics import mean, median
import sys
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
SIZES = [(745, 300), (1490, 600), (2235, 900), (2980, 1200), (2118, 853)]
LIGHTS = [0, 4, 14]
MODES = "godot.lit pc.lit pcMath.both godot.buffer godot.direct pc.direct godot.empty pc.empty godot.repeat pc.repeat".split()
FACTORS = "lit repeat flags layer both white white+both unroll unroll+both white+unroll+both".split()
ARMS = ["godot", "pc", "pcMath"]


def digest(b):
    return sha256(b).hexdigest()


def med(seq):
    return round(median(seq), 5)


def times(rows, modes, reverse):
    assert len(rows) == 30 and len(modes) == 10
    for i, row in enumerate(rows):
        arms = modes.copy()
        if reverse != ((i // 10 + 1) % 2 == 0):
            arms.reverse()
        shift = i % 10
        assert list(row) == arms[shift:] + arms[:shift]
        assert all(isfinite(t) and 0 < t < 10000 for t in row.values())
    return {k: med(r[k] for r in rows) for k in modes}


def timing(rows, reverse):
    ms = times(rows, MODES, reverse)
    def gap(a, b):
        return med(r[a]-r[b] for r in rows)
    return {
        "medianUs": ms,
        "nativeGap": gap("godot.lit", "pc.lit"),
        "sameEquationsGap": gap("godot.lit", "pcMath.both"),
        "equationChange": gap("pcMath.both", "pc.lit"),
        "flatGap": gap("godot.direct", "pc.direct"),
        "emptyGap": gap("godot.empty", "pc.empty"),
        "godotShading": gap("godot.lit", "godot.direct"),
        "pcShading": gap("pc.lit", "pc.direct"),
        "excessShading": med((r["godot.lit"]-r["godot.direct"])-(r["pc.lit"]-r["pc.direct"]) for r in rows),
        "bufferCost": gap("godot.buffer", "godot.lit"),
        "repeatDelta": {k: gap(k+".repeat", k+".lit") for k in ("godot", "pc")},
        "repeatSpread": {k: med(abs(r[k+".repeat"]-r[k+".lit"]) for r in rows) for k in ("godot", "pc")},
    }


def fit(cases, key):
    # Fit only the four sizes with exactly the same aspect. The earlier size is a holdout.
    x = [c["covered"]/1e6 for c in cases[:-1]]
    y = [c[key] for c in cases[:-1]]
    assert len(x) == len(y) == 4 and cases[-1]["width"] == 2118
    slope = sum((a-mean(x))*(b-mean(y)) for a,b in zip(x,y)) / sum((a-mean(x))**2 for a in x)
    intercept = mean(y)-mean(x)*slope
    residuals = [c[key] - (intercept + c["covered"]/1e6*slope) for c in cases]
    variance = sum((a-mean(y))**2 for a in y)
    return {"usPerMillionCovered": round(slope, 5), "interceptUs": round(intercept, 5),
            "r2": round(1-sum(r*r for r in residuals[:-1])/variance, 5) if variance else None,
            "holdoutResidualUs": round(residuals[-1], 5)}


def check_scene(info, w, h, n, shaders, prior):
    covered = info["godot"]["checks"]["covered"]
    assert .72 < covered/(w*h) < .76
    assert set(info) == set(ARMS)
    c = {a: info[a]["checks"] for a in ARMS}
    for k in ("flat", "shared"):
        assert len({x[k] for x in c.values()}) == 1
    assert c["pc"]["audit"] == c["pcMath"]["audit"]
    assert c["pcMath"]["both"] != c["pcMath"]["hash"]
    for name, item in info.items():
        d, t = item["draws"], item["checks"]
        gd = name == "godot"
        assert (d["width"], d["height"], d["instances"], d["triangles"]) == (w, h, 3, 26)
        assert d["draws"] == (2 if gd else 3)
        assert d["color"] == "rgba16float" and d["depthLoad"] == "load"
        assert t["source"] == shaders[name] and t["covered"] == covered
        assert set(t["images"]) == ({"lit", "repeat", "buffer"} if gd else {"lit", "repeat"})
        assert set(t["images"].values()) == {t["hash"]} and len(bytes.fromhex(t["hash"])) == 32
        if gd:
            assert set(t["flags"]) == {45 if n else 61} and set(t["reads"]) == {2}
        else:
            sun = item["sun"]
            assert sun["intensity"] == pi/2 and sun["enabled"] and not sun["shadows"]
            assert dist(sun["direction"], [-.14845251,-.81915204,-.55403229]) < 1e-6
            groups = item["clusters"]["clusters"]
            if n:
                group, = groups
                assert group["submitted"] == n and 1 <= group["peak"] <= n
            else:
                assert groups == []
        audit = t["audit"]
        assert 0 <= audit["maxError"] <= (1 if gd else 500)
        assert len(audit["hist"]) == len(audit["totals"]) == 2
        assert len(audit["hashes"]) == 4
        for hist,total in zip(audit["hist"],audit["totals"]):
            assert len(hist) == 65 and sum(hist) == covered
            assert all(isinstance(x,int) and x >= 0 for x in hist)
            assert not any(hist[n+1:]) and sum(i*x for i,x in enumerate(hist)) == total
        assert audit["totals"][1] <= audit["totals"][0]
        if w == 2118:
            for field in ("audit", "hash", "both", "flat", "shared"):
                assert t[field] == prior[name]["checks"][field]
    return {"width":w, "height":h, "lights":n, "covered":covered,
            "visits":{a:c[a]["audit"]["totals"] for a in ("godot","pc")}}

def compiled(raw, read, report, prior):
    build = read("native-build")
    assert build["engine"].startswith("261f526df5")
    assert build["delta"] == digest(raw("engine.patch"))
    assert build["on"]["index.wasm"] == build["off"]["index.wasm"]
    assert build["on"]["index.pck"] != build["off"]["index.pck"]
    enabled = raw("staged/on/project.godot")
    assert b"forward_instance_metadata=true" in enabled
    assert enabled.replace(b"forward_instance_metadata=true",b"forward_instance_metadata=false") == raw("staged/off/project.godot")
    assert raw("staged/on/main.gd") == raw("staged/off/main.gd")
    assert all(b"scons: done building targets" in raw(k+".log") for k in ("editor","web"))
    sources = {}
    for arm in ("on","off"):
        sources[arm] = {}
        for stage,k in [("vertex","v"),("fragment","f")]:
            code = raw("export-"+arm+"-"+k+".wgsl")
            assert (b"instance_metadata_interp" in code) == (arm == "on")
            if arm == "on":
                assert b"@location(10u)" in code and b"instance_metadata_interp : vec3<u32>" in code
            sources[arm][stage] = digest(code)
    assert raw("export-off-v.wgsl") == raw("vertex.wgsl")
    assert sources["off"]["fragment"] == prior[0]["godot"]["checks"]["source"]
    assert b"vec3<u32>(instance_index, instances.data[instance_index].flags, instances.data[instance_index].layer_mask)" in raw("export-on-v.wgsl")
    fragment = raw("export-on-f.wgsl")
    assert b"instance_index = instance_metadata_interp.x;" in fragment
    assert b"instance_metadata_interp.y >> 24u" in fragment and b".mask & instance_metadata_interp.z" in fragment
    assert b"instances.data[instance_index].flags" not in fragment
    assert b"instances.data[instance_index].layer_mask" not in fragment
    output = report["compiled"] = {"build":build}

    def pair(item):
        values = set()
        assert set(item["states"]) == {"on","off"}
        for arm,state in item["states"].items():
            d, checks = state["draws"], state["checks"]
            assert (d["width"], d["height"], d["instances"], d["triangles"]) == (2118,853,3,26)
            assert d["color"] == "rgba16float" and d["depthLoad"] == "load"
            assert set(checks["images"]) == {"lit","repeat"}
            values.update(checks["images"].values())
            values.add(checks["hash"])
            assert checks["stages"]
            for shader in checks["stages"]:
                assert shader["vertex"] == sources[arm]["vertex"] and shader["fragment"] == sources[arm]["fragment"]
                if item["feature"] == "sun":
                    assert shader["bits"] == (45 if item["n"] else 61)
        assert len(values) == 1
        return values.pop()

    for order in ("forward", "reverse", "features"):
        data = read("native-" + order)
        assert data["pinned"] == build and data["browser"] == report["browser"]
        observations = data["observations"]
        if order=="features":
            expected = [(0,"sun,mask"),(0,"sun,split"),(0,""),(4,"sun,map"),(4,"sun,spot"),(4,"sun,cast"),
                        (4,"sun,second"),(4,"sun,volume"),(4,"sun,skyhigh")]
            assert [(o["n"],o["feature"]) for o in observations] == expected
            assert all(not o["rows"] for o in observations)
            h = output["features"] = {o["feature"] or "no sun":pair(o) for o in observations}
            assert h["sun,mask"] == h["no sun"]
            assert len({h["sun,mask"],h["sun,split"],prior[0]["godot"]["checks"]["hash"]}) == 3
            for _, name in expected[3:]:
                assert h[name] != prior[4]["godot"]["checks"]["hash"]
            continue
        reverse = order == "reverse"
        assert [o["n"] for o in observations] == (LIGHTS[::-1] if reverse else LIGHTS)
        output[order] = {}
        for o in observations:
            n = o["n"]
            assert o["feature"] == "sun"
            assert pair(o) == prior[n]["godot"]["checks"]["hash"]
            rows = o["rows"]
            assert len(rows) == 40
            for i,r in enumerate(rows):
                modes = ["on.lit","off.lit","on.repeat","off.repeat"]
                if reverse != ((i//4+1)%2 == 0):
                    modes.reverse()
                shift = i%4
                assert list(r) == modes[shift:]+modes[:shift]
                assert all(isfinite(t) and 0 < t < 10000 for t in r.values())
            output[order][str(n)] = {
                "us":{a:med(r[a+".lit"] for r in rows) for a in ("off","on")},
                "saved":med(r["off.lit"]-r["on.lit"] for r in rows),
                "percent":med(100*(r["off.lit"]-r["on.lit"])/r["off.lit"] for r in rows),
                "wins":sum(r["off.lit"]>r["on.lit"] for r in rows),
                "repeatSpread":{a:med(abs(r[a+".lit"]-r[a+".repeat"]) for r in rows) for a in ("on","off")},
            }

def measure(archive, sessions=("forward", "reverse"), factors=True, area=True, native=True):
    def raw(name):
        return archive.read("resolution/" + name)

    def read(name):
        return json.loads(raw(name + ".json"))

    def earlier(name):
        return json.loads(archive.read("sun-reads/" + name + ".json"))

    base, local = earlier("direct-forward"), earlier("density-forward")
    prior = {x["n"]:x["info"] for x in base["cases"]+local["cases"] if x["n"] in LIGHTS}
    pins = earlier("native-build")
    assert pins == base["build"] == local["build"] and pins["engine"].startswith("79bbe29430")
    assert pins["on"]["index.wasm"] == pins["off"]["index.wasm"]
    shaders = {a:digest(archive.read("sun-reads/" + a + ".wgsl")) for a in ARMS}
    assert all(shaders[a] == prior[0][a]["checks"]["source"] for a in ARMS)
    manifest = base["manifest"]
    assert digest(archive.read("project/light_workloads.json")) == manifest["fixture"]
    for src, field in (("common.wgsl","commonShader"),("probe.js","probe")):
        assert digest(archive.read("recorder/" + src)) == manifest[field]
    for src, field in (("pc/scene.js","scene"),("pc/depth.js","depth")):
        assert digest(archive.read("recorder/" + src)) == base["sources"][field]
    report = {"browser": base["browser"], "engine": pins["engine"], "orders": {}}
    reference, coverage = {}, {}
    for order in sessions:
        reverse = order == "reverse"
        data = read("size-" + order)
        assert data["reverse"] == reverse and data["browser"] == base["browser"]
        assert data["build"] == pins and data["manifest"] == manifest and data["sources"] == base["sources"]
        assert data["harness"] == digest(raw("size.mjs"))
        for k in ("imported", "bridge"):
            assert data["transplant"][k] == base["transplant"][k] == digest(archive.read("sun-reads/"+k+".wgsl"))
        assert data["transplant"]["changes"] == digest(archive.read("sun-reads/transplant.js")+b"\n"+raw("audit.js"))
        expected = [(w,h,n) for w,h in SIZES for n in LIGHTS]
        keys = [(c["width"],c["height"],c["n"]) for c in data["cases"]]
        assert keys == (expected[::-1] if reverse else expected)
        cases = {}
        for key, case in zip(keys, data["cases"]):
            w,h,n = key
            info = case["info"]
            record = check_scene(info,w,h,n,shaders,prior[n])
            assert record["covered"] == coverage.setdefault(w,record["covered"])
            assert info == reference.setdefault(key,info)
            record.update(timing(case["rows"],reverse))
            cases[key] = record
        summary = report["orders"][order] = {}
        for n in LIGHTS:
            records = [cases[w,h,n] for w,h in SIZES]
            models = {k:fit(records,k) for k in ("nativeGap","sameEquationsGap","flatGap","emptyGap","excessShading")}
            summary[str(n)] = {"frames":records,"fits":models}
        if area:
            clip = read("area-" + order)
            assert clip["browser"] == data["browser"] and clip["reverse"] == reverse
            assert clip["harness"] == digest(raw("area.mjs"))
            for field in ("sources", "transplant", "manifest", "build"):
                assert clip[field] == data[field]
            frame, = clip["cases"]
            assert (frame["width"],frame["height"],frame["n"]) == (2118,853,0)
            spans = [264,530,1060,2118]
            rows = frame["rows"]
            assert len(rows) == 48
            labels = ["godot.lit","pc.lit","pcMath.both","godot.direct","pc.direct","godot.repeat"]
            modes = [s+"@"+str(w) for w in spans for s in labels]
            for idx, row in enumerate(rows):
                seq = modes.copy()
                if reverse != ((idx//24 + 1) % 2 == 0):
                    seq.reverse()
                k = idx % 24
                assert list(row) == seq[k:]+seq[:k]
                assert all(isfinite(t) and 0 < t < 10000 for t in row.values())
            regions = {}
            for a in ARMS:
                ck = frame["info"][a]["checks"].copy()
                regions[a] = ck.pop("regions")
                assert ck == reference[2118,853,0][a]["checks"]
                assert frame["info"][a]["draws"] == reference[2118,853,0][a]["draws"]
                assert [r["span"] for r in regions[a]] == spans
                for j, r in enumerate(regions[a]):
                    assert r["left"] == (2118-r["span"])//2 and 0 < r["covered"] < r["span"]*853
                    assert r["covered"] == regions["godot"][j]["covered"]
                    assert r["images"]["direct"] == regions["godot"][j]["images"]["direct"]
                    assert len(bytes.fromhex(r["images"]["lit"])) == 32
                last = regions[a][-1]
                assert last["images"]["lit"] == ck["hash"] and last["images"]["direct"] == ck["flat"]
                assert last["covered"] == ck["covered"]
                if a == "pcMath":
                    assert last["images"]["both"] == ck["both"]
            assert regions == reference.setdefault("regions", regions)
            summary["0"]["area"] = areas = []
            for j, span in enumerate(spans):
                sel = [{k:r[k+"@"+str(span)] for k in labels} for r in rows]
                def delta(a,b):
                    return med(r[a]-r[b] for r in sel)
                areas.append({"span":span, "covered":regions["godot"][j]["covered"],
                              "medianUs":{k:med(r[k] for r in sel) for k in labels},
                              "nativeGap":delta("godot.lit","pc.lit"), "flatGap":delta("godot.direct","pc.direct"),
                              "sameEquationsGap":delta("godot.lit","pcMath.both"),
                              "repeatSpread":med(abs(r["godot.lit"]-r["godot.repeat"]) for r in sel)})
        if not factors:
            continue
        extra = read("factor-" + order)
        assert extra["harness"] == digest(raw("factor.mjs")) and extra["modes"] == FACTORS
        assert extra["transplant"]["changes"] == digest(b"const modes="+json.dumps(FACTORS,separators=(",",":")).encode()+b";\n"+raw("factor.js"))
        assert extra["browser"] == base["browser"] and extra["reverse"] == reverse
        assert extra["build"] == pins and extra["manifest"] == manifest
        assert [x["n"] for x in extra["cases"]] == (LIGHTS[::-1] if reverse else LIGHTS)
        expected_edits = read("expected")
        assert set(expected_edits) == set(FACTORS[2:])
        for case in extra["cases"]:
            n = case["n"]
            assert (case["width"],case["height"]) == SIZES[-1]
            actual = case["info"]["godot"]
            control = prior[n]["godot"]
            assert actual["draws"] == control["draws"]
            c, rows = actual["checks"], case["rows"]
            assert c["hash"] == control["checks"]["hash"]
            assert set(c["images"]) == set(FACTORS) and set(c["images"].values()) == {c["hash"]}
            assert c["variants"] == expected_edits
            assert c["inputs"]
            for pipeline in c["inputs"]:
                assert pipeline == {"vertex":digest(raw("vertex.wgsl")), "fragment":shaders["godot"], "bits":45 if n else 61}
            summary[str(n)]["factor"] = {
                "us":times(rows,FACTORS,reverse),
                "savingUs":{m:med(r["lit"]-r[m] for r in rows) for m in FACTORS[1:]},
                "wins":{m:sum(r["lit"]>r[m] for r in rows) for m in FACTORS[1:]},
                "spread":med(abs(r["lit"]-r["repeat"]) for r in rows),
            }
    if native:
        compiled(raw, read, report, prior)
    return report


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable assertions")
    archive = HERE / "evidence.zip"
    with ZipFile(archive) as source:
        assert source.testzip() is None
        result = measure(source)
    result["archive"] = digest(archive.read_bytes())
    summary = HERE / "results.json"
    if "--record" in sys.argv:
        summary.write_bytes((json.dumps(result, indent=2) + "\n").encode())
    assert result == json.loads(summary.read_bytes())
    print("Verified resolution sweep, coverage, light counts, controls, shader variants, HDR parity and paired GPU times.")
