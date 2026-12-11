import json,sys,statistics
from pathlib import Path
root=Path(sys.argv[1]);a=json.loads((root/'analysis.json').read_text());c=json.loads((root/'command-trace.json').read_text());r=json.loads((root/'report.json').read_text())['runs'][0]
lo=next(m['ts'] for m in a['marks'] if m['name']=='INPUT_ROUTE_begin');offset=a['alignment']['browser_to_perfetto_offset_ns']
rows=[{'at_ms':(x['start']*1e6+offset-lo)/1e6,'duration_ms':x['end']-x['start'],'counts':x['counts']} for x in c['rows']]
rows=[x for x in rows if 0<=x['at_ms']<a['duration_ms']]
keys=['GPUBuffer_destroy','GPUTexture_destroy','createBuffer','createTexture','createBindGroup','bundle_finish','GPURenderPassEncoder_drawIndexed','GPURenderBundleEncoder_drawIndexedIndirect']
def selected(x):return {**x,'counts':{k:x['counts'].get(k,0) for k in keys}}
frames=a['presented_frames'];gaps=sorted([{'at_ms':(x['presented']-lo)/1e6,'duration_ms':(y['presented']-x['presented'])/1e6} for x,y in zip(frames,frames[1:])],key=lambda x:x['duration_ms'],reverse=True)
out={'scope':'API frames aligned using browser/Perfetto marks. Nearby operations are correlation, not proof of GPU task causality.',
 'maximums':{k:max(x['counts'].get(k,0) for x in rows) for k in keys},
 'largest_buffer_destroy_frames':[selected(x) for x in sorted(rows,key=lambda x:x['counts'].get('GPUBuffer_destroy',0),reverse=True)[:15]],
 'largest_texture_destroy_frames':[selected(x) for x in sorted(rows,key=lambda x:x['counts'].get('GPUTexture_destroy',0),reverse=True)[:5]],
 'worst_gaps':[{**g,'nearby_api_frames':[selected(x) for x in rows if g['at_ms']-100<=x['at_ms']<=g['at_ms']+g['duration_ms']+30]} for g in gaps[:5]],
 'retirements_host_receipt':r.get('retired',[]),'pipeline_creation_events':c['events']}
(root/'resource-correlation.json').write_text(json.dumps(out,indent=2))
print(json.dumps({'maximums':out['maximums'],'largest_buffer_destroy_frames':out['largest_buffer_destroy_frames'][:4],'worst_gaps':gaps[:5],'retirements':len(out['retirements_host_receipt'])}))
