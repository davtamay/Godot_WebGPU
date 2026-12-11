import json, sys
from pathlib import Path
sys.path.insert(0,'C:/Users/davta/work/s25-shadow-merge-20261210/python-tools')
from perfetto.trace_processor import TraceProcessor
root=Path(sys.argv[1]);a=json.loads((root/'analysis.json').read_text());r=json.loads((root/'report.json').read_text())
lo=next(m['ts'] for m in a['marks'] if m['name']=='INPUT_ROUTE_begin');hi=next(m['ts'] for m in a['marks'] if m['name']=='INPUT_ROUTE_end')
out={'scope':'Aligned Chrome GPU-service CPU and presentation evidence. The GPU service is shared across browser contexts; instrumentation adds overhead.'}
with TraceProcessor(trace=str(root/r['runs'][0]['trace'])) as tp:
 def q(sql):return [vars(row) for row in tp.query(sql)]
 main_ids=[t['utid'] for t in a['renderer_threads']]
 threads=q("SELECT t.utid,t.name,p.name process FROM thread t JOIN process p USING(upid) WHERE t.name IN ('CrGpuMain','CompositorGpuThread') AND p.name LIKE '%chrome%'")
 ids=','.join(map(str,main_ids+[t['utid'] for t in threads]));out['threads']=threads+a['renderer_threads']
 def states(start,end):return q(f"SELECT t.utid,t.name,st.state,sum(min(st.ts+st.dur,{end})-max(st.ts,{start}))/1e6 ms FROM thread_state st JOIN thread t USING(utid) WHERE st.utid IN ({ids}) AND st.dur>0 AND st.ts<{end} AND st.ts+st.dur>{start} GROUP BY t.utid,t.name,st.state")
 out['whole_route_states']=states(lo,hi)
 out['dawn']=q(f"SELECT s.category,s.name,count(*) n,avg(s.dur)/1e6 mean_ms,max(s.dur)/1e6 max_ms,sum(s.dur)/1e6 total_ms FROM slice s JOIN thread_track tt ON tt.id=s.track_id JOIN thread t USING(utid) WHERE t.name='CrGpuMain' AND s.dur>0 AND s.ts BETWEEN {lo} AND {hi} AND (s.category LIKE '%dawn%' OR s.name='WebGPU') GROUP BY 1,2 ORDER BY total_ms DESC")
 frames=a.get('presented_frames',[])
 gaps=sorted([(x['presented'],y['presented']) for x,y in zip(frames,frames[1:])],key=lambda x:x[1]-x[0],reverse=True)[:5]
 out['worst_presentation_gaps']=[]
 for start,end in gaps:
  tasks=q(f"SELECT s.name,count(*) n,sum(min(s.ts+s.dur,{end})-max(s.ts,{start}))/1e6 overlap_ms,max(s.dur)/1e6 max_task_ms FROM slice s JOIN thread_track tt ON tt.id=s.track_id JOIN thread t USING(utid) WHERE t.name='CrGpuMain' AND s.ts<{end} AND s.ts+s.dur>{start} AND s.dur>0 AND s.name IN ('WebGPU','Queue::Submit','WebGPUDecoderImpl::HandleDawnCommands') GROUP BY s.name")
  out['worst_presentation_gaps'].append({'at_ms':(start-lo)/1e6,'duration_ms':(end-start)/1e6,'states':states(start,end),'tasks':tasks})
(root/'gpu-attribution.json').write_text(json.dumps(out,indent=2))
print(json.dumps({'whole_route_states':out['whole_route_states'],'dawn':out['dawn'],'worst_gap':out['worst_presentation_gaps'][0]}))
