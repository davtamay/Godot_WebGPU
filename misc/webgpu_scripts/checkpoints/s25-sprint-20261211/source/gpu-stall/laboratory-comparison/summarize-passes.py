import json,statistics,sys,collections,math
from pathlib import Path
p=Path(sys.argv[1]);r=json.loads(p.read_text());profile=r.get('passes') or r['route']['passes']
def dist(a):
 a=sorted(a);return {'count':len(a),'median_ms':statistics.median(a),'min_ms':min(a),'max_ms':max(a)} if a else {'count':0}
groups=collections.defaultdict(list)
for sample in profile['results']:
 assert sample['status']=='complete', 'Do not summarize incomplete samples'
 totals=collections.defaultdict(float);details=[]
 for row in sample['rows']:
  colors=[(a or {}).get('view',{}).get('texture',{}) for a in row['colors']]
  depth=(row.get('depth') or {}).get('view',{}).get('texture',{})
  if not colors:kind='directional_shadow' if depth.get('width')==2048 else 'spot_shadow' if depth.get('width')==4096 else 'depth_other'
  elif colors[0].get('format')=='rgba16float':
   # This capture uses the Android engine's merged opaque/sky path. The clear
   # HDR pass contains depth-equal scene draws followed by the fullscreen sky.
   # Its following load/resolve pass contains transparency. Do not infer the
   # pass identity from draw count: cached bundles hide their constituent draws.
   if depth and row['colors'][0]['loadOp']=='clear':kind='opaque_and_sky'
   elif row['colors'][0].get('resolveTarget'):kind='transparency_and_color_resolve'
   else:kind='hdr_other'
  elif depth:kind='depth_normal_prepass'
  else:kind='postprocess_ui_other'
  assert isinstance(row['gpu_ms'],(int,float)) and math.isfinite(row['gpu_ms']) and row['gpu_ms']>=0, 'Missing or invalid GPU duration'
  totals[kind]+=row['gpu_ms']
  details.append({'index':row['index'],'kind':kind,'gpu_ms':row['gpu_ms'],'draws':row['draws'],'bundles':row['bundles'],'elements':row['elements']})
 groups[sample['label']].append({'totals':dict(totals),'total_render_gpu_ms':sum(totals.values()),'rows':details})
out={'scope':'Sampled in-pass GPU timestamps. Render passes only; excludes compute, copy and inter-pass gaps. Workload-specific pass classification from attachment formats, load/resolve operations and verified engine source; opaque_and_sky is a combined pass, not isolated lighting cost. Full-route input validity is recorded separately.',
 'phases':{label:{'total_render_gpu_ms':dist([s['total_render_gpu_ms'] for s in samples]),'categories':{kind:dist([s['totals'].get(kind,0) for s in samples]) for kind in set(k for s in samples for k in s['totals'])},'samples':samples} for label,samples in groups.items()}}
p.with_name(p.stem+'-summary.json').write_text(json.dumps(out,indent=2))
print(json.dumps({k:{'total':v['total_render_gpu_ms'],'categories':v['categories']} for k,v in out['phases'].items()}))
