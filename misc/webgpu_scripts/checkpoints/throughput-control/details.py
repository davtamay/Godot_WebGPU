"""Audit individual WebGPU passes and reconstruct the ungrouped time."""
import collections
import json
import sys
from zipfile import ZipFile

import verify as v

HASH = "5b827a6cd8295718a1284248da23411fcab395026332829a738041ec12cae153"


def classify(p):
    labels = p["labels"]
    if "SceneForwardClusteredShaderRD" in labels and "SkyShaderRD" in labels:
        return "scene"
    if any(tag in " ".join(labels) for tag in ("Ssao", "Ssil", "VolumetricFog")):
        return "lighting"
    if labels in (["CopyShaderRD"], ["TonemapShaderRD"]):
        return "post"
    return "other"


def per_frame(row):
    by_name = collections.Counter()
    group = collections.Counter()
    last = 0
    need = v.need
    need(row["passes"] == len(row["detail"]) and row["detail"][0]["start"] == 0, "first timestamp")
    for p in row["detail"]:
        need(last <= p["start"] <= p["end"], "overlap")
        elapsed = p["end"] - p["start"]
        gap = p["start"] - last
        last = p["end"]
        key = classify(p)
        name = "+".join(sorted(p["labels"])) or "(no label)"
        if p["type"] == "r":
            name += "/" + str(p.get("format")) + "/" + "x".join(map(str, p.get("size", [])))
        by_name[key + "/" + p["type"] + "/" + name] += elapsed
        group[key] += elapsed
        by_name["gaps"] += gap
    need("BlitShaderRD" in row["detail"][-1]["labels"], "last pass")
    need(last == row["span"] == sum(by_name.values()), "span")
    need(all(group[k] == row[k] for k in ("scene", "lighting", "post")), "pass groups")
    need(group["other"] + by_name["gaps"] == row["span"] - row["scene"] - row["lighting"] - row["post"],
         "remainder")
    return by_name


def detailed_pairs(data):
    frames = {row["frame"]: row for row in data["frames"]}
    values = {i: per_frame(row) for i, row in frames.items()}
    out = []
    for pair in v.neighbors(data)["pairs"]:
        i, j, k = pair["frames"]
        t = (frames[j]["at"] - frames[i]["at"]) / (frames[k]["at"] - frames[i]["at"])
        a, x, b = values[i], values[j], values[k]
        changes = {name: (x[name] - (a[name] + t * (b[name] - a[name]))) / 1e6
                   for name in sorted(set(a) | set(x) | set(b))}
        v.need(abs(sum(changes.values()) - pair["ms"]["span"]) < 1e-8, "pair")
        out.append({**pair, "change_ms": changes})
    return out


def aggregate(pairs):
    if not pairs:
        return None
    result = v.breakdown(pairs)
    keys = sorted(set().union(*(set(p["change_ms"]) for p in pairs)))
    averages = {name: sum(p["change_ms"].get(name, 0) for p in pairs) / len(pairs) for name in keys}
    result["pass_delta_ms"] = averages
    result["gap_share"] = averages["gaps"] / result["mean_ms"]["span"]
    result["other_pass_share"] = result["share"]["other"] - result["gap_share"]
    groups = collections.Counter()
    for name, delta in averages.items():
        group = name.split("/")[0]
        if name.startswith("other/c/"):
            group = "other compute"
        elif name.startswith("other/r/"):
            group = name[8:]
        groups[group] += delta
    result["by_attachment_ms"] = dict(groups)
    v.need(abs(sum(groups.values()) - result["mean_ms"]["span"]) < 1e-8, "attachment groups")
    return result


def main():
    files = v.load_evidence()
    path = v.ROOT / "passes.zip"
    v.need(v.sha(path.read_bytes()) == HASH, "detailed measurement digest")
    with ZipFile(path) as z:
        for name in ("manifest.json", "capture.js", "clock-run.mjs"):
            v.need(z.read(name) == files["memory/" + name], name)
        original = files["memory/probe.js"].decode().replace("\r", "")
        probe = z.read("probe.js").decode().replace("\r", "")
        start = probe.index("            outRow.detail=")
        end = probe.index("            for(const [i,p]of fr.passes.entries()", start)
        v.need(probe[:start] + probe[end:] == original, "only retain pass information")
        files["memory/probe.js"] = z.read("probe.js")
        out = {}
        pool = []
        for name in ("detail1", "detail2"):
            data = json.loads(z.read(name + ".json"))
            v.need(data["gpu"] == ["nvidia", "blackwell"] and data["size"] == [1614, 650], "workstation")
            v.need(data["mode"] == "fixed" and data["streamBytes"] == 67108864, "controls")
            stats = v.validate_run(files, data)
            pairs = detailed_pairs(data)
            pool.extend(pairs)
            out[name] = dict(frames=stats["frames"], checks=stats["checked"], ratios=stats["ratios"],
                             laboratory=stats["laboratory"], next_three=stats["next_three"],
                             pairs=pairs, summary=aggregate(pairs))
            print(name, len(data["frames"]), "spans reconciled,", len(pairs), "bracketed comparisons")
    out["combined"] = aggregate(pool)
    out["lab"] = aggregate([p for p in pool if 24.5 <= p["seconds"] < 42])
    out = v.rounded(out)
    path = v.ROOT / "passes.json"
    if "--write" in sys.argv:
        path.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    v.need(json.loads(path.read_bytes()) == out, "pass summary")
    print("Pass accounting verified.")


if __name__ == "__main__":
    main()
