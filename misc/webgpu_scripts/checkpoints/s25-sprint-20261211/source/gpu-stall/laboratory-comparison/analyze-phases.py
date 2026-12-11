import json,sys,statistics
from pathlib import Path
sys.path.insert(0,'C:/Users/davta/work/s25-shadow-merge-20261210/python-tools')
from perfetto.trace_processor import TraceProcessor
root=Path(sys.argv[1]);a=json.loads((root/'analysis.json').read_text());c=json.loads((root/'command-trace.json').read_text());r=json.loads((root/'report.json').read_text())['runs'][0]
lo=next(m['ts'] for m in a['marks'] if m['name']=='INPUT_ROUTE_begin');offset=a['alignment']['browser_to_perfetto_offset_ns']
keys=['GPURenderPassEncoder_drawIndexed','GPURenderBundleEncoder_drawIndexedIndirect','GPURenderPassEncoder_executeBundles','bundle_finish','dispatchWorkgroups','writeBuffer_bytes','createBuffer','GPUBuffer_destroy']
out={'scope':'Identical scheduled-input phase windows, with measured input lateness and positions retained separately. Instrumented diagnostic.', 'phases':[]}
def dist(v):
 v=sorted(v)
 return {'count':len(v),'median':statistics.median(v),'p95':v[int((len(v)-1)*.95)],'max':max(v)} if v else {'count':0}
with TraceProcessor(trace=str(root/r['trace'])) as tp:
 def q(sql):return [vars(x) for x in tp.query(sql)]
 out['gpu_work_tracks']=q("SELECT DISTINCT s.category,t.id,t.name,t.type FROM slice s JOIN track t ON t.id=s.track_id WHERE s.category LIKE '%gpu_work%'")
 out['gpu_work_names']=q("SELECT category,name,count(*) n,avg(dur)/1e6 mean_ms,max(dur)/1e6 max_ms FROM slice WHERE category LIKE '%gpu_work%' GROUP BY 1,2 ORDER BY n DESC LIMIT 35")
 out['gpu_work_examples']=q("SELECT s.ts,s.dur,s.name,s.arg_set_id FROM slice s WHERE s.category LIKE '%gpu_work%' ORDER BY s.dur DESC LIMIT 10")
 for label,start,end in [('forest',0,6000),('laboratory',6000,10500),('exit',10500,17000),('extraction',17000,22000),('retirement',22000,a['duration_ms'])]:
  if start>=a['duration_ms']:continue
  end=min(end,a['duration_ms'])
  begin=int(lo+start*1e6);finish=int(lo+end*1e6)
  rows=[x for x in c['rows'] if begin<=x['start']*1e6+offset<finish and x['counts'].get('acquire')]
  frames=a['presented_frames'];gaps=[(y['presented']-x['presented'])/1e6 for x,y in zip(frames,frames[1:]) if begin<=x['presented']<finish]
  states=q(f"SELECT t.name,st.state,sum(min(st.ts+st.dur,{finish})-max(st.ts,{begin}))/1e6 ms FROM thread_state st JOIN thread t USING(utid) JOIN process p USING(upid) WHERE t.name IN ('CrRendererMain','CrGpuMain') AND p.name LIKE '%chrome%' AND st.ts<{finish} AND st.ts+st.dur>{begin} AND st.dur>0 GROUP BY 1,2")
  tasks=q(f"SELECT s.name,count(*) n,sum(s.dur)/1e6 total_ms,max(s.dur)/1e6 max_ms FROM slice s JOIN thread_track tt ON tt.id=s.track_id JOIN thread t USING(utid) WHERE t.name='CrGpuMain' AND s.ts BETWEEN {begin} AND {finish} AND s.name IN ('WebGPUDecoderImpl::HandleDawnCommands','Queue::Submit') GROUP BY 1")
  work=q(f"SELECT name,count(*) n,sum(dur)/1e6 total_ms,max(dur)/1e6 max_ms FROM slice WHERE category LIKE '%gpu_work%' AND ts BETWEEN {begin} AND {finish} AND dur>0 GROUP BY 1")
  out['phases'].append({'label':label,'start_ms':start,'end_ms':end,'callbacks':len(rows),'callback_ms':dist([x['end']-x['start'] for x in rows]),'presentation_ms':dist(gaps),'over_50_ms':sum(v>50 for v in gaps),'api_per_callback':{k:sum(x['counts'].get(k,0) for x in rows)/len(rows) for k in keys},'thread_states':states,'gpu_service_tasks':tasks,'gpu_work':work})
(root/'phase-analysis.json').write_text(json.dumps(out,indent=2))
print(json.dumps({'gpu_work_names':out['gpu_work_names'],'phases':[{k:p[k] for k in ['label','callbacks','presentation_ms','over_50_ms','gpu_work']} for p in out['phases']]}))
