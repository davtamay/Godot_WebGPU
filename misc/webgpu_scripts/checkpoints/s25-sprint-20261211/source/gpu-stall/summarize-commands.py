import json, statistics, sys
from pathlib import Path
root=Path(sys.argv[1]);r=json.loads((root/'report.json').read_text());run=r['runs'][0]
c=json.loads((root/'command-trace.json').read_text())
marks=run['route']['profile']['marks'];start=next(m['start'] for m in marks if m['name']=='INPUT_ROUTE_begin')
end=next(m['start'] for m in marks if m['name']=='INPUT_ROUTE_end')
frames=[row for row in c['rows'] if row['counts'].get('acquire') and start<=row['start']<end]
total={}
for row in frames:
    for key,value in row['counts'].items():total[key]=total.get(key,0)+value
out={'scope':'Instrumented browser API counts, not an uninstrumented speed comparison. Bundle contents are excluded from replay draw counts.',
     'frames':len(frames),'total':total,'per_frame':{k:v/len(frames) for k,v in total.items()},
     'pipeline_events':c['events'],'dropped':c['dropped'],'outside':c['outside'],
     'input_duration_ms':end-start,'trusted_inputs':[{**x,'route_at_ms':x['at']-start} for x in run['route']['metadata']['trusted_inputs']],
     'route_positions':[s['position'] for s in run['status'] if s['started']],
     'last_driver_window':run['route']['driver'],'before':run['before'],'after':run.get('after'),
     'profile_pending':run['route']['profile'].get('pending'),'fidelity':run['metadata'],'layout':run['layout']}
(root/'command-summary.json').write_text(json.dumps(out,indent=2))
print(json.dumps({k:out[k] for k in ['frames','per_frame','trusted_inputs','last_driver_window','before','after']}))
