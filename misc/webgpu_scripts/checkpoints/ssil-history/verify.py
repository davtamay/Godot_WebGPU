"""Check the tiled WebGPU SSIL evidence without a browser, device or game download."""

import json
from hashlib import sha256
from pathlib import Path
from statistics import mean, median
from zipfile import ZipFile

SCENES = ["forest", "laboratory", "laboratory", "extraction"]
TARGETS = [10, 30, 42, 56]
SCOPES = ["control", "full", "history", "first"]


def verify_exports(read):
    manifest = json.loads(read("manifest.json"))
    stock, fused = manifest["stock"], manifest["fused"]
    assert stock["wasm"] == fused["wasm"] and stock["js"] == fused["js"]
    assert stock["pck"] != fused["pck"] and manifest["identicalContentEntries"] == 2979
    keys = manifest["afterAlignment"]
    assert len(keys) == 3 and "project.binary" in keys
    assert all(k.startswith(".godot/shader_cache/CopyShaderRD/") or k == "project.binary" for k in keys)
    baseline = json.loads(read("baseline.json"))
    assert baseline["reference"]["copyShader"] == baseline["stock"]["copyShader"]
    assert all(baseline[arm]["pack"] == manifest[arm]["pck"] for arm in ("stock", "fused"))
    assert sha256(read("engine.patch")).hexdigest() == manifest["changes"]

    stock, fused = [json.loads(read(arm + "-capture.json")) for arm in ("stock", "fused")]
    assert stock["programs"][1:] == fused["programs"][1:]
    assert "workgroupBarrier()" in fused["programs"][0]
    assert "history_mip" in fused["programs"][0] and "history_mip" not in stock["programs"][0]
    outputs = [[1, i] for i in range(6)] + [[2, i] for i in range(4)]
    names = set()
    for index, rec in enumerate([stock, fused]):
        assert not rec["errors"] and not rec["consoleErrors"]
        assert rec["outcome"]["saved"] == 6 and rec["outcome"]["content_wait_seconds"] == 0
        assert set(rec["counts"]) == {str(10 - index)}
        ready = rec["ready"]
        assert ready == stock["ready"] and ready["engine"] == manifest["base"]
        assert ready["msaa"] == 4 and ready["fidelity"]["state"]["scale"] == 1
        assert ready["profile"]["name"] == "Showcase" and ready["quality"] == "high"
        assert [f["phase"] for f in rec["shots"]] == SCENES
        assert [f["target"] for f in rec["shots"]] == TARGETS
        for frame in rec["shots"]:
            assert len(frame["ops"]) == 10 - index and len(frame["layouts"]) == 11
            assert all(t["format"] == "rgba16float" for t in frame["layouts"])
            first = frame["ops"][0]
            assert first["dest"] == outputs[:index + 1]
            assert first["params"][2:4] == [1614, 650]
            assert first["args"] == ([101, 82, 1] if index else [202, 82, 1])
            assert sorted(t for op in frame["ops"] for t in op["dest"]) == outputs
            names.add(f"{rec['arm']}-{frame['target']}")
    return names


def check_images(report, native):
    assert not report["errors"] and report["rejectedMissingWrite"]
    cases = {c["tag"]: c for c in report["cases"]}
    synthetic = {"both-odd", "odd-width", "odd-height", "odd", "hdr", "wide", "narrow", "workgroup-boundary"}
    assert set(cases) == native | synthetic and len(report["cases"]) == 16
    assert len({cases[tag]["input"] for tag in native}) >= 4
    for tag, case in cases.items():
        history = {"1:" + str(i) for i in range(6)}
        glow = {"2:" + str(i) for i in range(4)}
        assert case["matchedNative"] == (tag in native)
        if tag in native:
            assert (case["w"], case["h"]) == (1614, 650)
            history.update(glow)
        assert set(case["hashes"]) == history
        assert all(len(bytes.fromhex(h)) == 32 for h in case["hashes"].values())
    return cases


def paired_blocks(test, reverse):
    repeats = test["iterations"]
    assert repeats == 96 and len(test["observations"]) == 24
    rows = []
    for j, block in enumerate(test["observations"]):
        order = block["order"]
        assert order == ([1, 0, 0, 1] if bool(j % 2) != reverse else [0, 1, 1, 0])
        assert len(block["elapsed"]) == 4 and min(block["elapsed"]) > 0
        # Each observation measures a batch in nanoseconds. Pair before pooling.
        stock, fused = [
            mean(v for i, v in zip(order, block["elapsed"]) if i == arm) / repeats / 1000
            for arm in (0, 1)
        ]
        rows.append((stock, fused, stock - fused))
    return rows


def verify(read):
    native = verify_exports(read)
    summary = {}
    recorded = json.loads(read("native-hashes.json"))
    assert set(recorded) == native
    images = None
    for name in ("forward", "reverse"):
        report = json.loads(read(name + ".json"))
        assert report["reverse"] == (name == "reverse")
        current = check_images(report, native)
        for tag, data in recorded.items():
            assert data["source"] == current[tag]["input"]
            assert data["outputs"] == current[tag]["hashes"]
        if images is not None:
            assert images == current
        images = current
        tests = report["times"]
        observed = {(t["scope"], t["tag"]): paired_blocks(t, report["reverse"]) for t in tests}
        assert len(observed) == len(tests) == 16
        out = summary[name] = {}
        for scope in SCOPES:
            groups = [observed[scope, "stock-" + str(t)] for t in TARGETS]
            pooled = [row for group in groups for row in group]
            stock, fused, saving = map(median, zip(*pooled))
            out[scope] = dict(
                stockUs=stock, fusedUs=fused, savingUs=saving,
                byFrameUs=[median(row[2] for row in group) for group in groups],
                positiveBlocks=sum(v > 0 for _, _, v in pooled),
            )
            print(f"{name} {scope}    {stock:.3f} -> {fused:.3f} us    paired saving {saving:.3f} us")
    return summary


def gameplay(read):
    manifest = json.loads(read("manifest.json"))
    runs = json.loads(read("gameplay.json"))
    assert [r["arm"] for r in runs] == ["stock", "fused", "fused", "stock"]
    for run in runs:
        ready = run["ready"]
        assert ready == runs[0]["ready"] and run["size"] == [1614, 650]
        assert ready["fidelity"]["state"]["scale"] == 1 and ready["msaa"] == 4
        assert ready["profile"]["name"] == "Showcase" and ready["quality"] == "high"
        assert run["meta"]["autoplay"] and not run["meta"]["measure_render_time"] and not run["errors"]
        assert run["meta"]["engine"] == manifest["base"]
        end = run["result"]["outcome"]
        assert end["saved"] == 6 and end["stage"] == 2 and end["content_wait_seconds"] == 0
        assert 64 <= end["route_seconds"] < 65 and end["position"][2] < -85

    phases = ["forest", "laboratory", "extraction"]
    output = {}
    for label in ["route", *phases]:
        values = []
        for run in runs:
            rows = [run["result"]["phases"][k] for k in (phases if label == "route" else [label])]
            assert min(r["frames"] for r in rows) > 0
            values.append(sum(r["mean_ms"] * r["frames"] for r in rows) / sum(r["frames"] for r in rows))
        a, b, c, d = values
        output[label] = dict(ms=values, stockMs=mean([a, d]), fusedMs=mean([b, c]), pairedSavingMs=[a-b, d-c])
        print(label, [round(v, 4) for v in values], "paired savings", round(a-b, 4), round(d-c, 4))
    return output


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with assertions enabled.")
    root = Path(__file__).resolve().parent
    with ZipFile(root / "evidence.zip") as archive:
        assert archive.testzip() is None
        summary = verify(archive.read)
        summary["gameplay"] = gameplay(archive.read)
        assert summary == json.loads((root / "results.json").read_bytes())
