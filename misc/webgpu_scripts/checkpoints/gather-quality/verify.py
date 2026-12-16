"""Verify the saved gather-quality comparison offline with Python's standard library."""

import json
from hashlib import sha256
from pathlib import Path
from statistics import mean, median
from zipfile import ZipFile


def verify_exports(read):
    manifest = json.loads(read("manifest.json"))
    assert manifest["identicalContentEntries"] == 2979
    for k in ["wasm", "js"]:
        assert manifest["stock"][k] == manifest["fused"][k]
    assert sha256(read("engine.patch")).hexdigest() == manifest["changes"]
    diff = manifest["afterAlignment"]
    assert len(diff) == 5 and "project.binary" in diff
    baseline = json.loads(read("baseline.json"))
    for label in ["stock", "fused"]:
        assert baseline[label]["pack"] == manifest[label]["pck"]
    prior = json.loads(read("stock-profile.json"))
    assert prior["pck"] == baseline["reference"]["pack"]
    assert prior["outcome"]["saved"] == 6 and not prior["consoleErrors"] and not prior["errors"]
    assert len(prior["records"]) == 853
    values = {}
    for scene in ["forest", "laboratory", "extraction"]:
        records = [r for r in prior["records"] if r["split"] and r["phase"] == scene]
        values[scene] = {}
        for name in ["SsaoShaderRD", "SsilShaderRD"]:
            us = [sum(t for k, t in r["times"] if k == name) for r in records if any(k == name for k, t in r["times"])]
            values[scene][name] = dict(samples=len(us), meanUs=mean(us))
    ids = {}
    for index, arm in enumerate(["stock", "fused"]):
        c = json.loads(read(arm + "-capture.json"))
        assert c["arm"] == arm and not c["errors"] and not c["consoleErrors"]
        assert c["ready"]["engine"] == manifest["base"] and c["outcome"]["saved"] == 6
        assert c["ready"]["quality"] == "high" and c["ready"]["msaa"] == 4
        assert c["ready"]["fidelity"]["state"]["scale"] == 1
        for stem in ["Ssao", "Ssil"]:
            name = stem + "ShaderRD"
            assert sum(k.startswith(".godot/shader_cache/" + name + "/") for k in diff) == 2
            assert c["constants"][name] == ({"0": 1} if index else {})
            assert ("override " in c["programs"][name]) == bool(index)
            if not index:
                assert c["programs"][name] == prior["programs"][name]["wgsl"]
        assert [s["phase"] for s in c["shots"]] == ["forest", "laboratory", "laboratory", "extraction"]
        assert [s["target"] for s in c["shots"]] == [10, 30, 42, 56]
        for shot in c["shots"]:
            assert len(shot["ops"]) == 8
            assert all(op["args"] == [51, 21, 1] for op in shot["ops"])
            assert [x["name"] for x in shot["layouts"] if x.get("format")] == ["depth"] * 4 + ["normal"] + ["history"] * 6
            ids[arm + "-" + str(shot["target"])] = shot["sha"]
    return ids, values


def verify_images(report, ids):
    assert report["detectedWrongTier"] and not report["errors"]
    assert {c["tag"]: c["sha"] for c in report["cases"]} == ids
    hashes = {}
    for c in report["cases"]:
        assert c["params"] == [[1614, 650, i % 4, report["tier"]] for i in range(8)]
        mats = c["matches"]
        assert len(mats) == 12 and all(m["diff"] == 0 for m in mats)
        assert sorted(m["format"] for m in mats) == sorted(["rgba16float", "rgba8unorm", "r32float"] * 4)
        assert sum(m["n"] for m in mats) == 404 * 163 * 64
        hashes[c["tag"]] = [m["hash"] for m in mats]
    # Tier zero initializes all SSIL edges to "no edge" before packing.
    distinct = {v for group in hashes.values() for v in group}
    if report["tier"] == 0:
        constant_edge = sha256(bytes.fromhex("0100803f") * 404 * 163).hexdigest()
        assert all(h == constant_edge for group in hashes.values() for h in group[5::2])
        assert len(distinct) == 65
    else:
        assert len(distinct) == 96
    return hashes


def verify(read):
    ids, ranking = verify_exports(read)
    baseline = json.loads(read("baseline.json"))
    for k in ("Ssao", "Ssil"):
        assert baseline["stock"][k] == baseline["reference"][k]
    summary = {"diagnostic": ranking}
    reference = None
    for suffix in ["", "-reverse", "-control", "-quick", "-fallback-quick", "-tier0-quick", "-tier2-quick"]:
        report = json.loads(read("actual" + suffix + ".json"))
        assert report["actual"] and report["vendor"] == "nvidia" and report["architecture"] == "blackwell"
        assert report["reverse"] == ("reverse" in suffix)
        assert report["control"] == ("control" in suffix)
        assert report["fallback"] == ("fallback" in suffix)
        assert report["tier"] == (0 if "tier0" in suffix else 2 if "tier2" in suffix else 1)
        hashes = verify_images(report, ids)
        if reference is None:
            reference = hashes
        assert (hashes == reference) == (report["tier"] == 1)
        if "quick" in suffix:
            assert not report["times"]
            continue
        scopes = ["both"] if report["control"] else ["both", "ssao", "ssil"]
        tags = list(ids)
        if report["reverse"]:
            tags.reverse()
        assert [(r["tag"], r["scope"]) for r in report["times"]] == [(t, k) for t in tags for k in scopes]
        title = suffix[1:] or "forward"
        summary[title] = {}
        for scope in scopes:
            by_frame, pairs = {}, []
            for row in report["times"]:
                if row["scope"] != scope:
                    continue
                block = []
                assert row["iterations"] == 64 and len(row["observations"]) == 24
                for j, o in enumerate(row["observations"]):
                    assert o["order"] == ([1, 0, 0, 1] if (j % 2) != report["reverse"] else [0, 1, 1, 0])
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


def cadence(read):
    data = json.loads(read("cadence.json"))
    assert [x["arm"] for x in data] == ["empty", "stock", "fused", "empty"]
    def deltas(xs):
        return [b - a for a, b in zip(xs, xs[1:])]
    result = []
    for x in data:
        assert not x["errors"] and x["visibility"] == "visible"
        pairs = x["frames"]
        arrival = deltas([b for a, b in pairs])
        stamp = deltas([a for a, b in pairs])
        calls = [b - a for a, b in x["callbacks"]]
        acquired = deltas(x["canvas"])
        record = dict(arm=x["arm"], frames=len(pairs), medianIntervalMs=median(arrival),
                      meanIntervalMs=mean(arrival), medianRafTimestampStepMs=median(stamp),
                      canvasAcquisitions=len(acquired) + 1 if acquired else 0,
                      medianCallbackMs=median(calls) if calls else None,
                      medianAcquisitionIntervalMs=median(acquired) if acquired else None)
        result.append(record)
        print("Cadence", x["arm"], round(record["medianIntervalMs"], 3), record["frames"], record["canvasAcquisitions"])
    return result


def switches(read):
    trace = json.loads(read("transitions.json"))
    assert not trace["consoleErrors"] and not trace["errors"]
    assert trace["wasm"] == json.loads(read("manifest.json"))["stock"]["wasm"]
    expected = [[t, 4 - t] for t in [2, 3, 0, 1, 4, 3, 2]]
    assert [r["pair"] for r in trace["records"]] == expected
    for i, name in enumerate(["Ssao", "Ssil"]):
        seen = {}
        for stage in trace["records"]:
            level = stage["pair"][i]
            rows = stage[name][-16:]
            assert len(rows) == 16
            if level == 4:
                assert all(not row["override"] and not row["constants"] for row in rows)
                assert len({row["id"] for row in rows}) == 2
            else:
                slot = max(level - 1, 0)
                assert all(row["override"] and row["constants"] == {"0": slot} for row in rows)
                seen.setdefault(slot, rows[0]["id"])
                assert all(row["id"] == seen[slot] for row in rows)
        assert len(set(seen.values())) == 3
    print("Verified independent quality switches and reuse of three pipelines per effect.")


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
    output["over33"] = [sum(run["result"]["phases"][k]["over_33_ms"] for k in phases) for run in runs]
    output["over50"] = [sum(run["result"]["phases"][k]["over_50_ms"] for k in phases) for run in runs]
    output["warmupMs"] = [run["result"]["phases"]["warmup"]["mean_ms"] * run["result"]["phases"]["warmup"]["frames"] for run in runs]
    for label in ["route", *phases]:
        values = []
        for run in runs:
            rows = [run["result"]["phases"][k] for k in (phases if label == "route" else [label])]
            assert min(r["frames"] for r in rows) > 0
            values.append(sum(r["mean_ms"] * r["frames"] for r in rows) / sum(r["frames"] for r in rows))
        a, b, c, d = values
        output[label] = dict(ms=values, stockMs=mean([a, d]), candidateMs=mean([b, c]), pairedSavingMs=[a-b, d-c])
        print(label, [round(v, 4) for v in values], "paired savings", round(a-b, 4), round(d-c, 4))
    return output


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with assertions enabled.")
    root = Path(__file__).resolve().parent
    with ZipFile(root / "evidence.zip") as archive:
        assert archive.testzip() is None
        switches(archive.read)
        summary = verify(archive.read)
        summary["gameplay"] = gameplay(archive.read)
        summary["cadence"] = cadence(archive.read)
        assert summary == json.loads((root / "results.json").read_bytes())
