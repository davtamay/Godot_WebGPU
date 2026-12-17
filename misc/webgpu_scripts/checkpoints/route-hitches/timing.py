import bisect
from collections import defaultdict
from statistics import median, fmean
import json
import math


def route_clock(positions):
    # Status messages bracket each measured window. Interpolate on the replay clock.
    times = [x["at"] for x in positions]
    seconds = [x["seconds"] for x in positions]
    assert all(b > a for a, b in zip(times, times[1:]))
    assert all(b > a for a, b in zip(seconds, seconds[1:]))
    def clock(t):
        i = bisect.bisect_right(times, t)
        if not 0 < i < len(times):
            return -1
        share = (t - times[i-1]) / (times[i] - times[i-1])
        return seconds[i-1] + share * (seconds[i] - seconds[i-1])
    return clock


def bucket(p, labels):
    fmt = p.get('format') or ''
    if fmt.startswith("depth"):
        return 'shadows'
    if 'SceneForwardClusteredShaderRD' in labels:
        if fmt == "rgba8unorm":
            return "prepass"
        if fmt == "rgba16float" and p.get("load", p.get("colorLoad")) == "clear":
            return "scene_sky" if "SkyShaderRD" in labels else "scene"
        return "transparent"
    if any(s.startswith(("Ssil","Ssao","VolumetricFog")) for s in labels):
        return "lighting_fog"
    if labels == ["CopyShaderRD"]:
        return "copy"
    if labels == ["TonemapShaderRD"]:
        return "tonemap"
    return "other"


WINDOWS = [(10,22),(24.5,30),(30.5,36),(36,42),(42,48),(50,60)]


def breakdown(doc):
    phone = "cpuRows" in doc
    if phone:
        positions, samples = doc["positions"], doc["sampled"]
        cpus = doc["cpuRows"]
    else:
        positions = [dict(at=e["at"], **e["x"]) for e in doc["events"] if e["k"]=="STORMBREAK_STATUS"]
        samples = doc["samples"]
        # Only count callbacks that actually acquired a new canvas frame.
        cpus = [(t, cost) for t,cost,_,idx,*_ in doc["times"] if idx and t <= doc['acquires'][idx-1][0] <= t+cost]
    clock = route_clock(positions)
    rows = []
    for f in samples:
        t = clock(f["at"])
        if t < 10 or t >= 60 or f.get("skipped",f.get("skippedPasses")):
            continue
        d = defaultdict(float)
        d.update(sec=t, span=f.get("span", f.get("spanMs")))
        for p in f["passes"]:
            labels = [doc["dictionary"][i] for i in p["l"]] if phone else p["labels"]
            group = bucket(p, labels)
            d[group] += p["ms"]
            if group == "copy":
                d["copies"] += p["dispatches"] if phone else len(p["dispatches"])
            if group == "scene_sky" or group == "tonemap":
                assert p["size"] == [1614,650]
        assert "scene_sky" in d and "tonemap" in d and d["copies"] == 10, d
        d["post"] = d["copy"] + d["tonemap"]
        rows.append(d)
    result = {}
    for start,end in WINDOWS:
        frames = [f for f in rows if start <= f["sec"] < end]
        callbacks = [(b[0]-a[0], a[1]) for a,b in zip(cpus,cpus[1:]) if start <= clock(a[0]) < end]
        gaps,work = zip(*callbacks)
        stats = {k:median(f[k] for f in frames) for k in ('span','scene_sky','lighting_fog','copy','tonemap','post','prepass','shadows','transparent')}
        stats.update(samples=len(frames), gpu_avg=fmean(f["span"] for f in frames), callback=median(work), callbacks=len(gaps), interval=median(gaps),over50=sum(g>50 for g in gaps))
        result[str(start)] = stats
    return result
