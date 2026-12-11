import json
from pathlib import Path
root=Path(__file__).parent
rows=[]
for folder in ['baseline-dawn-v3','candidate-verified-dawn-v1']:
 d=root/folder;r=json.loads((d/'report.json').read_text());a=json.loads((d/'analysis.json').read_text());c=json.loads((d/'command-summary.json').read_text());g=json.loads((d/'gpu-attribution.json').read_text());run=r['runs'][0]
 assert r['passed'] and not c['trusted_inputs'] and not a['trace_loss']
 if folder.startswith('candidate'):assert run['native_identity']=='references-v2'
 assert not any(a['frame_summary']['capture_integrity'].values())
 dawn=next(x for x in g['dawn'] if x['name']=='WebGPUDecoderImpl::HandleDawnCommands')
 rows.append({'folder':folder,'url':run['url'],'passed_capture_checks':r['passed'],'layout':run['layout'],'before':run['before'],'after':run['after'],'presentation':a['present_intervals'],'presented_fps':a['presented_fps'],'callback_cpu':a['callback_duration'],'commands_per_frame':c['per_frame'],'last_driver_window':c['last_driver_window'],'decoder_ms_per_frame':dawn['total_ms']/c['frames'],'errors':run['errors'],'settings_preserved':r['device']['original_settings']==r['device']['after_settings'],'content_wait_seconds':max(s['content_wait_seconds'] for s in run['status']),'end_position':run['status'][-1]['position']})
out={'scope':'One serial pair with identical tracing and WebGPU API-count instrumentation, same route, viewport and fidelity. Temperatures differ and there is no uninstrumented ABBA acceptance result.',
 'verdict':'Verified native candidate; review presentation and command metrics below. One instrumented serial comparison cannot establish elimination of every sprint stall.',
 'runs':rows,'fidelity':'Both High / Stress 4x / MSAA4; game resources and shaders byte-identical. Phone rotation settings preserved.',
 'next':'Use the verified export for any follow-up; compare uninstrumented repeated runs before claiming a production frame-rate improvement.'}
(root/'comparison-verified.json').write_text(json.dumps(out,indent=2))
print(json.dumps({'verdict':out['verdict'],'runs':[{k:r[k] for k in ['folder','presented_fps','presentation','decoder_ms_per_frame','settings_preserved']} for r in rows]}))
