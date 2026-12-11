import json
import statistics
import sys
from pathlib import Path
sys.path.insert(0,'C:/Users/davta/work/s25-shadow-merge-20261210/python-tools')
from perfetto.trace_processor import TraceProcessor

root=Path(sys.argv[1])
report=json.loads((root/'report.json').read_text())
run=report['runs'][0]
profile=json.loads((root/'frame-trace.json').read_text())
summary=json.loads((root/'frame-summary.json').read_text())
def dist(values):
    values=sorted(values)
    if not values:return {'count':0}
    return {'count':len(values),'median_ms':statistics.median(values),'p95_ms':values[int((len(values)-1)*.95)],'max_ms':max(values),'over_50_ms':sum(x>50 for x in values)}
result={'scope':'Instrumented diagnostic, not an uninstrumented performance comparison','before':run.get('before'),'after':run.get('after'),'layout':run.get('layout'),'frame_summary':summary}
frames=[f for f in profile['rows'] if f['kind']=='raf' and f['acquire']]
frames.sort(key=lambda f:f['start'])
result['callback_duration']=dist([f['end']-f['start'] for f in frames])
result['long_callbacks']=[{'id':f['id'],'start':f['start'],'duration_ms':f['end']-f['start'],'acquire_ms':sum(a['end']-a['start'] for a in f['acquire']),'submit_ms':sum(a['end']-a['start'] for a in f['submit'])} for f in frames if f['end']-f['start']>33]
with TraceProcessor(trace=str(root/run['trace'])) as tp:
    def q(sql):return [vars(row) for row in tp.query(sql)]
    marks=q("SELECT s.name,s.ts,s.track_id,tt.utid,t.upid FROM slice s LEFT JOIN thread_track tt ON tt.id=s.track_id LEFT JOIN thread t USING(utid) WHERE s.name GLOB 'INPUT_ROUTE_*' ORDER BY s.ts")
    result['marks']=marks
    result['trace_loss']=q("SELECT name,idx,value FROM stats WHERE value>0 AND severity='data_loss'")
    if not marks:
        result['limitation']='No route marks in Android trace: physical-frame and scheduler attribution cannot be aligned.'
    else:
        lo=next(m['ts'] for m in marks if m['name']=='INPUT_ROUTE_begin')
        hi=next(m['ts'] for m in marks if m['name']=='INPUT_ROUTE_end')
        offsets=[m['ts']-bm['start']*1e6 for m in marks for bm in profile['marks'] if bm['name']==m['name']]
        offset=statistics.median(offsets)
        result['alignment']={'browser_to_perfetto_offset_ns':offset,'mark_offset_spread_ms':(max(offsets)-min(offsets))/1e6}
        result['duration_ms']=(hi-lo)/1e6
        utids=sorted(set(m['utid'] for m in marks if m['utid'] is not None))
        result['renderer_threads']=q(f"SELECT t.utid,t.tid,t.name,p.name AS process FROM thread t JOIN process p USING(upid) WHERE t.utid IN ({','.join(map(str,utids))})") if utids else []
        layers=q(f"SELECT DISTINCT layer_name FROM actual_frame_timeline_slice WHERE layer_name LIKE '%com.android.chrome/ChromeChildSurface%' AND dur>0 AND ts<{hi} AND ts+dur>{lo}")
        result['layers']=layers
        if len(layers)==1:
            layer=layers[0]['layer_name'].replace("'","''")
            presented=q(f"SELECT d.display_frame_token,d.ts+d.dur AS presented,a.jank_type,a.present_type FROM actual_frame_timeline_slice a JOIN actual_frame_timeline_slice d USING(display_frame_token) WHERE a.layer_name='{layer}' AND d.layer_name IS NULL AND a.dur>0 AND d.dur>0 AND a.present_type IN ('Early Present','On-time Present','Late Present') AND d.present_type IN ('Early Present','On-time Present','Late Present') AND d.ts+d.dur BETWEEN {lo} AND {hi} GROUP BY d.display_frame_token,d.ts+d.dur ORDER BY presented")
            result['presented_frames']=presented
            result['present_intervals']=dist([(b['presented']-a['presented'])/1e6 for a,b in zip(presented,presented[1:])])
            result['presented_fps']=len(presented)/((hi-lo)/1e9)
        else:result['presentation_limitation']='Expected one Chrome child surface; found '+str(len(layers))
        result['chrome_slices']=q(f"SELECT p.name AS process,t.name AS thread,s.name,count(*) AS n,avg(s.dur)/1e6 AS mean_ms,max(s.dur)/1e6 AS max_ms,sum(s.dur)/1e6 AS total_ms FROM slice s JOIN thread_track tt ON s.track_id=tt.id JOIN thread t USING(utid) LEFT JOIN process p USING(upid) WHERE s.ts BETWEEN {lo} AND {hi} AND s.dur>0 AND s.dur<1000000000 AND p.name LIKE '%chrome%' GROUP BY 1,2,3 ORDER BY total_ms DESC LIMIT 80")
        result['long_chrome_slices']=q(f"SELECT s.id,p.name AS process,t.utid,t.name AS thread,s.name,(s.ts-{lo})/1e6 AS at_ms,s.ts,s.dur/1e6 AS duration_ms,s.depth,s.arg_set_id FROM slice s JOIN thread_track tt ON s.track_id=tt.id JOIN thread t USING(utid) LEFT JOIN process p USING(upid) WHERE s.ts BETWEEN {lo} AND {hi} AND s.dur>33000000 AND s.dur<1000000000 AND p.name LIKE '%chrome%' ORDER BY s.dur DESC LIMIT 200")
        for frame in result['long_callbacks']:
            start=int(frame['start']*1e6+offset);end=int(start+frame['duration_ms']*1e6)
            frame['at_ms']=(start-lo)/1e6
            if utids:
                frame['thread_states']=q(f"SELECT state,sum(min(ts+dur,{end})-max(ts,{start}))/1e6 AS duration_ms FROM thread_state WHERE utid IN ({','.join(map(str,utids))}) AND dur>0 AND ts<{end} AND ts+dur>{start} GROUP BY state")
        result['gpu_clocks']=q(f"SELECT ts,value FROM counter WHERE track_id IN (SELECT id FROM counter_track WHERE type='gpu_frequency') AND ts BETWEEN {lo-1000000000} AND {hi} ORDER BY ts")
(root/'analysis.json').write_text(json.dumps(result,indent=2))
print(json.dumps({k:result.get(k) for k in ['before','after','layout','duration_ms','alignment','trace_loss','callback_duration','present_intervals','presented_fps','limitation','presentation_limitation']}))
