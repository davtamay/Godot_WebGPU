"""Review GodotXRFrameMeter windows without treating callbacks as display presents."""
import argparse,json,math
from pathlib import Path

def review(samples):
    if isinstance(samples,dict):samples=samples.get('report',samples).get('meters')
    if not isinstance(samples,list) or not samples:raise ValueError('Expected XRFrameMeter windows')
    def num(s,k):
        v=s.get(k)
        if type(v) not in (float,int) or not math.isfinite(v) or v<0:raise ValueError(k)
        return v
    totals=dict(frames=0,stereo=0,noTarget=0,badClock=0,intervals=0,elapsed=0)
    zones={}
    peaks={}
    windows=[]
    for r in samples:
        if not isinstance(r,dict):raise ValueError('Invalid window')
        for k in totals:
            val=num(r,k)
            if k!='elapsed' and type(val)!=int:raise ValueError(k)
            totals[k]+=val
        if r['frames']<r['stereo']+r['noTarget'] or r['intervals']>r['frames']:raise ValueError('Count mismatch')
        if not r['binding'] or (r['intervals']>0)!=(r['elapsed']>0):raise ValueError('Missing clock or binding')
        for k in r.get('bytes',{}):peaks[k]=max(peaks.get(k,0),num(r['bytes'],k))
        hz=r.get('rate')
        known=hz is not None and r['intervals']>0
        if hz is not None and not 24<=num(r,'rate')<=240:raise ValueError('Invalid refresh')
        expected=hz*r['elapsed']/1000 if known else None
        k=str(r.get('scene','unknown'))
        z=zones.setdefault(k,dict(frames=0,elapsed=0.,tracked_ms=0.,late_intervals_estimate=0,peak_ms=None,windows=0))
        z['frames']+=r['frames']
        z['elapsed']+=r['elapsed']
        z['windows']+=1
        if r['intervals']:
            peak=num(r,'peak')
            if num(r,'p95')>peak:raise ValueError('Invalid peak')
            z['peak_ms']=max(z['peak_ms'] or 0,peak)
        if known:
            z['tracked_ms']+=r['elapsed']
            z['late_intervals_estimate']+=num(r,'missed')
        windows.append(dict(scene=k,binding=r['binding'],reported_hz=hz,elapsed_ms=r['elapsed'],
            callback_hz=round(r['intervals']*1000/r['elapsed'],2) if r['elapsed'] else None,
            rate_fraction=round(r['intervals']/expected,4) if known else None,
            interval_misses=r['missed'] if known else None,peak_ms=r.get('peak'),p95_ms=r.get('p95')))
    return dict(totals=totals,peakBytesByCounter=peaks,zones=zones,windows=windows,
        note='Callback cadence only. A low rate fraction can coincide with zero individually rounded misses. No compositor drops, total resident memory, device identity or thermal state can be inferred from this file.')

if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('windows',type=Path)
    args=cli.parse_args()
    print(json.dumps(review(json.loads(args.windows.read_bytes())),indent=2))
