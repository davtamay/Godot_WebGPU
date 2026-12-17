"""Recompute the S25 and workstation checkpoint from the bundled measurements."""
import hashlib
import json
from math import ceil
from pathlib import Path
from statistics import median
import struct
import zipfile

from timing import breakdown, route_clock

ROOT = Path(__file__).resolve().parent


def digest(file):
    return hashlib.sha256(file).hexdigest()


def strict_motion(m):
    assert m["pending"] == 0 and m["outcome"] == "scene_complete"
    assert m["passes"] == [f"{k}:1" for k in (1,2,1,2) for _ in range(130)]
    assert [x["scene"] for x in m["frames"]] == [
        f"{s}/{n}" for s in ("plain","taa","plain2","again") for n in (1,2,92,119,*range(120,128))]
    velocity = []
    for f in m["frames"]:
        phase, tick = f["scene"].split("/")
        assert len(f["draws"]) == 1 and f["center"][0] != f["center"][1]
        if phase in ("taa", "again"):
            assert f["attachments"] == 2 and not f["draws"][0]["shared"]
            bits = struct.pack("<4H", *f["motion"]["center"][0])
            x,y,z,w = struct.unpack("<4e",bits)
            direction = {120:-1,122:1,124:-1,126:1}.get(int(tick),0)
            assert abs(x-direction*(0.125/(4*2118/853))) < 0.000008 and abs(y)<1e-6 and (z,w)==(0,1)
            velocity.append(x)
        else:
            assert f["attachments"] == 1
    assert m["pack"]["failed"] == 2 and all("16" in err for err in m["motionErrors"]) and m["motionErrors"]
    return dict(draws=len(m["passes"]), image_samples=len(m["frames"]), velocity_samples=len(velocity),
                preparation_failures=m["pack"]["failed"])


def mission(p):
    assert p["device"]["android"] and p["gpu"]["vendor"] == "qualcomm"
    assert p["dimensions"] == [1614,650] and p["events"][-1]["saved"] == 6
    assert not p["errors"] and not p["hidden"] and p["outcome"] == "mission_complete"
    assert p["attempt"]==1 and len(p["reports"])==1
    r = p["reports"][0]
    assert not r["frame_samples"] and not r["slow_frames"] and not r["metadata"]["measure_render_time"]
    assert r["outcome"]["content_wait_seconds"] == 0 and r["metadata"]["histogram_resolution_ms"] == .25
    assert r["metadata"]["quality"] == "high" and r["metadata"]["msaa"] == 4
    f,l = (r["phases"][n] for n in ("forest","laboratory"))
    assert f["over_100_ms"] == 1 and l["over_100_ms"] == 0
    phases = p["receipts"]
    assert [(s["status"],s["created"],s["async"],s["shared"]) for s in phases] == [
        ("forest",71,65,13),("laboratory",73,67,13),("extraction",73,67,13),("finished",82,76,20)]
    # Quantiles use ceil(N*p) nearest ranks and 0.25 ms upper bin bounds.
    n=l["frames"]
    extra=n*(l["mean_ms"]-1000/60)
    n95,n99=(n-ceil(n*q)+1 for q in (.95,.99))
    assert l["over_33_ms"] >= l["over_50_ms"] >= n95 >= n99
    assert l["p99_ms"]>=l["p95_ms"]>50.25
    minimum=(l["over_33_ms"]*(1000/30-1000/60)+l["over_50_ms"]*(50-1000/30)
             +n95*(l["p95_ms"]-.25-50)+n99*(l["p99_ms"]-l["p95_ms"]))
    return dict(forest=f, lab=l, forest_other_ms=(f["frames"]*f["mean_ms"]-f["max_ms"])/(f["frames"]-1),
                lab_net_excess_ms=extra, lab_over33_excess_floor_ms=minimum,
                receipts=phases, tail_max=max(p["tail"]),tail_samples=len(p["tail"]))


def history(d):
    assert not d["errors"] and not d["gpuErrors"] and not d["interrupted"] and not d["cpuDropped"]
    phases = {x["phase"]:x["at"] for x in d["phases"]}
    frames=d["cpuRows"]
    pairs=[(b[0]-a[0],a,b) for a,b in zip(frames,frames[1:]) if phases["forest"]<=a[0]<phases["laboratory"]]
    gap,a,b=max(pairs)
    calls=[x for x in d["creations"] if x["at"]>=phases["forest"] and x["at"]<phases["extraction"]]
    assert len(calls)==2 and all(a[0]+a[1]<c["at"]<b[0] and c["api"]=="createRenderPipelineAsync"
               and c["label"]=="SceneForwardClusteredShaderRD" for c in calls)
    assert not [t for t in d["longTasks"] if t["start"]+t["duration"]>=phases["forest"] and t["start"]<phases["extraction"]]
    clock=route_clock(d["positions"])
    slow=[(b[0]-a[0],a,b) for a,b in zip(frames,frames[1:]) if 30.5<=clock(a[0])<42 and b[0]-a[0]>50]
    return dict(windows=breakdown(d), engine_forest_max=d["phaseIntervals"]["forest"]["max_ms"],
        acquisition_callback_gap=gap, offset_from_forest_ms=a[0]-phases["forest"], before_ms=a[1], after_ms=b[1],
        creation_offset=[c["at"]-a[0] for c in calls], host_creation_ms=sum(c["hostMs"] for c in calls),
        lab_slow_count=len(slow), lab_slow_interval=median(x for x,_,_ in slow),
        lab_preceding_cpu=median(a[1] for _,a,b in slow),lab_next_cpu=median(b[1] for _,a,b in slow),
        lab_outside_preceding_callback=median(delta-a[1] for delta,a,b in slow))


def desktop(entry, phone):
    d=entry["o"]
    assert not any((entry["errors"],d["errors"],d["gpuErrors"],d["hidden"]))
    assert d["dim"]==phone["dimensions"] and d["gpu"][0]=="nvidia"
    meta=next(x["x"] for x in d["events"] if x["k"]=="ENGINE_BENCHMARK_BEGIN")
    for key in ("viewport","profile","quality","fidelity","msaa","autoplay"):
        assert meta[key]==phone["reports"][0]["metadata"][key], key
    t0=next(x["at"] for x in d["events"] if x["k"]=="ENGINE_BENCHMARK_PHASE")
    frames=d["acquires"]
    shown=next(x[0] for x in frames if x[0]>t0 and not x[-1])
    forest=[f for f in frames if f[2]=="forest"]
    assert len(forest)>200
    largest,x,y=max((b[0]-a[0],a,b) for a,b in zip(forest, forest[1:]))
    creations=[c for c in d["creations"] if c["api"].startswith("createRenderPipeline")]
    late=[c for c in creations if c["phase"]=="forest"]
    delayed=[c for c in creations if c.get("wait",0)>0]
    if entry["cfg"].get("shadow"):
        assert len(delayed)==3
        assert all(c["wait"]==2800 and c["phase"]=="warmup" and c["samples"]==1 and c["targets"]==[]
                   and c["flags"]=={"2":0} and c["released"]-c["resolved"]>2795 for c in delayed)
    summary=dict(forest_canvas_gap=largest,forest_frames=len(forest),forest_pipeline_calls=len(late),
                 first_uncovered_from_begin=shown-t0,first_uncovered_from_navigation=shown,
                 max_after_uncover=max(b[0]-a[0] for a,b in zip(forest,forest[1:]) if a[0]>=shown),
                 delayed=len(delayed),engine=meta["engine"])
    if late:
        assert len(late)==2 and largest>800 and x[-1] and y[-1] and y[0]<shown
        assert all(x[0]-20<=c["t"]<c["released"]<=y[0] and c["api"]=="createRenderPipelineAsync"
                   and c["loading"] and c["label"]=="SceneForwardClusteredShaderRD" for c in late)
        assert sorted((c["targets"][0],c["flags"]["1"]) for c in late)==[("rgba16float",1293),("rgba8unorm",13)]
        assert abs(late[0]["frame"]-late[1]["frame"])<=1
        pending=[r for r in d["pending"] if x[0]<=r[0]<=y[0] and r[1]==max(c["frame"] for c in late)]
        assert any(row[2]==2 for row in pending)
        pending = pending[next(i for i,row in enumerate(pending) if row[2]==2):]
        assert pending[-1][2]==0 and all(row[-1] for row in pending)
        assert not any(x[0]+x[1]+20<s[0]<y[0]-20 for s in d["submits"])
        summary.update(hold=pending[-1][0]-pending[0][0],held_callbacks=sum(x[0]<=s[0]<y[0] and s[4]>0 for s in d["times"]))
    if d["samples"]:
        summary.update(windows=breakdown(d))
    reports=[e["x"] for e in d["events"] if e["k"]=="ENGINE_BENCHMARK_RESULT"]
    if reports:
        report=reports[0]
        assert report["outcome"]["saved"]==6 and report["outcome"]["content_wait_seconds"]==0
        summary["phase_intervals"]=report["phases"]
    return summary

def clock_bands(d):
    timings = d["clocks"]
    assert all(x[0] <= y[0] for x,y in zip(timings,timings[1:]))
    positions = [dict(at=e["at"],**e["x"]) for e in d["events"] if e["k"]=="STORMBREAK_STATUS"]
    clock=route_clock(positions)
    readings={}
    for f in d["samples"]:
        if f["skippedPasses"] or not 10<=clock(f["at"])<60:
            continue
        # Use both bracketing readings, excluding transitions and coarse gaps.
        at=f["at"]
        i=next(i for i,row in enumerate(timings) if row[0]>=at)
        x,y=timings[i-1:i+1]
        if y[0]-x[0]>400 or y[2:]!=x[2:]:
            continue
        k=f"{x[2]} MHz memory / {x[3]}"
        readings.setdefault(k,[]).append((f["spanMs"], (x[1]+y[1])/2))
    return {k:dict(n=len(v),median_ms=median(x[0] for x in v), median_graphics_mhz=median(x[1] for x in v)) for k,v in sorted(readings.items())}


def audit(z):
    load=lambda name:json.loads(z.read(name+".json"))
    ph=load("phone")
    old=load("history")
    m=ph["reports"][0]["metadata"]
    assert old["geometry"][:2]==ph["dimensions"]
    assert old["geometry"][2]==ph["device"]["dpr"]
    for k in ("fidelity","quality","profile","viewport","msaa"):
        assert m[k] == old["metadata"][k]
    report=dict(phone=mission(ph),motion=strict_motion(load("motion")),history=history(old))
    pair=load("prepared-pair/report")
    assert pair["same_entries"]==3173 and pair["keys_sha256"]==digest(z.read("pair.keys"))
    lines=z.read("record.keys").splitlines(True)
    assert z.read("pair.keys")==b"".join(lines[:2]+lines[-2:])
    assert m["engine"].encode() in lines[1] and pair["keys_bytes"]==len(z.read("pair.keys"))
    assert load("prepared/report")["keys_sha256"]==digest(z.read("record.keys"))
    print("Validated the phone mission, motion samples, earlier profile and two recorded keys.")
    assert z.read("minus.keys")==b"".join(lines[:-2]) and len(lines)==83
    assert load("prepared-minus/report")["keys_sha256"]==digest(z.read("minus.keys"))
    report["desktop"]={}
    for n in ("stock","live","late","again","broad","paired","twoa","offa","offb","twob","clock0","clock2","clock3","clock4","minus","plus"):
        d=load(n)
        stats=desktop(d,ph)
        if n!="stock":
            assert stats["engine"]==m["engine"]
            assert d["build"]["index.wasm"]==pair["export_sha256"]["index.wasm"]
        if n in ("twoa","twob","offa","offb","paired","clock2","clock3","clock4"):
            assert d["build"]==pair["export_sha256"]
        if n in ("twoa","twob","offa","offb","clock3","clock4"):
            log=z.read(n+".log")
            assert b"ENGINE_BENCHMARK_PHASE" in log
            expected=n.startswith("two") or n=="clock3"
            assert (b"WebGPU: 2 recorded pipelines compile" in log)==expected
            # Both depth and HDR requests move before the mission when the keys load.
            creations = d["o"]["creations"]
            if expected:
                early={(c["targets"][0],c.get("flags",{}).get("1")) for c in creations
                       if c.get("targets") and c["api"]=="createRenderPipelineAsync" and c["phase"]=="boot"}
                assert {("rgba8unorm",13),("rgba16float",1293)} <= early
        if n in ("twoa","twob","offa","offb","late","again","broad"):
            assert stats["delayed"]==3
        if n in ("twoa","twob","broad","plus"):
            assert stats["forest_pipeline_calls"]==0 and stats["forest_canvas_gap"]<33
        if n in ("offa","offb","late","again","minus"):
            assert stats["hold"]>950 and stats["held_callbacks"]>=40 and stats["max_after_uncover"]<33
        if n in ("minus","plus"):
            assert stats["delayed"]==3
            key_count,arm=(79,"prepared-minus") if n=="minus" else (81,"prepared")
            assert d["build"]==load(arm+"/report")["export_sha256"]
            assert f"WebGPU: {key_count} recorded pipelines compile".encode() in z.read(n+".log")
        if n=="twob":
            events=[u["x"] for u in d["o"]["events"] if u["k"]=="STORMBREAK_EVENT"]
            assert events[-1]["event"]=="mission_complete" and events[-1]["saved"]==6 and events[-1]["seconds"]>=90
            assert stats["phase_intervals"]["forest"]["over_33_ms"]==0
            stats["mission"]=events[-1]
        if n.startswith("clock"):
            stats["clock_bands"]=clock_bands(d["o"])
        report["desktop"][n]=stats
        print(f"{n:8s}  longest forest acquisition gap {stats['forest_canvas_gap']:8.2f} ms   visible from {stats['first_uncovered_from_navigation']:8.2f} ms")
    return report


def rounded(v):
    if isinstance(v,dict):
        return {k:rounded(x) for k,x in v.items()}
    if isinstance(v,list):
        return list(map(rounded,v))
    return round(v,5) if isinstance(v,float) else v


EXPECTED_SHA256 = "0777a94ff290fae636f163d5aefcc90dcd2f76a3b27bb87191d074b533d0ae2a"
if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable Python assertions")
    evidence=ROOT/"evidence.zip"
    assert digest(evidence.read_bytes())==EXPECTED_SHA256
    with zipfile.ZipFile(evidence) as archive:
        output=rounded(audit(archive))
    results=ROOT/"results.json"
    assert output==json.loads(results.read_bytes())
    print("PASS. Recomputed results match the checkpoint.")
