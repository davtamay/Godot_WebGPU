"""Offline audit for the experimental shared draw metadata comparison."""
from hashlib import sha256
import json
from math import isfinite
from pathlib import Path
from statistics import median
import sys
from zipfile import ZipFile

if not __debug__:
    raise RuntimeError("Use Python with assertions enabled.")

ROOT = Path(__file__).resolve().parent
BASE = "ee55363c75c32d4a336ebe4bf1a84c60ab772085"
PATCH = "1a51a323fa8cbc21c21e1bacaa68fe05fa5293b42987e736950ebf2abd602a3a"
BIT = 1 << 17
DIAG = ("batch-1 batch-split-1 batch-custom-split-1 single-1 single-256 single-512 custom-1 custom-512 "
        "tile-1 tile-split-1 tile-split-8 tile-custom-split-8 wide-1 wide-256 wide-512 tile-wide-split-8").split()
NATIVE = ("single-1 tile-split-1 batch-split-1 batch-custom-split-1 single-512 wide-512 single-256 custom-512 "
          "tile-split-8 tile-custom-split-8 wide-256 tile-wide-split-8 batch-1 tile-1 custom-1 wide-1").split()
FLAT = "9efd614dc916fcec0bb948c580a8ee32841a55921380df19529bdc44122da2e6"
BROWSER = "159.0.8154.59"
ORDERS = ("forward", "reverse")


def sha(data):
    return sha256(data).hexdigest()


def med(seq):
    return round(median(seq), 6)


def read(src, key):
    return json.loads(src.read(key))


def exports(src):
    assert sha(src.read("engine.patch")) == PATCH
    play = read(src, "play-build.json")
    assert play["sharedFiles"] == 2979 and play["changes"] == PATCH and play["engine"] == BASE
    assert play["contentHash"] == read(src, "stock-build.json")["contentHash"]
    assert play["shaderCounts"]["clean"] == play["shaderCounts"]["stock"]
    assert sum(play["shaderCounts"]["clean"].values()) == 193
    assert sum(play["shaderCounts"]["reused"].values()) == 234
    assert play["stock"] == read(src, "stock-build.json")["stock"]
    assert play["candidate"]["index.wasm"] == read(src, "clean-build.json")["clean"]["index.wasm"]
    assert play["candidate"]["index.js"] == play["stock"]["index.js"]
    assert play["stock"]["index.wasm"] != play["candidate"]["index.wasm"]
    key = b"lights_and_shadows/forward_plus/specialize_draw_metadata="
    assert src.read("stock.godot").replace(b"[rendering]", b"[rendering]\n"+key+b"true") == src.read("clean.godot")
    assert sha(src.read("stock.godot")) == sha(src.read("control.godot"))
    for folder in ("compiled", "transition"):
        build = read(src, folder+"/native-build.json")
        assert build["engine"] == BASE and build["delta"] == PATCH
        assert build["template"] == play["templates"][1]
        assert build["on"]["index.wasm"] == build["off"]["index.wasm"] == play["candidate"]["index.wasm"]
        assert build["on"]["index.pck"] != build["off"]["index.pck"]
        cfg = src.read(folder+"/staged/off/project.godot")
        assert cfg.count(key+b"false") == 1
        assert cfg.replace(key+b"false", key+b"true") == src.read(folder+"/staged/on/project.godot")
        for arm in ("on", "off"):
            assert src.read(folder+"/main.gd") == src.read(folder+"/staged/"+arm+"/main.gd")
    assert src.read("main.gd") == src.read("compiled/main.gd")
    return play


def verify_rows(rows, batch, reverse, diagnostic):
    modes = ["lit", "index", "direct", "guard", "repeat"] if diagnostic else [
        "on.lit", "off.lit", "on.repeat", "off.repeat"
    ]
    n = len(modes)
    assert len(rows) == (30 if diagnostic else 32)
    for i, row in enumerate(rows):
        order = modes.copy()
        if reverse != ((i // n + 1) % 2 == 0):
            order.reverse()
        shift = i % n
        assert list(row) == order[shift:] + order[:shift]
        for v in row.values():
            assert isfinite(v) and 0 < v < 10000
            ticks = v * batch / 65.536
            assert abs(round(ticks)-ticks) < 1e-6
    if diagnostic:
        return {k: med(r["lit"] - r[k] for r in rows) for k in modes[1:]}
    samples = {k: [(r[k+".lit"] + r[k+".repeat"])/2 for r in rows] for k in ("on", "off")}
    delta = [round(x-y, 6) for x, y in zip(samples["off"], samples["on"])]
    scale = med(samples["off"])
    return {
        "offUs": scale, "onUs": med(samples["on"]), "pairedSavingUs": med(delta),
        "percent": round(100*med(delta)/scale, 2),
        "repeatSpreadUs": max(med(abs(r[k+".lit"] - r[k+".repeat"]) for r in rows) for k in samples),
        "tickUs": 65.536/batch, "faster": sum(d > 0 for d in delta), "slower": sum(d < 0 for d in delta),
    }


def check_case(src, item, reverse, diagnostic):
    name, arms = item["feature"], item["states"]
    tiled, batch = name.startswith("tile"), name.startswith("batch")
    count = 2048 if tiled or batch else 1
    n = int(name.split("-")[-1])
    triangles = 2*n*n*count
    size = min(256, 16777216//triangles)
    assert item["n"] == n and set(arms) == ({"off"} if diagnostic else {"off", "on"})
    for arm, state in arms.items():
        c, d = state["checks"], state["draws"]
        assert not state.get("error")
        assert (d["width"], d["height"], d["color"], d["depthLoad"]) == (2118, 853, "rgba16float", "load")
        assert (d["draws"], d["instances"], d["triangles"]) == (2 if tiled else 1, count, triangles)
        assert c["count"] == size and c["covered"] == 1274382 and c["flat"] == FLAT
        assert c["vendor"] == "nvidia" and c["architecture"] == "blackwell"
        assert c["colors"] > 1000 and len(c["stages"]) == 1 and len(c["hash"]) == 64
        stage = c["stages"][0]
        assert stage["bits"] == 61
        images = c["images"].copy()
        if diagnostic:
            assert (images.pop("unsafe") != c["hash"]) == (batch and "split" in name)
            assert set(images) == {"lit", "repeat", "index", "direct", "guard"}
            assert len(state["records"]) == d["draws"]
            assert sum(rec["count"] for rec in state["records"]) == count
            for rec in state["records"]:
                assert rec["multi"] == tiled and not rec["first"] and rec["shared"] != batch
        else:
            assert set(images) == {"lit", "repeat"}
            assert stage["flagged"] == (arm == "on" and not batch)
            assert stage["flags"] == (126720 | int(tiled) | (BIT if stage["flagged"] else 0))
        assert all(v == c["hash"] for v in images.values())
        sources = {}
        for key in (["vertex", "fragment", "index", "direct", "guard"] if diagnostic else ["vertex", "fragment"]):
            raw = src.read(("" if diagnostic else "compiled/")+"wgsl/"+stage[key]+".wgsl")
            assert sha(raw) == stage[key]
            sources[key] = raw.decode()
        frag = sources["fragment"]
        assert "instance_index_interp : u32" in frag and "instance_metadata_interp" not in frag
        assert "instances.data[instance_index].layer_mask" in frag and "instances.data[instance_index].flags" in frag
        for symbol in ("draw_call.uv_offset", "draw_call.multimesh_motion_vectors_previous_offset", ">> 17u"):
            assert (symbol in frag) == (arm == "on")
        if diagnostic:
            assert "instance_index = drawMeta.base;" in sources["index"]
            assert "drawMeta.layer" in sources["direct"] and "drawMeta.flags" in sources["direct"]
            assert "drawMeta.shared_index" in sources["guard"]
    if not diagnostic:
        on, off = arms["on"]["checks"], arms["off"]["checks"]
        assert {**off, "stages": on["stages"]} == on
        assert on["stages"][0]["vertex"] == off["stages"][0]["vertex"]
    return verify_rows(item["rows"], size, reverse, diagnostic)


def scenes(src):
    signatures, result = {}, {}
    for diagnostic in (True, False):
        prefix = "" if diagnostic else "compiled/"
        cases = DIAG if diagnostic else NATIVE
        for order in ORDERS:
            reverse = order == "reverse"
            run = read(src, prefix+"native-"+order+".json")
            assert run["pinned"] == read(src, prefix+"native-build.json")
            assert run["browser"] == BROWSER and run["gpu"][0]["deviceString"] == "NVIDIA GeForce RTX 5080"
            assert [item["feature"] for item in run["observations"]] == (cases[::-1] if reverse else cases)
            for item in run["observations"]:
                k = item["feature"]
                c = item["states"]["off"]["checks"]
                signature = (c["hash"], c["centers"], c["colors"], c["stages"][0]["vertex"], c["stages"][0]["fragment"])
                assert signatures.setdefault(k, signature) == signature
                row = result.setdefault(k, {"hdr": c["hash"]})
                row[("diagnostic_" if diagnostic else "") + order] = check_case(src, item, reverse, diagnostic)
    for k in ("-1", "-split-1"):
        assert signatures["batch"+k][:2] == signatures["tile"+k][:2]
    main, split = signatures["batch-1"][1], signatures["batch-split-1"][1]
    assert len(main) == len(split) == 2 and main[0] == split[0] and main[1] != split[1]
    for row in result.values():
        def clear(order, sign):
            t = row[order]
            effect = sign*t["pairedSavingUs"]
            return t["faster" if sign == 1 else "slower"] >= 24 and effect >= t["tickUs"] and effect > t["repeatSpreadUs"]
        row["direction"] = "unclear"
        for sign, label in ((1, "faster"), (-1, "slower")):
            if all(clear(order, sign) for order in ORDERS):
                row["direction"] = label
    return result


def game_gpu(src, play, order):
    report = read(src, "high-"+order+".json")
    assert report["build"] == play
    r = report["results"]["high"]
    assert r["complete"] and r["browser"] == BROWSER and r["build"] == play["candidate"]
    assert r["passesPerBatch"] == 16 and r["reverse"] == (order == "reverse")
    assert r["ready"]["quality"] == "high" and r["outcome"]["saved"] == 6
    assert r["size"] == [1614, 650] and r["meta"]["renderer"] == "forward_plus"
    g = r["gpu"]
    assert not g["errors"] and not g["pending"]
    assert len(g["samples"]) == len(g["checks"]) == 39
    result = {}
    for phase, expected in (("forest", 18), ("laboratory", 21)):
        rows = [x for x in g["samples"] if x["phase"] == phase]
        checks = [x for x in g["checks"] if x["phase"] == phase]
        assert len(rows) == len(checks) == expected
        for i, (sample, check) in enumerate(zip(rows, checks)):
            assert check["sampleIndex"] == i and check["seen"] == 1614*650*4
            assert check["changed"]["generic"] > 0 and check["changed"]["stock"] == 0
            assert check["self"] == check["stockRepeat"] == check["candidate"] == 0
            assert check["mismatches"] == [0] and check["directional"] == 1
            names = ["stock", "generic", "control"]
            if order == "reverse":
                names.reverse()
            names = names[i % 3:] + names[:i % 3]
            assert sample["order"] == names + names[::-1] and len(sample["ms"]) == 6
            assert all(isfinite(t) and 0 < t < 100 for t in sample["ms"])
        # Historical recorder uses stock for the live pipeline. Here generic
        # clears the draw specialization and control repeats the live pipeline.
        def averages(mode):
            return [500*sum(x for x, k in zip(r["ms"], r["order"]) if k == mode) for r in rows]

        on, off, again = map(averages, ("stock", "generic", "control"))
        result[phase] = {
            "samples": expected,
            "offUs": med(off), "onUs": med(on),
            "pairedSavingUs": med(b-a for a, b in zip(on, off)),
            "repeatSpreadUs": med(abs(x-y) for x, y in zip(on, again)),
            "changedMin": min(c["changed"]["generic"] for c in checks),
            "changedMax": max(c["changed"]["generic"] for c in checks),
        }
    return result


def live(src, play, arm, reverse):
    run = read(src, arm+("-back" if reverse else "")+"-live.json")
    assert run["complete"] and run["browser"] == BROWSER and run["build"] == play
    assert run["arm"] == arm and not run["errors"] and run["visible"] == "visible"
    audit = run["audit"]
    assert not audit["errors"] and audit["deviceLost"] is None
    assert (audit["shared"] > 0) == (arm == "candidate") and audit["created"] >= audit["shared"]
    assert run["ready"]["quality"] == "high"
    assert run["events"][-1]["event"] == "mission_complete" and run["events"][-1]["saved"] == 6
    assert len(run["reports"]) == 2
    first, last = run["reports"]
    assert first["metadata"]["autoplay"] and first["metadata"]["route_seconds"] == 90
    assert first["metadata"]["quality"] == "high" and first["metadata"]["renderer"] == "forward_plus"
    assert first["metadata"]["viewport"] == "(1787.0, 720.0)"
    assert first["metadata"]["measure_render_time"] is False
    assert first["outcome"]["route_seconds"] >= 64 and first["outcome"]["saved"] == 6
    assert last["outcome"]["success"] and last["outcome"]["saved"] == 6
    assert not last["outcome"]["content_wait_seconds"]
    phases = first["phases"]
    active = [phases[k] for k in ("forest", "laboratory", "extraction")]
    for r in active:
        assert r["frames"] > 0 and 0 < r["p50_ms"] <= r["p95_ms"] <= r["p99_ms"] <= r["max_ms"]+0.25
    stats = {
        "pipelineCount": audit["created"], "sharedPipelines": audit["shared"], "async": audit["async"],
        "warmupMaxMs": phases["warmup"]["max_ms"], "warmupOver50": phases["warmup"]["over_50_ms"],
        "frames": sum(r["frames"] for r in active),
        "over33": sum(r["over_33_ms"] for r in active), "over50": sum(r["over_50_ms"] for r in active),
        "maxMs": max(r["max_ms"] for r in active),
        "labMeanMs": phases["laboratory"]["mean_ms"], "labP99Ms": phases["laboratory"]["p99_ms"],
        "forestMeanMs": phases["forest"]["mean_ms"], "forestP99Ms": phases["forest"]["p99_ms"],
        "wallMs": last["wall_ms"],
    }
    if reverse:
        tail = run["tailFrames"]
        delta = [round(b-a, 4) for a, b in zip(tail, tail[1:])]
        assert min(delta) > 0 and 24000 < sum(delta) < 28000
        stats.update({"tailSamples": len(delta), "tailMaxMs": max(delta), "tailOver50": sum(t > 50 for t in delta)})
    return stats, first["metadata"]["fidelity"]


def transitions(src):
    test = read(src, "transition/switch.json")
    assert test["browser"] == BROWSER and test["pinned"] == read(src, "transition/native-build.json")
    labels = ("solo pair swap pair_again solo_masked solo_restored all_lit rescale rescale_restored "
              "tiles tiles_masked tiles_restored shadows no_shadows motion final").split()
    expected = [f"{scene}/{tick}" for scene in labels for tick in (1, 2, 48, 52)]
    captures = {}
    for arm in ("off", "on"):
        row = test["arms"][arm]
        assert not row["errors"] and not row["state"]["errors"]
        frames = row["state"]["frames"]
        assert [f["scene"] for f in frames] == expected
        captures[arm] = {f["scene"]: f for f in frames}
    original = read(src, "transition/original.json")
    assert original["browser"] == BROWSER and original["pinned"] == read(src, "transition/original-build.json")
    assert original["pinned"]["original"]["index.wasm"] == "6487a9e1fd196562754a1bce6d9f03a4bb94589a9a983f1d0e843a2a84db7e89"
    stock = original["arms"]["original"]
    assert not stock["errors"] and not stock["state"]["errors"]
    assert [f["scene"] for f in stock["state"]["frames"]] == expected
    missed = []
    for frame in stock["state"]["frames"]:
        k = frame["scene"]
        a, b = (captures[arm][k] for arm in ("off", "on"))
        assert frame["hdr"] == a["hdr"] == b["hdr"] and len(a["hdr"]) == 64
        assert a["center"] == b["center"] and a["attachments"] == b["attachments"]
        if k.startswith("motion/"):
            assert frame == a == b and frame["attachments"] == 2 and frame["draws"] == []
            assert frame["hdr"] == "7014c4f32848ef1634e1245698e6deed936de8ce490d864fea212b72e5fa5ceb"
            assert frame["second"]["hdr"] == "239a66982e4e008a821b1a23ba2cd6f0d30173a92a9273ff5757bfc2efd0e502"
            missed.append(k)
            continue
        assert len(frame["draws"]) == len(a["draws"]) == len(b["draws"]) and a["draws"]
        for left, right in zip(a["draws"], b["draws"]):
            assert left["count"] == right["count"]
            assert not left["shared"]
            if right["shared"]:
                assert right.get("flags", 0) & BIT
                assert right["multi"] or right["count"] == 1
    settled = {scene: captures["on"][scene+"/52"] for scene in labels}
    for scene in ("pair", "swap", "pair_again", "all_lit"):
        d = settled[scene]["draws"][0]
        assert d["count"] == 2 and not d["shared"] and not d["multi"]
    for scene in ("solo", "solo_masked", "solo_restored", "tiles_restored", "tiles_masked"):
        d = settled[scene]["draws"][0]
        assert d["shared"] and d["multi"] == scene.startswith("tiles")
    hashes = {k: v["hdr"] for k, v in settled.items()}
    assert hashes["pair"] == hashes["pair_again"] != hashes["swap"]
    assert hashes["tiles"] == hashes["tiles_restored"] != hashes["tiles_masked"]
    assert hashes["solo"] == hashes["solo_restored"] == hashes["rescale_restored"]
    assert hashes["solo"] != hashes["solo_masked"] and hashes["solo"] != hashes["rescale"]
    assert len(missed) == 4
    return {"states": len(labels), "nonemptyPairs": len(expected)-len(missed), "stockAndBothArmsMissingGeometry": missed,
            "settledHashes": hashes}

def continuity(src):
    sync = read(src, "transition/sync.json")
    wait = read(src, "transition/wait.json")
    assert sync["pinned"] == read(src, "transition/native-build.json")
    assert wait["pinned"] == read(src, "transition/original-build.json")
    assert sync["browser"] == wait["browser"] == BROWSER
    arms = {"original": wait["arms"]["original"], **sync["arms"]}
    baseline = arms["original"]["state"]["frames"]
    assert len(baseline) == 64
    assert [f["scene"] for f in baseline] == [f["scene"] for f in read(src, "transition/original.json")["arms"]["original"]["state"]["frames"]]
    for key, row in arms.items():
        assert not row["errors"] and not row["state"]["errors"] and len(row["state"]["frames"]) == 64
        for a, b in zip(baseline, row["state"]["frames"]):
            assert a["scene"] == b["scene"] and a["hdr"] == b["hdr"] and len(b["hdr"]) == 64
            assert a["draws"] and [x["count"] for x in a["draws"]] == [x["count"] for x in b["draws"]]
            if b["scene"].startswith("motion/"):
                assert a["second"] == b["second"] and b["attachments"] == 2
                assert all(not x["shared"] for x in b["draws"])
                assert b["second"]["hdr"] == "239a66982e4e008a821b1a23ba2cd6f0d30173a92a9273ff5757bfc2efd0e502"
    stats = {"waitForCompilationHdrTriples": len(baseline)}
    for order in ORDERS:
        name = "sequence" if order == "forward" else "sequence-reverse"
        data = read(src, "transition/"+name+".json")
        assert data["pinned"] == {**sync["pinned"], "original": wait["pinned"]["original"]}
        assert data["browser"] == BROWSER
        assert list(data["arms"]) == (list(arms) if order == "forward" else list(reversed(arms)))
        stats[order] = {}
        for key, row in data["arms"].items():
            assert not row["errors"] and not row["state"]["errors"]
            samples = row["state"]["frames"]
            assert all(a["t"] <= b["t"] for a, b in zip(samples, samples[1:]))
            assert all(f["attachments"] in (1, 2) for f in samples)
            regular = [f for f in samples if f["attachments"] == 1]
            motion = [f for f in samples if f["attachments"] == 2]
            assert len(regular) >= 838 and len(motion) == 56
            assert all(len(f["draws"]) == 1 for f in regular)
            assert all(not d["shared"] for f in motion for d in f["draws"])
            assert any(d["op"].endswith("Indirect") for f in regular for d in f["draws"])
            assert any(d["shared"] for f in regular for d in f["draws"]) == (key == "on")
            assert all(not d["shared"] for f in regular if f["scene"] in ("pair/2","swap/2","pair_again/2","all_lit/2") for d in f["draws"])
            pipelines = [c for c in row["state"]["compiles"] if c.get("targets")]
            stats[order][key] = {"normalPasses": len(regular), "normalMissing": 0, "motionPasses": len(motion),
                                 "motionMissing": sum(not f["draws"] for f in motion), "sceneColorCompilesFinished": len(pipelines)}
    return stats


def measure(src):
    play = exports(src)
    evidence = scenes(src)
    assert sha(src.read("reference.json")) == "bae41ffe5076eafa56155802cbc048949d9c21164063af54349d5c6352d29f0f"
    ref = read(src, "reference.json")["cases"]
    assert len(set(evidence) & set(ref)) == 13
    for key in set(evidence) & set(ref):
        assert evidence[key]["hdr"] == ref[key]["hdr"]
    assert sha(src.read("recorder/probe.js")) == read(src, "recorder/manifest.json")["probe.js"]
    driver = src.read("driver-tests.log").decode()
    for check in ("push-constant-overflow", "bundle-buffer-lifetime", "uniform-set-lifetime",
                  "shader-dictionary-lifetime", "shader-dictionary"):
        assert "test-"+check+" passed" in driver
    assert b"slot reuse and fallback cases passed" in src.read("regression.log")
    assert b"Unexpected fields for mode 0 pass 0 case 4" in src.read("reject-batch.log")
    for target in ("editor", "web"):
        assert b"scons: done building targets." in src.read(target+".log")
    gameplay = {}
    quality = None
    for order in ORDERS:
        gameplay[order] = {}
        for arm in ("stock", "candidate"):
            stats, config = live(src, play, arm, order == "reverse")
            if quality is None:
                quality = config
            assert config == quality
            gameplay[order][arm] = stats
        assert read(src, "high-"+order+".json")["results"]["high"]["meta"]["fidelity"] == quality
    return {
        "engineBase": BASE, "sourceDiff": PATCH, "browser": BROWSER,
        "compressedBytes": {arm: sum(s[1] for s in play[arm+"Size"].values()) for arm in ("stock", "candidate")},
        "counts": {k: sum(s["direction"] == k for s in evidence.values()) for k in ("faster", "slower", "unclear")},
        "scenes": evidence, "gameGpu": {k: game_gpu(src, play, k) for k in ORDERS},
        "missions": gameplay, "transitions": transitions(src), "continuity": continuity(src),
    }


def main():
    path = ROOT / "evidence.zip"
    with ZipFile(path) as src:
        assert src.testzip() is None
        result = measure(src)
    result["archiveSha256"] = sha(path.read_bytes())
    out = ROOT / "results.json"
    if sys.argv[1:] == ["--write"]:
        out.write_bytes((json.dumps(result, indent=2)+"\n").encode())
    elif sys.argv[1:]:
        raise SystemExit("Usage: python verify.py [--write]")
    assert result == json.loads(out.read_bytes())
    print("Verified four complete missions, 78 same-frame HDR checks, transition controls and 16 paired fixtures.", result["counts"])


if __name__ == "__main__":
    main()
