import json,hashlib
from pathlib import Path
root=Path(__file__).parent
rows=[];reports=[]
for name in ['original-v2','cache-fixed-v2']:
 p=root/name;r=json.loads((p/'report.json').read_text());run=r['runs'][0];a=json.loads((p/'analysis.json').read_text());ph=json.loads((p/'phase-analysis.json').read_text());c=json.loads((p/'command-summary.json').read_text())
 assert r['passed'] and not r['cleanup_errors'] and not r['device']['cleanup_errors'] and not run['errors'] and not a['trace_loss']
 assert not run['route']['metadata']['trusted_inputs'] and run['tab_closed_before_download']
 assert r['device']['original_settings']==r['device']['after_settings']
 if name.startswith('cache'):assert run['native_identity']=='references-v2'
 lab=next(x for x in ph['phases'] if x['label']=='laboratory')
 trace=p/run['trace']
 rows.append({'engine':name,'whole_route_presented_fps':a['presented_fps'],'whole_route_presentation_ms':a['present_intervals'],'laboratory':lab,'before':run['before'],'after':run['after'],'layout':run['layout'],'input_max_lateness_ms':run['maximum_input_lateness_ms'],'trace_sha256':hashlib.sha256(trace.read_bytes()).hexdigest(),'trace_bytes':trace.stat().st_size,'native_driver_last_window':c['last_driver_window'],'errors':run['errors'],'trace_loss':a['trace_loss'],'positions':[s['position'] for s in run['status'] if s['started']]})
 reports.append(r)
assert reports[0]['config']['input_route']==reports[1]['config']['input_route']
assert rows[0]['layout']==rows[1]['layout']
assert reports[0]['runs'][0]['metadata']==reports[1]['runs'][0]['metadata']
out={'status':'Matched route comparison completed; cache fix does not resolve the laboratory stutter',
 'scope':'One original/candidate serial instrumented pair, identical scheduled input, High/Stress4/MSAA4, same 1614x538 render canvas. Not an uninstrumented ABBA speed acceptance test.',
 'results':rows,
 'finding':'Laboratory presentation median and p95 remain approximately 33.29 and 66.58 ms in both engines. Cache-fixed version improved whole-route result in this pair, but not laboratory cadence. The original-only 133 ms exit spike was GPU-service CPU work and is distinct from the repeated laboratory gaps.',
 'limits':['Both runs reached thermal status 1 by route end; starts differed by 0.4 C','Synthetic input is wall-clock scheduled; actual positions and timing differ slightly','The gpu.dawn.gpu_work trace category emitted no hardware-duration events','Frequency counter values mix apparent MHz and kHz scales; do not assume clock-matched runs without resolving that source issue','One disappearance of the 133 ms exit outlier is not proof it is fixed'],
 'next':'Use sampled in-pass GPU timestamps to identify which laboratory rendering passes exceed the frame budget.'}
(root/'comparison.json').write_text(json.dumps(out,indent=2))
print(json.dumps({'status':out['status'],'results':[{'engine':x['engine'],'fps':x['whole_route_presented_fps'],'worst_ms':x['whole_route_presentation_ms']['max_ms'],'lab':x['laboratory']['presentation_ms'],'lab_over_50':x['laboratory']['over_50_ms']} for x in rows]},indent=2))
