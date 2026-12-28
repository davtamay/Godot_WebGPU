"""Compare matching bench captures. Pass A1 B1 A2 B2 ... in paired order."""
import json
import math
import statistics
import sys
from pathlib import Path

KEYS = "schema_version scene count seed frames warmup backend device headless resolution xr browser".split()
METRICS = "frame_ms cpu_update_ms cpu_setup_ms cpu_render_ms gpu_ms draw_calls primitives objects memory_bytes".split()

def percentile(values, p):
    return sorted(values)[math.ceil(len(values)*p/100)-1] if values else None

def summary(run):
    if run['schema_version'] != 1 or run['frames'] != len(run['samples']) or not run['samples']:
        raise ValueError('Unsupported schema or incomplete capture')
    result={}
    for key in METRICS:
        v=[r[key] for r in run['samples'] if r.get(key) is not None]
        if any(type(x) not in (int,float) or not math.isfinite(x) or x<0 for x in v):
            raise ValueError('Invalid '+key)
        result[key]={'n':len(v), 'peak':max(v,default=None),**{'p'+str(p):percentile(v,p) for p in (50,95,99)}}
    return result

def compare(runs):
    if len(runs)<2 or len(runs)%2:
        raise ValueError('Supply A1.json B1.json [A2.json B2.json ...]')
    summaries=[]
    for i,r in enumerate(runs):
        for key in KEYS:
            if r[key]!=runs[0][key]:
                raise ValueError('Unmatched '+key)
        for key in ('build','engine','telemetry'):
            if r[key]!=runs[i%2][key]:
                raise ValueError('Mixed group '+key)
        summaries.append(summary(r))
    report={'scene':runs[0]['scene'],'pairs':len(runs)//2,'headless':runs[0]['headless'],
            'groups':[{k:r[k] for k in ('build','engine','telemetry')} for r in runs[:2]],
            'measurements':summaries,'paired_delta_B_minus_A':{}}
    for key in METRICS:
        for stat in ('p50','p95','p99','peak'):
            values=[s[key][stat] for s in summaries]
            diff=[b-a for a,b in zip(values[::2],values[1::2]) if a is not None and b is not None]
            report['paired_delta_B_minus_A'][key+'.'+stat]=None if not diff else {
                'n':len(diff),'median':statistics.median(diff),'min':min(diff),'max':max(diff),
                'sample_sd':statistics.stdev(diff) if len(diff)>1 else None}
    return report

if __name__=='__main__':
    try:
        print(json.dumps(compare([json.loads(Path(f).read_text()) for f in sys.argv[1:]]), indent=2,allow_nan=False))
    except (OSError,ValueError,KeyError,TypeError) as e:
        sys.exit('Capture error: '+str(e))
